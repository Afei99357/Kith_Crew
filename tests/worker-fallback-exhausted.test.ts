import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;

const facts = (ctx: Ctx, kind: string) =>
  (
    ctx.app.coordinator.core.database.raw
      .prepare(
        "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = ? AND schema_version > 0 ORDER BY id",
      )
      .all(ctx.taskId, kind) as Array<{ payload_json: string }>
  ).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);

const OUT_OF_QUOTA = "no other worker can start";

/**
 * Every assignment goes to the Codex worker; OpenCode is the fallback. Both run out (two
 * usage-limited worker turns). The lead runs on a third login (Claude Code) so it gets its turn.
 */
async function setup(options: Record<string, unknown> = {}, enabled = true) {
  const leadQuestions: string[] = [];
  const ctx = await fixture(
    {
      delegate: true,
      delay: 50,
      usageLimitInMs: null,
      usageLimitTurns: 2,
      thirdAgentLeads: true,
      onLeadTurn: async (text: string) => {
        leadQuestions.push(text.match(/QUESTION: (.*)/)?.[1] ?? "");
      },
      ...options,
    },
    { workerFallback: { enabled, order: [] } },
  );
  const [first, second] = ctx.behavior.workers as [string, string];
  ctx.behavior.workers = [first];
  return { ctx, first, second, leadQuestions };
}

async function clearHolds(ctx: Ctx) {
  for (const hold of ctx.app.repos.listLoginHolds()) {
    const cleared = await fetch(
      `${ctx.origin}/api/login-holds/${encodeURIComponent(hold.accountKey)}`,
      { method: "DELETE" },
    );
    expect(cleared.status).toBe(204);
  }
}

describe("worker fallback exhausted", () => {
  it("when every agent is used up the lead is asked once and the step waits", async () => {
    const { ctx, first, second, leadQuestions } = await setup();
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => facts(ctx, "worker_fallback_exhausted").length > 0);
    await until(() => leadQuestions.some((question) => question.includes(OUT_OF_QUOTA)));
    await until(
      () => !!ctx.app.coordinator.context(ctx.taskId)!.workers[0]!.fallbackExhausted?.answered,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    const exhausted = facts(ctx, "worker_fallback_exhausted");
    expect(exhausted).toHaveLength(1);
    const worker = ctx.app.coordinator.context(ctx.taskId)!.workers[0]!;
    expect(exhausted[0]).toMatchObject({
      kind: "worker_fallback_exhausted",
      workerId: worker.input.id,
      tried: [
        { agentId: first, why: "login used up" },
        { agentId: second, why: "login used up" },
      ],
    });
    const asked = leadQuestions.filter((question) => question.includes(OUT_OF_QUOTA));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Its changes so far are kept.");
    expect(asked[0]).toContain("Step 1's worker (OpenCode)");
    expect(asked[0]).toContain("(tried: Codex (login used up), OpenCode (login used up))");
    expect(asked[0]!.replace(/assignment "[^"]*"/, "")).not.toContain("agt_");
    expect(asked[0]).toContain(`replacing assignment "${worker.input.id}"`);
    expect(ctx.behavior.workerTurns).toHaveLength(2);
    const [wait] = ctx.app.coordinator.usageWaits(ctx.taskId);
    expect(wait?.tried?.map((entry) => entry.why)).toEqual(["login used up", "login used up"]);
    expect(wait?.tried).toHaveLength(2);
    await clearHolds(ctx);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.workers[0]!.fallbackExhausted ?? null).toBeNull();
    expect(state.workers[0]!.fallbackTried).toEqual([]);
  });

  it("the lead can give a usage-held step to another agent", async () => {
    // Both worker logins are used up; the Claude Code agent (the lead's, its own login) is free.
    let free = "";
    const { ctx } = await setup({
      onOutOfQuota: (state: { workers: Array<{ input: { id: string; stepIds?: string[] } }> }) => {
        const held = state.workers[0]!;
        return {
          action: "request_assignments",
          reason: "Give the step to another agent.",
          assignments: [
            {
              id: "replacement",
              objective: "Build result0",
              agentId: free,
              scope: ["result0.txt"],
              stepIds: held.input.stepIds,
              supersedesAssignmentId: held.input.id,
              successCriteria: ["result0.txt exists"],
            },
          ],
        };
      },
    });
    free = ctx.app.coordinator.core.get(ctx.taskId)!.policy.leadAgentId!;
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    const [held, replacement] = state.workers;
    expect(held!.dispatchState).toBe("cancelled");
    expect(held!.reviewState).toBe("superseded");
    expect(replacement!.input.id).toBe("replacement");
    expect(replacement!.input.agentId).toBe(free);
    const live = state.workers.filter((worker) => worker.reviewState !== "superseded");
    expect(live.map((worker) => worker.input.agentId)).toEqual([free]);
  });

  it("with the setting off the lead is not asked", async () => {
    const { ctx, leadQuestions } = await setup({}, false);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(facts(ctx, "worker_fallback_exhausted")).toHaveLength(0);
    expect(leadQuestions.some((question) => question.includes(OUT_OF_QUOTA))).toBe(false);
    expect(
      ctx.app.coordinator.context(ctx.taskId)!.workers[0]!.fallbackExhausted ?? null,
    ).toBeNull();
    expect(ctx.app.coordinator.usageWaits(ctx.taskId)[0]?.tried).toBeUndefined();
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });
});
