import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

describe("worker activity history", () => {
  it("comes from the task's journal and survives trimming the live events", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const core = ctx.app.coordinator.core;
    const record = (role: string, type: string, extra: Record<string, unknown> = {}) =>
      core.recordEvent(ctx.taskId, core.get(ctx.taskId)!.generation, "runtime_event", {
        attemptId: "attempt-1",
        role,
        workerId: "w1",
        event: { type, callId: "c1", tool: "command", payload: { command: "npm test" }, ...extra },
      });
    record("worker", "tool.started");
    record("worker", "message.delta");
    record("implementation", "tool.started");
    record("worker", "tool.completed", { payload: { output: "x".repeat(10_000) } });
    ctx.app.events.trim(0);
    expect(ctx.app.events.count()).toBe(0);

    const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/worker-events`);
    expect(response.status).toBe(200);
    const list = (await response.json()) as Array<{
      attemptId: string;
      payload: {
        role: string;
        workerId: string;
        event: { type: string; payload: { output?: string } };
      };
    }>;
    expect(list.map((entry) => entry.payload.event.type)).toEqual([
      "tool.started",
      "tool.completed",
    ]);
    expect(
      list.every((entry) => entry.attemptId === "attempt-1" && entry.payload.role === "worker"),
    ).toBe(true);
    expect(list[1]!.payload.event.payload.output).toHaveLength(4000);
  });
});
