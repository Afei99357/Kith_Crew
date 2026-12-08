/**
 * A task's change is what its steps committed (design: 2026-12-06-what-a-task-delivers-design.md,
 * Kith_Harness-6ws). The agent commits its own work in its session's Git folder; Kith takes the
 * commits in and never adds a file nobody committed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentGit, cleanup, finished, fixture, restart, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

const out = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** What a developer-like agent does: writes its code and a cache, commits only the code. */
function calculator(cwd: string) {
  writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a + b\n");
  mkdirSync(join(cwd, "__pycache__"), { recursive: true });
  writeFileSync(join(cwd, "__pycache__", "calc.cpython-314.pyc"), "bytecode");
  // The fake lead's own result file, when it wrote one, is part of its work too.
  agentGit(cwd, ["add", "calc.py", ...(existsSync(join(cwd, "result.txt")) ? ["result.txt"] : [])]);
  agentGit(cwd, ["commit", "-q", "-m", "Add add()"]);
}

describe("a step commits its own work", () => {
  it("a lead's own step: its commit is the change; the cache it left is listed, never merged", async () => {
    const ctx = await fixture({ leaveUncommitted: true, implement: calculator }, {}, false);
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_review");
    const state = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    const workspace = state.workspace!;
    expect(workspace.kind).toBe("isolated");
    // Committed something, so not refused; the step's commit carries the agent's own message.
    expect(ctx.behavior.refusals ?? []).toEqual([]);
    expect(out(workspace.path, ["log", "--format=%s", `${workspace.baseSha}..HEAD`])).toContain(
      "Add add()",
    );
    const onBranch = out(workspace.path, [
      "diff",
      "--name-only",
      `${workspace.baseSha}..HEAD`,
    ]).split("\n");
    expect(onBranch).toContain("calc.py");
    expect(onBranch.some((path) => path.includes("__pycache__"))).toBe(false);
    // Kith left the cache where it was, and the review lists it as left out.
    expect(existsSync(join(workspace.path, "__pycache__", "calc.cpython-314.pyc"))).toBe(true);
    const changes = await ctx.app.review.getChangeSet(ctx.taskId);
    expect(changes.files.some((file) => file.path.includes("__pycache__"))).toBe(false);
    // A folder nobody committed is one line.
    expect(changes.left?.map((file) => file.path)).toEqual(["__pycache__/"]);
    // Merge into your branch: the code, not the cache.
    const folder = ctx.project.canonicalPath;
    const destination = out(folder, ["branch", "--show-current"]);
    const before = out(folder, ["rev-parse", "HEAD"]);
    await ctx.app.review.merge(ctx.taskId, destination);
    const merged = out(folder, ["diff", "--name-only", before, "HEAD"]).split("\n");
    expect(merged).toContain("calc.py");
    expect(merged.some((path) => path.includes("__pycache__"))).toBe(false);
    expect(existsSync(join(folder, "__pycache__"))).toBe(false);
  });

  it("a worker's commit is its result; its cache is not; nothing reaches the repository's hooks", async () => {
    const ctx = await fixture({
      delegate: true,
      ownFilesOnly: true,
      leaveUncommitted: true,
      onWorkerTurn: async (_text, cwd) => calculator(cwd),
    });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const worker = state.workers[0]!;
    expect(worker.integration?.state).toMatch(/merged|verified/);
    expect(ctx.behavior.refusals ?? []).toEqual([]);
    expect(worker.left?.paths).toEqual(["__pycache__/calc.cpython-314.pyc"]);
    const task = state.workspace!;
    const onBranch = out(task.path, ["diff", "--name-only", `${task.baseSha}..HEAD`]);
    expect(onBranch.split("\n")).toContain("calc.py");
    expect(onBranch).not.toContain("__pycache__");
    expect(out(task.path, ["log", "--format=%s", `${task.baseSha}..HEAD`])).toContain("Add add()");
    // Each session's Git folder is gone once its commits are in.
    const sessions = join(ctx.app.config.dataDir, "session-git", ctx.taskId);
    expect(existsSync(sessions) ? readdirSync(sessions) : []).toEqual([]);
  });

  it("a done report with nothing committed and new files is refused once; committing then is taken", async () => {
    const ctx = await fixture({
      delegate: true,
      ownFilesOnly: true,
      leaveUncommitted: true,
      onWorkerTurn: async (_text, cwd) => {
        writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a + b\n");
      },
      onUncommittedRefusal: (cwd) => {
        agentGit(cwd, ["add", "calc.py"]);
        agentGit(cwd, ["commit", "-q", "-m", "Add add() after being asked"]);
      },
    });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(ctx.behavior.refusals).toHaveLength(1);
    expect(ctx.behavior.refusals![0]).toContain("calc.py");
    const task = state.workspace!;
    expect(out(task.path, ["log", "--format=%s", `${task.baseSha}..HEAD`])).toContain(
      "Add add() after being asked",
    );
    expect(state.workers[0]!.left ?? null).toBeNull();
  });

  it("an agent that never commits delivers nothing: its file is kept beside its branch, not merged", async () => {
    const ctx = await fixture(
      {
        delegate: true,
        ownFilesOnly: true,
        leaveUncommitted: true,
        onWorkerTurn: async (_text, cwd) => {
          writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a + b\n");
        },
      },
      { maxRepairs: 0 },
    );
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    // Asked once; the second report was taken as it is.
    expect(ctx.behavior.refusals).toHaveLength(1);
    const worker = state.workers[0]!;
    expect(worker.left?.paths).toEqual(["calc.py"]);
    expect(out(worker.worktreePath!, ["show", `${worker.left!.sha}:calc.py`])).toContain("def add");
    expect(existsSync(join(state.workspace!.path, "calc.py"))).toBe(false);
  });

  it("commits that do not start from the step's start are refused, and the branch does not move", async () => {
    const ctx = await fixture(
      {
        delegate: true,
        ownFilesOnly: true,
        leaveUncommitted: true,
        onWorkerTurn: async (_text, cwd) => {
          agentGit(cwd, ["checkout", "-q", "--orphan", "elsewhere"]);
          writeFileSync(join(cwd, "calc.py"), "x = 1\n");
          agentGit(cwd, ["add", "calc.py"]);
          agentGit(cwd, ["commit", "-q", "-m", "Unrelated history"]);
        },
      },
      { maxRepairs: 0 },
    );
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const worker = state.workers[0]!;
    expect(worker.dispatchState).toBe("failed");
    expect(JSON.stringify(worker.report)).toMatch(/do not start from the commit it was given/);
    expect(out(worker.worktreePath!, ["log", "--format=%s"])).not.toContain("Unrelated history");
    expect(readFileSync(join(worker.worktreePath!, "calc.py"), "utf8")).toBe("x = 1\n");
  });
});

describe("the lead includes a file the worker left out", () => {
  /** A worker that commits its code but forgets its test; the lead includes the test. */
  const forgetfulWorker = (cwd: string) => {
    writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a + b\n");
    writeFileSync(join(cwd, "test_calc.py"), "from calc import add\nassert add(1, 2) == 3\n");
    mkdirSync(join(cwd, "__pycache__"), { recursive: true });
    writeFileSync(join(cwd, "__pycache__", "calc.cpython-314.pyc"), "bytecode");
    agentGit(cwd, ["add", "calc.py"]);
    agentGit(cwd, ["commit", "-q", "-m", "Add add()"]);
  };

  it("include commits exactly that file onto the result, and it is merged; the cache stays out", async () => {
    const refused: string[] = [];
    const ctx = await fixture({
      delegate: true,
      ownFilesOnly: true,
      leaveUncommitted: true,
      onWorkerTurn: async (_text, cwd) => forgetfulWorker(cwd),
      // First an unknown path (refused, with the list), then the real one.
      onWorkerReview: () => ({ include: ["nope.py"] }),
      onRefusedReview: (message) => {
        refused.push(message);
        return { include: ["test_calc.py"] };
      },
    });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain("Not among the files this worker left out: nope.py");
    expect(refused[0]).toContain("test_calc.py");
    const worker = state.workers[0]!;
    expect(worker.integration?.state).toMatch(/merged|verified/);
    expect(worker.left?.paths).toEqual(["__pycache__/calc.cpython-314.pyc"]);
    const task = state.workspace!;
    const onBranch = out(task.path, ["diff", "--name-only", `${task.baseSha}..HEAD`]).split("\n");
    expect(onBranch).toEqual(expect.arrayContaining(["calc.py", "test_calc.py"]));
    expect(onBranch.some((path) => path.includes("__pycache__"))).toBe(false);
    expect(out(task.path, ["log", "--format=%s", `${task.baseSha}..HEAD`])).toContain(
      "Include test_calc.py",
    );
  });

  it("a file that makes an agent run code is never included by the lead", async () => {
    const refused: string[] = [];
    const ctx = await fixture({
      delegate: true,
      ownFilesOnly: true,
      leaveUncommitted: true,
      onWorkerTurn: async (_text, cwd) => {
        forgetfulWorker(cwd);
        writeFileSync(join(cwd, ".mcp.json"), "{}\n");
      },
      onWorkerReview: () => ({ include: [".mcp.json"] }),
      onRefusedReview: (message) => {
        refused.push(message);
        return { include: undefined };
      },
    });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(refused[0]).toMatch(/won't include \.mcp\.json/);
    const task = state.workspace!;
    expect(out(task.path, ["diff", "--name-only", `${task.baseSha}..HEAD`])).not.toContain(
      ".mcp.json",
    );
  });
});

describe("a restart in the middle of a step", () => {
  it("loses nothing the step committed before it: the next session takes those commits in", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let turns = 0;
    const ctx = await fixture({
      delegate: true,
      ownFilesOnly: true,
      leaveUncommitted: true,
      onWorkerTurn: async (_text, cwd) => {
        if (++turns > 1) return;
        // The first session commits its work, then Kith restarts before it reports.
        calculator(cwd);
        await gate;
      },
    });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => turns === 1, 15000);
    await restart(ctx);
    release();
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const task = state.workspace!;
    expect(out(task.path, ["log", "--format=%s", `${task.baseSha}..HEAD`])).toContain("Add add()");
    expect(out(task.path, ["diff", "--name-only", `${task.baseSha}..HEAD`]).split("\n")).toContain(
      "calc.py",
    );
  });
});

describe("removing a merged task's folder", () => {
  /** A lead's own step that commits calc.py, leaves a cache, and maybe forgets a file. */
  async function mergedTask(forget: boolean) {
    const ctx = await fixture(
      {
        leaveUncommitted: true,
        implement: (cwd) => {
          calculator(cwd);
          if (forget) writeFileSync(join(cwd, "notes.md"), "forgotten\n");
        },
      },
      {},
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const folder = ctx.project.canonicalPath;
    await ctx.app.review.merge(ctx.taskId, out(folder, ["branch", "--show-current"]));
    const worktree = ctx.app.repos.getWorktreeByTask(ctx.taskId)!;
    const route = `/api/projects/${ctx.project.id}/worktrees/${worktree.id}/delete`;
    return { ctx, worktree, route };
  }

  it("asks first when a file nobody committed would go with it", async () => {
    const { ctx, worktree, route } = await mergedTask(true);
    const asked = await ctx.call(route, {});
    expect(asked.status).toBe(400);
    const error = (asked.body as { error: { details: unknown } }).error;
    expect(error.details).toMatchObject({ unplacedProduced: 1 });
    expect(existsSync(worktree.path)).toBe(true);
    const removed = await ctx.call(route, { removeUnplaced: true });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(existsSync(worktree.path)).toBe(false);
  });

  it("does not ask for a tool cache", async () => {
    const { ctx, worktree, route } = await mergedTask(false);
    const removed = await ctx.call(route, {});
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(existsSync(worktree.path)).toBe(false);
  });
});

describe("the review's Include", () => {
  it("commits a left-out file onto the task's branch; refuses one not listed and a protected one", async () => {
    const ctx = await fixture(
      {
        leaveUncommitted: true,
        implement: (cwd) => {
          calculator(cwd);
          writeFileSync(join(cwd, "test_calc.py"), "from calc import add\n");
        },
      },
      {},
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    // Written during review (a step's would have stopped the task for you first).
    writeFileSync(
      join(ctx.app.coordinator.workflows.get(ctx.taskId)!.workspace!.path, ".mcp.json"),
      "{}\n",
    );
    const route = `/api/tasks/${ctx.taskId}/left/include`;
    const unknown = await ctx.call(route, { paths: ["calc.py"] });
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(unknown.body)).toContain("Not left in the task's folder: calc.py");
    const risky = await ctx.call(route, { paths: [".mcp.json"] });
    expect(risky.status).toBe(400);
    expect(JSON.stringify(risky.body)).toContain("won't commit .mcp.json");
    const included = await ctx.call(route, { paths: ["test_calc.py"] });
    expect(included.status, JSON.stringify(included.body)).toBe(200);
    const workspace = ctx.app.coordinator.workflows.get(ctx.taskId)!.workspace!;
    expect(out(workspace.path, ["log", "-1", "--format=%s"])).toBe("Include test_calc.py");
    expect(out(workspace.path, ["show", "--name-only", "--format=", "HEAD"])).toBe("test_calc.py");
    const changes = await ctx.app.review.getChangeSet(ctx.taskId);
    expect(changes.left?.map((file) => file.path).sort()).toEqual([".mcp.json", "__pycache__/"]);
    expect(changes.files.map((file) => file.path)).toContain("test_calc.py");
  });
});
