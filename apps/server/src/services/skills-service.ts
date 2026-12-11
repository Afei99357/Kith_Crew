import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Skill, SkillDetail, SkillList, SkillRole, TaskSkillSnapshot } from "@kith/contracts";
import {
  BUILT_IN_PAGE_SKILL_NAMES,
  BUILT_IN_TASK_SKILL_NAMES,
  HarnessError,
} from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import type { SkillRepository } from "../db/skill-repository.js";
import type { Logger } from "../logger.js";
import { taskSkillsDir } from "./task-files.js";

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{1,63}$/;
const MAX_FILES = 200;
const MAX_PACKAGE_BYTES = 5 * 1024 * 1024;
const MAX_SKILL_BYTES = 512 * 1024;
/**
 * The file an earlier Kith wrote into each skill copy it put in a task's working folder
 * (`.agents/skills/<name>/`), beside a `.gitignore` of `*`. Kith no longer writes there; the mark
 * says which leftover copies are Kith's (`cleanLegacyTaskFiles`), and it and that `.gitignore`
 * are never part of a skill imported from such a copy.
 */
export const KITH_SKILL_MARKER = ".kith-provisioned";
const KITH_SKILL_IGNORE = ".gitignore";

/** The skills a lead or worker session gets (helpers get theirs as text). */
export type SessionSkillRole = "lead" | "worker";

interface PackageInfo {
  name: string;
  description: string;
  body: string;
  contentHash: string;
  files: string[];
  roles: SkillRole[] | null;
}

function isKebab(value: string): boolean {
  return SKILL_NAME.test(value);
}

function parseFrontmatter(content: string): {
  name: string | null;
  description: string | null;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) {
    return { name: null, description: null, body: content };
  }
  const values: Record<string, string> = {};
  for (const line of (match[1] ?? "").split("\n")) {
    const entry = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!entry) continue;
    let value = entry[2]!.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        value = value.slice(1, -1);
      }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).replaceAll("''", "'");
    }
    values[entry[1]!] = value;
  }
  return {
    name: values.name?.trim() || null,
    description: values.description?.trim() || null,
    body: content.slice(match[0].length),
  };
}

const ROLE_ORDER: readonly SkillRole[] = ["lead", "worker", "helper"];

/**
 * The roles a SKILL.md is for, from `kith-roles` (`[lead, worker]`, `lead, worker` or a block
 * list), in the order lead, worker, helper; null when it has none: every role.
 */
export function skillRolesOf(content: string): SkillRole[] | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) return null;
  const lines = (match[1] ?? "").split(/\r?\n/);
  const at = lines.findIndex((line) => /^kith-roles:/.test(line));
  if (at < 0) return null;
  let value = lines[at]!.slice("kith-roles:".length).trim();
  const items: string[] = [];
  if (value === "") {
    for (const line of lines.slice(at + 1)) {
      const item = /^\s+-\s*(.*)$/.exec(line);
      if (!item) break;
      items.push(item[1]!);
    }
  } else {
    if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
    items.push(...value.split(","));
  }
  const names = items
    .map((item) =>
      item
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2")
        .trim(),
    )
    .filter((item) => item !== "");
  if (names.length === 0) {
    throw new HarnessError(
      "VALIDATION_ERROR",
      "kith-roles needs at least one role; leave it out for every role.",
    );
  }
  for (const name of names) {
    if (!ROLE_ORDER.includes(name as SkillRole)) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        `Unknown role "${name}" in kith-roles: use lead, worker or helper.`,
      );
    }
  }
  return ROLE_ORDER.filter((role) => names.includes(role));
}

function serializeSkill(
  name: string,
  description: string,
  body: string,
  roles: SkillRole[] | null,
): string {
  const rolesLine = roles ? `kith-roles: [${roles.join(", ")}]\n` : "";
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n${rolesLine}---\n\n${body.trim()}\n`;
}

function assertInside(root: string, target: string): void {
  const rel = relative(resolve(root), resolve(target));
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new HarnessError("VALIDATION_ERROR", "Skill package path escapes its root.");
  }
}

function packageFiles(root: string): string[] {
  const files: string[] = [];
  let total = 0;
  // A copy Kith put in an agent's folder: its mark and its `.gitignore` are Kith's, not the skill's.
  const kithCopy = existsSync(join(root, KITH_SKILL_MARKER));
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Symlinks are not allowed in skill packages: ${absolute}`,
        );
      }
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      // Kith's mark on a copy it put in an agent's folder: never part of a skill.
      if (dir === root && entry.name === KITH_SKILL_MARKER) continue;
      if (dir === root && kithCopy && entry.name === KITH_SKILL_IGNORE) continue;
      if (!entry.isFile()) {
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Unsupported file type in skill package: ${absolute}`,
        );
      }
      const stat = lstatSync(absolute);
      total += stat.size;
      if (stat.size > MAX_SKILL_BYTES) {
        throw new HarnessError("VALIDATION_ERROR", `Skill file is too large: ${absolute}`);
      }
      files.push(relative(root, absolute).split(sep).join("/"));
      if (files.length > MAX_FILES || total > MAX_PACKAGE_BYTES) {
        throw new HarnessError(
          "VALIDATION_ERROR",
          "Skill package exceeds the size or file-count limit.",
        );
      }
    }
  };
  walk(root);
  files.sort();
  return files;
}

function hashPackage(root: string, files: string[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    const content = readFileSync(join(root, file));
    hash.update(file);
    hash.update("\0");
    hash.update(String(content.length));
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function inspectPackage(root: string): PackageInfo {
  const manifest = join(root, "SKILL.md");
  if (!existsSync(manifest)) {
    throw new HarnessError("VALIDATION_ERROR", "Skill package must contain SKILL.md.");
  }
  if (lstatSync(manifest).size > MAX_SKILL_BYTES) {
    throw new HarnessError("VALIDATION_ERROR", "SKILL.md is too large.");
  }
  const files = packageFiles(root);
  const parsed = parseFrontmatter(readFileSync(manifest, "utf8"));
  const name = parsed.name ?? basename(root);
  if (!isKebab(name)) {
    throw new HarnessError(
      "VALIDATION_ERROR",
      `Skill name "${name}" must be lowercase kebab-case (letters, numbers, hyphens).`,
    );
  }
  if (!parsed.description || parsed.description.trim().length === 0) {
    throw new HarnessError(
      "VALIDATION_ERROR",
      "SKILL.md frontmatter requires a non-empty description.",
    );
  }
  if (!parsed.body.trim()) {
    throw new HarnessError("VALIDATION_ERROR", "SKILL.md body must contain instructions.");
  }
  return {
    name,
    description: parsed.description.trim(),
    body: parsed.body.trim(),
    contentHash: hashPackage(root, files),
    files,
    roles: skillRolesOf(readFileSync(manifest, "utf8")),
  };
}

/** Whether `copy` is a real folder holding exactly `source`'s files with the same contents. */
function samePackage(source: string, copy: string): boolean {
  try {
    if (!lstatSync(copy).isDirectory()) return false;
    const files = packageFiles(source);
    const copied = packageFiles(copy);
    return (
      files.length === copied.length &&
      files.every((file, index) => file === copied[index]) &&
      hashPackage(source, files) === hashPackage(copy, copied)
    );
  } catch {
    // Missing, or not a skill package (a link inside, say): copied again.
    return false;
  }
}

function copyPackage(source: string, destination: string, skip?: string): void {
  const files = packageFiles(source).filter((file) => file !== skip);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const stat = lstatSync(join(source, file));
    writeFileSync(target, readFileSync(join(source, file)), { mode: stat.mode & 0o777 });
  }
}

export interface SkillInput {
  name: string;
  description: string;
  body: string;
  /** The roles it is for; null: every role; undefined on update: keep the current ones. */
  roles?: SkillRole[] | null;
}

/** Skills that come with Kith (each a folder with its SKILL.md). */
export const BUNDLED_SKILLS = fileURLToPath(new URL("../../skills", import.meta.url));

/**
 * The skill that comes with Kith for pages, the page guide `kith-pages`: built-in (not edited in
 * place; Duplicate to edit makes the user's copy) and ticked for new pages unless the user or the
 * project unticked it.
 */
export const BUILT_IN_PAGE_SKILLS: readonly string[] = BUILT_IN_PAGE_SKILL_NAMES;

/**
 * The skills that come with Kith for tasks: built-in like the page skills, and preselected for
 * new tasks in every project once, when first added (unticking one sticks).
 */
export const BUILT_IN_TASK_SKILLS: readonly string[] = BUILT_IN_TASK_SKILL_NAMES;

const isBuiltInName = (name: string) =>
  BUILT_IN_PAGE_SKILLS.includes(name) || BUILT_IN_TASK_SKILLS.includes(name);

/** Where a page agent finds its skills, relative to its working folder, written with `/`. */
export const PAGE_SKILLS_DIR = ".agents/skills";
/**
 * In a task's folder of page skill copies: the pictures `preview_page` writes for the task's
 * agents (Kith writes them; the agents read them). Left in place when the copies are updated.
 */
export const TASK_PAGE_PREVIEWS = ".previews";

/** A skill folder's SKILL.md as text. */
export interface SkillText {
  name: string;
  description: string | null;
  /** The SKILL.md body, without frontmatter. */
  body: string;
  /** The folder holds a file other than SKILL.md, LICENSE and NOTICE (its references). */
  hasReferences: boolean;
}

const NOT_REFERENCES = new Set(["SKILL.md", "LICENSE", "NOTICE"]);

/**
 * A skill folder's SKILL.md as text; hasReferences: it holds a file other than SKILL.md,
 * LICENSE and NOTICE. Null when SKILL.md cannot be read.
 */
export function skillTextAt(directory: string, name: string): SkillText | null {
  try {
    const parsed = parseFrontmatter(readFileSync(join(directory, "SKILL.md"), "utf8"));
    const hasReferences = readdirSync(directory).some((entry) => !NOT_REFERENCES.has(entry));
    return { name, description: parsed.description, body: parsed.body.trim(), hasReferences };
  } catch {
    return null;
  }
}

export class SkillsService {
  constructor(
    private readonly config: HarnessConfig,
    private readonly skills: SkillRepository,
    private readonly repos: Repositories,
    private readonly events: EventStore,
    /** Where a built-in skill that could not be added or refreshed at start-up is reported. */
    private readonly logger?: Pick<Logger, "warn">,
  ) {}

  private globalRoot(): string {
    return join(this.config.skillsDir, "global");
  }

  private projectRoot(projectId: string): string {
    return join(this.config.skillsDir, "projects", projectId);
  }

  private scopeRoot(projectId: string | null): string {
    return projectId ? this.projectRoot(projectId) : this.globalRoot();
  }

  private stagingRoot(): string {
    return join(this.config.skillsDir, ".staging");
  }

  private snapshotRoot(taskId: string): string {
    return join(this.config.snapshotsDir, taskId);
  }

  /**
   * Adds the skills that come with Kith to the global library, once each and unselected: a
   * project or task uses one only when the user picks it. One the user deleted, or replaced with
   * their own of the same name, is left as they made it. Returns the names added.
   *
   * The built-in skills (page and task) follow Kith: one already added is updated in place (same
   * id) when the bundle's content differs. A user's own skill with a built-in's name is never
   * touched; it keeps the built-in out (`listGlobal().blockedBuiltIns`) until the user removes it.
   * A task built-in, when added, is preselected for new tasks in every project once (not in a
   * project that has its own skill of that name).
   */
  installBundled(source = BUNDLED_SKILLS): string[] {
    if (!existsSync(source)) return [];
    const record = join(this.config.skillsDir, ".bundled.json");
    let done: string[] = [];
    try {
      done = JSON.parse(readFileSync(record, "utf8")) as string[];
    } catch {
      done = [];
    }
    const added: string[] = [];
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (isBuiltInName(entry.name)) {
        const existing = this.skills.findByName(null, entry.name);
        try {
          if (existing?.builtIn) this.refreshBuiltIn(existing, join(source, entry.name));
          else if (!existing && !done.includes(entry.name)) {
            const skill = this.importPackage(null, join(source, entry.name));
            this.skills.markBuiltIn(skill.id);
            added.push(entry.name);
            if (BUILT_IN_TASK_SKILLS.includes(entry.name)) this.preselectForTasks(skill);
          }
          // Blocked by the user's own skill: not recorded, so it comes once theirs is gone.
          if (existing?.builtIn || !existing) {
            if (!done.includes(entry.name)) done.push(entry.name);
          }
        } catch (error) {
          // Tried again at the next start.
          this.logger?.warn(`The built-in skill ${entry.name} could not be updated from Kith.`, {
            skill: entry.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        continue;
      }
      if (done.includes(entry.name)) continue;
      try {
        if (!this.skills.findByName(null, entry.name)) {
          this.importPackage(null, join(source, entry.name));
          added.push(entry.name);
        }
        done.push(entry.name);
      } catch {
        // Tried again at the next start.
      }
    }
    writeFileSync(record, JSON.stringify(done), { mode: 0o600 });
    return added;
  }

  /**
   * A task built-in just added, appended to every project's skills for new tasks, except a
   * project that has its own skill of that name (its own one is what it uses). All projects or
   * none: one transaction, so a failure leaves no project half-updated.
   */
  private preselectForTasks(skill: Skill): void {
    this.repos.transaction(() => {
      for (const project of this.repos.listProjects()) {
        if (this.skills.findByName(project.id, skill.name)) continue;
        if (project.skillDefaults.includes(skill.id)) continue;
        const defaults = [...project.skillDefaults, skill.id];
        this.repos.updateProject(project.id, { skillDefaults: defaults });
        this.events.append("skills.selection_changed", {
          projectId: project.id,
          payload: { defaults, builtIn: skill.name },
        });
      }
    });
  }

  /** A built-in skill's package replaced by the bundle's when their contents differ. */
  private refreshBuiltIn(skill: Skill, source: string): void {
    if (inspectPackage(source).contentHash === skill.contentHash) return;
    const staging = join(this.stagingRoot(), `${skill.id}-${randomUUID()}`);
    try {
      copyPackage(source, staging);
      const info = inspectPackage(staging);
      const trash = join(this.stagingRoot(), `${skill.id}-${randomUUID()}-old`);
      renameSync(skill.directory, trash);
      try {
        renameSync(staging, skill.directory);
      } catch (error) {
        renameSync(trash, skill.directory);
        throw error;
      }
      this.skills.update(skill.id, {
        name: skill.name,
        description: info.description,
        contentHash: info.contentHash,
        roles: info.roles,
      });
      rmSync(trash, { recursive: true, force: true });
      this.events.append("skills.updated", {
        projectId: null,
        payload: { skillId: skill.id, name: skill.name, builtIn: true },
      });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  listGlobal(query = ""): SkillList {
    return {
      skills: this.skills.listGlobal(query),
      legacyUnmappedNames: [],
      blockedBuiltIns: this.blockedBuiltIns(),
    };
  }

  /** Built-in skills kept out by the user's own global skill of the same name. */
  private blockedBuiltIns(): string[] {
    return [...BUILT_IN_PAGE_SKILLS, ...BUILT_IN_TASK_SKILLS].filter((name) => {
      const skill = this.skills.findByName(null, name);
      return skill !== null && !skill.builtIn;
    });
  }

  listForProject(projectId: string, query = ""): SkillList {
    this.requireProject(projectId);
    const project = this.repos.getProject(projectId)!;
    const skills = this.skills.listAllProjectVisible(projectId, query);
    const projectNames = new Set(this.skills.listProject(projectId).map((skill) => skill.name));
    const effective = skills.filter(
      (skill) => skill.scope === "project" || !projectNames.has(skill.name),
    );
    const legacyUnmappedNames = project.selectedSkills.filter(
      (name) => !this.skills.findByName(projectId, name) && !this.skills.findByName(null, name),
    );
    return { skills: effective, legacyUnmappedNames, blockedBuiltIns: [] };
  }

  /** The global skill of that name, built-in or the user's; null when there is none. */
  globalByName(name: string): Skill | null {
    return this.skills.findByName(null, name);
  }

  get(id: string): SkillDetail {
    const skill = this.skills.get(id);
    if (!skill) throw new HarnessError("NOT_FOUND", "Skill not found.");
    const files = packageFiles(skill.directory);
    const parsed = parseFrontmatter(readFileSync(join(skill.directory, "SKILL.md"), "utf8"));
    return { ...skill, body: parsed.body.trim(), files };
  }

  create(scopeProjectId: string | null, input: SkillInput): Skill {
    this.validateInput(input);
    this.ensureUnique(scopeProjectId, input.name, null);
    const id = this.newSkillId();
    const root = this.scopeRoot(scopeProjectId);
    const finalDir = join(root, id);
    const staging = join(this.stagingRoot(), `${id}-${randomUUID()}`);
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(
        join(staging, "SKILL.md"),
        serializeSkill(input.name, input.description, input.body, input.roles ?? null),
        { mode: 0o600 },
      );
      const info = inspectPackage(staging);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      renameSync(staging, finalDir);
      const skill = this.skills.create({
        projectId: scopeProjectId,
        name: input.name,
        description: input.description,
        directory: finalDir,
        contentHash: info.contentHash,
        roles: info.roles,
      });
      this.events.append("skills.created", {
        projectId: scopeProjectId,
        payload: { skillId: skill.id, name: skill.name, scope: skill.scope },
      });
      return skill;
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  importPackage(scopeProjectId: string | null, sourcePath: string): Skill {
    if (!isAbsolute(sourcePath)) {
      throw new HarnessError("VALIDATION_ERROR", "Import path must be absolute.");
    }
    if (!existsSync(sourcePath)) {
      throw new HarnessError("VALIDATION_ERROR", `Import path does not exist: ${sourcePath}`);
    }
    const source = lstatSync(sourcePath).isDirectory() ? sourcePath : dirname(sourcePath);
    if (basename(sourcePath) !== "SKILL.md" && !lstatSync(sourcePath).isDirectory()) {
      throw new HarnessError("VALIDATION_ERROR", "Select a skill directory or a SKILL.md file.");
    }
    const info = inspectPackage(source);
    this.ensureUnique(scopeProjectId, info.name, null);
    const id = this.newSkillId();
    const root = this.scopeRoot(scopeProjectId);
    const finalDir = join(root, id);
    const staging = join(this.stagingRoot(), `${id}-${randomUUID()}`);
    try {
      copyPackage(source, staging);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      renameSync(staging, finalDir);
      const skill = this.skills.create({
        projectId: scopeProjectId,
        name: info.name,
        description: info.description,
        directory: finalDir,
        contentHash: info.contentHash,
        roles: info.roles,
      });
      this.events.append("skills.imported", {
        projectId: scopeProjectId,
        payload: { skillId: skill.id, name: skill.name, files: info.files.length },
      });
      return skill;
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  update(id: string, input: SkillInput): Skill {
    const skill = this.skills.get(id);
    if (!skill) throw new HarnessError("NOT_FOUND", "Skill not found.");
    if (skill.builtIn)
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Built-in skills are not edited in place. Duplicate it to edit your own copy.",
      );
    this.validateInput(input);
    this.ensureUnique(skill.projectId, input.name, id);
    const staging = join(this.stagingRoot(), `${id}-${randomUUID()}`);
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      copyPackage(skill.directory, staging);
      const roles =
        input.roles === undefined
          ? skillRolesOf(readFileSync(join(skill.directory, "SKILL.md"), "utf8"))
          : input.roles;
      writeFileSync(
        join(staging, "SKILL.md"),
        serializeSkill(input.name, input.description, input.body, roles),
        {
          mode: 0o600,
        },
      );
      const info = inspectPackage(staging);
      const trash = join(this.stagingRoot(), `${id}-${randomUUID()}-old`);
      renameSync(skill.directory, trash);
      try {
        renameSync(staging, skill.directory);
        const updated = this.skills.update(id, {
          name: input.name,
          description: input.description,
          contentHash: info.contentHash,
          roles: info.roles,
        });
        rmSync(trash, { recursive: true, force: true });
        this.events.append("skills.updated", {
          projectId: skill.projectId,
          payload: { skillId: id, name: updated.name },
        });
        return updated;
      } catch (error) {
        rmSync(skill.directory, { recursive: true, force: true });
        renameSync(trash, skill.directory);
        throw error;
      }
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  delete(id: string): void {
    const skill = this.skills.get(id);
    if (!skill) throw new HarnessError("NOT_FOUND", "Skill not found.");
    const expectedRoot = this.scopeRoot(skill.projectId);
    assertInside(expectedRoot, skill.directory);
    const trash = join(this.stagingRoot(), `${id}-${randomUUID()}-delete`);
    try {
      if (existsSync(skill.directory)) renameSync(skill.directory, trash);
      this.skills.delete(id);
      rmSync(trash, { recursive: true, force: true });
      for (const project of this.repos.listProjects()) {
        if (project.skillDefaults.includes(id)) {
          this.repos.updateProject(project.id, {
            skillDefaults: project.skillDefaults.filter((value) => value !== id),
          });
        }
        if (project.pageSkillIds?.includes(id)) {
          this.repos.updateProject(project.id, {
            pageSkillIds: project.pageSkillIds.filter((value) => value !== id),
          });
        }
      }
      this.events.append("skills.deleted", {
        projectId: skill.projectId,
        payload: { skillId: id, name: skill.name },
      });
    } catch (error) {
      if (existsSync(trash) && !existsSync(skill.directory)) renameSync(trash, skill.directory);
      throw error;
    }
  }

  setProjectDefaults(projectId: string, skillIds: string[]): string[] {
    this.requireProject(projectId);
    const resolved = this.resolveSelected(projectId, skillIds);
    const ids = resolved.map((skill) => skill.id);
    this.repos.updateProject(projectId, { skillDefaults: ids });
    this.events.append("skills.selection_changed", {
      projectId,
      payload: { defaults: ids },
    });
    return ids;
  }

  /**
   * The user's copy of a skill, with every file of its package, in the same library (global or
   * the project's), named `<name>-copy` (or `-copy-2`, …). How a built-in skill is edited.
   */
  duplicate(id: string): Skill {
    const skill = this.skills.get(id);
    if (!skill) throw new HarnessError("NOT_FOUND", "Skill not found.");
    const text = readFileSync(join(skill.directory, "SKILL.md"), "utf8");
    const parsed = parseFrontmatter(text);
    const roles = skillRolesOf(text);
    const base = skill.name.slice(0, 54);
    let name = `${base}-copy`;
    for (let n = 2; this.skills.findByName(skill.projectId, name); n += 1)
      name = `${base}-copy-${n}`;
    const newId = this.newSkillId();
    const root = this.scopeRoot(skill.projectId);
    const finalDir = join(root, newId);
    const staging = join(this.stagingRoot(), `${newId}-${randomUUID()}`);
    try {
      copyPackage(skill.directory, staging);
      writeFileSync(
        join(staging, "SKILL.md"),
        serializeSkill(name, parsed.description ?? skill.description, parsed.body, roles),
        { mode: 0o600 },
      );
      const info = inspectPackage(staging);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      renameSync(staging, finalDir);
      const copy = this.skills.create({
        projectId: skill.projectId,
        name,
        description: info.description,
        directory: finalDir,
        contentHash: info.contentHash,
        roles: info.roles,
      });
      this.events.append("skills.created", {
        projectId: skill.projectId,
        payload: { skillId: copy.id, name: copy.name, scope: copy.scope, duplicateOf: skill.id },
      });
      return copy;
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  /** The built-in page skills' ids: what a new page gets when nothing else is set. */
  builtInIds(): string[] {
    return this.skills
      .listBuiltIn()
      .filter((skill) => BUILT_IN_PAGE_SKILLS.includes(skill.name))
      .map((skill) => skill.id);
  }

  /** The built-in task skills' ids: what a new project starts with for new tasks. */
  taskBuiltInIds(): string[] {
    return this.skills
      .listBuiltIn()
      .filter((skill) => BUILT_IN_TASK_SKILLS.includes(skill.name))
      .map((skill) => skill.id);
  }

  /**
   * The skills ticked for a new page: the project's page default when the user set one (skills
   * deleted since are left out), otherwise, and for a page with no project, the built-in ones.
   */
  pageDefaults(projectId: string | null): string[] {
    const stored = projectId ? (this.repos.getProject(projectId)?.pageSkillIds ?? null) : null;
    if (stored === null) return this.builtInIds();
    return stored.filter((id) => {
      const skill = this.skills.get(id);
      return skill !== null && (skill.projectId === null || skill.projectId === projectId);
    });
  }

  /**
   * The project's page skills (its page default, else the built-in ones) as text: name,
   * description and SKILL.md body. For a task agent that asks for the page instructions; its
   * folders are copied by `copyPageSkills`.
   */
  pageSkillTexts(projectId: string | null): SkillText[] {
    return this.resolveSelected(projectId, this.pageDefaults(projectId)).flatMap((skill) => {
      const text = skillTextAt(skill.directory, skill.name);
      return text ? [text] : [];
    });
  }

  /**
   * Copies the project's page skills (exactly the ones `pageSkillTexts` gives) into
   * `destination/<name>/`, each a real folder with its references, so the folder matches the
   * current skills: anything else in it is removed. `destination` is a folder only Kith writes
   * (in its data folder, never an agent's), made if missing. A copy that already matches its
   * skill (the same files, the same contents) is left in place, so a session reading it in the
   * meantime never finds it missing. Any other skill is copied into a fresh folder next to its
   * target, then the old `<name>` is removed and the copy renamed into place, so a reader never
   * sees half a skill. Answers each skill's folder, or null for a skill that could not be copied.
   */
  copyPageSkills(projectId: string | null, destination: string): Map<string, string | null> {
    const names = new Set(this.pageSkillTexts(projectId).map((skill) => skill.name));
    const selected = this.resolveSelected(projectId, this.pageDefaults(projectId)).filter((skill) =>
      names.has(skill.name),
    );
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    const remove = (path: string) => {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // left for the next call
      }
    };
    // Skills no longer chosen, and staging folders left by a call that stopped half-way. A task's
    // preview pictures stay.
    for (const entry of readdirSync(destination))
      if (!names.has(entry) && entry !== TASK_PAGE_PREVIEWS) remove(join(destination, entry));
    const folders = new Map<string, string | null>();
    for (const skill of selected) {
      const folder = join(destination, skill.name);
      if (samePackage(skill.directory, folder)) {
        folders.set(skill.name, folder);
        continue;
      }
      let staging: string | null = null;
      try {
        staging = mkdtempSync(join(destination, `.staging-${skill.name}-`));
        copyPackage(skill.directory, staging);
        rmSync(folder, { recursive: true, force: true });
        renameSync(staging, folder);
        staging = null;
        folders.set(skill.name, folder);
      } catch {
        if (staging) remove(staging);
        folders.set(skill.name, null);
      }
    }
    return folders;
  }

  /** Sets the project's skills for new pages (separate from its task default). */
  setProjectPageDefaults(projectId: string, skillIds: string[]): string[] {
    this.requireProject(projectId);
    const ids = this.resolveSelected(projectId, skillIds).map((skill) => skill.id);
    this.repos.updateProject(projectId, { pageSkillIds: ids });
    this.events.append("skills.selection_changed", {
      projectId,
      payload: { pageDefaults: ids },
    });
    return ids;
  }

  /**
   * Copies the skills chosen for a page into `destination/<name>/`, a folder Kith makes outside
   * the page sandbox. The page keeps these copies: a later change to a library skill does not
   * reach it. Global skills, and the page's project's own; nothing else.
   */
  snapshotPage(projectId: string | null, skillIds: string[], destination: string): Skill[] {
    const selected = this.resolveSelected(projectId, skillIds);
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    for (const skill of selected) copyPackage(skill.directory, join(destination, skill.name));
    return selected;
  }

  resolveSelected(projectId: string | null, skillIds: string[]): Skill[] {
    const unique = [...new Set(skillIds)];
    const resolved = unique.map((id) => {
      const skill = this.skills.get(id);
      if (!skill) throw new HarnessError("NOT_FOUND", `Skill ${id} not found.`);
      if (skill.projectId && skill.projectId !== projectId) {
        throw new HarnessError("VALIDATION_ERROR", "Skill belongs to a different project.");
      }
      return skill;
    });
    const names = new Set<string>();
    for (const skill of resolved) {
      if (names.has(skill.name)) {
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Skill name collision for "${skill.name}"; select only the effective project or global skill.`,
        );
      }
      names.add(skill.name);
    }
    return resolved;
  }

  resolveLegacyNames(projectId: string, names: string[]): { ids: string[]; unmatched: string[] } {
    const ids: string[] = [];
    const unmatched: string[] = [];
    for (const name of names) {
      const skill = this.skills.findByName(projectId, name) ?? this.skills.findByName(null, name);
      if (skill) ids.push(skill.id);
      else unmatched.push(name);
    }
    return { ids, unmatched };
  }

  snapshotTask(taskId: string, projectId: string, skillIds: string[]): TaskSkillSnapshot[] {
    const selected = this.resolveSelected(projectId, skillIds);
    const keepIds = selected.map((skill) => skill.id);
    for (const skill of selected) {
      const existing = this.skills.getSnapshot(taskId, skill.id);
      const directory = join(this.snapshotRoot(taskId), skill.id);
      if (existing) {
        if (existing.contentHash !== skill.contentHash) {
          throw new HarnessError(
            "VALIDATION_ERROR",
            `Skill ${skill.name} changed after this task snapshot was created.`,
          );
        }
        if (!existsSync(directory)) copyPackage(skill.directory, directory);
        continue;
      }
      copyPackage(skill.directory, directory);
      const info = inspectPackage(directory);
      if (info.contentHash !== skill.contentHash) {
        throw new HarnessError(
          "INTERNAL_ERROR",
          "Snapshot content hash does not match the library skill.",
        );
      }
      this.skills.createSnapshot({
        taskId,
        skillId: skill.id,
        name: skill.name,
        projectId: skill.projectId,
        contentHash: info.contentHash,
        snapshotDirectory: directory,
      });
      this.events.append("skills.snapshot_created", {
        taskId,
        projectId,
        payload: { skillId: skill.id, name: skill.name, hash: info.contentHash },
      });
    }
    const existing = this.skills.listSnapshots(taskId);
    for (const snapshot of existing) {
      if (!keepIds.includes(snapshot.skillId)) {
        this.skills.deleteSnapshot(taskId, snapshot.skillId);
        rmSync(snapshot.snapshotDirectory, { recursive: true, force: true });
      }
    }
    return this.skills.listSnapshots(taskId);
  }

  verifySnapshot(snapshot: TaskSkillSnapshot): void {
    if (!existsSync(snapshot.snapshotDirectory)) {
      const skill = this.skills.get(snapshot.skillId);
      if (!skill || skill.contentHash !== snapshot.contentHash) {
        throw new HarnessError(
          "RECOVERY_REQUIRES_ATTENTION",
          `Snapshot for skill ${snapshot.name} is missing and cannot be restored.`,
        );
      }
      copyPackage(skill.directory, snapshot.snapshotDirectory);
    }
    const info = inspectPackage(snapshot.snapshotDirectory);
    if (info.contentHash !== snapshot.contentHash) {
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        `Snapshot for skill ${snapshot.name} failed hash validation.`,
      );
    }
  }

  /** The roles a task's skill snapshot is for (from its SKILL.md); null: every role. */
  private snapshotRoles(snapshot: TaskSkillSnapshot): SkillRole[] | null {
    return skillRolesOf(readFileSync(join(snapshot.snapshotDirectory, "SKILL.md"), "utf8"));
  }

  /**
   * Kith's copies of the task's skills for `role` (those without roles, and those for it), in
   * its data folder: `<dataDir>/task-skills/<taskId>/<role>-<hash>/<name>/`, never in the task's
   * working folder. A folder is written once, in full, under a name made from what it holds (a
   * staging folder renamed into place), so a session never reads a half-written one and parallel
   * sessions share it. The session's sandbox opens `folder` read-only; `manifest` lists each
   * SKILL.md by its full path. Removed with the task's other files when it ends (`removeTaskFiles`).
   */
  provisionTask(
    taskId: string,
    role: SessionSkillRole,
  ): {
    manifest: string;
    /** The lines of `manifest` for skills whose roles include `role`. */
    forRole: string;
    /** The lines of `manifest` for skills without roles. */
    general: string;
    /** The folder of copies; null when the task has no skills for `role`. */
    folder: string | null;
  } {
    const all = this.skills.listSnapshots(taskId);
    const none = { manifest: "", forRole: "", general: "", folder: null };
    if (all.length === 0) return none;
    for (const snapshot of all) this.verifySnapshot(snapshot);
    const rolesOf = new Map(all.map((snapshot) => [snapshot.id, this.snapshotRoles(snapshot)]));
    const snapshots = all
      .filter((snapshot) => {
        const roles = rolesOf.get(snapshot.id);
        return roles === null || roles?.includes(role) === true;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    if (snapshots.length === 0) return none;
    const hash = createHash("sha256");
    for (const snapshot of snapshots) hash.update(`${snapshot.name}\0${snapshot.contentHash}\0`);
    const root = taskSkillsDir(this.config.dataDir, taskId);
    const folder = join(root, `${role}-${hash.digest("hex").slice(0, 16)}`);
    if (!existsSync(folder)) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const staging = mkdtempSync(join(root, `.staging-${role}-`));
      try {
        for (const snapshot of snapshots)
          copyPackage(snapshot.snapshotDirectory, join(staging, snapshot.name));
        renameSync(staging, folder);
      } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        // Another session of the task wrote the same folder first: it holds the same copies.
        if (!existsSync(folder)) throw error;
      }
      for (const snapshot of snapshots)
        this.events.append("skills.provisioned", {
          taskId,
          payload: {
            skillId: snapshot.skillId,
            name: snapshot.name,
            path: join(folder, snapshot.name),
            role,
          },
        });
    }
    const line = (snapshot: TaskSkillSnapshot) => {
      const path = join(folder, snapshot.name, "SKILL.md");
      let description: string | null = null;
      try {
        description = parseFrontmatter(
          readFileSync(join(snapshot.snapshotDirectory, "SKILL.md"), "utf8"),
        ).description;
      } catch {
        description = null;
      }
      return `- ${snapshot.name} (${path})${description ? `: ${description}` : ""}`;
    };
    const list = (items: TaskSkillSnapshot[]) => items.map(line).join("\n");
    return {
      manifest: list(snapshots),
      forRole: list(snapshots.filter((snapshot) => rolesOf.get(snapshot.id) !== null)),
      general: list(snapshots.filter((snapshot) => rolesOf.get(snapshot.id) === null)),
      folder,
    };
  }
  /**
   * The skills a helper gets, in its prompt: those for helpers as text (a helper writes nothing
   * in the asker's folder); those without roles by name and description only, never by path
   * (a lead's helper kept past its session outlives that session's copies in the user's
   * checkout) and never whole (a user's skill may be large). "" when none apply.
   */
  helperSkillsSection(taskId: string): string {
    const texts: string[] = [];
    const named: string[] = [];
    for (const snapshot of this.skills.listSnapshots(taskId)) {
      this.verifySnapshot(snapshot);
      const content = readFileSync(join(snapshot.snapshotDirectory, "SKILL.md"), "utf8");
      const roles = skillRolesOf(content);
      const parsed = parseFrontmatter(content);
      if (roles === null)
        named.push(`- ${snapshot.name}${parsed.description ? `: ${parsed.description}` : ""}`);
      else if (roles.includes("helper")) texts.push(`### ${snapshot.name}\n${parsed.body.trim()}`);
    }
    if (texts.length === 0 && named.length === 0) return "";
    const others = named.length
      ? `${texts.length ? "\n\n" : ""}Other skills the user chose for this task (for context):\n${named.join("\n")}`
      : "";
    return `Skills for this question (how-to guides the user chose). Kith's rules come first: you only read, and you answer in Kith's format.\n\n${texts.join("\n\n")}${others}`;
  }

  /**
   * How an agent learns which skills it has (name, file, when to use each) and what a skill is
   * for in its role: the lead plans with it (the steps and what each must produce), an agent
   * doing a step works with it, within its step. The user's request sets the scope and Kith's
   * rules the roles, permissions, jobs and reporting; a skill never overrides them.
   */
  static promptSection(
    lists: { forRole: string; general: string },
    use: "planning" | "doing",
  ): string {
    const { forRole, general } = lists;
    if (!forRole && !general) return "";
    const planning = use === "planning";
    const always = planning ? "Read before you plan" : "Read before you start";
    const how = [
      forRole
        ? planning
          ? `The skills under "${always}" are for every task you lead: read each SKILL.md before you plan, whatever the request.`
          : `The skills under "${always}" are for every step you do: read each SKILL.md before you start, whatever the step.`
        : "",
      general
        ? planning
          ? "If the request matches a skill's description, read its SKILL.md before you plan."
          : "If your step matches a skill's description, read its SKILL.md before you start."
        : "",
      planning
        ? "Use the skills for how this kind of work is done: their stages, methods, and what each part must produce and show. Write those requirements into the steps so whoever does each one knows them, and check each step's report against them when you review it."
        : "Use them for how to do your step well: their methods, and the files and evidence your step must produce. Stay within your step; other steps cover the rest of the skill.",
    ]
      .filter(Boolean)
      .join(" ");
    const listed = [
      forRole
        ? `${always} (${planning ? "for every task you lead" : "for every step you do"}):\n${forRole}\n`
        : "",
      general
        ? `Read when ${planning ? "the request matches" : "your step matches"} its description:\n${general}\n`
        : "",
    ].join("");
    return `\nSkills for this task (how-to guides the user chose for this kind of work). The user's request sets what is delivered. ${how} Kith's rules come in two kinds. Fixed rules always apply: roles, permissions and the sandbox, protected files, jobs, the project's required checks, the command channel, and the formats of plans and reports. If a skill asks for something they don't allow, follow Kith and say so. Defaults (the usual step boundaries, methods and evidence for this kind of work) apply unless a skill says otherwise: then follow the skill. The user's acceptance criteria and Kith's required checks stay binding either way. Each skill's SKILL.md is in Kith's folder for this task, outside your working folder (read-only); links in a skill are relative to its own folder:\n${listed}`;
  }

  private validateInput(input: SkillInput): void {
    if (!isKebab(input.name.trim())) {
      throw new HarnessError("VALIDATION_ERROR", "Skill name must be lowercase kebab-case.");
    }
    if (!input.description.trim()) {
      throw new HarnessError("VALIDATION_ERROR", "Skill description is required.");
    }
    if (!input.body.trim()) {
      throw new HarnessError("VALIDATION_ERROR", "Skill instructions are required.");
    }
  }

  private ensureUnique(projectId: string | null, name: string, ignoreId: string | null): void {
    const existing = this.skills.findByName(projectId, name);
    if (existing && existing.id !== ignoreId) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        `A ${projectId ? "project" : "global"} skill named "${name}" already exists.`,
        false,
        { skillId: existing.id },
      );
    }
  }

  private requireProject(projectId: string): void {
    if (!this.repos.getProject(projectId)) {
      throw new HarnessError("NOT_FOUND", `Project ${projectId} not found.`);
    }
  }

  private newSkillId(): string {
    return `skl_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  }
}
