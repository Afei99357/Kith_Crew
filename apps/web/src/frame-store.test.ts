import { describe, expect, it } from "vitest";
import { createFrameStore } from "./pages/frameStore.js";

/** A store whose animation frames run when the test says. */
function setup() {
  const frames: Array<() => void> = [];
  const store = createFrameStore((run) => {
    frames.push(run);
  });
  let notified = 0;
  store.subscribe(() => {
    notified++;
  });
  const flush = () => {
    for (const run of frames.splice(0)) run();
  };
  return { store, flush, notified: () => notified, frames };
}

const rect = (y: number) => ({ x: 10, y, width: 100, height: 20 });

describe("the frame store (boxes from the frame, kept out of the Chat's render)", () => {
  it("applies a flood of anchors messages once per animation frame, the last one winning", () => {
    const { store, flush, notified, frames } = setup();
    store.track([1, 2]);
    for (let i = 0; i < 1000; i++)
      store.queueAnchors([
        { n: 1, rect: rect(i) },
        { n: 2, rect: null },
      ]);
    expect(frames).toHaveLength(1);
    expect(notified()).toBe(0);
    flush();
    expect(notified()).toBe(1);
    expect(store.get().anchors.get(1)).toEqual(rect(999));
    expect(store.get().anchors.get(2)).toBeNull();
  });

  it("does not notify for boxes equal to the ones it has", () => {
    const { store, flush, notified } = setup();
    store.track([1]);
    store.queueAnchors([{ n: 1, rect: rect(5) }]);
    flush();
    for (let i = 0; i < 50; i++) store.queueAnchors([{ n: 1, rect: rect(5) }]);
    flush();
    store.setSelectionRect(rect(7));
    flush();
    const count = notified();
    for (let i = 0; i < 50; i++) store.queuePosition(rect(7));
    flush();
    expect(notified()).toBe(count);
  });

  it("ignores places of comments it does not follow, and positions with no selection", () => {
    const { store, flush, notified } = setup();
    store.track([1]);
    store.queueAnchors([
      { n: 1, rect: rect(1) },
      { n: 7, rect: rect(2) },
    ]);
    flush();
    expect([...store.get().anchors.keys()]).toEqual([1]);
    const count = notified();
    store.clearSelection();
    flush();
    const after = notified();
    expect(after).toBeGreaterThanOrEqual(count);
    for (let i = 0; i < 20; i++) store.queuePosition(rect(i));
    flush();
    expect(notified()).toBe(after);
    expect(store.get().selection).toBe("none");
  });

  it("forgets the old places when it follows other comments (renumbered or sent)", () => {
    const { store, flush } = setup();
    store.track([1, 2]);
    store.queueAnchors([
      { n: 1, rect: rect(1) },
      { n: 2, rect: rect(2) },
    ]);
    flush();
    store.track([1]);
    expect(store.get().anchors.size).toBe(0);
    // A late answer for the old list is dropped.
    store.queueAnchors([{ n: 2, rect: rect(2) }]);
    flush();
    expect(store.get().anchors.size).toBe(0);
  });

  it("knows whether the selection has a place: none, unknown (no box sent) or a box", () => {
    const { store, flush } = setup();
    expect(store.get().selection).toBe("none");
    store.setSelectionRect(null);
    expect(store.get().selection).toBeNull();
    store.setSelectionRect(rect(3));
    expect(store.get().selection).toEqual(rect(3));
    store.queuePosition(null);
    flush();
    expect(store.get().selection).toBeNull();
  });

  it("freezes the editor's place when it opens: the page cannot move it under the pointer", () => {
    const { store, flush } = setup();
    store.setSelectionRect(rect(3));
    store.freezeEditor(rect(3));
    store.queuePosition(rect(300));
    flush();
    expect(store.get().editor).toEqual(rect(3));
    expect(store.get().selection).toEqual(rect(300));
  });

  it("flashes a comment, then stops", () => {
    const { store } = setup();
    store.setFlash(2);
    expect(store.get().flash).toBe(2);
    store.setFlash(null);
    expect(store.get().flash).toBeNull();
  });
});
