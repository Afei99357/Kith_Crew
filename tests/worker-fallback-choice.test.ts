import { describe, expect, it } from "vitest";
import {
  chooseFallback,
  type FallbackCandidate,
} from "../apps/server/src/orchestration/worker-fallback.js";

const cand = (agentId: string, over: Partial<FallbackCandidate> = {}): FallbackCandidate => ({
  agentId,
  accountKey: `codex:${agentId}`,
  enabled: true,
  configured: true,
  ...over,
});

describe("chooseFallback", () => {
  it("picks the first agent in order that can start", () => {
    const r = chooseFallback({
      order: ["b", "c"],
      candidates: [cand("a"), cand("b"), cand("c")],
      fromAgentId: "a",
      tried: [],
      heldAccounts: new Set(),
    });
    expect(r).toEqual({ agentId: "b", refused: [] });
  });

  it("skips an agent on a held login, including the lead's agent on the same login", () => {
    const r = chooseFallback({
      order: ["b", "c"],
      candidates: [
        cand("a", { accountKey: "codex:p1" }),
        cand("b", { accountKey: "codex:p1" }),
        cand("c"),
      ],
      fromAgentId: "a",
      tried: [],
      heldAccounts: new Set(["codex:p1"]),
    });
    expect(r.agentId).toBe("c");
    expect(r.refused).toEqual([{ agentId: "b", why: "login used up" }]);
  });

  it("skips disabled, unconfigured and already-tried agents with their reason", () => {
    const r = chooseFallback({
      order: ["b", "c", "d"],
      candidates: [
        cand("a"),
        cand("b", { enabled: false }),
        cand("c", { configured: false }),
        cand("d"),
      ],
      fromAgentId: "a",
      tried: ["d"],
      heldAccounts: new Set(),
    });
    expect(r.agentId).toBeNull();
    expect(r.refused).toEqual([
      { agentId: "b", why: "not enabled" },
      { agentId: "c", why: "not set up" },
      { agentId: "d", why: "already tried" },
    ]);
  });

  it("never returns the agent that just ran out", () => {
    const r = chooseFallback({
      order: ["a"],
      candidates: [cand("a")],
      fromAgentId: "a",
      tried: [],
      heldAccounts: new Set(),
    });
    expect(r).toEqual({ agentId: null, refused: [] });
  });

  it("uses the worker list order when the setting's order is empty", () => {
    const r = chooseFallback({
      order: [],
      candidates: [cand("a"), cand("c"), cand("b")],
      fromAgentId: "a",
      tried: [],
      heldAccounts: new Set(),
    });
    expect(r.agentId).toBe("c");
  });
});
