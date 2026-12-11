/**
 * A worker's step ends with its report, not with its turn: an agent that ends a turn while its
 * job runs (Claude Code backgrounds long commands) is continued in the same session, so the job
 * is not killed and the worker is not counted as failed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

describe("a worker that ends its turn before reporting", () => {
  it("is continued in the same session and reports there, with no failure counted", async () => {
    const ctx = await fixture({ delegate: true, backgroundJob: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const result = await finished(ctx.app, ctx.taskId);
    expect(ctx.behavior.continuations).toHaveLength(1);
    expect(ctx.behavior.continuations![0]).toContain("If a job you started is still running");
    const worker = result.workers[0]!;
    expect(worker.attemptFailures).toEqual([]);
    expect(worker.report?.outcome).toBe("done");
  });

  it("tells every worker that its step ends only when it reports", async () => {
    const ctx = await fixture({ delegate: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.behavior.workerPrompts![0]).toContain("Your step ends only when you report");
    // What a worker is told about jobs is what Kith does for them (jobs.test, long-jobs.test).
    const prompt = ctx.behavior.workerPrompts![0]!;
    expect(prompt).toContain("The user watches what it prints, live");
    expect(prompt).toContain("with the task's permissions as they are at each moment");
    expect(prompt).toContain("A new website it reaches is asked of the user while it runs");
    expect(prompt).toContain('stop it with {"kind":"job_stop","id":"<id>"}');
    expect(prompt).toContain("should be able to continue from where it was");
  });
});
