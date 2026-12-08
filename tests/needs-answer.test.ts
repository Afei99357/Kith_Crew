/**
 * One route answers every item of the "needs you" list, checks it still waits and that the
 * answer is available, and records each answer once.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;
const needs = (ctx: Ctx) => ctx.app.coordinator.taskNow(ctx.taskId).needs;
const answered = (ctx: Ctx) => ctx.app.coordinator.core.needAnswers(ctx.taskId);

describe("answering the needs-you list", () => {
  it("approves a plan, answers a worker's question and a stop through one route", async () => {
    const folder = mkdtempSync(join(tmpdir(), "kith-cache-"));
    const replies: string[] = [];
    const ctx = await fixture(
      {
        delegate: true,
        blockFirstWorkerOn: folder,
        onWorkerTurn: async (text, _cwd, context) => {
          if (!text.includes("Build result1")) return;
          const reply = await context.requestInteraction({
            nativeRequestId: "net-1",
            nativeSessionId: null,
            kind: "permission",
            operation: "network",
            resource: "pypi.org",
            displaySummary:
              "Allow this task to use the internet? The agent wants to reach pypi.org",
            details: { sandboxQuestion: "site", host: "pypi.org", internet: true },
            allowedResponses: ["task", "always", "deny", "always_deny"],
          });
          replies.push(reply.response);
        },
      },
      { continueAutomatically: false },
    );
    await ctx.app.coordinator.start(ctx.taskId);

    // The plan.
    await until(() => needs(ctx).some((item) => item.kind === "plan"), 10_000, "the plan");
    const plan = needs(ctx).find((item) => item.kind === "plan")!;
    const wrong = await ctx.call(`/api/lead/tasks/${ctx.taskId}/needs/${plan.id}`, {
      action: "nope",
    });
    expect(wrong.status).toBe(400);
    const approved = await ctx.call(`/api/lead/tasks/${ctx.taskId}/needs/${plan.id}`, {
      action: "approve",
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);

    // A worker's internet question and the other worker's stop, both listed.
    await until(
      () =>
        needs(ctx).some((item) => item.topic === "internet") &&
        needs(ctx).some((item) => item.kind === "stop"),
      10_000,
      "the question and the stop",
    );
    const net = needs(ctx).find((item) => item.topic === "internet")!;
    expect(
      (await ctx.call(`/api/lead/tasks/${ctx.taskId}/needs/${net.id}`, { action: "task" })).status,
    ).toBe(200);
    await until(() => replies.length === 1, 10_000, "the answer reaches the agent");
    expect(replies).toEqual(["task"]);
    // Answered once: asking again says it no longer waits.
    const again = await ctx.call(`/api/lead/tasks/${ctx.taskId}/needs/${net.id}`, {
      action: "task",
    });
    expect((again.body as { error: { code: string } }).error.code).toBe(
      "INTERACTION_ALREADY_RESOLVED",
    );

    const stop = needs(ctx).find((item) => item.kind === "stop")!;
    expect(
      (await ctx.call(`/api/lead/tasks/${ctx.taskId}/needs/${stop.id}`, { action: "allow_task" }))
        .status,
    ).toBe(200);
    expect(needs(ctx).some((item) => item.kind === "stop")).toBe(false);

    await finished(ctx.app, ctx.taskId);
    expect(answered(ctx).map((entry) => entry.answer)).toEqual([
      "Approve plan",
      "Allow all sites for this task",
      "Allow for this task",
    ]);
    rmSync(folder, { recursive: true, force: true });
  });
});
