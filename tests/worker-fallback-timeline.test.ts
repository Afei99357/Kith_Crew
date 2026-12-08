import type { TimelineItem } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, restart, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;

async function history(ctx: Ctx): Promise<TimelineItem[]> {
  const page = (await (
    await fetch(
      `http://127.0.0.1:${ctx.app.server.port}/api/lead/tasks/${ctx.taskId}/history?view=timeline&limit=200`,
    )
  ).json()) as { items: TimelineItem[] };
  return page.items;
}

describe("worker fallback in What happened", () => {
  it("a switch is a row with the fact's place in the history", async () => {
    const ctx = await fixture(
      { delegate: true, delay: 50, usageLimitInMs: null, secondAgentLeads: true },
      { workerFallback: { enabled: true, order: [] } },
    );
    ctx.behavior.workers = [ctx.behavior.workers![0]!];
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const rows = (await history(ctx)).filter((item) => item.kind === "worker_switched");
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row!.id).toMatch(/^switch:/);
    expect(row!.tone).toBe("plan");
    expect(typeof row!.journalId).toBe("number");
    // The step is a token the page resolves against the plan; the new agent is named as elsewhere.
    expect(row!.title).toMatch(
      /^\{\{Step:[^}]+\}\} · Codex reached its usage limit — Second worker continues this step \(agent fallback\)$/,
    );
    expect(row!.short).toBe(
      "The changes Codex made so far are kept. Not counted as a failed attempt.",
    );
    const generation = ctx.app.coordinator.core.get(ctx.taskId)!.generation;
    ctx.app.coordinator.workflows.mutate(ctx.taskId, generation, (state) => {
      state.workers[0]!.agentSwitches = [];
    });
    expect((await history(ctx)).find((item) => item.id === row!.id)).toEqual(row);
  });

  it("keeps the exhausted fallback and the lead’s decision after completion and restart", async () => {
    const ctx = await fixture(
      {
        delegate: true,
        delay: 50,
        usageLimitInMs: null,
        usageLimitTurns: 2,
        thirdAgentLeads: true,
      },
      { workerFallback: { enabled: true, order: [] } },
    );
    ctx.behavior.workers = [ctx.behavior.workers![0]!];
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () => !!ctx.app.coordinator.context(ctx.taskId)!.workers[0]?.fallbackExhausted?.answered,
    );
    const row = (await history(ctx)).find((item) => item.kind === "worker_fallback_exhausted");
    expect(row).toBeDefined();
    expect(row!.id).toMatch(/^exhausted:/);
    expect(row!.tone).toBe("warn");
    expect(typeof row!.journalId).toBe("number");
    expect(row!.title).toMatch(
      /^\{\{Step:[^}]+\}\} · OpenCode reached its usage limit — no other worker could start$/,
    );
    expect(row!.short).toBe(
      "Tried: Codex (login used up), OpenCode (login used up). The lead was told.",
    );
    const second = ctx.app.repos
      .listLoginHolds()
      .find((hold) => hold.accountKey.startsWith("opencode:"))!;
    const unhold = await fetch(
      `${ctx.origin}/api/login-holds/${encodeURIComponent(second.accountKey)}`,
      { method: "DELETE" },
    );
    expect(unhold.status).toBe(204);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady).toBe(true);
    expect(state.workers[0]!.fallbackExhausted).toBeNull();
    await restart(ctx);
    const reloaded = await history(ctx);
    expect(reloaded.find((item) => item.kind === "worker_fallback_exhausted")).toEqual(row);
    const wait = reloaded.find((item) => item.title === "Lead chose to wait for the login")!;
    expect(wait.short).toBeTruthy();
    expect(wait.journalId).toBeGreaterThan(row!.journalId!);
    const resumed = reloaded.find((item) => item.kind === "worker_started")!;
    expect(resumed.journalId).toBeGreaterThan(wait.journalId!);

    expect(reloaded.some((item) => item.title === "keep_waiting")).toBe(false);
  });
});
