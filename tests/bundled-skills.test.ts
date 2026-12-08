/**
 * Skills that come with Kith join the global library once, unselected: a project or task uses
 * one only when the user picks it, and one the user deleted or replaced stays as they left it.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILT_IN_TASK_SKILL_NAMES, builtInKind } from "@kith/contracts";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import { ProjectService } from "../apps/server/src/services/project-service.js";
import { RuntimeRegistry } from "../apps/server/src/services/runtime-registry.js";
import { BUNDLED_SKILLS, SkillsService } from "../apps/server/src/services/skills-service.js";

const dir = mkdtempSync(join(tmpdir(), "kith-bundled-skills-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const logger = createLogger({ toStdout: false, level: "error" });

function library(name: string) {
  const config = loadConfig({ dataDir: join(dir, name), port: 0 });
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  const events = new EventStore(db);
  const skills = new SkillsService(config, new SkillRepository(db), repos, events);
  return { skills, config, repos, events };
}

describe("skills that come with Kith", () => {
  it("the data science skill is added once, with its guides", () => {
    const { skills } = library("once");
    expect(skills.installBundled()).toContain("data-science-workflow");
    const listed = skills
      .listGlobal()
      .skills.find((skill) => skill.name === "data-science-workflow");
    expect(listed?.description).toMatch(/LLM fine-tuning/);
    const detail = skills.get(listed!.id);
    expect(detail.files.sort()).toEqual([
      "SKILL.md",
      "references/classical-ml.md",
      "references/llm-finetuning.md",
      "references/prediction-and-evaluation.md",
    ]);
    expect(detail.body).toContain("## When planning");
    expect(detail.body).toContain("## When doing a step");
    // Not again at the next start.
    expect(skills.installBundled()).toEqual([]);
    expect(
      skills.listGlobal().skills.filter((skill) => skill.name === "data-science-workflow"),
    ).toHaveLength(1);
  });

  it("one the user deleted is not added back", () => {
    const { skills } = library("deleted");
    skills.installBundled();
    const id = skills.listGlobal().skills.find((s) => s.name === "data-science-workflow")!.id;
    skills.delete(id);
    expect(skills.installBundled()).toEqual([]);
    expect(skills.listGlobal().skills.some((s) => s.name === "data-science-workflow")).toBe(false);
  });

  it("the user's own skill of the same name is kept as it is", () => {
    const { skills } = library("own");
    skills.create(null, {
      name: "data-science-workflow",
      description: "My own version",
      body: "Do it my way.",
    });
    expect(skills.installBundled()).not.toContain("data-science-workflow");
    expect(
      skills.listGlobal().skills.find((s) => s.name === "data-science-workflow")?.description,
    ).toBe("My own version");
  });

  it("says nothing about Kith itself: it works in any workflow", () => {
    const text = ["SKILL.md", "references/llm-finetuning.md"]
      .map((file) => readFileSync(join(BUNDLED_SKILLS, "data-science-workflow", file), "utf8"))
      .join("\n");
    expect(text).not.toMatch(/\bKith\b|\bReview\b|pending Keep/);
  });
});

const PAGE_SKILLS = { "kith-pages": [] } as const;

function packageText(name: string, file: string): string {
  return readFileSync(join(BUNDLED_SKILLS, name, file), "utf8");
}

describe("the page skills that come with Kith", () => {
  it("are added with their references, license and notice", () => {
    const { skills } = library("pages");
    const added = skills.installBundled();
    for (const name of Object.keys(PAGE_SKILLS)) {
      expect(added).toContain(name);
      const listed = skills.listGlobal().skills.find((skill) => skill.name === name);
      expect(listed?.description.length).toBeGreaterThan(40);
      const detail = skills.get(listed!.id);
      expect(detail.files.sort()).toEqual(["LICENSE", "NOTICE", "SKILL.md"]);
    }
  });

  it("name themselves as their folder and link every reference that exists", () => {
    for (const name of Object.keys(PAGE_SKILLS)) {
      const skill = packageText(name, "SKILL.md");
      expect(skill).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: \\S`));
    }
  });

  it("say which parts were adapted from which Apache-2.0 source", () => {
    for (const name of Object.keys(PAGE_SKILLS)) {
      expect(packageText(name, "LICENSE")).toContain("Apache License");
      const notice = packageText(name, "NOTICE");
      expect(notice).toMatch(/project-artifact/);
      expect(notice).toMatch(/changed/);
    }
  });
});

describe("built-in page skills in the library", () => {
  it("are marked built-in; the other skills are not", () => {
    const { skills } = library("built-in");
    skills.installBundled();
    const listed = skills.listGlobal().skills;
    expect(
      listed
        .filter((skill) => skill.builtIn)
        .map((skill) => skill.name)
        .sort(),
    ).toEqual([...Object.keys(PAGE_SKILLS), ...BUILT_IN_TASK_SKILL_NAMES].sort());
    expect(listed.filter((skill) => skill.builtIn)).toHaveLength(7);
    expect(listed.find((skill) => skill.name === "data-science-workflow")?.builtIn).toBe(false);
    expect(skills.builtInIds()).toHaveLength(1);
  });

  it("are not edited in place: Duplicate to edit makes the user's copy with every file", () => {
    const { skills } = library("duplicate");
    skills.installBundled();
    const guide = skills.listGlobal().skills.find((skill) => skill.name === "kith-pages")!;
    expect(() =>
      skills.update(guide.id, { name: guide.name, description: "x", body: "y" }),
    ).toThrow(/Built-in/);
    const copy = skills.duplicate(guide.id);
    expect(copy).toMatchObject({ name: "kith-pages-copy", builtIn: false, scope: "global" });
    expect(skills.get(copy.id).files.sort()).toEqual(skills.get(guide.id).files.sort());
    expect(skills.get(copy.id).body).toBe(skills.get(guide.id).body);
    // The copy is the user's: it can be edited; a second copy gets its own name.
    skills.update(copy.id, { name: copy.name, description: "Mine", body: "My look." });
    expect(skills.duplicate(guide.id).name).toBe("kith-pages-copy-2");
  });
});

describe("built-in skills refresh from the bundle", () => {
  it("an unchanged built-in is updated when the bundle changes; a user's own skill of that name is left and named", () => {
    const { skills } = library("refresh");
    const source = join(dir, "bundle");
    cpSync(BUNDLED_SKILLS, source, { recursive: true });
    skills.installBundled(source);
    const guide = skills.listGlobal().skills.find((s) => s.name === "kith-pages")!;
    expect(guide.builtIn).toBe(true);
    // A new Kith ships a changed skill: the built-in follows it, same id.
    const manifest = join(source, "kith-pages", "SKILL.md");
    writeFileSync(manifest, `${readFileSync(manifest, "utf8")}\nOne more rule.\n`);
    skills.installBundled(source);
    const after = skills.get(guide.id);
    expect(after.body).toContain("One more rule.");
    expect(after.contentHash).not.toBe(guide.contentHash);
    expect(after.builtIn).toBe(true);
    // Unchanged bundle: nothing happens.
    expect(skills.installBundled(source)).toEqual([]);
    expect(skills.get(guide.id).updatedAt).toBe(after.updatedAt);

    // In another library, the user's own kith-pages came first: it stays theirs and is named as
    // blocking the built-in.
    const other = library("refresh-blocked").skills;
    other.create(null, { name: "kith-pages", description: "Mine", body: "My pages." });
    other.installBundled(source);
    const mine = other.listGlobal().skills.find((s) => s.name === "kith-pages")!;
    expect(mine).toMatchObject({ description: "Mine", builtIn: false });
    expect(other.listGlobal().blockedBuiltIns).toEqual(["kith-pages"]);
    // Once the user removes theirs, the built-in comes in at the next start.
    other.delete(mine.id);
    other.installBundled(source);
    expect(other.listGlobal().skills.find((s) => s.name === "kith-pages")?.builtIn).toBe(true);
    expect(other.listGlobal().blockedBuiltIns).toEqual([]);
  });
});

describe("a built-in skill that cannot be refreshed", () => {
  it("is logged at start-up and kept as it was", () => {
    const config = loadConfig({ dataDir: join(dir, "refresh-fails"), port: 0 });
    const db = new Database(config.dbPath, logger);
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const skills = new SkillsService(
      config,
      new SkillRepository(db),
      new Repositories(db),
      new EventStore(db),
      { warn: (message, meta) => warnings.push({ message, meta }) },
    );
    const source = join(dir, "broken-bundle");
    cpSync(BUNDLED_SKILLS, source, { recursive: true });
    skills.installBundled(source);
    const guide = skills.listGlobal().skills.find((s) => s.name === "kith-pages")!;
    expect(warnings).toEqual([]);
    // The next Kith ships a package that cannot be read: no SKILL.md.
    rmSync(join(source, "kith-pages", "SKILL.md"), { force: true });
    skills.installBundled(source);
    expect(warnings).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("kith-pages"),
        meta: expect.objectContaining({ skill: "kith-pages" }),
      }),
    ]);
    expect(skills.get(guide.id).contentHash).toBe(guide.contentHash);
  });
});

/** A copy of Kith's bundle with stub task skills, so these tests do not depend on their texts. */
function bundleWithTaskSkills(name: string): string {
  const source = join(dir, name);
  cpSync(BUNDLED_SKILLS, source, { recursive: true });
  for (const skill of BUILT_IN_TASK_SKILL_NAMES) {
    mkdirSync(join(source, skill), { recursive: true });
    writeFileSync(
      join(source, skill, "SKILL.md"),
      `---\nname: ${skill}\ndescription: stub ${skill}\nkith-roles: [worker]\n---\n\nStub.\n`,
    );
  }
  return source;
}

function plainProject(
  repos: Repositories,
  name: string,
): ReturnType<Repositories["createProject"]> {
  const path = join(dir, "projects", name);
  mkdirSync(path, { recursive: true });
  return repos.createProject({
    name,
    canonicalPath: path,
    gitCommonDir: null,
    isGitRepo: false,
    baseRef: null,
    defaultSelection: {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    },
    harnessInstructions: null,
  });
}

describe("built-in task skills", () => {
  it("are installed as built-in, for tasks, and not preselected for pages", () => {
    const { skills } = library("task-built-ins");
    skills.installBundled(bundleWithTaskSkills("task-bundle-1"));
    const listed = skills.listGlobal().skills.filter((s) => builtInKind(s) === "tasks");
    expect(listed.map((s) => s.name).sort()).toEqual([...BUILT_IN_TASK_SKILL_NAMES].sort());
    expect(listed.every((s) => s.builtIn && s.roles?.[0] === "worker")).toBe(true);
    expect(
      skills
        .listGlobal()
        .skills.filter((s) => builtInKind(s) === "pages")
        .map((s) => s.name)
        .sort(),
    ).toEqual(Object.keys(PAGE_SKILLS).sort());
    expect(
      builtInKind({ builtIn: false, name: "kith-planning" }),
      "a user's skill is never built-in",
    ).toBeNull();
    // Page built-ins only: what a new page gets is unchanged.
    expect(skills.builtInIds()).toHaveLength(1);
    expect(skills.pageDefaults(null)).toEqual(skills.builtInIds());
    expect(skills.taskBuiltInIds()).toHaveLength(6);
  });

  it("are preselected for new tasks in projects that existed and in new ones", async () => {
    const { skills, config, repos, events } = library("task-preselect");
    const old = plainProject(repos, "old");
    skills.installBundled(bundleWithTaskSkills("task-bundle-2"));
    expect(repos.getProject(old.id)!.skillDefaults.sort()).toEqual(skills.taskBuiltInIds().sort());
    const projects = new ProjectService(
      config,
      repos,
      events,
      new GitService(),
      new RuntimeRegistry(config, repos, logger),
      logger,
      () => skills.taskBuiltInIds(),
    );
    const parent = join(dir, "task-preselect-projects");
    mkdirSync(parent, { recursive: true });
    const created = await projects.createProject({
      name: "New",
      parentDir: parent,
      slug: "new",
      initializeGit: false,
      createReadme: false,
      createInitialCommit: false,
    });
    expect(repos.getProject(created.project.id)!.skillDefaults.sort()).toEqual(
      skills.taskBuiltInIds().sort(),
    );
    const plain = join(dir, "task-preselect-imported");
    mkdirSync(plain, { recursive: true });
    const imported = await projects.importProject({
      path: plain,
      initializeGit: false,
      createInitialCommit: false,
    });
    expect(repos.getProject(imported.project.id)!.skillDefaults.sort()).toEqual(
      skills.taskBuiltInIds().sort(),
    );
    // Once only: the next start adds nothing.
    expect(skills.installBundled(join(dir, "task-bundle-2"))).toEqual([]);
    expect(repos.getProject(old.id)!.skillDefaults).toHaveLength(6);
  });

  it("an unticked built-in stays off when Kith updates it", () => {
    const { skills, repos } = library("task-untick");
    const p = plainProject(repos, "untick");
    const source = bundleWithTaskSkills("task-bundle-3");
    skills.installBundled(source);
    const idOf = (name: string) => skills.listGlobal().skills.find((s) => s.name === name)!.id;
    const planning = idOf("kith-planning");
    skills.setProjectDefaults(
      p.id,
      skills.taskBuiltInIds().filter((id) => id !== planning),
    );
    const manifest = join(source, "kith-planning", "SKILL.md");
    writeFileSync(manifest, `${readFileSync(manifest, "utf8")}\nOne more rule.\n`);
    skills.installBundled(source);
    expect(skills.get(planning).body).toContain("One more rule.");
    expect(repos.getProject(p.id)!.skillDefaults).not.toContain(planning);
    expect(repos.getProject(p.id)!.skillDefaults).toHaveLength(5);
  });

  it("a project with its own skill of that name is left out", () => {
    const { skills, repos } = library("task-project-own");
    const p2 = plainProject(repos, "own");
    const mine = skills.create(p2.id, {
      name: "kith-planning",
      description: "Our planning",
      body: "Plan our way.",
    });
    skills.installBundled(bundleWithTaskSkills("task-bundle-4"));
    const idOf = (name: string) => skills.listGlobal().skills.find((s) => s.name === name)!.id;
    const defaults = repos.getProject(p2.id)!.skillDefaults;
    expect(defaults).not.toContain(idOf("kith-planning"));
    expect(defaults).not.toContain(mine.id);
    expect(defaults).toHaveLength(5);
    expect(() => skills.resolveSelected(p2.id, defaults)).not.toThrow();
  });

  it("a user's global skill of the same name keeps the built-in out and is named", () => {
    const { skills, repos } = library("task-blocked");
    const p = plainProject(repos, "blocked");
    const mine = skills.create(null, {
      name: "kith-prove-it",
      description: "Mine",
      body: "My proof.",
    });
    skills.installBundled(bundleWithTaskSkills("task-bundle-5"));
    expect(skills.listGlobal().blockedBuiltIns).toEqual(["kith-prove-it"]);
    expect(skills.taskBuiltInIds()).toHaveLength(5);
    expect(skills.get(mine.id)).toMatchObject({ description: "Mine", builtIn: false });
    expect(repos.getProject(p.id)!.skillDefaults).not.toContain(mine.id);
  });

  it("one the user deleted is not added back, nor put back in defaults", () => {
    const { skills, repos } = library("task-deleted");
    const p = plainProject(repos, "deleted");
    const source = bundleWithTaskSkills("task-bundle-6");
    skills.installBundled(source);
    const research = skills.listGlobal().skills.find((s) => s.name === "kith-research")!.id;
    skills.delete(research);
    skills.installBundled(source);
    expect(skills.listGlobal().skills.some((s) => s.name === "kith-research")).toBe(false);
    expect(repos.getProject(p.id)!.skillDefaults).toHaveLength(5);
    expect(repos.getProject(p.id)!.skillDefaults).toEqual(
      expect.arrayContaining(skills.taskBuiltInIds()),
    );
  });

  it("a failure while preselecting leaves no project half-updated", () => {
    const { skills, repos } = library("task-preselect-fails");
    plainProject(repos, "first");
    plainProject(repos, "second");
    const [first, second] = repos.listProjects();
    // Writing the second project fails: the first one's write for the same skill is undone.
    const update = repos.updateProject.bind(repos);
    vi.spyOn(repos, "updateProject").mockImplementation((id, patch) => {
      if (id === second!.id) throw new Error("disk full");
      return update(id, patch);
    });
    skills.installBundled(bundleWithTaskSkills("task-bundle-7"));
    vi.restoreAllMocks();
    expect(repos.getProject(first!.id)!.skillDefaults).toEqual([]);
    expect(repos.getProject(second!.id)!.skillDefaults).toEqual([]);
  });
});
