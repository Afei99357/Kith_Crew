import { describe, expect, it } from "vitest";
import { overflowTitle } from "./overflowTitle.js";

describe("overflowTitle", () => {
  it("gives the full text only when it is wider than the space shown", () => {
    const text = "opencode/OpenCode Go/some-long-model-name";
    expect(overflowTitle({ text, textWidth: 320, availableWidth: 180 })).toBe(text);
    expect(overflowTitle({ text, textWidth: 150, availableWidth: 180 })).toBeNull();
    expect(overflowTitle({ text, textWidth: 180, availableWidth: 180 })).toBeNull();
  });

  it("gives nothing for an empty field", () => {
    expect(overflowTitle({ text: "", textWidth: 500, availableWidth: 10 })).toBeNull();
  });
});
