import type { HistoryPage } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { connectEvents, type EventSourceLike } from "./eventStream.js";
import {
  GAP_PAGE,
  HistoryFeed,
  MAX_GAP_PAGES,
  type PageQuery,
  revealMessage,
} from "./historyFeed.js";

type Item = { id: string; n: number; text: string };

/** A fake server: rows by order `n`, a journal of changes, watermark = number of changes seen. */
function server(initial: Item[]) {
  const rows = new Map(initial.map((item) => [item.id, item]));
  const changes: string[] = initial.map((item) => item.id);
  const calls: PageQuery[] = [];
  let gate: Promise<void> | null = null;
  const sorted = () => [...rows.values()].sort((a, b) => a.n - b.n);
  const fetch = async (q: PageQuery & { limit?: number }): Promise<HistoryPage<Item>> => {
    calls.push(q);
    const snapshot = changes.length;
    const rowsNow = sorted();
    if (gate) await gate;
    const limit = q.limit ?? 3;
    if (q.after !== undefined) {
      const from = Number(q.after);
      const ids = [...new Set(changes.slice(from, snapshot))];
      const page = ids.slice(0, 2);
      const complete = ids.length <= 2;
      const reached = complete ? snapshot : changes.indexOf(page.at(-1)!, from) + 1;
      return {
        items: page.map((id) => rows.get(id)!),
        olderCursor: null,
        watermark: String(reached),
        complete,
      };
    }
    let below = q.before === undefined ? Number.POSITIVE_INFINITY : Number(q.before);
    if (q.around !== undefined) below = rows.get(q.around)!.n + 2;
    const older = rowsNow.filter((item) => item.n < below);
    const page = older.slice(-limit);
    const top = page.at(-1)?.n ?? 0;
    return {
      items: [...page].reverse(),
      olderCursor: older.length > limit ? String(page[0]!.n) : null,
      watermark: String(snapshot),
      complete: true,
      ...(q.around !== undefined
        ? { newerCount: rowsNow.filter((item) => item.n > top).length }
        : {}),
    };
  };
  return {
    fetch,
    calls,
    add(item: Item) {
      rows.set(item.id, item);
      changes.push(item.id);
    },
    hold() {
      let release!: () => void;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        gate = null;
        release();
      };
    },
  };
}

const items = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `m${index + 1}`,
    n: index + 1,
    text: `t${index + 1}`,
  }));

function feedOf(s: ReturnType<typeof server>) {
  const seen: Item[][] = [];
  const feed = new HistoryFeed<Item>({
    fetchPage: s.fetch,
    key: (item) => item.id,
    order: (item) => item.n,
    onChange: (list) => seen.push(list),
  });
  return { feed, seen };
}

describe("Task page history: SSE-prompted catch-up", () => {
  it("useKithEvents reconnect uses last seen id (EventSource URL since=<last>)", async () => {
    const urls: string[] = [];
    const sources: Array<EventSourceLike & { fire(type: string, data?: string): void }> = [];
    const gaps: string[] = [];
    const timers: Array<() => void> = [];
    const stop = connectEvents({
      open: (url) => {
        urls.push(url);
        const listeners = new Map<string, (event: { data: string }) => void>();
        const source = {
          onopen: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onmessage: null as ((event: { data: string }) => void) | null,
          addEventListener: (type: string, fn: (event: { data: string }) => void) =>
            listeners.set(type, fn),
          close: () => {},
          fire(type: string, data = "{}") {
            if (type === "open") this.onopen?.();
            else if (type === "error") this.onerror?.();
            else if (type === "message") this.onmessage?.({ data });
            else listeners.get(type)?.({ data });
          },
        };
        sources.push(source);
        return source;
      },
      onEvent: () => {},
      onGap: (reason) => gaps.push(reason),
      onStatus: () => {},
      schedule: (fn) => timers.push(fn),
    });
    expect(urls).toEqual(["/api/events?since=0"]);
    sources[0]!.fire("open");
    sources[0]!.fire("message", JSON.stringify({ id: 41, type: "task.updated" }));
    sources[0]!.fire("message", JSON.stringify({ id: 42, type: "task.updated" }));
    sources[0]!.fire("error");
    timers.shift()!();
    expect(urls[1]).toBe("/api/events?since=42");
    sources[1]!.fire("open");
    // Events after a reconnect may have aged out of retention: the page catches up.
    expect(gaps).toEqual(["reconnect"]);
    stop();
  });

  it("warning event triggers onGap callback", () => {
    const gaps: string[] = [];
    let source!: {
      addEventListener: (type: string, fn: (message: { data: string }) => void) => void;
    };
    const listeners = new Map<string, (message: { data: string }) => void>();
    connectEvents({
      open: () => {
        source = {
          addEventListener: (type, fn) => listeners.set(type, fn),
        };
        return { ...source, onopen: null, onerror: null, onmessage: null, close: () => {} };
      },
      onEvent: () => {},
      onGap: (reason) => gaps.push(reason),
      onStatus: () => {},
      schedule: () => {},
    });
    listeners.get("warning")!({ data: "{}" });
    expect(gaps).toEqual(["warning"]);
  });

  it("catch-up after gap fetches after=watermark until complete", async () => {
    const s = server(items(3));
    const { feed } = feedOf(s);
    await feed.start();
    s.add({ id: "m4", n: 4, text: "t4" });
    s.add({ id: "m5", n: 5, text: "t5" });
    s.add({ id: "m6", n: 6, text: "t6" });
    s.add({ id: "m2", n: 2, text: "edited" });
    await feed.prompt();
    const afters = s.calls.filter((call) => call.after !== undefined).map((call) => call.after);
    expect(afters).toEqual(["3", "5"]);
    expect(feed.items.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(feed.items[1]!.text).toBe("edited");
    expect(feed.watermark).toBe("7");
  });

  it("notification arriving before first page response is not lost/duplicated", async () => {
    const s = server(items(2));
    const { feed } = feedOf(s);
    const release = s.hold();
    const started = feed.start();
    // Written after the first page's snapshot, notified before its response.
    s.add({ id: "m3", n: 3, text: "t3" });
    const prompted = feed.prompt();
    release();
    await started;
    await prompted;
    expect(feed.items.map((item) => item.id)).toEqual(["m1", "m2", "m3"]);
    // A notification after the response for a write the page already had: no duplicate.
    await feed.prompt();
    expect(feed.items.map((item) => item.id)).toEqual(["m1", "m2", "m3"]);
  });

  it("reconnect after SSE row aged out (listSince returns nothing older) still converges via watermark", async () => {
    const s = server(items(2));
    const { feed } = feedOf(s);
    await feed.start();
    // While disconnected: writes whose SSE rows are gone by the time the stream resumes.
    s.add({ id: "m3", n: 3, text: "t3" });
    s.add({ id: "m1", n: 1, text: "changed" });
    // The stream reconnects (no replayed events) and reports a gap.
    await feed.prompt();
    expect(feed.items.map((item) => [item.id, item.text])).toEqual([
      ["m1", "changed"],
      ["m2", "t2"],
      ["m3", "t3"],
    ]);
  });

  it("scroll to top loads older page with no new controls (DOM snapshot of controls unchanged)", async () => {
    const s = server(items(7));
    const { feed } = feedOf(s);
    await feed.start();
    expect(feed.items.map((item) => item.id)).toEqual(["m5", "m6", "m7"]);
    expect(feed.hasOlder).toBe(true);
    await feed.loadOlder();
    expect(feed.items.map((item) => item.id)).toEqual(["m2", "m3", "m4", "m5", "m6", "m7"]);
    await feed.loadOlder();
    expect(feed.hasOlder).toBe(false);
    expect(feed.items).toHaveLength(7);
    // A change to a row on an older page not loaded yet waits for that page.
    const t = server(items(7));
    const second = feedOf(t).feed;
    await second.start();
    t.add({ id: "m1", n: 1, text: "changed" });
    await second.prompt();
    expect(second.items.map((item) => item.id)).toEqual(["m5", "m6", "m7"]);
  });

  it("Open in Chat for message off-page fetches around= then scrollIntoView", async () => {
    const s = server(items(9));
    const { feed } = feedOf(s);
    await feed.start();
    const scrolled: string[] = [];
    await revealMessage(feed, "m2", (id) => scrolled.push(id));
    expect(s.calls.some((call) => call.around === "m2")).toBe(true);
    expect(scrolled).toEqual(["m2"]);
    // Chat stays one unbroken list from the target to the newest message.
    const ids = feed.items.map((item) => item.n);
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, index) => ids[0]! + index));
    expect(ids.at(-1)).toBe(9);
    expect(ids).toContain(2);
    // A message already on screen scrolls without a fetch.
    const before = s.calls.length;
    await revealMessage(feed, "m8", (id) => scrolled.push(id));
    expect(s.calls.length).toBe(before);
    expect(scrolled).toEqual(["m2", "m8"]);
  });

  it("Open in Chat reaches a nearby reply even when other tasks left big gaps in the message numbers", async () => {
    // Message numbers are shared by all tasks: this task's rows are 100 apart, so a reply only
    // ~25 rows back is thousands of numbers away.
    const sparse = Array.from({ length: 30 }, (_, index) => ({
      id: `m${index + 1}`,
      n: (index + 1) * 100,
      text: `t${index + 1}`,
    }));
    const s = server(sparse);
    const { feed } = feedOf(s);
    await feed.start();
    const scrolled: string[] = [];
    await revealMessage(feed, "m2", (id) => scrolled.push(id));
    expect(feed.has("m2")).toBe(true);
    expect(scrolled).toEqual(["m2"]);
    // Still one unbroken run from the target to the newest message.
    expect(feed.items.map((item) => item.id)).toEqual(
      sparse.slice(sparse.length - feed.items.length).map((item) => item.id),
    );
    expect(feed.items.at(-1)!.id).toBe("m30");
  });

  it("Open in Chat far beyond the gap cap reads a bounded number of pages and keeps the list unbroken", async () => {
    const total = GAP_PAGE * MAX_GAP_PAGES * 3;
    const s = server(items(total));
    const { feed } = feedOf(s);
    await feed.start();
    const scrolled: string[] = [];
    const reads = s.calls.length;
    await revealMessage(feed, "m2", (id) => scrolled.push(id));
    const gapReads = s.calls.slice(reads).filter((call) => call.before !== undefined);
    expect(gapReads.length).toBeLessThanOrEqual(MAX_GAP_PAGES);
    // Fallback: the target page is not spliced in with a hole; what is loaded stays one run.
    const ids = feed.items.map((item) => item.n);
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, index) => ids[0]! + index));
    expect(ids.at(-1)).toBe(total);
    expect(feed.has("m2")).toBe(false);
    expect(scrolled).toEqual(["m2"]);
    // Older pages still load from where the list ends.
    await feed.loadOlder();
    expect(feed.items[0]!.n).toBeLessThan(ids[0]!);
  });
});
