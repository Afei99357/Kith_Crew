import type { FrameRect } from "@kith/contracts";
import { useSyncExternalStore } from "react";

/**
 * Where things are in the page frame, as the frame says: the selection's box, the places of the
 * pending comments it follows, the editor's (frozen) place and the comment being revealed. Kept
 * outside React state so the frame's messages re-render only Kith's layer over the frame (and the
 * pending list's highlight), never the Chat. A page can post these messages as fast as it likes:
 * the store applies them at most once per animation frame, ignores ones that change nothing and
 * places of comments it does not follow.
 */
export interface FrameState {
  /** "none": nothing chosen; null: chosen, with no place (or no longer one); else its box. */
  selection: FrameRect | null | "none";
  /** The editor's place, frozen when it opens (the page cannot move it under the pointer). */
  editor: FrameRect | null;
  anchors: ReadonlyMap<number, FrameRect | null>;
  flash: number | null;
}

export interface FrameStore {
  get(): FrameState;
  subscribe(listener: () => void): () => void;
  /** A chosen part's place (from a select: applied at once). */
  setSelectionRect(rect: FrameRect | null): void;
  clearSelection(): void;
  /** The selection's new place after a scroll or resize (coalesced; ignored with no selection). */
  queuePosition(rect: FrameRect | null): void;
  /** The followed comments' places (coalesced; numbers not followed are ignored). */
  queueAnchors(items: readonly { n: number; rect: FrameRect | null }[]): void;
  /** The comments now followed, by number: the old places are forgotten. */
  track(numbers: readonly number[]): void;
  freezeEditor(rect: FrameRect | null): void;
  setFlash(n: number | null): void;
}

const sameRect = (a: FrameRect | null | undefined, b: FrameRect | null | undefined) =>
  a === b ||
  (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);

const sameSelection = (a: FrameState["selection"], b: FrameState["selection"]) =>
  a === "none" || b === "none" ? a === b : sameRect(a, b);

const NO_ANCHORS: ReadonlyMap<number, FrameRect | null> = new Map();

const browserFrame = (run: () => void) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else setTimeout(run, 16);
};

export function createFrameStore(nextFrame: (run: () => void) => void = browserFrame): FrameStore {
  let state: FrameState = { selection: "none", editor: null, anchors: NO_ANCHORS, flash: null };
  const listeners = new Set<() => void>();
  let tracked = new Set<number>();
  let position: { rect: FrameRect | null } | null = null;
  let anchors: Map<number, FrameRect | null> | null = null;
  let scheduled = false;

  const commit = (next: Partial<FrameState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const flush = () => {
    scheduled = false;
    const next: Partial<FrameState> = {};
    if (position && state.selection !== "none" && !sameSelection(state.selection, position.rect))
      next.selection = position.rect;
    position = null;
    if (anchors) {
      const merged = new Map(state.anchors);
      let changed = false;
      for (const [n, rect] of anchors) {
        if (!tracked.has(n)) continue;
        if (merged.has(n) && sameRect(merged.get(n), rect)) continue;
        merged.set(n, rect);
        changed = true;
      }
      if (changed) next.anchors = merged;
      anchors = null;
    }
    if (Object.keys(next).length) commit(next);
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    nextFrame(flush);
  };

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setSelectionRect(rect) {
      position = null;
      if (!sameSelection(state.selection, rect)) commit({ selection: rect });
    },
    clearSelection() {
      position = null;
      if (state.selection !== "none") commit({ selection: "none" });
    },
    queuePosition(rect) {
      if (state.selection === "none") return;
      position = { rect };
      schedule();
    },
    queueAnchors(items) {
      anchors ??= new Map();
      for (const item of items) if (tracked.has(item.n)) anchors.set(item.n, item.rect);
      if (anchors.size) schedule();
    },
    track(numbers) {
      tracked = new Set(numbers);
      anchors = null;
      if (state.anchors.size) commit({ anchors: NO_ANCHORS });
    },
    freezeEditor(rect) {
      if (!sameRect(state.editor, rect)) commit({ editor: rect });
    },
    setFlash(n) {
      if (state.flash !== n) commit({ flash: n });
    },
  };
}

/** The store's state in a component (re-renders that component only). */
export function useFrameState(store: FrameStore): FrameState {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
