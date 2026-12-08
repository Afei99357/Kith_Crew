import { describe, expect, it } from "vitest";
import type { PendingComment } from "./pages/PageView.js";
import {
  type Box,
  clampRect,
  composerHint,
  composerPlaceholder,
  frameAnchors,
  hasUnsaved,
  markerSpots,
  nextEditor,
  partName,
  placeFloating,
  sectionName,
  sendCommentsLabel,
  visibleArea,
} from "./pages/pageOverlay.js";

const area: Box = { x: 0, y: 0, width: 800, height: 600 };
const size = { width: 200, height: 40 };
const inside = (spot: { x: number; y: number }, s = size, a = area) =>
  spot.x >= a.x &&
  spot.y >= a.y &&
  spot.x + s.width <= a.x + a.width &&
  spot.y + s.height <= a.y + a.height;

describe("clampRect", () => {
  it("keeps a box inside the frame and cuts what lies outside", () => {
    expect(clampRect({ x: 10, y: 20, width: 30, height: 40 }, area)).toEqual({
      x: 10,
      y: 20,
      width: 30,
      height: 40,
    });
    expect(clampRect({ x: -50, y: 580, width: 100, height: 100 }, area)).toEqual({
      x: 0,
      y: 580,
      width: 50,
      height: 20,
    });
  });
  it("makes a forged giant box the frame's own box, and drops one outside it", () => {
    expect(
      clampRect({ x: -100_000, y: -100_000, width: 100_000 * 2, height: 100_000 * 2 }, area),
    ).toEqual(area);
    expect(clampRect({ x: 10, y: -500, width: 30, height: 40 }, area)).toBeNull();
    expect(clampRect({ x: 900, y: 10, width: 30, height: 40 }, area)).toBeNull();
    expect(clampRect(null, area)).toBeNull();
  });
});

describe("visibleArea", () => {
  it("is the frame's box, cut to the window", () => {
    expect(
      visibleArea({ left: 100, top: 50, width: 800, height: 600 }, { width: 1200, height: 900 }),
    ).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    // Scrolled so the frame starts above the window and ends past its right edge.
    expect(
      visibleArea({ left: 600, top: -100, width: 800, height: 600 }, { width: 1000, height: 400 }),
    ).toEqual({ x: 0, y: 100, width: 400, height: 400 });
  });
});

describe("placeFloating", () => {
  const anchor: Box = { x: 300, y: 300, width: 100, height: 20 };
  it("puts the button above the selection when it fits", () => {
    const spot = placeFloating(anchor, size, area, ["above", "below"]);
    expect(spot.side).toBe("above");
    expect(spot.y + size.height).toBeLessThanOrEqual(anchor.y);
    expect(inside(spot)).toBe(true);
  });
  it("flips below at the top edge, above at the bottom edge", () => {
    const top = placeFloating({ ...anchor, y: 5 }, size, area, ["above", "below"]);
    expect(top.side).toBe("below");
    expect(top.y).toBeGreaterThanOrEqual(25);
    const bottom = placeFloating({ ...anchor, y: 590, height: 10 }, size, area, ["below", "above"]);
    expect(bottom.side).toBe("above");
    expect(inside(bottom)).toBe(true);
  });
  it("puts the editor right of the selection, else left, else below or above", () => {
    const editor = { width: 300, height: 200 };
    const right = placeFloating({ x: 50, y: 100, width: 100, height: 20 }, editor, area, [
      "right",
      "left",
      "below",
      "above",
    ]);
    expect(right.side).toBe("right");
    expect(right.x).toBeGreaterThanOrEqual(150);
    const left = placeFloating({ x: 600, y: 100, width: 100, height: 20 }, editor, area, [
      "right",
      "left",
      "below",
      "above",
    ]);
    expect(left.side).toBe("left");
    expect(left.x + editor.width).toBeLessThanOrEqual(600);
    // A selection as wide as the page: neither side fits, so below it.
    const below = placeFloating({ x: 0, y: 100, width: 800, height: 40 }, editor, area, [
      "right",
      "left",
      "below",
      "above",
    ]);
    expect(below.side).toBe("below");
    expect(below.y).toBeGreaterThanOrEqual(140);
    const above = placeFloating({ x: 0, y: 500, width: 800, height: 40 }, editor, area, [
      "right",
      "left",
      "below",
      "above",
    ]);
    expect(above.side).toBe("above");
    expect(above.y + editor.height).toBeLessThanOrEqual(500);
  });
  it("never leaves the visible area, at every edge and corner", () => {
    const editor = { width: 300, height: 200 };
    for (const [x, y] of [
      [0, 0],
      [790, 0],
      [0, 590],
      [790, 590],
      [-200, 300],
      [400, 1000],
    ] as const) {
      for (const s of [size, editor]) {
        const spot = placeFloating({ x, y, width: 10, height: 10 }, s, area, [
          "right",
          "left",
          "below",
          "above",
        ]);
        expect(inside(spot, s)).toBe(true);
      }
    }
    // Inside a scrolled area too.
    const cut: Box = { x: 0, y: 100, width: 400, height: 300 };
    const spot = placeFloating({ x: 380, y: 90, width: 10, height: 10 }, size, cut, ["above"]);
    expect(inside(spot, size, cut)).toBe(true);
  });
  it("without a place, sits at the top of the area", () => {
    const spot = placeFloating(null, size, area, ["above", "below"]);
    expect(inside(spot)).toBe(true);
    expect(spot.y).toBeLessThan(40);
  });
});

const pending = (id: string, version: number, text = "Tune"): PendingComment => ({
  id,
  part: { section: "goal", label: null, text, version },
  comment: "Why?",
});

describe("numbered comments", () => {
  it("numbers the pending comments in order and follows only those on the version shown", () => {
    const list = [pending("a", 1, "One"), pending("b", 2, "Two"), pending("c", 1, "Three")];
    expect(frameAnchors(list, 1)).toEqual([
      { n: 1, section: "goal", label: null, text: "One" },
      { n: 3, section: "goal", label: null, text: "Three" },
    ]);
    // Removing the first renumbers the rest.
    expect(frameAnchors(list.slice(1), 1)).toEqual([
      { n: 2, section: "goal", label: null, text: "Three" },
    ]);
    expect(frameAnchors(list, null)).toEqual([]);
  });
  it("puts a marker in the left margin beside each found part; none for one off screen or not found", () => {
    const list = [pending("a", 1), pending("b", 1), pending("c", 1), pending("d", 2)];
    const anchors = new Map([
      [1, { x: 120, y: 200, width: 300, height: 20 }],
      [2, { x: 120, y: -80, width: 300, height: 20 }],
      [3, null],
    ]);
    const spots = markerSpots(list, 1, anchors, area);
    expect(spots).toHaveLength(1);
    expect(spots[0]).toMatchObject({ n: 1, id: "a" });
    expect(spots[0]!.x).toBeLessThan(120);
    expect(spots[0]!.x).toBeGreaterThanOrEqual(0);
    expect(spots[0]!.y).toBeGreaterThanOrEqual(190);
    expect(spots[0]!.y).toBeLessThanOrEqual(200);
    // A part at the page's left edge: the marker stays inside the frame.
    const edge = markerSpots(list, 1, new Map([[1, { x: 2, y: 50, width: 10, height: 10 }]]), area);
    expect(edge[0]!.x).toBeGreaterThanOrEqual(0);
  });
});

describe("the composer with pending comments", () => {
  it("says how many comments Send sends", () => {
    expect(sendCommentsLabel(1)).toBe("Send 1 comment");
    expect(sendCommentsLabel(2)).toBe("Send 2 comments");
    expect(sendCommentsLabel(0)).toBe("Send");
  });
  it("asks for an optional general instruction while comments wait", () => {
    expect(composerPlaceholder(2)).toBe("Add a general instruction (optional)...");
    expect(composerPlaceholder(0)).toMatch(/^Ask Kith to change the page/);
  });
});

describe("an editor with words in it is never dropped silently", () => {
  const part = (text: string) => ({ section: "goal", label: null, text, version: 1 });
  it("a new choice in the page: an empty editor closes for the button", () => {
    expect(nextEditor({ part: part("A"), text: "  " }, part("B"), "Goal")).toBeNull();
    expect(nextEditor(null, part("B"), "Goal")).toBeNull();
  });
  it("a new comment with words takes the new part and keeps the words", () => {
    expect(nextEditor({ part: part("A"), text: "Why?" }, part("B"), "Goal")).toEqual({
      part: part("B"),
      title: "Goal",
      text: "Why?",
    });
  });
  it("an edit of a pending comment keeps its part and its words, whatever is chosen", () => {
    const editing = { part: part("A"), text: "Half rewr", editId: "c1" };
    expect(nextEditor(editing, part("B"), "Goal")).toBe(editing);
  });
  it("opening another comment is refused while the editor holds unsaved words", () => {
    const list = [{ id: "c1", part: part("A"), comment: "Why?" }];
    expect(hasUnsaved(null, list)).toBe(false);
    expect(hasUnsaved({ part: part("A"), text: "" }, list)).toBe(false);
    expect(hasUnsaved({ part: part("A"), text: "New words" }, list)).toBe(true);
    expect(hasUnsaved({ part: part("A"), text: "Why?", editId: "c1" }, list)).toBe(false);
    expect(hasUnsaved({ part: part("A"), text: "Why not?", editId: "c1" }, list)).toBe(true);
  });
});

describe("section names", () => {
  const part = { section: "work-history", label: null, text: "x", version: 1 };
  it("uses the section's heading from the page, clipped to one line", () => {
    expect(sectionName(part, "Work history")).toBe("Work history");
    expect(sectionName(part, `  ${"x".repeat(200)} `)).toHaveLength(120);
    expect(sectionName(part, "A\nB")).toBe("A B");
  });
  it("without a heading, makes the id readable; with no section, says so", () => {
    expect(sectionName(part, null)).toBe("Work history");
    expect(sectionName({ ...part, section: null }, null)).toBeNull();
    expect(partName({ ...part, label: "Trial 2" }, "Trials")).toBe("Trials · Trial 2");
    expect(partName({ ...part, section: null }, null)).toBe("Selected text");
  });
});

describe("the composer's hint", () => {
  it("is short while comments wait (it shares the row with Send N comments)", () => {
    expect(composerHint(2)).toBe("Enter to send");
    expect(composerHint(0)).toBeUndefined();
  });
});
