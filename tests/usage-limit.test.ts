import { afterEach, describe, expect, it, vi } from "vitest";
import {
  codexExhaustedSnapshot,
  tryAgainAt,
  type UsageLimitProvider,
  usageLimitOf,
} from "../apps/server/src/orchestration/usage-limit.js";
import fixtures from "./fixtures/usage-limits.json";

type Fixture = {
  provider: UsageLimitProvider;
  evidence: "confirmed" | "pattern";
  message: string;
  payload?: Record<string, unknown>;
  resetsAt?: string | null;
  resetsInMs?: number;
};

afterEach(() => {
  vi.useRealTimers();
});

describe("usageLimitOf", () => {
  for (const fixture of fixtures as Fixture[]) {
    it(`${fixture.provider} (${fixture.evidence}): ${fixture.message.slice(0, 50)}`, () => {
      const now = new Date("2025-11-15T12:00:00.000Z");
      vi.useFakeTimers({ now });
      const expected =
        fixture.resetsInMs !== undefined
          ? new Date(now.getTime() + fixture.resetsInMs).toISOString()
          : (fixture.resetsAt ?? null);
      expect(usageLimitOf(fixture.message, fixture.payload, fixture.provider)).toEqual({
        resetsAt: expected,
      });
    });
  }

  it("takes an adapter's normalized usageLimit as is", () => {
    expect(
      usageLimitOf("failed", { usageLimit: { resetsAt: "2025-11-15T18:00:00.000Z" } }),
    ).toEqual({ resetsAt: "2025-11-15T18:00:00.000Z" });
    expect(
      usageLimitOf("failed", { usageLimit: { resetsAt: "2025-11-15T19:00:00+01:00" } }),
    ).toEqual({ resetsAt: "2025-11-15T18:00:00.000Z" });
    expect(usageLimitOf("failed", { usageLimit: { resetsAt: "soon" } })).toEqual({
      resetsAt: null,
    });
  });

  it("does not take a tool's or the model's words for the provider's limit", () => {
    for (const provider of ["claude", "codex", "opencode", "pi", "acp"] as const) {
      expect(usageLimitOf("GitHub API rate limit reached", undefined, provider)).toBeNull();
      expect(
        usageLimitOf("Tool failed: quota exceeded for bucket", undefined, provider),
      ).toBeNull();
      expect(
        usageLimitOf(
          "Done. Note: if you see 'usage limit reached' from the API, wait and retry.",
          undefined,
          provider,
        ),
      ).toBeNull();
    }
    // Without a provider, text never counts; only structured signals do.
    expect(usageLimitOf("You're out of extra usage")).toBeNull();
  });

  it("ignores failures that are not usage limits", () => {
    expect(usageLimitOf("Runtime process exited before responding.")).toBeNull();
    expect(usageLimitOf("TypeError: Cannot read properties of undefined")).toBeNull();
    expect(
      usageLimitOf("Codex turn failed", {
        turn: { error: { message: "bad", codexErrorInfo: "badRequest" } },
      }),
    ).toBeNull();
    // An allowed rate-limit update is not a limit.
    expect(
      usageLimitOf("failed", { rateLimitInfo: { status: "allowed", resetsAt: 1763229600 } }),
    ).toBeNull();
  });
});

describe("Codex's reset time", () => {
  // The real error (2026-11-20 02:57:54Z): the limits that came with it are the "premium"
  // bucket, which has no windows.
  const message =
    "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 10:59 PM.";
  const error = { message, codexErrorInfo: "usageLimitExceeded" };
  const premium = {
    limitId: "premium",
    primary: null,
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: "0" },
  };
  const codexBucket = (used: number) => ({
    limitId: "codex",
    primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 1795200845 },
    secondary: { usedPercent: 92, windowDurationMins: 10080, resetsAt: 1795487709 },
  });

  it("comes from the used-up bucket Codex reports when asked", () => {
    const read = {
      rateLimits: premium,
      rateLimitsByLimitId: { premium, codex: codexBucket(100) },
    };
    const limit = usageLimitOf(
      message,
      { error, rateLimits: codexExhaustedSnapshot(read) },
      "codex",
    );
    expect(limit).toEqual({ resetsAt: new Date(1795200845 * 1000).toISOString() });
  });

  it("falls back to the time in Codex's message when no window is used up", () => {
    vi.useFakeTimers();
    const now = new Date(2026, 10, 19, 21, 57, 54); // 9:57 PM local
    vi.setSystemTime(now);
    const read = { rateLimits: premium, rateLimitsByLimitId: { codex: codexBucket(8) } };
    expect(codexExhaustedSnapshot(read)).toEqual(premium);
    const limit = usageLimitOf(message, { error, rateLimits: premium }, "codex");
    expect(limit?.resetsAt).toBe(new Date(2026, 10, 19, 22, 59).toISOString());
  });

  it("is the next time that clock time comes, and null without one", () => {
    const late = new Date(2026, 10, 19, 23, 30);
    expect(tryAgainAt("try again at 10:59 PM.", late)).toBe(
      new Date(2026, 10, 20, 22, 59).toISOString(),
    );
    expect(tryAgainAt("try again at 12:05 AM", late)).toBe(
      new Date(2026, 10, 20, 0, 5).toISOString(),
    );
    expect(tryAgainAt("try again later", late)).toBeNull();
  });

  it("reads a weekly limit's date (the real 2026-11-20 error)", () => {
    const text =
      "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 23rd, 2026 9:35 PM.";
    const now = new Date(2026, 10, 20, 10, 30);
    expect(tryAgainAt(text, now)).toBe(new Date(2026, 10, 23, 21, 35).toISOString());
    expect(tryAgainAt("try again at Dec 1st, 2026 12:05 AM", now)).toBe(
      new Date(2026, 11, 1, 0, 5).toISOString(),
    );
  });
});
