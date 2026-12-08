import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitTracked } from "../apps/server/src/orchestration/merge-conflicts.js";
import type { WorkflowState } from "../apps/server/src/orchestration/workflow-store.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

const dirs: string[] = [];
afterEach(async () => {
  await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = new GitService();
const gitOut = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repository whose branch `a` is in the middle of `merge --no-commit b`. */
function merging(conflict: boolean) {
  const repo = mkdtempSync(join(tmpdir(), "kith-kept-"));
  dirs.push(repo);
  const run = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  run("init", "-q", "-b", "a");
  run("config", "user.name", "t");
  run("config", "user.email", "t@t");
  writeFileSync(join(repo, "file.txt"), "base\n");
  run("add", "-A");
  run("commit", "-qm", "base");
  run("checkout", "-qb", "b");
  writeFileSync(join(repo, conflict ? "file.txt" : "other.txt"), "from b\n");
  run("add", "-A");
  run("commit", "-qm", "b");
  run("checkout", "-q", "a");
  writeFileSync(join(repo, "file.txt"), "from a\n");
  run("commit", "-qam", "a");
  try {
    run("merge", "--no-ff", "--no-commit", "b");
  } catch {
    // Conflicts leave the merge in progress.
  }
  return { repo, headBefore: gitOut(repo, "rev-parse", "HEAD") };
}

describe("kept results", () => {
  it("commitTracked refuses while conflict marks remain", async () => {
    const { repo, headBefore } = merging(true);
    expect(await commitTracked(git, repo, "workspace", "Merge for step s")).toBe(false);
    expect(gitOut(repo, "rev-parse", "-q", "--verify", "MERGE_HEAD")).not.toBe("");
    expect(gitOut(repo, "rev-parse", "HEAD")).toBe(headBefore);
  });

  it("commitTracked finishes a clean merge with tracked changes only; a new file stays out", async () => {
    const { repo, headBefore } = merging(false);
    writeFileSync(join(repo, "file.txt"), "edited while merging\n");
    writeFileSync(join(repo, "extra.txt"), "nobody committed this\n");
    expect(await commitTracked(git, repo, "workspace", "Merge for step s")).toBe(true);
    expect(gitOut(repo, "status", "--porcelain=v1")).toBe("?? extra.txt");
    expect(gitOut(repo, "log", "-1", "--format=%s")).toBe("Merge for step s");
    expect(gitOut(repo, "show", "HEAD:file.txt")).toBe("edited while merging");
    expect(gitOut(repo, "rev-parse", "HEAD^1")).toBe(headBefore);
    expect(gitOut(repo, "rev-parse", "HEAD^2")).toBe(gitOut(repo, "rev-parse", "b"));
    // Nothing tracked changed and no merge: nothing to commit.
    expect(await commitTracked(git, repo, "workspace", "again")).toBe(false);
  });

  it("a partial attempt keeps what it committed on its own branch with the real count", async () => {
    const seen: { state?: WorkflowState; notesInTask?: boolean } = {};
    let repairPrompt = "";
    let turns = 0;
    const ctx = await fixture({
      delegate: true,
      workerOutcome: (_text, turn) => (turn === 1 ? "partial" : undefined),
      onWorkerTurn: async (_text, cwd) => {
        if (++turns === 1) writeFileSync(join(cwd, "notes.txt"), "notes\n");
      },
      onRepair: (state, text) => {
        if (!seen.state) {
          seen.state = state;
          seen.notesInTask = existsSync(join(state.workspace!.path, "notes.txt"));
          repairPrompt = text;
        }
        return { action: "repair", reason: "Apply the notes." };
      },
    });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(seen.state, "the lead was asked for a repair").toBeDefined();
    const first = seen.state!.workers[0]!;
    expect(first.report).toMatchObject({ outcome: "partial", status: "failed", dirty: false });
    expect(first.snapshot!.paths).toContain("notes.txt");
    expect(first.report!.changedFiles).toBe(first.snapshot!.paths.length);
    expect(first.report!.headSha).toBe(gitOut(first.worktreePath!, "rev-parse", "HEAD"));
    expect(first.sourceSha).toBe(first.report!.headSha);
    // The agent's own commit, not one Kith made for it.
    expect(gitOut(first.worktreePath!, "log", "-1", "--format=%s")).toBe("Fake agent's work");
    expect(first.left ?? null).toBeNull();
    // Never reaches the task's code without acceptance.
    expect(seen.notesInTask).toBe(false);
    expect(state.workers.length).toBe(2);
    expect(state.reviewReady).toBe(true);
    expect(repairPrompt).not.toContain('"changedFiles":0');
  });

  it("an attempt whose agent fails keeps what it did not commit beside its branch", async () => {
    let turns = 0;
    const ctx = await fixture(
      {
        delegate: true,
        onWorkerTurn: async (_text, cwd) => {
          if (++turns > 1) return;
          writeFileSync(join(cwd, "notes.txt"), "notes\n");
          throw new Error("The agent crashed.");
        },
      },
      { maxRepairs: 0 },
    );
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const first = state.workers[0]!;
    expect(first.dispatchState).toBe("failed");
    expect(first.report!.headSha).not.toBeNull();
    expect(first.report!.dirty).toBe(false);
    expect(first.sourceSha).toBe(first.report!.headSha);
    // Not committed, so not on its branch: kept on a ref of its own, never merged.
    expect(first.left?.paths).toEqual(["notes.txt"]);
    expect(gitOut(first.worktreePath!, "show", `${first.left!.sha}:notes.txt`)).toBe("notes");
    expect(gitOut(first.worktreePath!, "ls-tree", "--name-only", "HEAD")).not.toContain(
      "notes.txt",
    );
    expect(existsSync(join(state.workspace!.path, "notes.txt"))).toBe(false);
  });

  /** At Full access Git hooks run: a pre-commit hook that refuses every commit. */
  const refusingHook = (cwd: string) => {
    const hooks = join(
      gitOut(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      "hooks",
    );
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho 'hook says no' >&2\nexit 1\n", {
      mode: 0o755,
    });
  };

  /** The agent edits a tracked file and leaves it uncommitted: Kith commits it, and the hook refuses. */
  const editTrackedWithHook = (cwd: string) => {
    refusingHook(cwd);
    writeFileSync(join(cwd, "README.md"), "edited, not committed\n");
  };

  it("a partial attempt whose work cannot be committed says why", async () => {
    const seen: { state?: WorkflowState } = {};
    const ctx = await fixture(
      {
        delegate: true,
        workerOutcome: () => "partial",
        leaveUncommitted: true,
        onWorkerTurn: async (_text, cwd) => editTrackedWithHook(cwd),
        onRepair: (state) => {
          seen.state ??= state;
          return { action: "request_human", reason: "Stop here." };
        },
      },
      { permissionLevel: "full" },
    );
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(seen.state, "the lead was asked for a repair").toBeDefined();
    const first = seen.state!.workers[0]!;
    expect(first.report).toMatchObject({ headSha: null, dirty: true, changedFiles: null });
    expect(first.report!.failure).toContain("Kith could not keep this attempt's work");
    expect(first.report!.failure).toContain("hook says no");
  });

  it("a done attempt whose work cannot be committed fails with the hook's message", async () => {
    const ctx = await fixture(
      {
        delegate: true,
        ownFilesOnly: true,
        leaveUncommitted: true,
        onWorkerTurn: async (_text, cwd) => editTrackedWithHook(cwd),
      },
      { permissionLevel: "full", maxRepairs: 0 },
    );
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const first = state.workers[0]!;
    expect(first.dispatchState).toBe("failed");
    expect(first.report).toMatchObject({ headSha: null, dirty: true, changedFiles: null });
    expect(first.report!.failure).toContain("Kith could not keep the worker's result");
    expect(first.report!.failure).toContain("hook says no");
  });
});
