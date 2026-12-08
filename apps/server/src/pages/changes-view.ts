import type { PageChanges, PageChangesView } from "@kith/contracts";
import { type RenderedSection, sectionsMarkdown } from "./page-handoff.js";
import { type DiffPart, diffWords } from "./word-diff.js";

/** What one changes request may spend, in all its sections together. */
export const CHANGES_LIMITS = {
  /** Token pairs compared. */
  cells: 8_000_000,
  /** Sections compared; the rest are listed with an empty diff. */
  sections: 100,
  /** Characters of text in the whole answer. */
  chars: 1_000_000,
};
export type ChangesLimits = typeof CHANGES_LIMITS;

const textLength = (parts: DiffPart[]) => parts.reduce((sum, part) => sum + part.text.length, 0);

/** `a` cut to `max` characters, with "…" when it was longer. */
const clip = (text: string, max: number) =>
  text.length <= max ? text : max <= 0 ? "" : `${text.slice(0, max - 1)}…`;

/**
 * Each changed section of `after` against `before`: the Markdown of both (the hand-off converter)
 * compared word by word, within one budget for the whole request.
 */
export function buildChangesView(
  before: RenderedSection[],
  after: RenderedSection[],
  changes: Pick<PageChanges, "changed" | "added" | "removed" | "pageWide">,
  n: number,
  limits: ChangesLimits = CHANGES_LIMITS,
): PageChangesView {
  const oldById = new Map(before.map((section) => [section.id, section]));
  const newById = new Map(after.map((section) => [section.id, section]));
  const budget = { cells: limits.cells };
  let chars = limits.chars;
  let cut = false;
  let compared = 0;
  const section = (id: string, status: "changed" | "added" | "removed") => {
    const was = status === "added" ? undefined : oldById.get(id);
    const now = status === "removed" ? undefined : newById.get(id);
    const title = (now ?? was)?.title ?? id;
    if (compared >= limits.sections) {
      cut = true;
      return { id, title, status, diff: [] as DiffPart[] };
    }
    compared++;
    // One section at a time, so each call is the size of that section.
    const old = was ? sectionsMarkdown([was], "all", n - 1) : null;
    const next = now ? sectionsMarkdown([now], "all", n) : null;
    const a = old?.markdown ?? "";
    const b = next?.markdown ?? "";
    cut ||= Boolean(old?.cut) || Boolean(next?.cut);
    let result = diffWords(a, b, budget);
    if (!result.cut && textLength(result.parts) > chars) {
      result = {
        parts: [
          ...(a ? [{ op: "del" as const, text: a }] : []),
          ...(b ? [{ op: "add" as const, text: b }] : []),
        ],
        cut: true,
      };
    }
    let parts = result.parts;
    if (result.cut) {
      cut = true;
      // The text is the page's, not capped by the diff: keep what the answer has room for.
      const room = Math.max(0, chars);
      const each = parts.length === 2 ? Math.floor(room / 2) : room;
      parts = parts
        .map((part) => ({ ...part, text: clip(part.text, each) }))
        .filter((part) => part.text !== "");
    }
    chars -= textLength(parts);
    return { id, title, status, diff: parts };
  };
  return {
    from: n - 1,
    to: n,
    sections: [
      ...changes.changed.map((id) => section(id, "changed")),
      ...changes.added.map((id) => section(id, "added")),
      ...changes.removed.map((id) => section(id, "removed")),
    ],
    pageWide: changes.pageWide,
    cut,
  };
}

/** The last few answers: a saved version never changes, so neither does what changed in it. */
export class ChangesViewCache {
  private readonly entries = new Map<string, PageChangesView>();
  constructor(private readonly size = 20) {}

  get(pageId: string, n: number, compute: () => PageChangesView): PageChangesView {
    const key = `${pageId}\0${n}`;
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    const view = compute();
    this.entries.set(key, view);
    while (this.entries.size > this.size) this.entries.delete(this.entries.keys().next().value!);
    return view;
  }
}
