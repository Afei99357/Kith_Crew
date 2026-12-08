import { describe, expect, it } from "vitest";
import { separatedText } from "../apps/server/src/util/separated-text.js";

describe("separatedText", () => {
  it("continues the same message as is", () => {
    expect(separatedText("I'll look", " at it.", { itemId: "a", toolSince: false }, "a")).toBe(
      " at it.",
    );
  });

  it("starts a new paragraph for another message", () => {
    expect(separatedText("Done.", "Now I'll test.", { itemId: "a", toolSince: false }, "b")).toBe(
      "\n\nNow I'll test.",
    );
  });

  it("starts a new paragraph for text after a tool ran", () => {
    expect(separatedText("Looking.", "Found it.", { itemId: "a", toolSince: true }, "a")).toBe(
      "\n\nFound it.",
    );
  });

  it("adds nothing to the first text or where whitespace already separates", () => {
    expect(separatedText("", "Hello", null, "a")).toBe("Hello");
    expect(separatedText("Done.\n", "Next", { itemId: "a", toolSince: false }, "b")).toBe("Next");
  });
});
