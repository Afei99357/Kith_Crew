/**
 * Two workers ask for the internet at the same time: "for this task" on one question answers
 * the other too, so the user is not asked twice for what they already allowed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

describe("internet questions from two workers", () => {
  it("one 'for this task' answer resolves both", async () => {
    const replies: string[] = [];
    const ctx = await fixture({
      delegate: true,
      onWorkerTurn: async (text, _cwd, context) => {
        const site = text.includes("Build result0") ? "huggingface.co" : "pypi.org";
        const reply = await context.requestInteraction({
          nativeRequestId: `net-${site}`,
          nativeSessionId: null,
          kind: "permission",
          operation: "network",
          resource: site,
          displaySummary: `Allow this task to use the internet? The agent wants to reach ${site}`,
          details: { sandboxQuestion: "site", host: site, internet: true },
          allowedResponses: ["task", "always", "deny", "always_deny"],
        });
        replies.push(`${site}:${reply.response}`);
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const pending = () =>
      ctx.app.repos
        .listInteractions({ taskId: ctx.taskId, status: "pending" })
        .filter((item) => item.operation === "network");
    await until(() => pending().length === 2, 10_000, "both questions");
    ctx.app.coordinator.respond(pending()[0]!.id, { response: "task" });
    await until(() => replies.length === 2, 10_000, "both answers");
    expect(replies.sort()).toEqual(["huggingface.co:task", "pypi.org:task"]);
    expect(pending()).toHaveLength(0);
    await finished(ctx.app, ctx.taskId);
  });
});
