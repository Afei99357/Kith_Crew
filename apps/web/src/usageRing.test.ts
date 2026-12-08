import { describe, expect, it } from "vitest";
import { ringState, swapWarn } from "./usageRing.js";

describe("usage rings", () => {
  it("turn amber only above 90%", () => {
    expect(ringState(90, 100)).toEqual({ percent: 90, warn: false });
    expect(ringState(91, 100)).toEqual({ percent: 91, warn: true });
    expect(ringState(15.4, 93.4).warn).toBe(false);
  });
  it("stay within 0–100 and treat an unknown total as empty", () => {
    expect(ringState(120, 100)).toEqual({ percent: 100, warn: true });
    expect(ringState(5, 0)).toEqual({ percent: 0, warn: false });
  });
  it("swap warns past 1 GiB", () => {
    expect(swapWarn(1.1 * 1024 * 1024)).toBe(false);
    expect(swapWarn(1024 ** 3 + 1)).toBe(true);
  });
});
