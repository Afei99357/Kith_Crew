import { describe, expect, it, vi } from "vitest";
import {
  buildChangesView,
  CHANGES_LIMITS,
  ChangesViewCache,
} from "../apps/server/src/pages/changes-view.js";
import { renderSections } from "../apps/server/src/pages/page-handoff.js";

const words = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(" ");
const html = (sections: Array<[string, string]>) =>
  `<html><body><main>${sections
    .map(([id, text]) => `<section id="${id}"><h2>${id} title</h2><p>${text}</p></section>`)
    .join("")}</main></body></html>`;
const sizeOf = (view: { sections: Array<{ diff: Array<{ text: string }> }> }) =>
  view.sections.reduce((sum, s) => sum + s.diff.reduce((n, p) => n + p.text.length, 0), 0);

describe("buildChangesView budgets", () => {
  it("diffs at most the section limit and lists the rest empty with cut", () => {
    const ids = Array.from({ length: 130 }, (_, i) => `s${i}`);
    const a = renderSections(html(ids.map((id) => [id, "one two"])));
    const b = renderSections(html(ids.map((id) => [id, "one three"])));
    const view = buildChangesView(
      a,
      b,
      { changed: ids, added: [], removed: [], pageWide: false },
      2,
    );
    expect(view.sections).toHaveLength(130);
    expect(view.cut).toBe(true);
    expect(view.sections.slice(0, CHANGES_LIMITS.sections).every((s) => s.diff.length > 0)).toBe(
      true,
    );
    const rest = view.sections.slice(CHANGES_LIMITS.sections);
    expect(rest.every((s) => s.diff.length === 0 && s.status === "changed")).toBe(true);
    expect(rest[0]!.title).toBe("s100 title");
  });

  it("falls back once the cell budget is spent", () => {
    const limits = { ...CHANGES_LIMITS, cells: 5000 };
    const ids = ["a", "b", "c"];
    const a = renderSections(html(ids.map((id) => [id, words("x", 40)])));
    const b = renderSections(html(ids.map((id) => [id, words("y", 40)])));
    const view = buildChangesView(
      a,
      b,
      { changed: ids, added: [], removed: [], pageWide: false },
      2,
      limits,
    );
    // 79 tokens each: 6241 cells per section; the first fits no budget of 5000 either.
    expect(view.cut).toBe(true);
    for (const s of view.sections) expect(s.diff.map((p) => p.op)).toEqual(["del", "add"]);
    const limits2 = { ...CHANGES_LIMITS, cells: 7000 };
    const second = buildChangesView(
      a,
      b,
      { changed: ids, added: [], removed: [], pageWide: false },
      2,
      limits2,
    );
    expect(second.sections[0]!.diff.length).toBeGreaterThan(0);
    expect(second.sections[1]!.diff.map((p) => p.op)).toEqual(["del", "add"]);
    expect(second.cut).toBe(true);
  });

  it("keeps the whole response text under the cap, truncating with an ellipsis", () => {
    const limits = { ...CHANGES_LIMITS, chars: 1000, cells: 100 };
    const ids = ["a", "b"];
    const a = renderSections(html(ids.map((id) => [id, words("x", 300)])));
    const b = renderSections(html(ids.map((id) => [id, words("y", 300)])));
    const view = buildChangesView(
      a,
      b,
      { changed: ids, added: [], removed: [], pageWide: false },
      2,
      limits,
    );
    expect(sizeOf(view)).toBeLessThanOrEqual(1000);
    expect(view.cut).toBe(true);
    expect(view.sections[0]!.diff[0]!.text.endsWith("…")).toBe(true);
  });

  it("is cut-free for a small change and keeps pageWide", () => {
    const a = renderSections(html([["a", "one two"]]));
    const b = renderSections(html([["a", "one three"]]));
    const view = buildChangesView(
      a,
      b,
      { changed: ["a"], added: [], removed: [], pageWide: true },
      2,
    );
    expect(view.cut).toBe(false);
    expect(view.pageWide).toBe(true);
    expect(view.from).toBe(1);
  });
});

describe("ChangesViewCache", () => {
  it("computes once per key and drops the oldest past its size", () => {
    const cache = new ChangesViewCache(2);
    const compute = vi.fn(() => ({ from: 1, to: 2, sections: [], pageWide: false, cut: false }));
    cache.get("p", 2, compute);
    cache.get("p", 2, compute);
    expect(compute).toHaveBeenCalledTimes(1);
    cache.get("p", 3, compute);
    cache.get("p", 4, compute);
    cache.get("p", 2, compute);
    expect(compute).toHaveBeenCalledTimes(4);
  });
});
