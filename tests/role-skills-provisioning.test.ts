/**
 * Kith's copies of a task's skills: in its data folder, one read-only folder per role, never in
 * the task's working folder (the user's checkout or a worktree), which Kith leaves as it was.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SkillRole } from "@kith/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { KITH_SKILL_MARKER, SkillsService } from "../apps/server/src/services/skills-service.js";
import { removeTaskFiles, taskSkillsDir } from "../apps/server/src/services/task-files.js";
import { withoutSkillsSection } from "./fixtures/workflow-app.js";

const dir = mkdtempSync(join(tmpdir(), "kith-role-skills-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const logger = createLogger({ toStdout: false, level: "error" });

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });
const names = (folder: string | null) => (folder ? readdirSync(folder).sort() : []);

let count = 0;
/** A Git repository as the user's checkout, a skill library, and a task with `skills` chosen. */
function setup(skillNames: string[], roles: Record<string, SkillRole[]> = {}) {
  count += 1;
  const config = loadConfig({ dataDir: join(dir, `data-${count}`), port: 0 });
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  const skills = new SkillsService(config, new SkillRepository(db), repos, new EventStore(db));
  const repo = join(dir, `repo-${count}`);
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  );
  const project = repos.createProject({
    name: `p${count}`,
    canonicalPath: repo,
    gitCommonDir: join(repo, ".git"),
    isGitRepo: true,
    baseRef: "HEAD",
    defaultSelection: {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    },
    harnessInstructions: null,
  });
  const ids = skillNames.map(
    (name) =>
      skills.create(null, {
        name,
        description: `${name} skill`,
        body: `How to ${name}.`,
        ...(roles[name] ? { roles: roles[name] } : {}),
      }).id,
  );
  const newTask = () => {
    const task = repos.createTask({
      projectId: project.id,
      title: "t",
      prompt: "t",
      acceptanceCriteria: null,
      baseRef: "HEAD",
      selection: {
        runtime: "codex",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      mode: "direct",
      selectedSkillIds: ids,
      selectedSkills: [],
      priority: 2,
    });
    skills.snapshotTask(task.id, project.id, ids);
    return task;
  };
  /** Another Git checkout (a worker's or the lead's folder). */
  const checkout = (name: string) => {
    const folder = join(dir, `${name}-${count}`);
    mkdirSync(folder);
    git(folder, "init", "-q");
    return folder;
  };
  return { skills, repo, newTask, checkout, config };
}

describe("skills in Kith's data folder", () => {
  it("copies go to the task's folder in Kith's data folder, never into the working folder", () => {
    const { skills, repo, newTask, config } = setup(["do-it"]);
    const task = newTask();
    const status = git(repo, "status", "--porcelain", "--ignored");
    const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    const copies = skills.provisionTask(task.id, "worker");
    expect(copies.folder!.startsWith(`${taskSkillsDir(config.dataDir, task.id)}/worker-`)).toBe(
      true,
    );
    expect(names(copies.folder)).toEqual(["do-it"]);
    // Only the skill's files: no mark, no `.gitignore`.
    expect(readdirSync(join(copies.folder!, "do-it"))).toEqual(["SKILL.md"]);
    expect(copies.manifest).toBe(
      `- do-it (${join(copies.folder!, "do-it", "SKILL.md")}): do-it skill`,
    );
    // The user's checkout is as it was.
    expect(existsSync(join(repo, ".agents"))).toBe(false);
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe(status);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toBe(exclude);
  });

  it("the same skills give the same folder, written once; changed skills a new one", () => {
    const { skills, newTask } = setup(["do-it"]);
    const task = newTask();
    const first = skills.provisionTask(task.id, "worker");
    writeFileSync(join(first.folder!, "do-it", "note.txt"), "seen");
    const again = skills.provisionTask(task.id, "worker");
    expect(again.folder).toBe(first.folder);
    // Not written again while a session may be reading it.
    expect(existsSync(join(first.folder!, "do-it", "note.txt"))).toBe(true);
  });

  it("no folder for a role without skills", () => {
    const roles: Record<string, SkillRole[]> = { "plan-it": ["lead"] };
    const { skills, newTask } = setup(["plan-it"], roles);
    expect(skills.provisionTask(newTask().id, "worker")).toEqual({
      manifest: "",
      forRole: "",
      general: "",
      folder: null,
    });
  });

  it("the task's copies go with its other files", () => {
    const { skills, newTask, config } = setup(["do-it"]);
    const task = newTask();
    skills.provisionTask(task.id, "worker");
    expect(existsSync(taskSkillsDir(config.dataDir, task.id))).toBe(true);
    removeTaskFiles(config.dataDir, task.id);
    expect(existsSync(taskSkillsDir(config.dataDir, task.id))).toBe(false);
    // Made again if the task runs again.
    expect(names(skills.provisionTask(task.id, "worker").folder)).toEqual(["do-it"]);
  });

  it("a skill imported from a copy an earlier Kith left in a folder leaves Kith's mark behind", () => {
    const copy = join(dir, "old-copy", "do-it");
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, "SKILL.md"), "---\nname: do-it\ndescription: d\n---\nHow.\n");
    writeFileSync(join(copy, KITH_SKILL_MARKER), JSON.stringify({ owner: "s1", createdDirs: [] }));
    writeFileSync(join(copy, ".gitignore"), "*\n");
    const project = setup([]);
    const imported = project.skills.importPackage(null, copy);
    expect(project.skills.get(imported.id).files).toEqual(["SKILL.md"]);
  });
});

describe("skills by role", () => {
  const roles: Record<string, SkillRole[]> = {
    "plan-it": ["lead"],
    "do-it": ["worker"],
    "ask-it": ["helper"],
  };
  const four = () => setup(["plan-it", "do-it", "any-it", "ask-it"], roles);

  it("a lead session and a worker session each get only their own skills, side by side", () => {
    const { skills, newTask } = four();
    const task = newTask();
    const lead = skills.provisionTask(task.id, "lead");
    const worker = skills.provisionTask(task.id, "worker");
    expect(names(lead.folder)).toEqual(["any-it", "plan-it"]);
    expect(names(worker.folder)).toEqual(["any-it", "do-it"]);
    expect(lead.folder).not.toBe(worker.folder);
    // Both stay: nothing is swapped between roles any more.
    expect(names(skills.provisionTask(task.id, "lead").folder)).toEqual(["any-it", "plan-it"]);
    expect(lead.manifest).not.toMatch(/do-it|ask-it/);
    expect(worker.manifest).toContain("- do-it (");
    expect(worker.manifest).not.toMatch(/plan-it|ask-it/);
  });

  it("a skill without roles reaches the lead and every worker", () => {
    const { skills, newTask } = four();
    const task = newTask();
    // A SKILL.md with no kith-roles (as every skill made before roles existed).
    const any = skills.listGlobal().skills.find((skill) => skill.name === "any-it")!;
    expect(readFileSync(join(any.directory, "SKILL.md"), "utf8")).not.toContain("kith-roles");
    expect(names(skills.provisionTask(task.id, "lead").folder)).toContain("any-it");
    expect(names(skills.provisionTask(task.id, "worker").folder)).toContain("any-it");
  });

  it("the helper section gives the helper's skills as text and every-role skills by name only", () => {
    const { skills, newTask } = four();
    const task = newTask();
    const text = skills.helperSkillsSection(task.id);
    expect(text).toContain(
      "Skills for this question (how-to guides the user chose). Kith's rules come first: you only read, and you answer in Kith's format.",
    );
    expect(text).toContain("### ask-it\nHow to ask-it.");
    // An every-role skill by name and description: never by path (the asker's copy may be gone
    // by the time a helper reads it) and never whole.
    expect(text).toContain("- any-it: any-it skill");
    expect(text).not.toContain("How to any-it.");
    expect(text).not.toContain("task-skills");
    expect(text).not.toMatch(/plan-it|do-it/);
  });

  it("a large skill without roles reaches a helper as its name and description only", () => {
    const { skills, newTask } = setup(["big-one"]);
    const body = "Step. ".repeat(50_000);
    const big = skills.listGlobal().skills.find((skill) => skill.name === "big-one")!;
    skills.update(big.id, { name: "big-one", description: "A large guide", body });
    const text = skills.helperSkillsSection(newTask().id);
    expect(text).toContain("- big-one: A large guide");
    expect(text).not.toContain("Step. Step.");
    expect(text.length).toBeLessThan(400);
  });

  it("the helper section is empty when no skill is for helpers", () => {
    const { skills, newTask } = setup(["plan-it", "do-it"], roles);
    expect(skills.helperSkillsSection(newTask().id)).toBe("");
  });

  it("the prompt says a role's own skills are read before starting, and others when they match", async () => {
    const { skills, newTask } = four();
    const task = newTask();
    const leadCopies = skills.provisionTask(task.id, "lead");
    const lead = SkillsService.promptSection(leadCopies, "planning");
    const at = (name: string) => join(leadCopies.folder!, name, "SKILL.md");
    expect(lead).toContain(
      `Read before you plan (for every task you lead):\n- plan-it (${at("plan-it")}): plan-it skill\n`,
    );
    expect(lead).toContain(
      `Read when the request matches its description:\n- any-it (${at("any-it")}): any-it skill\n`,
    );
    expect(lead).toContain(
      "Each skill's SKILL.md is in Kith's folder for this task, outside your working folder (read-only)",
    );
    expect(lead).toContain(
      'The skills under "Read before you plan" are for every task you lead: read each SKILL.md before you plan, whatever the request.',
    );
    expect(lead).toContain(
      "If the request matches a skill's description, read its SKILL.md before you plan.",
    );
    const worker = SkillsService.promptSection(skills.provisionTask(task.id, "worker"), "doing");
    expect(worker).toContain("Read before you start (for every step you do):\n- do-it (");
    expect(worker).toContain("Read when your step matches its description:\n- any-it (");
    expect(worker).toContain(
      'The skills under "Read before you start" are for every step you do: read each SKILL.md before you start, whatever the step.',
    );
    // Tests about Kith's own wording still drop the whole section.
    expect(withoutSkillsSection(`A${lead}B`)).toBe("A\nB");
    expect(withoutSkillsSection(`A${worker}B`)).toBe("A\nB");
    // Skills without roles only: the "when it matches" wording alone.
    const plain = setup(["any-it"]);
    const only = SkillsService.promptSection(
      plain.skills.provisionTask(plain.newTask().id, "worker"),
      "doing",
    );
    expect(only).not.toContain("Read before you");
    expect(only).toContain(
      "If your step matches a skill's description, read its SKILL.md before you start.",
    );
  });
});
