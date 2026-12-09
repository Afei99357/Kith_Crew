import { afterEach, describe, expect, it } from "vitest";
import { accountKeyOf } from "../apps/server/src/orchestration/session-slots.js";
import { cleanup, finished, fixture, restart, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;

const switches = (ctx: Ctx) =>
  (
    ctx.app.coordinator.core.database.raw
      .prepare(
        "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'worker_switched' AND schema_version > 0 ORDER BY id",
      )
      .all(ctx.taskId) as Array<{ payload_json: string }>
  ).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);

/**
 * Every assignment goes to the first (Codex) worker; the OpenCode agent is the fallback and
 * also leads, so the lead's turns are not held by the Codex login that runs out.
 */
async function setup(options: Record<string, unknown> = {}, enabled = true) {
  const ctx = await fixture(
    { delegate: true, delay: 50, usageLimitInMs: null, secondAgentLeads: true, ...options },
    { workerFallback: { enabled, order: [] } },
  );
  const [first, second] = ctx.behavior.workers as [string, string];
  ctx.behavior.workers = [first];
  return { ctx, first, second };
}

describe("worker fallback switch", () => {
  it("a worker whose login runs out hands its step to the next agent, which continues in the same worktree", async () => {
    const { ctx, first, second } = await setup();
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    const [one, two] = ctx.behavior.workerTurns!;
    expect(two!.cwd).toBe(one!.cwd);
    expect(two!.found).toBe("partial\n");
    const worker = state.workers[0]!;
    expect(worker.input.agentId).toBe(second);
    expect(worker.agentSwitches).toHaveLength(1);
    expect(worker.agentSwitches![0]).toMatchObject({ from: first, to: second, resetsAt: null });
    expect(worker.retries).toBe(0);
    expect(state.repairs).toBe(0);
    expect(worker.attemptFailures).toEqual([]);
    expect(worker.fallbackTried).toEqual([]);
    const facts = switches(ctx);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      started: true,
      kind: "worker_switched",
      workerId: worker.input.id,
      from: first,
      to: second,
      resetsAt: null,
    });
  });

  it("a step assigned to an agent whose login is already used up goes to the next agent without trying it", async () => {
    const { ctx, first, second } = await setup({ usageLimitTurns: 0 });
    const agent = ctx.app.agents
      .enabled(ctx.app.repos.getTask(ctx.taskId)!.projectId)
      .find((entry) => entry.id === first)!;
    ctx.app.repos.setLoginHold({
      accountKey: accountKeyOf(ctx.app.agents.selectionOf(agent)),
      until: null,
      reason: "Usage limit reached.",
      createdAt: new Date().toISOString(),
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.behavior.workerTurns).toHaveLength(1);
    expect(state.workers[0]!.input.agentId).toBe(second);
    expect(switches(ctx)).toHaveLength(1);
    // The first agent never started: the record, the history row and the brief say so.
    expect(switches(ctx)[0]).toMatchObject({ started: false });
    expect(state.workers[0]!.agentSwitches![0]).toMatchObject({ started: false });
    expect(ctx.behavior.workerPrompts![0]).not.toContain("so Kith handed this step to you");
    const page = (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/history?view=timeline&limit=100`)
    ).json()) as { items: Array<{ kind: string; title: string; short?: string }> };
    const row = page.items.find((item) => item.kind === "worker_switched")!;
    expect(row.title).toMatch(/'s login is used up — .+ takes this step$/);
    expect(row.short).toMatch(/^.+ was not started\. Not counted as a failed attempt\./);
  });

  it("the new worker is told it continues the previous worker's changes", async () => {
    const { ctx } = await setup();
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const [firstPrompt, secondPrompt] = ctx.behavior.workerPrompts!;
    expect(firstPrompt).not.toContain("so Kith handed this step to you");
    expect(secondPrompt).toContain("reached its usage limit, so Kith handed this step to you");
    expect(secondPrompt).toContain("git status");
  });

  it("with the setting off the step waits for the same agent", async () => {
    const { ctx, first } = await setup({}, false);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    expect(ctx.app.coordinator.waitingReason(ctx.taskId)).toMatch(
      /reached its usage limit; resumes when you click Resume now$/,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(ctx.behavior.workerTurns).toHaveLength(1);
    const held = ctx.app.coordinator.context(ctx.taskId)!;
    expect(held.workers[0]!.input.agentId).toBe(first);
    expect(held.workers[0]!.agentSwitches ?? []).toEqual([]);
    expect(switches(ctx)).toHaveLength(0);
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("a setting change mid-episode applies to the next run-out", async () => {
    const { ctx, first, second } = await setup({ usageLimitTurns: 2 }, false);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.repos.listLoginHolds().length > 0);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    expect(switches(ctx)).toHaveLength(0);
    const [hold] = ctx.app.repos.listLoginHolds();
    // The setting goes on and the login resumes in one go. With the setting on and the login
    // still held, Kith's next check hands the waiting step over without a second run-out.
    ctx.app.coordinator.changeWorkerFallback(ctx.taskId, { enabled: true, order: [second] });
    ctx.app.coordinator.resumeLogin(hold!.accountKey);
    const cleared = await fetch(
      `${ctx.origin}/api/login-holds/${encodeURIComponent(hold!.accountKey)}`,
      { method: "DELETE" },
    );
    expect(cleared.status).toBe(204);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    // Turn 1 (setting off) waited; turn 2 ran out with the setting on and switched.
    expect(ctx.behavior.workerTurns).toHaveLength(3);
    expect(state.workers[0]!.input.agentId).toBe(second);
    expect(switches(ctx)).toHaveLength(1);
    expect(switches(ctx)[0]).toMatchObject({ from: first, to: second });
  });

  it("restart after a switch keeps one assignment on the new agent", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let turns = 0;
    const { ctx, second } = await setup({
      onWorkerTurn: async () => {
        if (++turns === 2) await gate;
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => switches(ctx).length === 1 && turns >= 2);
    const stepIds = ctx.app.coordinator.context(ctx.taskId)!.workers[0]!.input.stepIds;
    await restart(ctx);
    release();
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    const live = state.workers.filter(
      (worker) => JSON.stringify(worker.input.stepIds) === JSON.stringify(stepIds),
    );
    expect(live).toHaveLength(1);
    expect(live[0]!.input.agentId).toBe(second);
    expect(switches(ctx)).toHaveLength(1);
  });
});
