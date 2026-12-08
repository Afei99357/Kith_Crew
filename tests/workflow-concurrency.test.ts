import { afterEach, describe, expect, it, vi } from "vitest";
import { accountKeyOf, decideSlot } from "../apps/server/src/orchestration/session-slots.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

const running = (ctx: Awaited<ReturnType<typeof fixture>>) =>
  ctx.app.coordinator
    .context(ctx.taskId)!
    .workers.filter((worker) => worker.dispatchState === "running");

describe("agents at once", () => {
  it("starts independent assignments together", async () => {
    const ctx = await fixture({ delegate: true, sharedScope: ["src"], delay: 1500 });
    ctx.app.settings.update({ maxLeadWorkerAgents: 2 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => running(ctx).length === 2);
    expect(ctx.behavior.peak).toBeLessThanOrEqual(2);
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("plan step dependencies run their assignments in sequence", async () => {
    const ctx = await fixture({ delegate: true, dependencies: true, delay: 300 });
    ctx.app.settings.update({ maxLeadWorkerAgents: 4 });
    await ctx.app.coordinator.start(ctx.taskId);
    let secondStartedAfterFirstVerified: boolean | null = null;
    await until(() => {
      const workers = ctx.app.coordinator.context(ctx.taskId)!.workers;
      if (workers[1] && workers[1].dispatchState !== "queued") {
        secondStartedAfterFirstVerified ??= workers[0]!.integrationState === "verified";
        return true;
      }
      return false;
    }, 15000);
    expect(secondStartedAfterFirstVerified).toBe(true);
    expect(ctx.behavior.peak).toBe(1);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
  });

  it("Agents at once 1 holds the second worker with a reason", async () => {
    const ctx = await fixture({ delegate: true, delay: 1500 });
    ctx.app.settings.update({ maxLeadWorkerAgents: 1 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => running(ctx).length === 1);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    expect(running(ctx)).toHaveLength(1);
    expect(ctx.app.coordinator.waitingReason(ctx.taskId)).toBe(
      "Waiting: 1 of 1 work sessions in use (Max concurrent work sessions)",
    );
    expect(ctx.app.coordinator.waitingTasks()[ctx.taskId]).toBe(
      "Waiting: 1 of 1 work sessions in use (Max concurrent work sessions)",
    );
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("a stale lead reason does not hide a worker's reason", async () => {
    const ctx = await fixture({ delegate: true, delay: 1500 });
    ctx.app.settings.update({ maxLeadWorkerAgents: 1 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    const held = (ctx.app.coordinator as unknown as { held: Map<string, Map<string, string>> })
      .held;
    const workerReasons = held.get(ctx.taskId)!;
    held.set(ctx.taskId, new Map([["lead", "Waiting: stale lead reason"], ...workerReasons]));
    await until(
      () => ctx.app.coordinator.waitingReason(ctx.taskId) !== "Waiting: stale lead reason",
    );
    expect(ctx.app.coordinator.waitingReason(ctx.taskId)).toBe(
      "Waiting: 1 of 1 work sessions in use (Max concurrent work sessions)",
    );
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("login cap holds only that login", async () => {
    const ctx = await fixture({ delegate: true, delay: 3000 });
    const profile = ctx.app.repos
      .listRuntimeProfiles()
      .find((candidate) => candidate.runtime === "codex" && candidate.isDefault)!;
    ctx.app.repos.updateRuntimeProfile(profile.id, { label: "Work", maxSessions: 1 });
    const [codexAgent, opencodeAgent] = ctx.behavior.workers;
    ctx.behavior.workers = [codexAgent!, codexAgent!, opencodeAgent!];
    ctx.app.settings.update({ maxLeadWorkerAgents: 3 });
    await ctx.app.coordinator.start(ctx.taskId);
    let seen: { agents: string[]; reason: string | null } | null = null;
    await until(() => {
      const agents = running(ctx).map((worker) => worker.input.agentId);
      const reason = ctx.app.coordinator.waitingReason(ctx.taskId);
      if (agents.length !== 2 || reason === null) return false;
      seen = { agents, reason };
      return true;
    });
    const { agents, reason } = seen!;
    // The capped login runs one session; the other runtime is not held back by it.
    expect(agents).toContain(opencodeAgent);
    expect(agents.filter((agent) => agent === codexAgent)).toHaveLength(1);
    expect(reason).toBe('Waiting: account full — Codex "Work" (1 of 1; Max agents per account)');
    expect(ctx.behavior.peak).toBeLessThanOrEqual(2);
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("usage limit pauses the login and resumes the same assignment", async () => {
    const ctx = await fixture({ delegate: true, delay: 50, usageLimitInMs: 800 });
    const [codexAgent] = ctx.behavior.workers;
    ctx.behavior.workers = [codexAgent!];
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.repos.listLoginHolds().length > 0);
    expect(ctx.app.repos.listLoginHolds()[0]!.accountKey).toMatch(/^codex:/);
    const held = ctx.app.coordinator.context(ctx.taskId)!;
    expect(held.workers[0]!.dispatchState).toBe("queued");
    expect(held.repairs).toBe(0);
    expect(held.workers[0]!.retries).toBe(0);
    expect(held.workers[0]!.attemptFailures).toEqual([]);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    expect(ctx.app.coordinator.waitingReason(ctx.taskId)).toMatch(
      /^Waiting: Codex login "[^"]+" reached its usage limit; resumes at /,
    );
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.app.repos.listLoginHolds()).toEqual([]);
    // The same assignment ran again in the same folder, on top of its partial work.
    const [first, second] = ctx.behavior.workerTurns!;
    expect(second!.cwd).toBe(first!.cwd);
    expect(second!.found).toBe("partial\n");
  });

  it("a usage limit without a reset time waits until the user clears it", async () => {
    const ctx = await fixture({ delegate: true, delay: 50, usageLimitInMs: null });
    const [codexAgent] = ctx.behavior.workers;
    ctx.behavior.workers = [codexAgent!];
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    expect(ctx.app.coordinator.waitingReason(ctx.taskId)).toMatch(
      /reached its usage limit; resumes when you click Resume now$/,
    );
    // The waiting box names the step whose worker waits.
    const [wait] = ctx.app.coordinator.usageWaits(ctx.taskId);
    expect(wait).toMatchObject({ who: "worker", provider: "Codex", until: null, checkedAt: null });
    expect(wait!.stepNumber).toBeGreaterThan(0);
    expect(wait!.stepTitle).toBeTruthy();
    const holds = (await (await fetch(`${ctx.origin}/api/login-holds`)).json()) as Array<{
      accountKey: string;
      until: string | null;
    }>;
    expect(holds).toHaveLength(1);
    expect(holds[0]!.accountKey).toMatch(/^codex:/);
    expect(holds[0]!.until).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(ctx.behavior.workerTurns).toHaveLength(1);
    const cleared = await fetch(
      `${ctx.origin}/api/login-holds/${encodeURIComponent(holds[0]!.accountKey)}`,
      { method: "DELETE" },
    );
    expect(cleared.status).toBe(204);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.behavior.workerTurns).toHaveLength(2);
  });

  it("a lead turn that hits a usage limit runs again after the reset, uncounted", async () => {
    const ctx = await fixture({ leadUsageLimitInMs: 800 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.repos.listLoginHolds().length > 0);
    const held = ctx.app.coordinator.context(ctx.taskId)!;
    expect(held.corrections).toBe(0);
    expect(held.noProgress).toBe(0);
    expect(held.repairs).toBe(0);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    expect(ctx.app.coordinator.waitingReason(ctx.taskId)).toMatch(
      /^Waiting: Codex login "[^"]+" reached its usage limit; resumes at /,
    );
    expect(ctx.behavior.leadTurns).toBe(1);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.behavior.leadTurns).toBeGreaterThan(1);
    const kinds = ctx.app.coordinator.core.history(ctx.taskId).map((entry) => entry.kind);
    expect(kinds).toContain("login_usage_limit");
    expect(kinds).not.toContain("answer_rejected");
  });

  it("a lead turn that hits a usage limit with no reset time says it waits, and runs after Resume now", async () => {
    const ctx = await fixture({ leadUsageLimitInMs: null });
    // What the open task page would see each time Kith tells it the task changed.
    const seen: (string | null)[] = [];
    const append = ctx.app.coordinator.events.append.bind(ctx.app.coordinator.events);
    vi.spyOn(ctx.app.coordinator.events, "append").mockImplementation((type, input) => {
      const result = append(type, input);
      if ((input?.payload as { workflowChanged?: boolean } | undefined)?.workflowChanged)
        seen.push(ctx.app.coordinator.waitingReason(ctx.taskId));
      return result;
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.repos.listLoginHolds().length > 0);
    await until(() => ctx.app.coordinator.waitingReason(ctx.taskId) !== null);
    expect(ctx.app.coordinator.waitingReason(ctx.taskId)).toMatch(
      /^Waiting: Codex login "[^"]+" reached its usage limit; resumes when you click Resume now/,
    );
    // The page is told after the reason is set, so it shows it without a reload.
    await until(() => seen.some((reason) => reason?.includes("reached its usage limit") ?? false));
    expect(ctx.behavior.leadTurns).toBe(1);
    const [hold] = ctx.app.repos.listLoginHolds();
    const cleared = await fetch(
      `${ctx.origin}/api/login-holds/${encodeURIComponent(hold!.accountKey)}`,
      { method: "DELETE" },
    );
    expect(cleared.status).toBe(204);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.behavior.leadTurns).toBeGreaterThan(1);
  });

  it("the waiting box names who waits on which login, and says when Resume now found it still used up", async () => {
    const ctx = await fixture({ leadUsageLimitInMs: null, leadUsageLimitTurns: 2 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.usageWaits(ctx.taskId).length > 0);
    const [wait] = ctx.app.coordinator.usageWaits(ctx.taskId);
    expect(wait).toMatchObject({
      who: "lead",
      stepNumber: null,
      provider: "Codex",
      until: null,
      checkedAt: null,
    });
    expect(wait!.agent).toMatch(/^Codex/);
    expect(wait!.login).toBeTruthy();
    const resume = () =>
      fetch(`${ctx.origin}/api/login-holds/${encodeURIComponent(wait!.accountKey)}`, {
        method: "DELETE",
      });
    expect((await resume()).status).toBe(204);
    // The login is still used up: the lead is refused again, and the box says it checked.
    await until(() => ctx.app.coordinator.usageWaits(ctx.taskId)[0]?.checkedAt != null);
    expect(ctx.behavior.leadTurns).toBe(2);
    const context = (await (
      await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/context`)
    ).json()) as {
      lead?: { usageWaits?: unknown[] };
      usageWaits?: unknown[];
    };
    expect(JSON.stringify(context)).toContain('"checkedAt":"');
    expect((await resume()).status).toBe(204);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.app.coordinator.usageWaits(ctx.taskId)).toEqual([]);
  });

  it("a selection without a profile resolves to the default profile, so one login has one key", async () => {
    const ctx = await fixture();
    const profile = ctx.app.repos
      .listRuntimeProfiles()
      .find((candidate) => candidate.runtime === "codex" && candidate.isDefault)!;
    const selection = ctx.app.agents.resolveSelection({
      runtime: "codex",
      profileId: null,
    } as never);
    expect(selection.profileId).toBe(profile.id);
    const execution = {
      taskId: ctx.taskId,
      generation: ctx.app.coordinator.core.get(ctx.taskId)!.generation,
      role: "supervisor",
      workerId: null,
    } as unknown as Parameters<typeof ctx.app.coordinator.pauseLogin>[0];
    ctx.app.coordinator.pauseLogin(
      execution,
      selection,
      { resetsAt: null },
      "Usage limit reached.",
    );
    const [hold] = ctx.app.repos.listLoginHolds();
    expect(hold!.accountKey).toBe(accountKeyOf(selection));
    expect(
      decideSlot(
        { taskId: ctx.taskId, accountKey: accountKeyOf(selection), kind: "agent" },
        [],
        ctx.app.coordinator.slotLimits(),
        new Date(),
      ),
    ).toEqual({ ok: false, reason: "usage-hold", until: null });
  });
});
