/**
 * How Kith puts a task's skills into an agent's folder: kept out of Git, marked as Kith's copies,
 * and in the user's own checkout without touching its Git config and gone when the session ends.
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
import { withoutSkillsSection } from "./fixtures/workflow-app.js";

const dir = mkdtempSync(join(tmpdir(), "kith-role-skills-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const logger = createLogger({ toStdout: false, level: "error" });

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });
const names = (folder: string) =>
  existsSync(join(folder, ".agents", "skills"))
    ? readdirSync(join(folder, ".agents", "skills")).sort()
    : [];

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
  return { skills, repo, newTask, checkout };
}

describe("skills in an agent's folder", () => {
  it("in the user's checkout, skills are kept out of Git without touching its config or exclude file", async () => {
    const { skills, repo, newTask } = setup(["do-it"]);
    const task = newTask();
    const configBefore = readFileSync(join(repo, ".git", "config"), "utf8");
    const excludeBefore = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    await skills.provisionTask(task.id, repo, "worker", { inPlace: true, owner: "session-1" });
    expect(names(repo)).toEqual(["do-it"]);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(configBefore);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toBe(excludeBefore);
    expect(git(repo, "status", "--porcelain", "--untracked-files=all").trim()).toBe("");
    // `git add -A` takes nothing of it.
    git(repo, "add", "-A");
    expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("");
  });

  it("a later task replaces Kith's earlier copies; a folder of the user's own still stops it", async () => {
    const { skills, repo, newTask } = setup(["do-it", "plan-it"]);
    // An earlier task's copies, left behind (a session that never got to clean up).
    await skills.provisionTask(newTask().id, repo, "worker", { inPlace: true, owner: "earlier" });
    const later = newTask();
    await expect(
      skills.provisionTask(later.id, repo, "worker", { inPlace: true, owner: "later" }),
    ).resolves.toMatchObject({
      provisioned: expect.arrayContaining([join(".agents", "skills", "do-it")]),
    });
    expect(names(repo)).toEqual(["do-it", "plan-it"]);
    // The user's own folder of that name: not Kith's, so it is never replaced.
    rmSync(join(repo, ".agents", "skills", "plan-it"), { recursive: true, force: true });
    mkdirSync(join(repo, ".agents", "skills", "plan-it"));
    await expect(
      skills.provisionTask(newTask().id, repo, "worker", { inPlace: true, owner: "third" }),
    ).rejects.toThrow(/already contains a skill/);
  });

  it("a session's copies leave the user's checkout when it ends, and only its own", async () => {
    const { skills, repo, newTask } = setup(["do-it", "plan-it"]);
    const task = newTask();
    await skills.provisionTask(task.id, repo, "worker", { inPlace: true, owner: "s1" });
    // A copy a later session made is that session's.
    expect(await skills.removeSkillCopies(repo, "someone-else")).toEqual([]);
    expect(names(repo)).toEqual(["do-it", "plan-it"]);
    expect(await skills.removeSkillCopies(repo, "s1")).toEqual([
      join(".agents", "skills", "do-it"),
      join(".agents", "skills", "plan-it"),
    ]);
    // The folders Kith made for them go too: the checkout is as it was.
    expect(existsSync(join(repo, ".agents"))).toBe(false);
    expect(git(repo, "status", "--porcelain", "--ignored").trim()).toBe("");
  });

  it("the user's own skills beside Kith's copies stay, with their folder", async () => {
    const { skills, repo, newTask } = setup(["do-it"]);
    mkdirSync(join(repo, ".agents", "skills", "users-own"), { recursive: true });
    await skills.provisionTask(newTask().id, repo, "worker", { inPlace: true, owner: "s1" });
    expect(names(repo)).toEqual(["do-it", "users-own"]);
    await skills.removeSkillCopies(repo, "s1");
    expect(names(repo)).toEqual(["users-own"]);
  });

  it("the same task's next session never takes a folder the user made in between", async () => {
    const { skills, repo, newTask } = setup(["do-it"]);
    const task = newTask();
    await skills.provisionTask(task.id, repo, "worker", { inPlace: true, owner: "s1" });
    await skills.removeSkillCopies(repo, "s1");
    // Between sessions the user makes their own skill of that name.
    mkdirSync(join(repo, ".agents", "skills", "do-it"), { recursive: true });
    writeFileSync(join(repo, ".agents", "skills", "do-it", "SKILL.md"), "the user's own\n");
    await expect(
      skills.provisionTask(task.id, repo, "worker", { inPlace: true, owner: "s2" }),
    ).rejects.toThrow(/already contains a skill/);
    expect(readFileSync(join(repo, ".agents", "skills", "do-it", "SKILL.md"), "utf8")).toBe(
      "the user's own\n",
    );
  });

  it("the session's end leaves the user's checkout as it was; a folder the user makes later is seen by Git", async () => {
    const { skills, repo, newTask } = setup(["do-it", "plan-it"]);
    const exclude = join(repo, ".git", "info", "exclude");
    const before = readFileSync(exclude, "utf8");
    await skills.provisionTask(newTask().id, repo, "worker", { inPlace: true, owner: "s1" });
    await skills.removeSkillCopies(repo, "s1");
    expect(readFileSync(exclude, "utf8")).toBe(before);
    expect(git(repo, "status", "--porcelain", "--ignored").trim()).toBe("");
    mkdirSync(join(repo, ".agents", "skills", "do-it"), { recursive: true });
    writeFileSync(join(repo, ".agents", "skills", "do-it", "SKILL.md"), "mine\n");
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).toContain(
      ".agents/skills/do-it/SKILL.md",
    );
  });

  it("in a worktree Kith made, the repository's Git config is left as it was and the user's global ignore file still applies", async () => {
    const { skills, repo, newTask } = setup(["do-it"]);
    const configBefore = readFileSync(join(repo, ".git", "config"), "utf8");
    const worktree = join(dir, `wt-${Date.now()}`);
    git(repo, "worktree", "add", "-q", "--detach", worktree);
    // The user's global ignore file keeps `.env` out of Git.
    const home = mkdtempSync(join(dir, "home-"));
    writeFileSync(join(home, "ignore"), ".env\n");
    writeFileSync(join(home, "gitconfig"), `[core]\n\texcludesFile = ${join(home, "ignore")}\n`);
    const userGit = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: worktree,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: join(home, "gitconfig") },
      });
    await skills.provisionTask(newTask().id, worktree, "worker");
    expect(names(worktree)).toEqual(["do-it"]);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(configBefore);
    const worktreeGitDir = git(worktree, "rev-parse", "--git-dir").trim();
    expect(existsSync(join(worktree, worktreeGitDir, "config.worktree"))).toBe(false);
    writeFileSync(join(worktree, ".env"), "SECRET=1\n");
    expect(userGit("check-ignore", ".env").trim()).toBe(".env");
    expect(userGit("status", "--porcelain", "--untracked-files=all").trim()).toBe("");
  });

  it("a skill imported from a folder Kith put it in leaves Kith's mark behind", async () => {
    const { skills, repo, newTask } = setup(["do-it"]);
    await skills.provisionTask(newTask().id, repo, "worker", { inPlace: true, owner: "s1" });
    const copy = join(repo, ".agents", "skills", "do-it");
    expect(existsSync(join(copy, KITH_SKILL_MARKER))).toBe(true);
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

  it("a lead session and a worker session each get only their own skills", async () => {
    const { skills, newTask, checkout } = four();
    const task = newTask();
    const leadDir = checkout("lead");
    const workerDir = checkout("worker");
    const lead = await skills.provisionTask(task.id, leadDir, "lead");
    const worker = await skills.provisionTask(task.id, workerDir, "worker");
    expect(names(leadDir)).toEqual(["any-it", "plan-it"]);
    expect(names(workerDir)).toEqual(["any-it", "do-it"]);
    // The prompt's list matches the folder.
    expect(lead.manifest).toContain("- plan-it (.agents/skills/plan-it/SKILL.md)");
    expect(lead.manifest).not.toMatch(/do-it|ask-it/);
    expect(worker.manifest).toContain("- do-it (");
    expect(worker.manifest).not.toMatch(/plan-it|ask-it/);
  });

  it("a skill without roles reaches the lead and every worker", async () => {
    const { skills, newTask, checkout } = four();
    const task = newTask();
    const leadDir = checkout("lead");
    const workerDir = checkout("worker");
    // A SKILL.md with no kith-roles (as every skill made before roles existed).
    const any = skills.listGlobal().skills.find((skill) => skill.name === "any-it")!;
    expect(readFileSync(join(any.directory, "SKILL.md"), "utf8")).not.toContain("kith-roles");
    await skills.provisionTask(task.id, leadDir, "lead");
    await skills.provisionTask(task.id, workerDir, "worker");
    expect(names(leadDir)).toContain("any-it");
    expect(names(workerDir)).toContain("any-it");
  });

  it("a folder used by the lead and then for a step holds only the current role's skills", async () => {
    const { skills, newTask, checkout } = four();
    const task = newTask();
    const leadDir = checkout("lead");
    await skills.provisionTask(task.id, leadDir, "lead");
    mkdirSync(join(leadDir, ".agents/skills/users-own")); // not Kith's
    const { removed } = await skills.provisionTask(task.id, leadDir, "worker");
    expect(removed).toEqual([join(".agents", "skills", "plan-it")]);
    expect(names(leadDir)).toEqual(["any-it", "do-it", "users-own"]);
    await skills.provisionTask(task.id, leadDir, "lead");
    expect(names(leadDir)).toEqual(["any-it", "plan-it", "users-own"]);
  });

  it("in the user's checkout, another role's copy leaves, and the session's end leaves the checkout as it was", async () => {
    const { skills, repo, newTask } = four();
    const task = newTask();
    const exclude = join(repo, ".git", "info", "exclude");
    const before = readFileSync(exclude, "utf8");
    await skills.provisionTask(task.id, repo, "lead", { inPlace: true, owner: "lead-1" });
    const { removed } = await skills.provisionTask(task.id, repo, "worker", {
      inPlace: true,
      owner: "step-1",
    });
    expect(removed).toEqual([join(".agents", "skills", "plan-it")]);
    expect(git(repo, "status", "--porcelain").trim()).toBe("");
    await skills.removeSkillCopies(repo, "lead-1");
    await skills.removeSkillCopies(repo, "step-1");
    expect(existsSync(join(repo, ".agents"))).toBe(false);
    expect(readFileSync(exclude, "utf8")).toBe(before);
    expect(git(repo, "status", "--porcelain", "--ignored").trim()).toBe("");
  });

  it("in the user's checkout, skills are kept out of Git without touching its config", async () => {
    const { skills, repo, newTask } = four();
    const task = newTask();
    const configBefore = readFileSync(join(repo, ".git", "config"), "utf8");
    await skills.provisionTask(task.id, repo, "worker", { inPlace: true });
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(configBefore);
    expect(git(repo, "status", "--porcelain").trim()).toBe("");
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
    expect(text).not.toContain(".agents/skills");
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

  it("a role with no skills, after another role's copies leave the user's checkout, leaves no empty folders", async () => {
    const { skills, repo, newTask } = setup(["plan-it"], roles);
    const task = newTask();
    await skills.provisionTask(task.id, repo, "lead", { inPlace: true, owner: "lead-1" });
    const { removed, manifest } = await skills.provisionTask(task.id, repo, "worker", {
      inPlace: true,
      owner: "step-1",
    });
    expect(removed).toEqual([join(".agents", "skills", "plan-it")]);
    expect(manifest).toBe("");
    expect(existsSync(join(repo, ".agents"))).toBe(false);
    expect(git(repo, "status", "--porcelain", "--ignored").trim()).toBe("");
  });

  it("a session ending while the next one puts its copies in place leaves the next one's copies out of Git", async () => {
    const { skills, repo, newTask } = setup(["do-it"]);
    const task = newTask();
    await skills.provisionTask(task.id, repo, "worker", { inPlace: true, owner: "s1" });
    const ending = skills.removeSkillCopies(repo, "s1");
    const next = skills.provisionTask(task.id, repo, "worker", { inPlace: true, owner: "s2" });
    await Promise.all([ending, next]);
    expect(names(repo)).toEqual(["do-it"]);
    expect(git(repo, "status", "--porcelain").trim()).toBe("");
    await skills.removeSkillCopies(repo, "s2");
    expect(git(repo, "status", "--porcelain", "--ignored").trim()).toBe("");
  });

  it("the prompt says a role's own skills are read before starting, and others when they match", async () => {
    const { skills, newTask, checkout } = four();
    const task = newTask();
    const lead = SkillsService.promptSection(
      await skills.provisionTask(task.id, checkout("lead"), "lead"),
      "planning",
    );
    expect(lead).toContain(
      "Read before you plan (for every task you lead):\n- plan-it (.agents/skills/plan-it/SKILL.md): plan-it skill\n",
    );
    expect(lead).toContain(
      "Read when the request matches its description:\n- any-it (.agents/skills/any-it/SKILL.md): any-it skill\n",
    );
    expect(lead).toContain(
      'The skills under "Read before you plan" are for every task you lead: read each SKILL.md before you plan, whatever the request.',
    );
    expect(lead).toContain(
      "If the request matches a skill's description, read its SKILL.md before you plan.",
    );
    const worker = SkillsService.promptSection(
      await skills.provisionTask(task.id, checkout("worker"), "worker"),
      "doing",
    );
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
      await plain.skills.provisionTask(plain.newTask().id, plain.checkout("w"), "worker"),
      "doing",
    );
    expect(only).not.toContain("Read before you");
    expect(only).toContain(
      "If your step matches a skill's description, read its SKILL.md before you start.",
    );
  });
});
