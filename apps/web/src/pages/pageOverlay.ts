import type { FrameAnchor, FrameRect, PagePart } from "@kith/contracts";
import type { PageComment, PendingComment } from "./PageView.js";

/**
 * Kith's floating controls over the page frame (the Ask Kith button, the editor, the numbered
 * markers): where they go, in the frame's own coordinates (its top-left corner is 0,0). Every box
 * from the frame is the page's word: it is clamped to the frame's box before use.
 */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Side = "above" | "below" | "right" | "left";

/** The part of `rect` inside `area`; null when nothing of it is (or there is no rect). */
export function clampRect(rect: FrameRect | null, area: Box): Box | null {
  if (!rect) return null;
  const x = Math.max(rect.x, area.x);
  const y = Math.max(rect.y, area.y);
  const right = Math.min(rect.x + rect.width, area.x + area.width);
  const bottom = Math.min(rect.y + rect.height, area.y + area.height);
  if (right < x || bottom < y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * The part of the frame the user can see, in the frame's coordinates: its box, cut to Kith's
 * window (when Kith's own page is scrolled or the window is small).
 */
export function visibleArea(
  frame: { left: number; top: number; width: number; height: number },
  viewport: { width: number; height: number },
): Box {
  const x = Math.max(0, -frame.left);
  const y = Math.max(0, -frame.top);
  const right = Math.max(x, Math.min(frame.width, viewport.width - frame.left));
  const bottom = Math.max(y, Math.min(frame.height, viewport.height - frame.top));
  return { x, y, width: right - x, height: bottom - y };
}

const clamp = (value: number, low: number, high: number) =>
  Math.max(low, Math.min(value, Math.max(low, high)));

/**
 * Where a floating control of `size` goes beside `anchor` (the selection): on the first side in
 * `order` where it fits inside `area` without covering the anchor, else on the first side, pushed
 * inside. It never leaves `area`. Without an anchor it sits at the top of the area.
 */
export function placeFloating(
  anchor: Box | null,
  size: { width: number; height: number },
  area: Box,
  order: readonly Side[],
  gap = 8,
): { x: number; y: number; side: Side } {
  const margin = 6;
  const minX = area.x + margin;
  const minY = area.y + margin;
  const maxX = area.x + area.width - size.width - margin;
  const maxY = area.y + area.height - size.height - margin;
  const box = (x: number, y: number, side: Side) => ({
    x: clamp(x, minX, maxX),
    y: clamp(y, minY, maxY),
    side,
  });
  if (!anchor) return box(area.x + (area.width - size.width) / 2, minY, order[0] ?? "below");
  const centerX = anchor.x + anchor.width / 2 - size.width / 2;
  const candidates: Record<Side, { x: number; y: number; fits: boolean }> = {
    above: {
      x: centerX,
      y: anchor.y - gap - size.height,
      fits: anchor.y - gap - size.height >= minY,
    },
    below: {
      x: centerX,
      y: anchor.y + anchor.height + gap,
      fits: anchor.y + anchor.height + gap <= maxY,
    },
    right: {
      x: anchor.x + anchor.width + gap,
      y: anchor.y,
      fits: anchor.x + anchor.width + gap <= maxX,
    },
    left: {
      x: anchor.x - gap - size.width,
      y: anchor.y,
      fits: anchor.x - gap - size.width >= minX,
    },
  };
  for (const side of order) {
    const spot = candidates[side];
    if (spot.fits) return box(spot.x, spot.y, side);
  }
  const first = order[0] ?? "below";
  return box(candidates[first].x, candidates[first].y, first);
}

/**
 * The parts the frame follows: each pending comment made on the version shown, numbered as the
 * list shows it (1 is the first in the list). Others (another version) get no marker.
 */
export function frameAnchors(pending: readonly PendingComment[], shown: number | null) {
  const anchors: FrameAnchor[] = [];
  pending.forEach(({ part }, index) => {
    if (shown === null || part.version !== shown) return;
    anchors.push({ n: index + 1, section: part.section, label: part.label, text: part.text });
  });
  return anchors;
}

/** A marker's size (a round badge). */
export const MARKER_SIZE = 22;

/**
 * Where each numbered marker goes: in the left margin beside its part's top, inside the frame;
 * none for a part not found, off screen, or of another version.
 */
export function markerSpots(
  pending: readonly PendingComment[],
  shown: number | null,
  anchors: ReadonlyMap<number, FrameRect | null>,
  area: Box,
): { n: number; id: string; x: number; y: number }[] {
  const spots: { n: number; id: string; x: number; y: number }[] = [];
  for (const anchor of frameAnchors(pending, shown)) {
    const rect = anchors.get(anchor.n) ?? null;
    if (!rect || rect.y + Math.min(rect.height, MARKER_SIZE) < area.y) continue;
    if (rect.y > area.y + area.height - MARKER_SIZE / 2) continue;
    const id = pending[anchor.n - 1]?.id;
    if (!id) continue;
    spots.push({
      n: anchor.n,
      id,
      // Clear of a list's bullet, in the page's left margin.
      x: clamp(rect.x - MARKER_SIZE - 26, area.x + 2, area.x + area.width - MARKER_SIZE - 2),
      y: clamp(
        rect.y + Math.min(rect.height, 20) / 2 - MARKER_SIZE / 2,
        area.y,
        area.y + area.height - MARKER_SIZE,
      ),
    });
  }
  return spots;
}

/** Send's label: "Send 2 comments" while comments wait, else "Send". */
export function sendCommentsLabel(pending: number): string {
  if (pending <= 0) return "Send";
  return `Send ${pending} ${pending === 1 ? "comment" : "comments"}`;
}

export const CHAT_PLACEHOLDER =
  "Ask Kith to change the page, or ask about it… (paste a screenshot to attach it)";

/** The composer's placeholder: a general instruction is optional while comments wait. */
export function composerPlaceholder(pending: number): string {
  return pending > 0 ? "Add a general instruction (optional)..." : CHAT_PLACEHOLDER;
}

/** Under Send while comments wait: short, so it shares the row with "Send N comments". */
export function composerHint(pending: number): string | undefined {
  return pending > 0 ? "Enter to send" : undefined;
}

/**
 * The editor after the user chooses a new part in the page. Words are never dropped: an edit of a
 * pending comment stays as it is (its part is fixed); a new comment with words takes the new part;
 * only an empty editor closes (for the Ask Kith button).
 */
export function nextEditor(
  comment: PageComment | null,
  part: PagePart,
  title: string | null,
): PageComment | null {
  if (!comment) return null;
  if (comment.editId !== undefined) return comment;
  return comment.text.trim() ? { ...comment, part, title } : null;
}

/** Whether the open editor holds words that are not saved anywhere yet. */
export function hasUnsaved(
  comment: PageComment | null,
  pending: readonly PendingComment[],
): boolean {
  if (!comment) return false;
  if (comment.editId === undefined) return comment.text.trim().length > 0;
  const saved = pending.find((item) => item.id === comment.editId)?.comment ?? "";
  return comment.text.trim() !== saved.trim();
}

/**
 * The section's name as people read it: its heading from the page (one line, at most 120
 * characters), else its id made readable ("work-history" → "Work history"); null with no section.
 */
export function sectionName(part: PagePart, title: string | null | undefined): string | null {
  const heading = (title ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters become spaces
    .replace(/[\s\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 120);
  if (heading) return heading;
  if (!part.section) return null;
  const words = part.section.replace(/-+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "<section> · <label>", whichever exist; "Selected text" when neither does. */
export function partName(part: PagePart, title: string | null | undefined): string {
  return [sectionName(part, title), part.label].filter(Boolean).join(" · ") || "Selected text";
}
