import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import { ProjectService } from "../apps/server/src/services/project-service.js";
import { ReviewService } from "../apps/server/src/services/review-service.js";
import { RuntimeRegistry } from "../apps/server/src/services/runtime-registry.js";
import { WorktreeManager } from "../apps/server/src/services/worktree-manager.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-review-"));
  dirs.push(dir);
  const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  const events = new EventStore(db);
  const git = new GitService();
  const runtimes = new RuntimeRegistry(config, repos, logger);
  const projects = new ProjectService(config, repos, events, git, runtimes, logger);
  const worktrees = new WorktreeManager(config, repos, events, git, logger);
  const protectedRefusals = new Set<string>();
  const review = new ReviewService(repos, events, git, worktrees, async (taskId) => {
    if (protectedRefusals.has(taskId)) throw new Error("Kith won't commit .mcp.json");
  });

  const repo = join(dir, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "file.txt"), "base\n");
  writeFileSync(join(repo, "README.md"), "base\n");
  await git.initializeRepository(repo, true);
  const imported = await projects.importProject({
    path: repo,
    initializeGit: false,
    createInitialCommit: false,
  });
  const branch = await git.currentBranch(repo);
  return {
    dir,
    db,
    repos,
    events,
    git,
    projects,
    worktrees,
    review,
    protectedRefusals,
    project: imported.project,
    branch: branch!,
  };
}

async function createTaskInReview(
  ctx: Awaited<ReturnType<typeof setup>>,
  title: string,
  patch: (worktreePath: string) => Promise<void>,
) {
  const task = ctx.repos.createTask({
    projectId: ctx.project.id,
    title,
    prompt: "P",
    acceptanceCriteria: null,
    baseRef: ctx.branch,
    selection: {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    },
    priority: 2,
  });
  for (const status of ["queued", "preparing", "running", "awaiting_review"] as const) {
    ctx.repos.transitionTask(task.id, [ctx.repos.getTask(task.id)!.status], status);
  }
  const worktree = await ctx.worktrees.createForTask(ctx.project, task);
  await patch(worktree.path);
  return { task: ctx.repos.getTask(task.id)!, worktree };
}

async function commit(ctx: Awaited<ReturnType<typeof setup>>, path: string, message: string) {
  await ctx.git.runOrThrow(path, ["add", "-A"]);
  await ctx.git.runOrThrow(path, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-m",
    message,
    "--no-gpg-sign",
  ]);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("review and merge", () => {
  it("merges commits and tracked changes; a new file nobody committed is listed as left, never merged", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Change file", async (path) => {
      writeFileSync(join(path, "file.txt"), "task change\n");
      await commit(ctx, path, "task commit");
      writeFileSync(join(path, "README.md"), "edited, not committed\n");
      writeFileSync(join(path, "new.txt"), "untracked\n");
    });
    const changes = await ctx.review.getChangeSet(task.id);
    expect(changes.commits.length).toBe(1);
    expect(
      changes.files.some((file) => file.path === "file.txt" && file.status === "modified"),
    ).toBe(true);
    expect(changes.files.some((file) => file.path === "new.txt")).toBe(false);
    expect(changes.left?.map((file) => file.path)).toEqual(["new.txt"]);
    expect(changes.hasChanges).toBe(true);
    expect((await ctx.review.getFilePatch(task.id, "new.txt")).patch).toContain("+untracked");

    const preflight = await ctx.review.preflight(task.id, ctx.branch);
    expect(preflight.destinationDirty).toBe(false);
    expect(preflight.conflictPredicted).toBe(false);
    expect(preflight.messages).toContain(
      "The task's uncommitted changes to tracked files will be committed when you merge.",
    );
    // Merge commits the tracked change first; the new file nobody committed stays behind.
    const merged = await ctx.review.merge(task.id, ctx.branch, "Update README.md");
    expect(merged.task.status).toBe("done");
    expect(merged.task.completion).toMatchObject({ kind: "merged", head: merged.mergedSha });
    expect(
      await ctx.git.runOrThrow(ctx.project.canonicalPath, ["log", "--format=%s", "-3"]),
    ).toContain("Update README.md");
    expect(readFileSync(join(ctx.project.canonicalPath, "file.txt"), "utf8")).toBe("task change\n");
    expect(readFileSync(join(ctx.project.canonicalPath, "README.md"), "utf8")).toBe(
      "edited, not committed\n",
    );
    expect(existsSync(join(ctx.project.canonicalPath, "new.txt"))).toBe(false);
    const cleanup = await ctx.review.cleanup(task.id, true);
    expect(cleanup.removed).toBe(true);
    expect(ctx.repos.getWorktreeByTask(task.id)?.state).toBe("removed");
    const branches = await ctx.git.runOrThrow(ctx.project.canonicalPath, [
      "branch",
      "--list",
      worktree.branch,
    ]);
    expect(branches.trim()).toBe("");
    ctx.db.close();
  });

  it("commits and merges nothing while the never-file check refuses", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Never file", async (path) => {
      writeFileSync(join(path, ".mcp.json"), "{}\n");
    });
    ctx.protectedRefusals.add(task.id);
    const head = await ctx.git.runOrThrow(ctx.project.canonicalPath, ["rev-parse", "HEAD"]);
    const branchHead = await ctx.git.runOrThrow(worktree.path, ["rev-parse", "HEAD"]);
    await expect(ctx.review.merge(task.id, ctx.branch)).rejects.toThrow(/won't commit/);
    await expect(ctx.review.commit(task.id, "x")).rejects.toThrow(/won't commit/);
    expect(await ctx.git.runOrThrow(ctx.project.canonicalPath, ["rev-parse", "HEAD"])).toBe(head);
    expect(await ctx.git.runOrThrow(worktree.path, ["rev-parse", "HEAD"])).toBe(branchHead);
    ctx.db.close();
  });

  it("refuses to merge into a dirty destination", async () => {
    const ctx = await setup();
    const { task } = await createTaskInReview(ctx, "Dirty destination", async (path) => {
      writeFileSync(join(path, "file.txt"), "task\n");
      await commit(ctx, path, "task commit");
    });
    writeFileSync(join(ctx.project.canonicalPath, "file.txt"), "dirty local change\n");
    const preflight = await ctx.review.preflight(task.id, ctx.branch);
    expect(preflight.destinationDirty).toBe(true);
    await expect(ctx.review.merge(task.id, ctx.branch)).rejects.toThrow(/dirty/);
    expect(readFileSync(join(ctx.project.canonicalPath, "file.txt"), "utf8")).toBe(
      "dirty local change\n",
    );
    ctx.db.close();
  });

  it("merges into a branch the project folder isn't on, leaving the folder alone", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Other branch", async (path) => {
      writeFileSync(join(path, "file.txt"), "task\n");
      await commit(ctx, path, "task commit");
    });
    const repo = ctx.project.canonicalPath;
    // The folder moves to another branch and has its own uncommitted edit.
    await ctx.git.runOrThrow(repo, ["checkout", "-q", "-b", "elsewhere"]);
    writeFileSync(join(repo, "mine.txt"), "my edit\n");
    const preflight = await ctx.review.preflight(task.id, ctx.branch);
    expect(preflight.destinationDirty).toBe(false);
    expect(preflight.projectBranch).toBe("elsewhere");
    expect(preflight.messages.join(" ")).toMatch(/temporary checkout/);
    const { mergedSha } = await ctx.review.merge(task.id, ctx.branch);
    expect((await ctx.git.runOrThrow(repo, ["rev-parse", ctx.branch])).trim()).toBe(mergedSha);
    const taskHead = (await ctx.git.runOrThrow(worktree.path, ["rev-parse", "HEAD"])).trim();
    expect(
      (await ctx.git.run(repo, ["merge-base", "--is-ancestor", taskHead, mergedSha])).code,
    ).toBe(0);
    // Folder untouched: same branch, own edit kept, task file not written there.
    expect(await ctx.git.currentBranch(repo)).toBe("elsewhere");
    expect(readFileSync(join(repo, "mine.txt"), "utf8")).toBe("my edit\n");
    expect(readFileSync(join(repo, "file.txt"), "utf8")).not.toBe("task\n");
    expect((await ctx.git.runOrThrow(repo, ["worktree", "list"])).trim().split("\n")).toHaveLength(
      2,
    );
    ctx.db.close();
  });

  it("refuses a branch checked out in another worktree", async () => {
    const ctx = await setup();
    const { task } = await createTaskInReview(ctx, "Busy branch", async (path) => {
      writeFileSync(join(path, "file.txt"), "task\n");
      await commit(ctx, path, "task commit");
    });
    const repo = ctx.project.canonicalPath;
    await ctx.git.runOrThrow(repo, ["checkout", "-q", "-b", "elsewhere"]);
    const other = join(ctx.dir, "other-checkout");
    await ctx.git.runOrThrow(repo, ["worktree", "add", "-q", other, ctx.branch]);
    const before = (await ctx.git.runOrThrow(repo, ["rev-parse", ctx.branch])).trim();
    await expect(ctx.review.merge(task.id, ctx.branch)).rejects.toThrow(/another worktree/);
    expect((await ctx.git.runOrThrow(repo, ["rev-parse", ctx.branch])).trim()).toBe(before);
    ctx.db.close();
  });

  it("supports per-file diffs, commit details and worktree file browsing after cleanup", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Inspection", async (path) => {
      writeFileSync(join(path, "file.txt"), "base\ninspected\n");
      await commit(ctx, path, "inspection commit");
    });
    const changeSet = await ctx.review.getChangeSet(task.id);
    expect(changeSet.commits).toHaveLength(1);
    const filePatch = await ctx.review.getFilePatch(task.id, "file.txt");
    expect(filePatch.patch).toContain("+inspected");
    const detail = await ctx.review.getCommitDetail(task.id, changeSet.commits[0]!.sha);
    expect(detail.subject).toBe("inspection commit");
    expect(detail.files.some((file) => file.path === "file.txt")).toBe(true);
    expect(detail.patch).toContain("+inspected");
    const listing = await ctx.review.listWorktreeFiles(task.id);
    expect(listing.entries.some((entry) => entry.name === "file.txt")).toBe(true);
    const content = await ctx.review.readWorktreeFile(task.id, "file.txt");
    expect(content.content).toContain("inspected");
    await expect(ctx.worktrees.remove(ctx.project, worktree, false)).rejects.toThrow(/not merged/);
    await ctx.worktrees.remove(ctx.project, worktree, false, { force: true });
    const afterCleanup = await ctx.review.getChangeSet(task.id);
    expect(afterCleanup.branch).toBe(worktree.branch);
    expect(afterCleanup.files.some((file) => file.path === "file.txt")).toBe(true);
    expect(afterCleanup.warnings.join(" ")).toMatch(/removed/);
    const detailAfterCleanup = await ctx.review.getCommitDetail(task.id, changeSet.commits[0]!.sha);
    expect(detailAfterCleanup.subject).toBe("inspection commit");
    await expect(ctx.review.listWorktreeFiles(task.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    ctx.db.close();
  });

  it("counts additions for a new file nobody committed (listed as left)", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Untracked stats", async (path) => {
      writeFileSync(join(path, "tracked.txt"), "tracked\n");
      await commit(ctx, path, "tracked commit");
    });
    writeFileSync(join(worktree.path, "new.txt"), "one line\n");
    const changeSet = await ctx.review.getChangeSet(task.id);
    expect(changeSet.files.some((file) => file.path === "new.txt")).toBe(false);
    const untracked = changeSet.left?.find((file) => file.path === "new.txt");
    expect(untracked?.status).toBe("untracked");
    expect(untracked?.additions).toBe(1);
    expect(untracked?.deletions).toBe(0);
    const patch = await ctx.review.getFilePatch(task.id, "new.txt");
    expect(patch.additions).toBe(1);
    expect(patch.deletions).toBe(0);
    ctx.db.close();
  });

  it("allows untracked files in the destination", async () => {
    const ctx = await setup();
    const { task } = await createTaskInReview(ctx, "Untracked destination", async (path) => {
      writeFileSync(join(path, "file.txt"), "task\n");
      await commit(ctx, path, "task commit");
    });
    writeFileSync(join(ctx.project.canonicalPath, "screenshot.png"), "image\n");
    const preflight = await ctx.review.preflight(task.id, ctx.branch);
    expect(preflight.destinationDirty).toBe(false);
    expect(preflight.messages.join(" ")).toMatch(/untracked file/);
    const merged = await ctx.review.merge(task.id, ctx.branch);
    expect(merged.task.status).toBe("done");
    expect(existsSync(join(ctx.project.canonicalPath, "screenshot.png"))).toBe(true);
    ctx.db.close();
  });

  it("preserves branches on merge conflict", async () => {
    const ctx = await setup();
    const first = await createTaskInReview(ctx, "First", async (path) => {
      writeFileSync(join(path, "file.txt"), "first\n");
      await commit(ctx, path, "first commit");
    });
    const second = await createTaskInReview(ctx, "Second", async (path) => {
      writeFileSync(join(path, "file.txt"), "second\n");
      await commit(ctx, path, "second commit");
    });
    await ctx.review.merge(first.task.id, ctx.branch);
    const preflight = await ctx.review.preflight(second.task.id, ctx.branch);
    expect(preflight.conflictPredicted).toBe(true);
    expect(preflight.conflicts).toEqual([
      { path: "file.txt", regions: [{ line: 1, incoming: "first", task: "second" }] },
    ]);
    // Merge stops before touching the project checkout and points to the update.
    await expect(ctx.review.merge(second.task.id, ctx.branch)).rejects.toThrow(
      /Merging would conflict in file.txt\. Use Resolve conflicts first/,
    );
    expect(ctx.repos.getTask(second.task.id)?.status).toBe("awaiting_review");
    expect(await ctx.git.runOrThrow(ctx.project.canonicalPath, ["status", "--porcelain"])).toBe("");
    const branches = await ctx.git.runOrThrow(ctx.project.canonicalPath, [
      "branch",
      "--list",
      second.worktree.branch,
    ]);
    expect(branches).toContain(second.worktree.branch);
    expect(readFileSync(join(ctx.project.canonicalPath, "file.txt"), "utf8")).toBe("first\n");
    ctx.db.close();
  });
  it("preserves archived history and saved patches after branch deletion and repeated cleanup", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "History", async (path) => {
      writeFileSync(join(path, "file.txt"), "historical content\n");
      await commit(ctx, path, "saved commit");
    });
    ctx.repos.setTaskArchivedAt(task.id, new Date().toISOString());
    await ctx.worktrees.remove(ctx.project, worktree, false, { force: true });
    await ctx.git.runOrThrow(ctx.project.canonicalPath, ["branch", "-D", worktree.branch]);
    await ctx.worktrees.remove(ctx.project, worktree, false);
    expect(ctx.repos.getTask(task.id)?.status).toBe("awaiting_review");
    expect(ctx.repos.getTask(task.id)?.archivedAt).toBeTruthy();
    const saved = await ctx.review.getChangeSet(task.id);
    expect(saved.patch).toContain("+historical content");
    expect(saved.commits[0]?.subject).toBe("saved commit");
    expect((await ctx.review.getFilePatch(task.id, "file.txt")).patch).toContain(
      "+historical content",
    );
    ctx.repos.setTaskArchivedAt(task.id, null);
    expect(existsSync(worktree.path)).toBe(false);
    ctx.db.close();
  });

  it("retention removes unmerged work's folder but keeps its branch, and protects the newest workspace", async () => {
    const ctx = await setup();
    const older = await createTaskInReview(ctx, "Old unmerged", async (path) => {
      writeFileSync(join(path, "file.txt"), "valuable\n");
      await commit(ctx, path, "valuable commit");
    });
    ctx.repos.transitionTask(older.task.id, ["awaiting_review"], "failed");
    const newer = await createTaskInReview(ctx, "New", async () => {});
    ctx.repos.transitionTask(newer.task.id, ["awaiting_review"], "done");
    const result = await ctx.worktrees.reclaim(ctx.project.id, 1);
    expect(result.removed).toEqual([older.worktree.id]);
    expect(existsSync(older.worktree.path)).toBe(false);
    // The commit stays on its branch.
    const log = await ctx.git.run(ctx.project.canonicalPath, [
      "log",
      "-1",
      "--format=%s",
      older.worktree.branch,
    ]);
    expect(log.stdout.trim()).toBe("valuable commit");
    expect(existsSync(newer.worktree.path)).toBe(true);
    ctx.db.close();
  });

  it("detects external deletion without fabricating a snapshot", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Missing", async () => {});
    await ctx.git.runOrThrow(ctx.project.canonicalPath, ["worktree", "remove", worktree.path]);
    expect(ctx.worktrees.availability(worktree)).toBe("missing");
    expect((await ctx.review.getChangeSet(task.id)).warnings).toContain(
      "Worktree removed. No saved changes snapshot is available.",
    );
    expect(ctx.repos.getTask(task.id)?.status).toBe("awaiting_review");
    ctx.db.close();
  });

  it("blocks archived running tasks even with destructive confirmation", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Active", async () => {});
    ctx.repos.transitionTask(task.id, ["awaiting_review"], "running");
    ctx.repos.setTaskArchivedAt(task.id, new Date().toISOString());
    await expect(
      ctx.worktrees.remove(ctx.project, worktree, false, { force: true }),
    ).rejects.toThrow(/active task/);
    expect(existsSync(worktree.path)).toBe(true);
    ctx.db.close();
  });
  it("retains persisted snapshots across database restart", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Restart", async () => {});
    ctx.repos.transitionTask(task.id, ["awaiting_review"], "done");
    const result = await ctx.worktrees.reclaim(ctx.project.id, 0);
    expect(result.removed).toEqual([worktree.id]);
    expect(ctx.repos.getChangeSnapshot(task.id)).toBeTruthy();
    const config = loadConfig({ dataDir: join(ctx.dir, "data"), port: 0 });
    ctx.db.close();
    const reopened = new Database(config.dbPath, logger);
    const repos = new Repositories(reopened);
    expect(repos.getTask(task.id)?.status).toBe("done");
    expect(repos.getChangeSnapshot(task.id)).toMatchObject({ branch: worktree.branch });
    reopened.close();
  });

  it("blocks dirty retention and preserves metadata when capture fails", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(ctx, "Dirty", async (path) => {
      writeFileSync(join(path, "unsaved.txt"), "valuable");
    });
    ctx.repos.transitionTask(task.id, ["awaiting_review"], "failed");
    const result = await ctx.worktrees.reclaim(ctx.project.id, 0);
    expect(result.removed).toEqual([]);
    expect(result.skipped[0]?.reason).toMatch(/uncommitted|untracked/);
    const capture = ctx.worktrees.captureHistory;
    ctx.worktrees.captureHistory = async () => {
      throw new Error("snapshot storage failed");
    };
    await expect(
      ctx.worktrees.remove(ctx.project, worktree, false, { force: true }),
    ).rejects.toThrow("snapshot storage failed");
    expect(ctx.repos.getWorktree(worktree.id)?.state).toBe("ready");
    expect(existsSync(worktree.path)).toBe(true);
    ctx.worktrees.captureHistory = capture;
    await ctx.worktrees.remove(ctx.project, worktree, false, { force: true });
    const snapshot = await ctx.review.getChangeSet(task.id);
    expect(snapshot.left?.some((file) => file.path === "unsaved.txt")).toBe(true);
    expect(snapshot.patch).not.toContain("valuable");
    expect((await ctx.worktrees.reclaim(ctx.project.id, 0)).removed).toEqual([]);
    ctx.db.close();
  });
  it("distinguishes a clean committed task from dirty files in the project checkout", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(
      ctx,
      "Task versus destination",
      async (path) => {
        writeFileSync(join(path, "file.txt"), "task output\n");
      },
    );
    await ctx.review.commit(task.id, "Save task output");
    writeFileSync(join(ctx.project.canonicalPath, "file.txt"), "unrelated local edits\n");
    writeFileSync(join(ctx.project.canonicalPath, "hello.txt"), "untracked local file\n");
    const result = await ctx.review.preflight(task.id, ctx.branch);
    expect(result.taskWorkspace).toMatchObject({ path: worktree.path, dirty: false, changes: [] });
    expect(result.destinationWorkspace).toMatchObject({
      path: ctx.project.canonicalPath,
      dirty: true,
    });
    expect(result.destinationWorkspace?.changes).toContainEqual({ path: "file.txt", status: " M" });
    expect(result.destinationWorkspace?.changes).toContainEqual({
      path: "hello.txt",
      status: "??",
    });
    await expect(ctx.review.merge(task.id, ctx.branch)).rejects.toThrow(
      /project checkout is dirty/,
    );
    expect(readFileSync(join(ctx.project.canonicalPath, "file.txt"), "utf8")).toBe(
      "unrelated local edits\n",
    );
    ctx.db.close();
  });
  it("separates uncommitted task state from the committed diff and detects later edits", async () => {
    const ctx = await setup();
    const { task, worktree } = await createTaskInReview(
      ctx,
      "Commit availability",
      async (path) => {
        writeFileSync(join(path, "file.txt"), "new task content\n");
      },
    );
    expect((await ctx.review.getChangeSet(task.id)).workingTreeDirty).toBe(true);
    await ctx.review.commit(task.id, "Save task changes");
    const committed = await ctx.review.getChangeSet(task.id);
    expect(committed.workingTreeDirty).toBe(false);
    expect(committed.hasChanges).toBe(true);
    expect(committed.patch).toContain("new task content");
    expect(committed.commits).toHaveLength(1);
    // A new file nobody committed is left, not a change; an edit to a tracked file is.
    writeFileSync(join(worktree.path, "new.txt"), "another edit\n");
    expect((await ctx.review.getChangeSet(task.id)).workingTreeDirty).toBe(false);
    writeFileSync(join(worktree.path, "file.txt"), "edited again\n");
    expect((await ctx.review.getChangeSet(task.id)).workingTreeDirty).toBe(true);
    ctx.db.close();
  });
});
