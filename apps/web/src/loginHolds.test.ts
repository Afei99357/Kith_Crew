import type { LoginHold, RuntimeProfile } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { holdForProfile, holdForRuntime, holdMessage, parseLimit } from "./loginHolds.js";

const hold = (accountKey: string, until: string | null = null): LoginHold => ({
  accountKey,
  until,
  reason: "usage limit",
  createdAt: "2026-01-01T00:00:00Z",
});
const profile = (id: string, runtime: "codex" | "claude", isDefault: boolean) =>
  ({ id, runtime, isDefault }) as RuntimeProfile;

describe("login holds on screen", () => {
  const profiles = [
    profile("a", "codex", true),
    profile("b", "codex", false),
    profile("c", "claude", true),
  ];
  it("maps runtime:default to the default account only", () => {
    const holds = [hold("codex:default")];
    expect(holdForProfile(holds, profiles[0]!, "a")).toBe(holds[0]);
    expect(holdForProfile(holds, profiles[1]!, "a")).toBeNull();
    expect(holdForProfile(holds, profiles[2]!, "c")).toBeNull();
  });
  it("matches an explicit profile id and finds a runtime's hold", () => {
    const holds = [hold("codex:b")];
    expect(holdForProfile(holds, profiles[1]!, "a")).toBe(holds[0]);
    expect(holdForRuntime(holds, "codex", profiles)).toBe(holds[0]);
    expect(holdForRuntime(holds, "claude", profiles)).toBeNull();
  });
  it("words the message with or without a reset time", () => {
    const until = new Date(2026, 0, 1, 13, 5).toISOString();
    expect(holdMessage(hold("x", until), new Date(2026, 0, 1, 9, 0))).toBe(
      "Paused: usage limit reached; resumes at 1:05 PM",
    );
    expect(holdMessage(hold("x"))).toBe(
      "Paused: usage limit reached; resumes when you click Resume now",
    );
  });
  it("parses limits", () => {
    expect(parseLimit("", 1, 16)).toBeNull();
    expect(parseLimit(" 4 ", 1, 16)).toBe(4);
    expect(parseLimit("0", 1, 16)).toBeUndefined();
    expect(parseLimit("17", 1, 16)).toBeUndefined();
    expect(parseLimit("1.5", 1, 16)).toBeUndefined();
  });
});
