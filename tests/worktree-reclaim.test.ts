/**
 * Old task folders are removed automatically: each project keeps its newest N (its own number,
 * else the Kith-wide one), and nothing is lost on the way. Protected, uncommitted and
 * not-yet-delivered work stays; an unmerged task's branch is kept so its commits stay.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project, Task, Worktree } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";

const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-reclaim-"));
  dirs.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(join(repo, ".gitignore"), "output/\n.godot/\n");
  const app = await createApp(
    { dataDir: join(dir, "data"), projectsRoot: dir, port: 0, defaultMemoryReserveMb: 0 },
    { skipDiscovery: true, prepareSandbox: async () => undefined },
  );
  apps.push(app);
  await app.startup;
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const { project } = await app.projects.importProject({
    path: repo,
    initializeGit: false,
    createInitialCommit: false,
  });
  let count = 0;
  /** A task with its folder, finished as `status`; created a few ms apart so their order is clear. */
  const finished = async (status: Task["status"] = "done") => {
    count += 1;
    const task = app.repos.createTask({
      projectId: project.id,
      title: `Task ${count}`,
      prompt: "P",
      acceptanceCriteria: null,
      baseRef: null,
      selection: {
        runtime: "codex",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      priority: 2,
    });
    const worktree = await app.worktrees.createForTask(app.repos.getProject(project.id)!, task);
    if (status !== "draft") app.repos.transitionTask(task.id, ["draft"], status);
    await sleep(5);
    return { task, worktree };
  };
  const reclaim = (keep?: number) => app.worktrees.reclaim(project.id, keep);
  const branchExists = (worktree: Worktree) =>
    git(repo, "branch", "--list", worktree.branch).length > 0;
  return { app, repo, project: project as Project, finished, reclaim, branchExists };
}

describe("keeping the newest task folders", () => {
  it("removes the oldest finished folders beyond the number, keeping their branches", async () => {
    const { finished, reclaim, branchExists, repo } = await setup();
    const one = await finished();
    // Task 1 committed work that was never merged: its folder goes, its branch stays.
    writeFileSync(join(one.worktree.path, "work.txt"), "work\n");
    git(one.worktree.path, "add", "work.txt");
    git(one.worktree.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "work");
    const two = await finished();
    const three = await finished();
    const result = await reclaim(1);
    expect(result.removed.sort()).toEqual([one.worktree.id, two.worktree.id].sort());
    expect(existsSync(one.worktree.path)).toBe(false);
    expect(existsSync(two.worktree.path)).toBe(false);
    expect(existsSync(three.worktree.path)).toBe(true);
    expect(branchExists(one.worktree)).toBe(true);
    expect(git(repo, "log", "--format=%s", one.worktree.branch, "-1")).toBe("work");
    // Task 2 had nothing unmerged: its branch is deleted with its folder.
    expect(branchExists(two.worktree)).toBe(false);
  });

  it("never removes protected, uncommitted, or undelivered work", async () => {
    const { finished, reclaim } = await setup();
    const running = await finished("running");
    const dirty = await finished();
    writeFileSync(join(dirty.worktree.path, "notes.txt"), "not committed\n");
    const failed = await finished("failed");
    mkdirSync(join(failed.worktree.path, "output"));
    writeFileSync(join(failed.worktree.path, "output/model.bin"), "weights");
    const merged = await finished();
    mkdirSync(join(merged.worktree.path, "output"));
    writeFileSync(join(merged.worktree.path, "output/scratch.bin"), "never placed");
    const cachesOnly = await finished();
    mkdirSync(join(cachesOnly.worktree.path, ".godot"));
    writeFileSync(join(cachesOnly.worktree.path, ".godot/state.cfg"), "editor");
    await finished();
    const result = await reclaim(1);
    const reason = (id: string) => result.skipped.find((entry) => entry.id === id)?.reason;
    expect(reason(running.worktree.id)).toMatch(/protects/);
    expect(reason(dirty.worktree.id)).toMatch(/uncommitted changes/);
    expect(reason(failed.worktree.id)).toBe("1 result file(s) haven't reached your project.");
    // A merged (done) task's output that was never placed would be lost: only the user removes it.
    expect(reason(merged.worktree.id)).toBe("1 result file(s) haven't reached your project.");
    // Tool caches are recreated by their tools: they hold nothing.
    expect(result.removed).toEqual([cachesOnly.worktree.id]);
    for (const kept of [running, dirty, failed, merged])
      expect(existsSync(kept.worktree.path)).toBe(true);
  });

  it("a failed task's results that already reached the project don't hold its folder", async () => {
    const { finished, reclaim, repo } = await setup();
    const failed = await finished("failed");
    mkdirSync(join(failed.worktree.path, "output"));
    writeFileSync(join(failed.worktree.path, "output/model.bin"), "weights");
    mkdirSync(join(repo, "output"));
    writeFileSync(join(repo, "output/model.bin"), "weights");
    await finished();
    expect((await reclaim(1)).removed).toEqual([failed.worktree.id]);
  });

  it("a check that fails keeps the folder and never breaks the next task", async () => {
    const { app, finished, reclaim } = await setup();
    app.worktrees.holdsResults = async () => {
      throw new Error("disk unreadable");
    };
    const old = await finished();
    await finished();
    expect((await reclaim(1)).skipped).toEqual([
      { id: old.worktree.id, reason: "disk unreadable" },
    ]);
    expect(existsSync(old.worktree.path)).toBe(true);
  });
});

describe("how many each project keeps", () => {
  it("a project follows the Kith-wide number unless it sets its own", async () => {
    const { app, project } = await setup();
    expect(app.repos.getProject(project.id)!.worktreeRetention).toBeNull();
    expect(app.worktrees.keepFor(app.repos.getProject(project.id)!)).toBe(10);
    app.settings.update({ worktreeRetention: 4 });
    expect(app.worktrees.keepFor(app.repos.getProject(project.id)!)).toBe(4);
    await app.projects.updateProject(project.id, { worktreeRetention: 2 });
    expect(app.worktrees.keepFor(app.repos.getProject(project.id)!)).toBe(2);
    await app.projects.updateProject(project.id, { worktreeRetention: null });
    expect(app.worktrees.keepFor(app.repos.getProject(project.id)!)).toBe(4);
  });

  it("a folder made while a removal pass is still running gets a pass of its own", async () => {
    const { app, project, finished } = await setup();
    await app.projects.updateProject(project.id, { worktreeRetention: 2 });
    // Each pass stays busy a while after looking at the folders (a slow disk).
    const reclaim = app.worktrees.reclaim.bind(app.worktrees);
    app.worktrees.reclaim = async (...args: Parameters<typeof reclaim>) => {
      const result = await reclaim(...args);
      await sleep(400);
      return result;
    };
    const first = await finished();
    await finished(); // its pass finds two folders, nothing to remove, and is still busy...
    const third = await finished("draft"); // ...when this one arrives
    await app.worktrees.settle();
    expect(existsSync(first.worktree.path)).toBe(false);
    expect(existsSync(third.worktree.path)).toBe(true);
  });

  it("making a new task folder removes old ones by itself", async () => {
    const { app, project, finished } = await setup();
    await app.projects.updateProject(project.id, { worktreeRetention: 2 });
    const first = await finished();
    await finished();
    const third = await finished("draft");
    await app.worktrees.settle();
    expect(existsSync(first.worktree.path)).toBe(false);
    expect(existsSync(third.worktree.path)).toBe(true);
  });
});
