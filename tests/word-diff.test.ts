import { describe, expect, it } from "vitest";
import {
  type DiffPart,
  wordDiff as plain,
  diffWords as wordDiff,
} from "../apps/server/src/pages/word-diff.js";

const rebuild = (parts: DiffPart[], keep: "del" | "add") =>
  parts
    .filter((part) => part.op === "same" || part.op === keep)
    .map((part) => part.text)
    .join("");

describe("wordDiff", () => {
  it("returns one same part for identical text", () => {
    expect(wordDiff("a b c", "a b c")).toEqual({
      parts: [{ op: "same", text: "a b c" }],
      cut: false,
    });
  });

  it("marks an insert", () => {
    expect(wordDiff("a c", "a b c").parts).toEqual([
      { op: "same", text: "a " },
      { op: "add", text: "b " },
      { op: "same", text: "c" },
    ]);
  });

  it("marks a delete", () => {
    expect(wordDiff("a b c", "a c").parts).toEqual([
      { op: "same", text: "a " },
      { op: "del", text: "b " },
      { op: "same", text: "c" },
    ]);
  });

  it("marks a replace as del then add, merged", () => {
    expect(wordDiff("the quick fox", "the slow fox").parts).toEqual([
      { op: "same", text: "the " },
      { op: "del", text: "quick" },
      { op: "add", text: "slow" },
      { op: "same", text: " fox" },
    ]);
  });

  it("keeps whitespace, so both sides rebuild exactly", () => {
    const a = "line one\n\n  indented   two\tx";
    const b = "line one\n\n  indented three\tx\n";
    const { parts } = wordDiff(a, b);
    expect(rebuild(parts, "del")).toBe(a);
    expect(rebuild(parts, "add")).toBe(b);
  });

  it("never leaves two neighbours with the same op", () => {
    const { parts } = wordDiff("a b c d e", "a x y c z e");
    for (const [i, part] of parts.slice(1).entries()) expect(part.op).not.toBe(parts[i]!.op);
  });

  it("rebuilds both sides for random strings", () => {
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const words = ["a", "bb", "ccc", " ", "  ", "\n", "x", "y"];
    const make = () =>
      Array.from(
        { length: Math.floor(rnd() * 40) },
        () => words[Math.floor(rnd() * words.length)],
      ).join("");
    for (let i = 0; i < 200; i++) {
      const a = make();
      const b = make();
      const { parts, cut } = wordDiff(a, b);
      expect(cut).toBe(false);
      expect(rebuild(parts, "del")).toBe(a);
      expect(rebuild(parts, "add")).toBe(b);
    }
  });

  it("wordDiff returns just the parts", () => {
    expect(plain("a", "b")).toEqual([
      { op: "del", text: "a" },
      { op: "add", text: "b" },
    ]);
  });

  it("handles empty sides", () => {
    expect(wordDiff("", "a b").parts).toEqual([{ op: "add", text: "a b" }]);
    expect(wordDiff("a b", "").parts).toEqual([{ op: "del", text: "a b" }]);
    expect(wordDiff("", "")).toEqual({ parts: [], cut: false });
  });

  it("falls back to one del and one add past the cap", () => {
    const a = Array.from({ length: 1500 }, (_, i) => `a${i}`).join(" ");
    const b = Array.from({ length: 1500 }, (_, i) => `b${i}`).join(" ");
    // 2999 tokens each: 2999 * 2999 > 4,000,000
    expect(wordDiff(a, b)).toEqual({
      parts: [
        { op: "del", text: a },
        { op: "add", text: b },
      ],
      cut: true,
    });
    const long = "w ".repeat(10001);
    expect(wordDiff(long, "w").cut).toBe(true);
  });
});
