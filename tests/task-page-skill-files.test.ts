/**
 * A task agent that asks for the page instructions also gets the project's page skills as
 * folders: Kith copies each one (SKILL.md and its references) into its own folder for the task,
 * in Kith's data folder (never the agent's, so nothing the agent does can redirect the copy),
 * and the instructions name that folder. The task's sessions may read it, never write it. The
 * copies are brought up to date on each call (a copy that matches is left in place) and are a
 * cache of the task: removed when it ends or is removed, and at start for tasks that ended. A
 * failed copy never stops the instructions. `.kith/` in the agent's folder is kept out of Git
 * without following a link.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ignoredFiles } from "../apps/server/src/orchestration/produced-files.js";
import { type TaskPages, taskPageSkillsDir } from "../apps/server/src/pages/task-pages.js";
import { buildConfig } from "../apps/server/src/sandbox/sandbox-manager.js";
import {
  type SessionSandboxRequest,
  sessionSandboxOptions,
} from "../apps/server/src/sandbox/session-preparation.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import type { SkillsService } from "../apps/server/src/services/skills-service.js";
import { cleanup, dirs, finished, fixture, restart } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;
const taskPages = (ctx: Ctx): TaskPages => ctx.app.coordinator.taskPages!;
const skillsOf = (ctx: Ctx): SkillsService =>
  (taskPages(ctx) as unknown as { skills: SkillsService }).skills;
const taskOf = (ctx: Ctx) => ({ id: ctx.taskId, projectId: ctx.project.id });
const copiesOf = (ctx: Ctx) => taskPageSkillsDir(ctx.app.config.dataDir, ctx.taskId);

/** A Git checkout like a task's worktree. */
function worktree(): string {
  const dir = mkdtempSync(join(tmpdir(), "kith-page-skill-files-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q", dir]);
  writeFileSync(join(dir, "README.md"), "hi\n");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"],
    { encoding: "utf8" },
  );
  return dir;
}

function outside(): string {
  const dir = mkdtempSync(join(tmpdir(), "kith-page-skill-outside-"));
  dirs.push(dir);
  return dir;
}

const status = (dir: string) =>
  execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=all"], {
    encoding: "utf8",
  });

/** Out of Git, and not among the files offered for review. */
async function outOfGit(dir: string): Promise<void> {
  expect(status(dir)).not.toContain(".kith");
  const { files } = await ignoredFiles(new GitService(), dir);
  expect(files.filter((file) => file.path.includes(".kith"))).toEqual([]);
}

/**
 * A user's page skill with a reference file, set as the project's page default (the built-in
 * guide has no references). Answers the folder its copy goes to.
 */
function lookSkill(ctx: Ctx, also: string[] = []): string {
  const pkg = join(outside(), "team-look");
  mkdirSync(join(pkg, "references"), { recursive: true });
  writeFileSync(
    join(pkg, "SKILL.md"),
    "---\nname: team-look\ndescription: Our page look\n---\n\nSee [look](references/look.md).\n",
  );
  writeFileSync(join(pkg, "references", "look.md"), "# Look\nCalm.\n");
  const skills = skillsOf(ctx);
  const mine = skills.importPackage(null, pkg);
  skills.setProjectPageDefaults(ctx.project.id, [...also, mine.id]);
  return join(copiesOf(ctx), "team-look");
}

const UNAVAILABLE = "references are unavailable";
const located = (folder: string) =>
  `Its full folder (references included) is at ${folder} (read-only); links in it are relative to that folder.`;

describe("page skills copied for a task agent", () => {
  it("copies each page skill with its references into Kith's folder and names it", async () => {
    const ctx = await fixture();
    const dir = worktree();
    const folder = lookSkill(ctx, skillsOf(ctx).builtInIds());
    const text = await taskPages(ctx).instructions(taskOf(ctx), dir);
    // The guide has no references: pasted with no folder line.
    const guide = skillsOf(ctx)
      .pageSkillTexts(ctx.project.id)
      .find((skill) => skill.name === "kith-pages")!;
    expect(guide.hasReferences).toBe(false);
    expect(text).toContain(`## Skill: kith-pages\n${guide.description}\n\n${guide.body}`);
    expect(text).not.toContain(join(copiesOf(ctx), "kith-pages"));
    expect(folder.startsWith(ctx.app.config.dataDir)).toBe(true);
    expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toContain("team-look");
    expect(existsSync(join(folder, "references", "look.md"))).toBe(true);
    expect(lstatSync(folder).isDirectory()).toBe(true);
    expect(text).toContain("## Skill: team-look");
    expect(text).toContain(located(folder));
    expect(text).not.toContain(UNAVAILABLE);
    // Nothing is copied into the agent's folder; its .kith/ stays out of Git.
    expect(existsSync(join(dir, ".kith", "page-skills"))).toBe(false);
    await outOfGit(dir);
    // No staging folder left behind.
    expect(readdirSync(copiesOf(ctx)).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("a second call removes the folder of a skill no longer among the page skills", async () => {
    const ctx = await fixture();
    const dir = worktree();
    const pages = taskPages(ctx);
    const skills = skillsOf(ctx);
    const guide = skills.builtInIds();
    lookSkill(ctx, guide);
    await pages.instructions(taskOf(ctx), dir);
    const root = copiesOf(ctx);
    expect(existsSync(join(root, "team-look"))).toBe(true);
    skills.setProjectPageDefaults(ctx.project.id, guide);
    writeFileSync(join(root, "stray.txt"), "x");
    mkdirSync(join(root, ".staging-old-abc"));
    const text = await pages.instructions(taskOf(ctx), dir);
    expect(readdirSync(root)).toEqual(["kith-pages"]);
    expect(existsSync(join(root, "kith-pages", "SKILL.md"))).toBe(true);
    expect(text).not.toContain("## Skill: team-look");
  });

  it("copying page skills again keeps the .previews folder", async () => {
    const ctx = await fixture();
    const dir = worktree();
    const pages = taskPages(ctx);
    await pages.instructions(taskOf(ctx), dir);
    const previews = join(copiesOf(ctx), ".previews");
    mkdirSync(previews);
    writeFileSync(join(previews, "abc-r-0011-phone.jpg"), "x");
    await pages.instructions(taskOf(ctx), dir);
    expect(readFileSync(join(previews, "abc-r-0011-phone.jpg"), "utf8")).toBe("x");
  });

  it("a call while the copies match the skills leaves them in place (a reader never misses one)", async () => {
    const ctx = await fixture();
    const dir = worktree();
    const pages = taskPages(ctx);
    const folder = lookSkill(ctx);
    await pages.instructions(taskOf(ctx), dir);
    const reference = join(folder, "references", "look.md");
    const before = { folder: lstatSync(folder).ino, file: lstatSync(reference).ino };
    await pages.instructions(taskOf(ctx), dir);
    expect(lstatSync(folder).ino).toBe(before.folder);
    expect(lstatSync(reference).ino).toBe(before.file);
    // A copy that no longer matches its skill is rebuilt.
    const original = readFileSync(reference, "utf8");
    writeFileSync(reference, "changed\n");
    writeFileSync(join(folder, "extra.md"), "not the skill's\n");
    await pages.instructions(taskOf(ctx), dir);
    expect(readFileSync(reference, "utf8")).toBe(original);
    expect(existsSync(join(folder, "extra.md"))).toBe(false);
  });

  it("an in-place task: nothing in the project folder but .kith out of Git", async () => {
    const ctx = await fixture();
    const dir = ctx.app.repos.getProject(ctx.project.id)!.canonicalPath;
    const folder = lookSkill(ctx);
    const text = await taskPages(ctx).instructions(taskOf(ctx), dir, true);
    expect(existsSync(join(folder, "references", "look.md"))).toBe(true);
    expect(text).toContain(located(folder));
    expect(existsSync(join(dir, ".kith", "page-skills"))).toBe(false);
    await outOfGit(dir);
  });

  it("a failed copy still returns the instructions, saying the references are unavailable", async () => {
    const ctx = await fixture();
    const dir = worktree();
    // The task's folder of copies cannot be made: a file stands in its place.
    mkdirSync(join(ctx.app.config.dataDir, "task-page-skills"), { recursive: true });
    writeFileSync(copiesOf(ctx), "not a folder");
    lookSkill(ctx, skillsOf(ctx).builtInIds());
    const text = await taskPages(ctx).instructions(taskOf(ctx), dir);
    expect(text).toContain("## Skill: kith-pages");
    expect(text).toContain("## Skill: team-look");
    for (const skill of skillsOf(ctx).pageSkillTexts(ctx.project.id))
      expect(text).toContain(skill.body);
    expect(text).toContain(UNAVAILABLE);
    expect(text).not.toContain("Its full folder (references included) is at");
  });

  it("a user's own page skill is copied with its references", async () => {
    const ctx = await fixture();
    const dir = worktree();
    const pkg = join(outside(), "team-report-style");
    mkdirSync(join(pkg, "references"), { recursive: true });
    writeFileSync(
      join(pkg, "SKILL.md"),
      "---\nname: team-report-style\ndescription: Our report look\n---\n\nUse our colours. See [colours](references/colours.md).\n",
    );
    writeFileSync(join(pkg, "references", "colours.md"), "# Colours\nTeal.\n");
    const skills = skillsOf(ctx);
    const mine = skills.importPackage(ctx.project.id, pkg);
    skills.setProjectPageDefaults(ctx.project.id, [mine.id]);
    const text = await taskPages(ctx).instructions(taskOf(ctx), dir);
    const folder = join(copiesOf(ctx), "team-report-style");
    expect(readFileSync(join(folder, "references", "colours.md"), "utf8")).toBe(
      "# Colours\nTeal.\n",
    );
    expect(text).toContain("## Skill: team-report-style");
    expect(text).toContain(located(folder));
  });
});

describe("the task's sessions read the copies", () => {
  it("each session's sandbox opens the task's folder of copies, read-only", async () => {
    const ctx = await fixture();
    const calls: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      calls.push(request);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.pageSkillsView).toBe(copiesOf(ctx));
    // Made before the sandbox starts, so the sandbox can open it.
    expect(lstatSync(copiesOf(ctx)).isDirectory()).toBe(true);
  });
});

describe("the copies are a cache that ends with the task", () => {
  const branchOf = (ctx: Ctx) =>
    execFileSync("git", ["-C", ctx.project.canonicalPath, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim();
  /** The task's session ran and asked for the page instructions: its copies exist. */
  async function ranWithCopies(ctx: Ctx, inPlace = false) {
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const dir = inPlace
      ? ctx.project.canonicalPath
      : ctx.app.repos.getWorktreeByTask(ctx.taskId)!.path;
    await taskPages(ctx).instructions(taskOf(ctx), dir, inPlace);
    expect(existsSync(join(copiesOf(ctx), "kith-pages", "SKILL.md"))).toBe(true);
  }

  it("a task in its own worktree: removed when it is merged (done)", async () => {
    const ctx = await fixture();
    await ranWithCopies(ctx);
    const merge = await ctx.call(`/api/tasks/${ctx.taskId}/merge`, {
      destinationBranch: branchOf(ctx),
    });
    expect(merge.status, JSON.stringify(merge.body)).toBe(200);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("done");
    expect(existsSync(copiesOf(ctx))).toBe(false);
  });

  it("an in-place task: removed when its changes are kept (done)", async () => {
    const ctx = await fixture({}, { workspace: "project" });
    await ranWithCopies(ctx, true);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("done");
    expect(existsSync(copiesOf(ctx))).toBe(false);
  });

  it("removed when the task is discarded", async () => {
    const ctx = await fixture();
    await ranWithCopies(ctx);
    const discarded = await ctx.call(`/api/lead/tasks/${ctx.taskId}/discard`, {});
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("cancelled");
    expect(existsSync(copiesOf(ctx))).toBe(false);
  });

  it("kept while the task waits for review", async () => {
    const ctx = await fixture();
    await ranWithCopies(ctx);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("awaiting_review");
    expect(existsSync(copiesOf(ctx))).toBe(true);
  });

  it("removed when the task is removed", async () => {
    const ctx = await fixture();
    await taskPages(ctx).instructions(taskOf(ctx), worktree());
    expect(existsSync(copiesOf(ctx))).toBe(true);
    ctx.app.tasks.removeTask(ctx.taskId);
    expect(existsSync(copiesOf(ctx))).toBe(false);
  });

  it("removed when the project is removed", async () => {
    const ctx = await fixture();
    await taskPages(ctx).instructions(taskOf(ctx), worktree());
    expect(existsSync(copiesOf(ctx))).toBe(true);
    const removed = await fetch(`${ctx.origin}/api/projects/${ctx.project.id}`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(204);
    expect(existsSync(copiesOf(ctx))).toBe(false);
  });

  it("at start: removed for tasks that ended or no longer exist, kept for the others", async () => {
    const ctx = await fixture();
    await ranWithCopies(ctx);
    const discarded = await ctx.call(`/api/lead/tasks/${ctx.taskId}/discard`, {});
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    // Left behind (Kith stopped before it removed them, or a late session made them again).
    mkdirSync(join(copiesOf(ctx), "kith-pages"), { recursive: true });
    const gone = taskPageSkillsDir(ctx.app.config.dataDir, "tsk_gone");
    mkdirSync(join(gone, "kith-pages"), { recursive: true });
    // A task that has not ended keeps its copies.
    const other = await ctx.call("/api/lead/tasks", {
      task: { projectId: ctx.project.id, title: "Other", prompt: "Other", acceptanceCriteria: "" },
      policy: { leadAgentId: ctx.leadId },
    });
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    const otherId = (other.body as { id: string }).id;
    const live = taskPageSkillsDir(ctx.app.config.dataDir, otherId);
    mkdirSync(join(live, "kith-pages"), { recursive: true });
    await restart(ctx);
    expect(existsSync(copiesOf(ctx))).toBe(false);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(join(live, "kith-pages"))).toBe(true);
  });
});

describe("the sandbox opens the copies read-only", () => {
  it("readable and never writable; another task's copies stay hidden", async () => {
    const ctx = await fixture();
    const calls: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      calls.push(request);
      return undefined;
    };
    const theirs = taskPageSkillsDir(ctx.app.config.dataDir, "tsk_another");
    mkdirSync(join(theirs, "kith-pages"), { recursive: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const mine = copiesOf(ctx);
    const home = outside();
    type Entry = string | { path: string };
    const inside = (entry: Entry, path: string) => {
      const at = typeof entry === "string" ? entry : entry.path;
      return path === at || path.startsWith(at + sep);
    };
    for (const request of calls) {
      // The real request, with a provider folder of the test's own (buildConfig makes it).
      const options = sessionSandboxOptions({ ...request, profile: { nativeConfigRoot: home } });
      const { filesystem: fs } = buildConfig(
        { ...options, argv: [], cwd: request.worktree, env: {} },
        join(outside(), "tmp"),
      );
      const filesystem = { ...fs, allowRead: fs.allowRead ?? [] };
      expect(filesystem.allowRead).toContain(mine);
      expect(filesystem.denyWrite).toContain(mine);
      expect(filesystem.allowWrite.filter((entry) => inside(entry, mine))).toEqual([]);
      // Kith's data folder is hidden, and nothing opens another task's copies again.
      expect(filesystem.denyRead).toContain(ctx.app.config.dataDir);
      expect(filesystem.allowRead.filter((entry) => inside(entry, theirs))).toEqual([]);
      expect(filesystem.allowWrite.filter((entry) => inside(entry, theirs))).toEqual([]);
    }
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe(".kith/ is kept out of Git without following a link", () => {
  it("refuses a .kith that is a link: nothing is written where it points", async () => {
    const ctx = await fixture();
    const dir = worktree();
    const elsewhere = outside();
    symlinkSync(elsewhere, join(dir, ".kith"));
    await expect(taskPages(ctx).keepOutOfGit(dir)).rejects.toThrow("not a real folder");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses a .kith/.gitignore that is a link: its target is untouched", async () => {
    const ctx = await fixture();
    const dir = worktree();
    const target = join(outside(), "bashrc");
    writeFileSync(target, "keep me\n");
    mkdirSync(join(dir, ".kith"));
    symlinkSync(target, join(dir, ".kith", ".gitignore"));
    await expect(taskPages(ctx).keepOutOfGit(dir)).rejects.toThrow("not a real folder");
    expect(readFileSync(target, "utf8")).toBe("keep me\n");
  });

  it("refuses a .kith/.gitignore link to a missing file: nothing is created", async () => {
    const ctx = await fixture();
    const dir = worktree();
    const target = join(outside(), "new-file");
    mkdirSync(join(dir, ".kith"));
    symlinkSync(target, join(dir, ".kith", ".gitignore"));
    await expect(taskPages(ctx).keepOutOfGit(dir)).rejects.toThrow("not a real folder");
    expect(existsSync(target)).toBe(false);
  });

  it("a .kith that became a link does not stop the task's next session", async () => {
    const ctx = await fixture({
      // The step's turn swaps .kith for a link (as a merge bringing one in would); the lead's
      // review session starts after it.
      onImplementationTurn: async () => {
        const folder = ctx.app.repos.getWorktreeByTask(ctx.taskId)!.path;
        if (lstatSync(join(folder, ".kith"), { throwIfNoEntry: false })?.isSymbolicLink()) return;
        rmSync(join(folder, ".kith"), { recursive: true, force: true });
        symlinkSync(elsewhere, join(folder, ".kith"));
      },
    });
    const elsewhere = outside();
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(
      ctx.app.coordinator.core.get(ctx.taskId)!.phase,
      JSON.stringify(ctx.app.repos.getTask(ctx.taskId)!.lastResultSummary),
    ).toBe("awaiting_review");
    // Nothing was written through the link.
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("writes the .gitignore in a real .kith, and rewrites one that differs", async () => {
    const ctx = await fixture();
    const dir = worktree();
    await taskPages(ctx).keepOutOfGit(dir);
    expect(readFileSync(join(dir, ".kith", ".gitignore"), "utf8")).toBe("*\n");
    writeFileSync(join(dir, ".kith", ".gitignore"), "something longer than before\n");
    await taskPages(ctx).keepOutOfGit(dir);
    expect(readFileSync(join(dir, ".kith", ".gitignore"), "utf8")).toBe("*\n");
    rmSync(join(dir, ".kith"), { recursive: true, force: true });
  });
});
