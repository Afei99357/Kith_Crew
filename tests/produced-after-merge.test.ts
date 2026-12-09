import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, runMigrationUp } from "../apps/server/src/db/migrations.js";
import { unplacedOutputs } from "../apps/server/src/orchestration/produced-files.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
const dir = mkdtempSync(join(tmpdir(), "kith-after-merge-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(cleanup);

const write = (root: string, path: string, text: string) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};

const blockGame = (cwd: string) => {
  writeFileSync(join(cwd, ".gitignore"), ".godot/\nmodels/\n");
  write(cwd, ".godot/editor/state.cfg", "editor");
  write(cwd, ".godot/imported/icon.ctex", "imported");
  write(cwd, "models/model.pt", "weights");
};

describe("produced files after merge", () => {
  it("the block game: .godot is a cache, a gitignored model is an output", async () => {
    const ctx = await fixture({ delegate: true, implement: blockGame });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const produced = (await (
      await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/produced`)
    ).json()) as {
      files: { path: string; cache: string | null; destination: string }[];
    };
    const byPath = Object.fromEntries(produced.files.map((file) => [file.path, file]));
    expect(byPath[".godot/editor/state.cfg"]).toMatchObject({
      cache: ".godot",
      destination: "new",
    });
    expect(byPath[".godot/imported/icon.ctex"]?.cache).toBe(".godot");
    expect(byPath["models/model.pt"]).toMatchObject({
      cache: null,
      destination: "new",
    });
  });
});

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

type Produced = {
  kind: string | null;
  files: { path: string; cache: string | null; destination: string }[];
  cleanedUp: boolean;
  cleanedUpAt: string | null;
};

/** A finished block-game task, merged without placing anything. */
async function merged() {
  const ctx = await fixture({ delegate: true, implement: blockGame });
  await ctx.app.coordinator.start(ctx.taskId);
  const state = await finished(ctx.app, ctx.taskId);
  // In review, or say why not (a merge would only be refused).
  expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase, JSON.stringify(state.blocker)).toBe(
    "awaiting_review",
  );
  const branch = git(ctx.project.canonicalPath, ["branch", "--show-current"]);
  const merge = await ctx.call(`/api/tasks/${ctx.taskId}/merge`, { destinationBranch: branch });
  expect(merge.status, JSON.stringify(merge.body)).toBe(200);
  const project = ctx.project.canonicalPath;
  const folder = ctx.app.repos.getWorktreeByTask(ctx.taskId)!.path;
  const produced = async () =>
    (await (await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/produced`)).json()) as Produced;
  const place = (body: { paths: string[]; replace: string[]; skip: string[] }) =>
    ctx.call(`/api/tasks/${ctx.taskId}/produced/place`, body);
  return { ctx, project, folder, produced, place };
}
const destination = (produced: Produced, path: string) =>
  produced.files.find((file) => file.path === path)?.destination;

describe("placing after the merge", () => {
  it("after the merge a ticked file is placed and then reads same", async () => {
    const { project, produced, place } = await merged();
    expect(destination(await produced(), "models/model.pt")).toBe("new");
    const placed = await place({ paths: ["models/model.pt"], replace: [], skip: [] });
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
    expect((placed.body as { placed: string[] }).placed).toEqual(["models/model.pt"]);
    expect(readFileSync(join(project, "models/model.pt"), "utf8")).toBe("weights");
    expect(destination(await produced(), "models/model.pt")).toBe("same");
    expect(existsSync(join(project, ".godot/editor/state.cfg"))).toBe(false);
  });

  it("after the merge a file that differs is skipped unless replaced", async () => {
    const { project, place } = await merged();
    write(project, "models/model.pt", "mine");
    const skipped = await place({ paths: ["models/model.pt"], replace: [], skip: [] });
    expect((skipped.body as { skipped: string[] }).skipped).toEqual(["models/model.pt"]);
    expect(readFileSync(join(project, "models/model.pt"), "utf8")).toBe("mine");
    const replaced = await place({
      paths: ["models/model.pt"],
      replace: ["models/model.pt"],
      skip: [],
    });
    expect((replaced.body as { placed: string[] }).placed).toEqual(["models/model.pt"]);
    expect(readFileSync(join(project, "models/model.pt"), "utf8")).toBe("weights");
  });
});

describe("cleanup after the merge", () => {
  it("cleanup asks while an output was never placed", async () => {
    const { ctx, folder } = await merged();
    const asked = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, { deleteBranch: false });
    expect(asked.status).toBe(400);
    const error = (asked.body as { error: { message: string; details: unknown } }).error;
    expect(error.details).toEqual({ unplacedProduced: 1, unplacedBytes: 7 });
    expect(error.message).toContain("1 produced file(s) were never placed");
    expect(existsSync(folder)).toBe(true);
    // `force` is about uncommitted changes, not about outputs.
    const forced = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, {
      deleteBranch: false,
      force: true,
    });
    expect(forced.status).toBe(400);
    expect(existsSync(folder)).toBe(true);
    const removed = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, {
      deleteBranch: false,
      removeUnplaced: true,
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(existsSync(folder)).toBe(false);
  });

  it("cleanup does not ask when only caches are left", async () => {
    const { ctx, folder, place } = await merged();
    await place({ paths: ["models/model.pt"], replace: [], skip: [] });
    const cleaned = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, { deleteBranch: false });
    expect(cleaned.status, JSON.stringify(cleaned.body)).toBe(200);
    expect(existsSync(folder)).toBe(false);
  });

  it("after cleanup the list says the folder is gone", async () => {
    const started = Date.now();
    const { ctx, produced } = await merged();
    const before = await produced();
    expect(before).toMatchObject({ kind: "worktree", cleanedUp: false, cleanedUpAt: null });
    await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, {
      deleteBranch: false,
      removeUnplaced: true,
    });
    const after = await produced();
    expect(after).toMatchObject({ kind: null, files: [], cleanedUp: true });
    const at = Date.parse(after.cleanedUpAt!);
    expect(at).toBeGreaterThanOrEqual(started);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it("a removed worktree records when", async () => {
    const ctx = await fixture({ delegate: true, implement: blockGame });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const repos = ctx.app.repos;
    const own = repos.getWorktreeByTask(ctx.taskId)!;
    expect(own.removedAt).toBeNull();
    expect(repos.updateWorktreeState(own.id, "ready").removedAt).toBeNull();
    const removedAt = repos.updateWorktreeState(own.id, "removed").removedAt;
    expect(typeof removedAt).toBe("string");
    expect(new Date(removedAt!).toISOString()).toBe(removedAt);
    // Another state change leaves the date as it was.
    expect(repos.updateWorktreeState(own.id, "needs_reconciliation").removedAt).toBe(removedAt);
  });

  it("automatic cleanup keeps a merged task's folder that holds an output never placed", async () => {
    const { ctx, folder } = await merged();
    const result = await ctx.app.worktrees.reclaim(ctx.project.id, 0);
    const worktreeId = ctx.app.repos.getWorktreeByTask(ctx.taskId)!.id;
    expect(result.removed).toEqual([]);
    expect(result.skipped).toEqual([
      { id: worktreeId, reason: "1 result file(s) haven't reached your project." },
    ]);
    expect(existsSync(folder)).toBe(true);
    const events = ctx.app.db.raw
      .prepare("SELECT payload_json AS payload FROM events WHERE type = ? AND task_id = ?")
      .all("worktree.kept", ctx.taskId) as Array<{ payload: string }>;
    expect(events.map((event) => JSON.parse(event.payload))).toEqual([
      { worktreeId, reason: "1 result file(s) haven't reached your project." },
    ]);
  });

  it("automatic cleanup removes a merged task's folder once only caches are left", async () => {
    const { ctx, folder, place } = await merged();
    await place({ paths: ["models/model.pt"], replace: [], skip: [] });
    const result = await ctx.app.worktrees.reclaim(ctx.project.id, 0);
    expect(result.removed).toEqual([ctx.app.repos.getWorktreeByTask(ctx.taskId)!.id]);
    expect(existsSync(folder)).toBe(false);
  });
});

describe("holdsResults", () => {
  it("holdsResults ignores caches", async () => {
    const ctx = await fixture({ delegate: true, implement: blockGame });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).not.toBe("done");
    const folder = ctx.app.repos.getWorktreeByTask(ctx.taskId)!.path;
    expect(await ctx.app.worktrees.holdsResults!(ctx.taskId, folder)).toBe(
      "1 result file(s) haven't reached your project.",
    );
    await ctx.call(`/api/tasks/${ctx.taskId}/produced/place`, {
      paths: ["models/model.pt"],
      replace: [],
      skip: [],
    });
    expect(await ctx.app.worktrees.holdsResults!(ctx.taskId, folder)).toBeNull();
  });
});

describe("unplacedOutputs", () => {
  it("counts outputs new or different, never caches or files already there", () => {
    expect(
      unplacedOutputs([
        { destination: "new", cache: null, size: 7 },
        { destination: "same", cache: null, size: 3 },
        { destination: "different", cache: null, size: 5 },
        { destination: "new", cache: ".godot", size: 100 },
      ]),
    ).toEqual({ count: 2, bytes: 12 });
  });
});

describe("migration 74 worktree_removed_at", () => {
  it("gives existing worktrees no removal date and can run again", () => {
    const db = new DatabaseSync(join(dir, "old.sqlite"));
    db.exec("PRAGMA foreign_keys = OFF");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 73))
      runMigrationUp(db, migration);
    db.prepare(
      `INSERT INTO worktrees (id, project_id, task_id, path, branch, base_sha, state, created_at)
       VALUES ('w1', 'p1', 't1', '/w', 'b', 's', 'removed', 't')`,
    ).run();
    const m74 = MIGRATIONS.find((m) => m.version === 74)!;
    expect(m74.name).toBe("worktree_removed_at");
    runMigrationUp(db, m74);
    expect(db.prepare("SELECT id, state, removed_at AS at FROM worktrees").all()).toEqual([
      { id: "w1", state: "removed", at: null },
    ]);
    expect(() => runMigrationUp(db, m74)).not.toThrow();
    db.close();
  });
});

describe("review follow-ups", () => {
  it("the Worktrees page delete asks while an output was never placed", async () => {
    const { ctx, folder } = await merged();
    const worktreeId = ctx.app.repos.getWorktreeByTask(ctx.taskId)!.id;
    const route = `/api/projects/${ctx.project.id}/worktrees/${worktreeId}/delete`;
    const asked = await ctx.call(route, { force: true });
    expect(asked.status).toBe(400);
    const error = (asked.body as { error: { code: string; details: unknown } }).error;
    expect(error.code).toBe("INVALID_STATE_TRANSITION");
    expect(error.details).toEqual({ unplacedProduced: 1, unplacedBytes: 7 });
    expect(existsSync(folder)).toBe(true);
    const removed = await ctx.call(route, { removeUnplaced: true });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(existsSync(folder)).toBe(false);
  });

  it("placing waits while the task is in line to start an agent", async () => {
    const { ctx, place } = await merged();
    const coordinator = ctx.app.coordinator;
    expect(coordinator.isActive(ctx.taskId)).toBe(false);
    const inMotion = coordinator.inMotion.bind(coordinator);
    coordinator.inMotion = (taskId: string) => taskId === ctx.taskId || inMotion(taskId);
    const refused = await place({ paths: ["models/model.pt"], replace: [], skip: [] });
    expect(refused.status).toBe(400);
    coordinator.inMotion = inMotion;
    const placed = await place({ paths: ["models/model.pt"], replace: [], skip: [] });
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
  });

  it("a kept folder is recorded once, and again only when its reason changes", async () => {
    const { ctx, folder } = await merged();
    const kept = () =>
      (
        ctx.app.db.raw
          .prepare("SELECT payload_json AS payload FROM events WHERE type = ? AND task_id = ?")
          .all("worktree.kept", ctx.taskId) as Array<{ payload: string }>
      ).map((event) => (JSON.parse(event.payload) as { reason: string }).reason);
    await ctx.app.worktrees.reclaim(ctx.project.id, 0);
    await ctx.app.worktrees.reclaim(ctx.project.id, 0);
    expect(kept()).toEqual(["1 result file(s) haven't reached your project."]);
    write(folder, "models/other.pt", "more");
    await ctx.app.worktrees.reclaim(ctx.project.id, 0);
    await ctx.app.worktrees.reclaim(ctx.project.id, 0);
    expect(kept()).toEqual([
      "1 result file(s) haven't reached your project.",
      "2 result file(s) haven't reached your project.",
    ]);
  });

  it("a folder gone but not cleaned up has no cleanup date", async () => {
    const { ctx, folder, produced } = await merged();
    const repos = ctx.app.repos;
    const own = repos.getWorktreeByTask(ctx.taskId)!;
    repos.updateWorktreeState(own.id, "removed");
    expect(repos.updateWorktreeState(own.id, "needs_reconciliation").removedAt).not.toBeNull();
    rmSync(folder, { recursive: true, force: true });
    expect(await produced()).toMatchObject({ kind: null, cleanedUp: false, cleanedUpAt: null });
  });
});

describe("discard preview", () => {
  it("names produced files never placed, not caches", async () => {
    const ctx = await fixture({ delegate: true, implement: blockGame });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const preview = (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/discard-preview`)
    ).json()) as Record<string, unknown>;
    expect(preview).toMatchObject({ unplacedProduced: 1, unplacedBytes: 7 });
    expect(typeof preview.branch).toBe("string");
  });
});

describe("discard preview only reads", () => {
  it("leaves a worker's leftover where it is and its record unchanged", async () => {
    const ctx = await fixture({ delegate: true, implement: blockGame });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const worker = state.workers[0]!;
    write(worker.worktreePath!, "out/late/weights.bin", "late");
    const saved = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    saved.workers[0]!.produced = {
      files: 1,
      replaced: [],
      notCarried: [{ path: "out/late/weights.bin", reason: "disk was full" }],
    };
    ctx.app.coordinator.workflows.save(ctx.taskId, saved);
    const before = JSON.stringify(ctx.app.coordinator.workflows.get(ctx.taskId));
    const folder = ctx.app.repos.getWorktreeByTask(ctx.taskId)!.path;

    const preview = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/discard-preview`);
    expect(preview.status).toBe(200);

    expect(existsSync(join(worker.worktreePath!, "out/late/weights.bin"))).toBe(true);
    expect(existsSync(join(folder, "out/late/weights.bin"))).toBe(false);
    expect(JSON.stringify(ctx.app.coordinator.workflows.get(ctx.taskId))).toBe(before);
  });
});

describe("whole-branch review fixes", () => {
  it("a task that produced nothing shows no cleaned-up section", async () => {
    const ctx = await fixture({ delegate: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const branch = git(ctx.project.canonicalPath, ["branch", "--show-current"]);
    const merge = await ctx.call(`/api/tasks/${ctx.taskId}/merge`, { destinationBranch: branch });
    expect(merge.status, JSON.stringify(merge.body)).toBe(200);
    const cleaned = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, { deleteBranch: false });
    expect(cleaned.status, JSON.stringify(cleaned.body)).toBe(200);
    const own = ctx.app.repos.getWorktreeByTask(ctx.taskId)!;
    expect(own).toMatchObject({ state: "removed", removedOutputs: 0, removedUnplaced: 0 });
    const produced = (await (
      await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/produced`)
    ).json()) as Produced;
    expect(produced).toMatchObject({ kind: null, cleanedUp: false, cleanedUpAt: null });
  });

  it("a folder removed before Kith recorded its outputs shows no cleaned-up section", async () => {
    const { ctx, folder, produced } = await merged();
    const own = ctx.app.repos.getWorktreeByTask(ctx.taskId)!;
    // As an older Kith removed it: a state and a date, nothing about its files.
    ctx.app.repos.updateWorktreeState(own.id, "removed");
    rmSync(folder, { recursive: true, force: true });
    expect(ctx.app.repos.getWorktree(own.id)!.removedOutputs ?? null).toBeNull();
    expect(await produced()).toMatchObject({ kind: null, cleanedUp: false, cleanedUpAt: null });
  });

  it("a folder removed with outputs records them and shows the cleaned-up section", async () => {
    const { ctx, produced } = await merged();
    const cleaned = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, {
      deleteBranch: false,
      removeUnplaced: true,
    });
    expect(cleaned.status, JSON.stringify(cleaned.body)).toBe(200);
    expect(ctx.app.repos.getWorktreeByTask(ctx.taskId)).toMatchObject({
      removedOutputs: 1,
      removedUnplaced: 1,
    });
    const after = await produced();
    expect(after.cleanedUp).toBe(true);
    expect(typeof after.cleanedUpAt).toBe("string");
  });

  it("automatic cleanup records the outputs it removed with the folder", async () => {
    const { ctx, place, produced } = await merged();
    await place({ paths: ["models/model.pt"], replace: [], skip: [] });
    await ctx.app.worktrees.reclaim(ctx.project.id, 0);
    expect(ctx.app.repos.getWorktreeByTask(ctx.taskId)).toMatchObject({
      state: "removed",
      removedOutputs: 1,
      removedUnplaced: 0,
    });
    expect((await produced()).cleanedUp).toBe(true);
  });

  it("Discard records the outputs it removed with the folder", async () => {
    const ctx = await fixture({ delegate: true, implement: blockGame });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const discarded = await ctx.call(`/api/lead/tasks/${ctx.taskId}/discard`, {});
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    expect(ctx.app.repos.getWorktreeByTask(ctx.taskId)).toMatchObject({
      state: "removed",
      removedOutputs: 1,
      removedUnplaced: 1,
    });
  });

  it("when the check for unplaced files fails, cleanup asks instead of refusing for good", async () => {
    const { ctx, folder } = await merged();
    chmodSync(join(folder, "models"), 0o000);
    try {
      const asked = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, { deleteBranch: false });
      expect(asked.status).toBe(400);
      const error = (asked.body as { error: { code: string; details: unknown } }).error;
      expect(error.code).toBe("INVALID_STATE_TRANSITION");
      expect(error.details).toEqual({ unplacedUnknown: true });
      expect(existsSync(folder)).toBe(true);
    } finally {
      chmodSync(join(folder, "models"), 0o755);
    }
    // Answered: removed without the check (a folder Git can still remove).
    ctx.app.worktrees.producedIn = async () => {
      throw new Error("git ls-files failed");
    };
    const removed = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, {
      deleteBranch: false,
      removeUnplaced: true,
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(existsSync(folder)).toBe(false);
    // Nothing known about its files: no cleaned-up section.
    expect(ctx.app.repos.getWorktreeByTask(ctx.taskId)!.removedOutputs ?? null).toBeNull();
  });

  it("an active task's folder is refused as active before its files are checked", async () => {
    const { ctx, folder } = await merged();
    ctx.app.worktrees.externalTaskActive = (taskId) => taskId === ctx.taskId;
    const refused = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, { deleteBranch: false });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("still used by an active task");
    expect(existsSync(folder)).toBe(true);
  });

  it("marking a removed worktree removed again keeps its removal date", async () => {
    const { ctx } = await merged();
    const repos = ctx.app.repos;
    const own = repos.getWorktreeByTask(ctx.taskId)!;
    const first = repos.updateWorktreeState(own.id, "removed").removedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(repos.updateWorktreeState(own.id, "removed").removedAt).toBe(first);
  });

  it("the Discard preview says when produced files couldn't be checked", async () => {
    const ctx = await fixture({ delegate: true, implement: blockGame });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const folder = ctx.app.repos.getWorktreeByTask(ctx.taskId)!.path;
    chmodSync(join(folder, "models"), 0o000);
    try {
      const preview = (await (
        await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/discard-preview`)
      ).json()) as Record<string, unknown>;
      expect(preview).toMatchObject({ unplacedProduced: null });
      expect(typeof preview.branch).toBe("string");
    } finally {
      chmodSync(join(folder, "models"), 0o755);
    }
  });
});

describe("migration 75 worktree_removed_outputs", () => {
  it("leaves older removals unknown and can run again", () => {
    const db = new DatabaseSync(join(dir, "old75.sqlite"));
    db.exec("PRAGMA foreign_keys = OFF");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 74))
      runMigrationUp(db, migration);
    db.prepare(
      `INSERT INTO worktrees (id, project_id, task_id, path, branch, base_sha, state, created_at, removed_at)
       VALUES ('w1', 'p1', 't1', '/w', 'b', 's', 'removed', 't', 'r')`,
    ).run();
    const m75 = MIGRATIONS.find((m) => m.version === 75)!;
    expect(m75.name).toBe("worktree_removed_outputs");
    runMigrationUp(db, m75);
    expect(
      db
        .prepare("SELECT removed_outputs AS outputs, removed_unplaced AS unplaced FROM worktrees")
        .all(),
    ).toEqual([{ outputs: null, unplaced: null }]);
    expect(() => runMigrationUp(db, m75)).not.toThrow();
    db.close();
  });
});

describe("a worker's leftover results at removal", () => {
  /** A finished task whose first worker still holds a result file that didn't come over. */
  async function withLeftover() {
    const ctx = await fixture({ delegate: true, implement: blockGame });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const worker = state.workers[0]!;
    write(worker.worktreePath!, "models/late.pt", "late");
    const saved = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    saved.workers[0]!.produced = {
      files: 1,
      replaced: [],
      notCarried: [{ path: "models/late.pt", reason: "disk was full" }],
    };
    ctx.app.coordinator.workflows.save(ctx.taskId, saved);
    return { ctx, leftover: join(worker.worktreePath!, "models/late.pt") };
  }

  it("Discard keeps a worker's leftover result", async () => {
    const { ctx, leftover } = await withLeftover();
    const discarded = await ctx.call(`/api/lead/tasks/${ctx.taskId}/discard`, {});
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    expect(readFileSync(leftover, "utf8")).toBe("late");
  });

  it("Clean up's question counts a worker's leftover result", async () => {
    const { ctx, leftover } = await withLeftover();
    const branch = git(ctx.project.canonicalPath, ["branch", "--show-current"]);
    // Merged with nothing placed (the list isn't read): the leftover is still only the worker's.
    const merge = await ctx.call(`/api/tasks/${ctx.taskId}/merge`, { destinationBranch: branch });
    expect(merge.status, JSON.stringify(merge.body)).toBe(200);
    expect(readFileSync(leftover, "utf8")).toBe("late");
    const asked = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, { deleteBranch: false });
    expect(asked.status).toBe(400);
    const error = (asked.body as { error: { details: unknown } }).error;
    // The model and the worker's leftover, brought over before counting.
    expect(error.details).toEqual({ unplacedProduced: 2, unplacedBytes: 11 });
  });
});
