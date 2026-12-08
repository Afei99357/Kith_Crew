/**
 * Walking a page's elements never recurses by depth: a page can nest thousands deep, and the
 * recursive walk ran out of call stack on macOS (found by CI) at depths the checker accepts.
 */
import { parse } from "parse5";
import { describe, expect, it } from "vitest";
import { allElements, liveElements } from "../apps/server/src/pages/page-html.js";

describe("walking a page's elements", () => {
  it("goes in document order; template contents only in allElements, noscript's in neither", () => {
    const doc = parse(
      "<body><a><b></b><template><c></c></template></a><noscript><n></n></noscript><d></d></body>",
    );
    expect([...allElements(doc)].map((e) => e.tagName)).toEqual([
      "html",
      "head",
      "body",
      "a",
      "b",
      "template",
      "c",
      "noscript",
      "d",
    ]);
    expect([...liveElements(doc)].map((e) => e.tagName)).toEqual([
      "html",
      "head",
      "body",
      "a",
      "b",
      "template",
      "noscript",
      "d",
    ]);
  });

  it("handles 30,000 levels without running out of call stack", () => {
    const depth = 30_000;
    const doc = parse(`<body>${"<div>".repeat(depth)}x${"</div>".repeat(depth)}</body>`);
    expect([...allElements(doc)].length).toBe(depth + 3);
    expect([...liveElements(doc)].length).toBe(depth + 3);
  });
});
