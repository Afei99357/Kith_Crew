import { describe, expect, it } from "vitest";
import { relativeTime } from "./readable.js";

describe("how long ago", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  const ago = (ms: number) => relativeTime(new Date(now - ms).toISOString(), now);
  it("reads the same everywhere it is shown", () => {
    expect(ago(20_000)).toBe("just now");
    expect(ago(5 * 60_000)).toBe("5 min ago");
    expect(ago(3 * 3_600_000)).toBe("3 h ago");
    expect(ago(3 * 86_400_000)).toBe("3 days ago");
  });
  it("is empty when the time is unknown", () => {
    expect(relativeTime(null, now)).toBe("");
    expect(relativeTime("not a date", now)).toBe("");
  });
});
