/**
 * A worker's stop answered while another worker still runs: the stopped step goes back to work
 * at once, and the task shows as working, not stopped, while the other worker finishes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

describe("a worker's stop answered while another worker runs", () => {
  it("resumes that step now, and the task is working, not stopped", async () => {
    const folder = mkdtempSync(join(tmpdir(), "kith-cache-"));
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ctx = await fixture({
      delegate: true,
      blockFirstWorkerOn: folder,
      onWorkerTurn: async (text) => {
        if (text.includes("Build result1")) await slow;
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const status = () => ctx.app.repos.getTask(ctx.taskId)!.status;
    await until(() => status() === "needs_attention", 10_000, "the stop");
    expect(ctx.app.coordinator.workflows.get(ctx.taskId)!.blockerAction?.kind).toBe("permission");

    await ctx.app.coordinator.answerBlocker(ctx.taskId, "allow_task");
    const state = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    expect(state.folderGrants).toContain(folder);
    expect(state.blocker ?? null).toBeNull();
    expect(state.resumeWhenIdle ?? null).toBeNull();
    expect(status()).not.toBe("needs_attention");
    // The stopped step runs again while the other worker is still busy.
    const firstPrompts = () =>
      (ctx.behavior.workerPrompts ?? []).filter((text) => text.includes("Build result0"));
    await until(() => firstPrompts().length === 2, 10_000, "the resumed step");
    expect(
      (ctx.behavior.workerPrompts ?? []).filter((text) => text.includes("Build result1")),
    ).toHaveLength(0);

    release();
    const result = await finished(ctx.app, ctx.taskId);
    expect(result.workers.every((worker) => worker.report?.outcome === "done")).toBe(true);
    rmSync(folder, { recursive: true, force: true });
  });
});
