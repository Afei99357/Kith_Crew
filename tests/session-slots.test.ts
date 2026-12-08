import { describe, expect, it } from "vitest";
import {
  decideSlot,
  type RunningSession,
  type SlotLimits,
} from "../apps/server/src/orchestration/session-slots.js";

const now = new Date("2026-11-15T12:00:00.000Z");

function limits(overrides: Partial<SlotLimits> = {}): SlotLimits {
  return {
    maxLeadWorkerAgents: 2,
    loginCap: () => null,
    hold: () => null,
    helperCap: () => 4,
    ...overrides,
  };
}

const request = { taskId: "task-new", accountKey: "claude:default", kind: "agent" as const };

describe("decideSlot", () => {
  it("allows when under every limit", () => {
    const running: RunningSession[] = [
      { taskId: "task-1", accountKey: "codex:default", kind: "agent" },
    ];
    expect(decideSlot(request, running, limits(), now)).toEqual({ ok: true });
  });

  it("global limit counts every task and provider", () => {
    const running: RunningSession[] = [
      { taskId: "task-1", accountKey: "claude:default", kind: "agent" },
      { taskId: "task-2", accountKey: "codex:default", kind: "agent" },
    ];
    expect(decideSlot(request, running, limits({ maxLeadWorkerAgents: 2 }), now)).toEqual({
      ok: false,
      reason: "global",
      limit: 2,
      running: 2,
      holders: ["task-1", "task-2"],
    });
  });

  it("login cap applies only to that login", () => {
    const running: RunningSession[] = [
      { taskId: "task-1", accountKey: "claude:default", kind: "agent" },
    ];
    const cap = limits({
      maxLeadWorkerAgents: 4,
      loginCap: (key) => (key === "claude:default" ? 1 : null),
    });

    expect(decideSlot(request, running, cap, now)).toEqual({
      ok: false,
      reason: "login",
      limit: 1,
      running: 1,
      holders: ["task-1"],
    });
    expect(decideSlot({ ...request, accountKey: "codex:default" }, running, cap, now)).toEqual({
      ok: true,
    });
  });

  it("usage hold blocks until it expires", () => {
    const future = new Date(now.getTime() + 60_000).toISOString();
    const heldLimits = (until: string | null) =>
      limits({ hold: (key) => (key === "claude:default" ? { until } : null) });

    expect(decideSlot(request, [], heldLimits(future), now)).toEqual({
      ok: false,
      reason: "usage-hold",
      until: future,
    });

    expect(decideSlot(request, [], heldLimits(future), new Date(now.getTime() + 120_000))).toEqual({
      ok: true,
    });

    expect(decideSlot(request, [], heldLimits(null), now)).toEqual({
      ok: false,
      reason: "usage-hold",
      until: null,
    });
  });

  it("an unreadable hold time keeps the login held", () => {
    const decision = decideSlot(
      request,
      [],
      limits({ hold: () => ({ until: "not a time" }) }),
      now,
    );
    expect(decision).toEqual({ ok: false, reason: "usage-hold", until: "not a time" });
  });

  it("a usage hold wins over a full Agents at once", () => {
    const running: RunningSession[] = [
      { taskId: "task-1", accountKey: "codex:default", kind: "agent" },
    ];
    const decision = decideSlot(
      request,
      running,
      limits({ maxLeadWorkerAgents: 1, hold: () => ({ until: null }) }),
      now,
    );
    expect(decision).toEqual({ ok: false, reason: "usage-hold", until: null });
  });

  it("does not evict when limit drops below running", () => {
    const running: RunningSession[] = [
      { taskId: "task-1", accountKey: "claude:default", kind: "agent" },
      { taskId: "task-2", accountKey: "codex:default", kind: "agent" },
      { taskId: "task-3", accountKey: "claude:default", kind: "agent" },
    ];
    const decision = decideSlot(request, running, limits({ maxLeadWorkerAgents: 1 }), now);
    expect(decision).toEqual({
      ok: false,
      reason: "global",
      limit: 1,
      running: 3,
      holders: ["task-1", "task-2", "task-3"],
    });
  });
});

describe("decideSlot by session kind", () => {
  it("helper does not count toward max lead & worker agents", () => {
    const running: RunningSession[] = [
      { taskId: "t", accountKey: "claude:default", kind: "helper" },
    ];
    expect(
      decideSlot(
        { taskId: "t", accountKey: "codex:default", kind: "agent" },
        running,
        limits({ maxLeadWorkerAgents: 1 }),
        now,
      ),
    ).toEqual({ ok: true });
  });
  it("helper counts toward the account cap", () => {
    const running: RunningSession[] = [
      { taskId: "t", accountKey: "claude:default", kind: "helper" },
    ];
    expect(
      decideSlot(
        { taskId: "t", accountKey: "claude:default", kind: "agent" },
        running,
        limits({ loginCap: () => 1 }),
        now,
      ),
    ).toMatchObject({ ok: false, reason: "login", running: 1, limit: 1 });
  });
  it("helper are capped per task", () => {
    const running: RunningSession[] = Array.from({ length: 4 }, () => ({
      taskId: "t",
      accountKey: "x:default",
      kind: "helper" as const,
    }));
    expect(
      decideSlot(
        { taskId: "t", accountKey: "y:default", kind: "helper" },
        running,
        limits({ helperCap: () => 4 }),
        now,
      ),
    ).toMatchObject({ ok: false, reason: "task-helper", running: 4, limit: 4 });
    expect(
      decideSlot(
        { taskId: "u", accountKey: "y:default", kind: "helper" },
        running,
        limits({ helperCap: () => 4 }),
        now,
      ).ok,
    ).toBe(true);
  });
  it("helper ignores the lead & worker limit even when it is full", () => {
    const running: RunningSession[] = [{ taskId: "t", accountKey: "x:default", kind: "agent" }];
    expect(
      decideSlot(
        { taskId: "t", accountKey: "y:default", kind: "helper" },
        running,
        limits({ maxLeadWorkerAgents: 1 }),
        now,
      ),
    ).toEqual({ ok: true });
  });
  it("a usage hold blocks helpers too", () => {
    const held = limits({ hold: () => ({ until: null }) });
    expect(
      decideSlot({ taskId: "t", accountKey: "y:default", kind: "helper" }, [], held, now),
    ).toEqual({
      ok: false,
      reason: "usage-hold",
      until: null,
    });
  });
});
