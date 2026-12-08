import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { accountKeyOf } from "../apps/server/src/orchestration/session-slots.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

type Fixture = Awaited<ReturnType<typeof fixture>>;

function switchFacts(ctx: Fixture) {
  return ctx.app.coordinator.core.database.raw
    .prepare(
      "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'lead_agent_changed' ORDER BY id",
    )
    .all(ctx.taskId)
    .map((row) => JSON.parse(String(row.payload_json)));
}

function hold(ctx: Fixture, agentId: string) {
  const selection = ctx.app.agents.selectionOf(ctx.app.agents.get(agentId));
  ctx.app.repos.setLoginHold({
    accountKey: accountKeyOf(selection),
    until: null,
    reason: "Fixture usage limit",
    createdAt: new Date().toISOString(),
  });
}

describe("lead login fallback", () => {
  it.each(["mid-turn", "already held"])("hands off the lead when its login is %s", async (mode) => {
    const ctx = await fixture(mode === "mid-turn" ? { leadUsageLimitInMs: null } : {}, {
      agentFallback: { enabled: true, order: [] },
    });
    const replacement = ctx.behavior.workers[1]!;
    if (mode === "already held") hold(ctx, ctx.leadId);
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.repairs).toBe(0);
    const policy = ctx.app.coordinator.core.get(ctx.taskId)!.policy;
    expect(policy.leadAgentId).toBe(replacement);
    expect(policy.leadSelection?.runtime).toBe("opencode");
    expect(ctx.app.repos.getTask(ctx.taskId)?.agentId).toBe(replacement);
    expect(switchFacts(ctx)).toEqual([
      expect.objectContaining({ from: ctx.leadId, to: replacement, by: "fallback" }),
    ]);
    const runs = ctx.app.repos.listAttempts(ctx.taskId);
    expect(runs.some((attempt) => attempt.state === "interrupted")).toBe(mode === "mid-turn");
    const starts = ctx.behavior.sessionInputs ?? [];
    const old = starts.find((item) => item.selection.runtime === "codex");
    const next = starts.find((item) => item.selection.runtime === "opencode");
    expect(Boolean(old)).toBe(mode === "mid-turn");
    expect(next?.cwd).toBe(state.workspace?.path);
    expect(next?.resumeSession).toBeUndefined();
  });

  it("the agent the lead falls back to runs with the model chosen for it in the task", async () => {
    const ctx = await fixture({ sessionInputs: [] });
    const replacement = ctx.behavior.workers[1]!;
    // Not a worker (no delegation): it is in the task only as a fallback agent, with its own
    // choice, the same kind of choice a worker gets.
    const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        policy: {
          leadAgentId: ctx.leadId,
          continueAutomatically: true,
          agentFallback: { enabled: true, order: [replacement] },
          workerModels: {
            [replacement]: { provider: null, model: null, reasoningEffort: "high" },
          },
        },
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    hold(ctx, ctx.leadId);
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const policy = ctx.app.coordinator.core.get(ctx.taskId)!.policy;
    expect(policy.leadAgentId).toBe(replacement);
    expect(policy.leadSelection?.reasoningEffort).toBe("high");
    const next = (ctx.behavior.sessionInputs ?? []).filter(
      (item) => item.selection.runtime === "opencode",
    );
    expect(next.length).toBeGreaterThan(0);
    for (const input of next) expect(input.selection.reasoningEffort).toBe("high");
  });

  it("an agent only in the fallback list, with no model saved for it, runs with its own default", async () => {
    const ctx = await fixture({ sessionInputs: [] });
    const replacement = ctx.behavior.workers[1]!;
    const own = ctx.app.agents.selectionOf(ctx.app.agents.get(replacement));
    const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        policy: {
          leadAgentId: ctx.leadId,
          continueAutomatically: true,
          agentFallback: { enabled: true, order: [replacement] },
          workerModels: {},
        },
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    hold(ctx, ctx.leadId);
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const policy = ctx.app.coordinator.core.get(ctx.taskId)!.policy;
    expect(policy.leadAgentId).toBe(replacement);
    expect(policy.leadSelection).toMatchObject({
      runtime: own.runtime,
      provider: own.provider,
      model: own.model,
      reasoningEffort: own.reasoningEffort,
    });
    const next = (ctx.behavior.sessionInputs ?? []).filter(
      (item) => item.selection.runtime === own.runtime,
    );
    expect(next.length).toBeGreaterThan(0);
    for (const input of next) {
      expect(input.selection.model).toBe(own.model);
      expect(input.selection.reasoningEffort).toBe(own.reasoningEffort);
    }
  });

  it("lists choices and allows a one-time switch while automatic fallback is off", async () => {
    const ctx = await fixture({ leadUsageLimitInMs: null });
    const replacement = ctx.behavior.workers[1]!;
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.usageWaits(ctx.taskId).length > 0);
    expect(ctx.app.coordinator.usageWaits(ctx.taskId)[0]?.alternatives).toContainEqual(
      expect.objectContaining({ agentId: replacement, available: true }),
    );
    hold(ctx, replacement);
    const path = `/api/lead/tasks/${ctx.taskId}/switch-agent`;
    expect((await ctx.call(path, { role: "lead", agentId: replacement })).status).toBe(400);
    ctx.app.coordinator.resumeLogin(
      accountKeyOf(ctx.app.agents.selectionOf(ctx.app.agents.get(replacement))),
    );
    expect((await ctx.call(path, { role: "lead", agentId: replacement })).status).toBe(200);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    const policy = ctx.app.coordinator.core.get(ctx.taskId)!.policy;
    expect(policy.leadAgentId).toBe(replacement);
    expect(policy.workerFallback.enabled).toBe(false);
    // A button switch is recorded as yours, not as agent fallback.
    expect(switchFacts(ctx)).toEqual([expect.objectContaining({ to: replacement, by: "user" })]);
    const stale = await ctx.call(path, { role: "lead", agentId: replacement });
    expect(stale.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(stale.body)).toContain("INVALID_STATE_TRANSITION");
  });

  it("resumes interrupted implementation in the same project folder and keeps partial changes", async () => {
    const ctx = await fixture(
      { interruptImplementation: true },
      {
        workspace: "project",
        agentFallback: { enabled: true, order: [] },
      },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.repairs).toBe(0);
    expect(readFileSync(join(state.workspace!.path, "partial.txt"), "utf8")).toBe("preserved\n");
    const writers = ctx.behavior.sessionInputs?.filter((input) => !input.readOnly);
    expect(writers?.map((input) => input.selection.runtime)).toEqual(["codex", "opencode"]);
    expect(new Set(writers?.map((input) => input.cwd))).toEqual(new Set([state.workspace!.path]));
    const response = await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/messages?limit=100`);
    const chat = (await response.json()) as {
      items: Array<{ agentId: string; leadModel?: { runtime: string; model: string | null } }>;
    };
    expect(chat.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: ctx.leadId,
          leadModel: expect.objectContaining({ runtime: "codex" }),
        }),
        expect.objectContaining({
          agentId: ctx.behavior.workers[1],
          leadModel: { runtime: "opencode", model: "fake-model" },
        }),
      ]),
    );
  });

  it("inherits a project's fallback preference on new task creation", async () => {
    const ctx = await fixture();
    const agentFallback = { enabled: true, order: [ctx.behavior.workers[1]!] };
    ctx.app.repos.updateProject(ctx.project.id, { agentFallback });
    const result = await ctx.call("/api/lead/tasks", {
      task: { projectId: ctx.project.id, title: "Use project fallback", prompt: "Do the work." },
      policy: { leadAgentId: ctx.leadId },
    });
    expect(result.status).toBe(201);
    expect(
      ctx.app.coordinator.core.get((result.body as { id: string }).id)?.policy.agentFallback,
    ).toEqual(agentFallback);
  });
});
