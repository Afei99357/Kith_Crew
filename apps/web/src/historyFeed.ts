import type { HistoryPage } from "@kith/contracts";

export type PageQuery = {
  before?: string;
  after?: string;
  around?: string;
  limit?: number;
  /** Lists' catch-up: loaded entries still open, re-read by key. */
  ids?: string[];
};

/** Most pages one catch-up reads before it yields (a later prompt continues from the watermark). */
const MAX_CATCH_UP_PAGES = 50;
/** The page size used to close the gap between an Open in Chat target and the loaded messages. */
export const GAP_PAGE = 200;
/**
 * Most gap pages one Open in Chat reads (1000 rows at the route's 200-row maximum). A target
 * further back than that is not loaded: the list stays one unbroken run (no hole between the
 * target page and what is loaded, which no later read would fill) and older pages keep loading
 * on scroll as usual. The page scrolls to nothing, as for a message that is gone.
 */
export const MAX_GAP_PAGES = 5;

/**
 * One task history list (Chat messages or "What happened" rows) read from the paged routes:
 * the newest page first, older pages on demand, and catch-up from the page's watermark whenever
 * a live notification (or a stream gap) prompts it. Durable history only ever comes from the
 * routes; notifications are prompts. Rows are keyed by stable id and replaced by key, so a page
 * and a catch-up that both carry a row show it once. Reads run one at a time, in order.
 */
export class HistoryFeed<T> {
  private rows = new Map<string, { item: T; rank: number }>();
  private queue: Promise<void> = Promise.resolve();
  private pendingCatchUp: Promise<void> | null = null;
  private pendingOlder: Promise<void> | null = null;
  private older: string | null = null;
  private started = false;
  private sorted: T[] = [];
  /** The covered position: advanced only after a complete catch-up (or the first page). */
  watermark: string | null = null;

  constructor(
    private readonly options: {
      fetchPage: (query: PageQuery) => Promise<HistoryPage<T>>;
      key: (item: T) => string;
      /** The order the route pages by (message seq, journal id). */
      order: (item: T) => number;
      /** The page's order when it uses a compound key instead of a numeric position. */
      compare?: (a: T, b: T) => number;
      onChange?: (items: T[]) => void;
    },
  ) {}

  get items(): T[] {
    return this.sorted;
  }

  get hasOlder(): boolean {
    return this.older !== null;
  }

  has(key: string): boolean {
    return this.rows.has(key);
  }

  private run(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => {});
    return next;
  }

  private publish() {
    this.sorted = [...this.rows.values()]
      .sort((a, b) => this.compare(a.item, b.item) || a.rank - b.rank)
      .map((row) => row.item);
    this.options.onChange?.(this.sorted);
  }

  private oldest(): number {
    let min = Number.POSITIVE_INFINITY;
    for (const { item } of this.rows.values()) min = Math.min(min, this.options.order(item));
    return min;
  }

  private compare(a: T, b: T): number {
    return this.options.compare
      ? this.options.compare(a, b)
      : this.options.order(a) - this.options.order(b);
  }

  /**
   * Adds or replaces rows by key. A catch-up row older than everything loaded, while older pages
   * remain, belongs to a page not loaded yet: it arrives with that page instead.
   */
  private merge(items: T[], catchUp = false) {
    const oldest = this.sorted[0];
    // Rows of one page keep the page's order among equal positions; the page is newest first
    // for `before` reads and oldest first for `after` reads.
    items.forEach((item, index) => {
      const key = this.options.key(item);
      if (
        catchUp &&
        !this.rows.has(key) &&
        this.older !== null &&
        oldest !== undefined &&
        this.compare(item, oldest) < 0
      )
        return;
      this.rows.set(key, { item, rank: index });
    });
  }

  /** The newest page. Replaces what was loaded (a stale row is dropped by a fresh page). */
  start(): Promise<void> {
    this.started = true;
    return this.run(() => this.readNewest());
  }

  private async readNewest() {
    const page = await this.options.fetchPage({});
    this.rows.clear();
    this.merge(page.items);
    this.older = page.olderCursor;
    this.watermark = page.watermark;
    this.publish();
  }

  /**
   * Something changed: read what changed since the watermark. Prompts that arrive while a catch-up
   * waits to run join it; one that arrives while it runs queues another, so nothing is missed.
   */
  prompt(): Promise<void> {
    if (this.pendingCatchUp) return this.pendingCatchUp;
    const pending = this.run(async () => {
      this.pendingCatchUp = null;
      await this.catchUp();
    });
    this.pendingCatchUp = pending;
    return pending;
  }

  private async catchUp() {
    if (!this.started) return;
    // The first page failed (or found nothing to read yet, e.g. no lead): read it now.
    if (this.watermark === null) return this.readNewest();
    let cursor = this.watermark;
    for (let pages = 0; pages < MAX_CATCH_UP_PAGES; pages++) {
      const page = await this.options.fetchPage({ after: cursor });
      this.merge(page.items, true);
      cursor = page.watermark;
      if (page.complete) {
        this.watermark = page.watermark;
        break;
      }
    }
    this.publish();
  }

  /** The next older page, if any (scrolling near the oldest row). */
  loadOlder(): Promise<void> {
    if (this.pendingOlder) return this.pendingOlder;
    const pending = this.run(async () => {
      this.pendingOlder = null;
      await this.readOlder();
      this.publish();
    });
    this.pendingOlder = pending;
    return pending;
  }

  private async readOlder(limit?: number) {
    if (this.older === null) return;
    const page = await this.options.fetchPage({
      before: this.older,
      ...(limit ? { limit } : {}),
    });
    this.merge(page.items);
    this.older = page.olderCursor;
  }

  /**
   * Loads the page around `key` (a message not on screen), then the pages between it and what is
   * loaded, so the list stays one unbroken run from the target to the newest row.
   */
  around(key: string): Promise<void> {
    return this.run(async () => {
      if (this.rows.has(key)) return;
      const page = await this.options.fetchPage({ around: key });
      if (!page.items.length) return;
      const newest = Math.max(...page.items.map((item) => this.options.order(item)));
      const oldest = Math.min(...page.items.map((item) => this.options.order(item)));
      // Orders are shared by every task, so their distance says nothing about the rows between:
      // the server counts this task's rows newer than the target page, and those not loaded yet
      // are the gap. A target beyond the cap is left unloaded without reading the gap at all.
      const loadedNewer = () =>
        [...this.rows.values()].filter(({ item }) => this.options.order(item) > newest).length;
      const gap = () =>
        page.newerCount === undefined
          ? this.oldest() - newest - 1
          : page.newerCount - loadedNewer();
      if (this.older !== null && gap() > GAP_PAGE * MAX_GAP_PAGES) return;
      for (let pages = 0; this.older !== null && gap() > 0; pages++) {
        if (pages === MAX_GAP_PAGES) {
          // Still a gap (sparse orders): keep the gap pages read, which extend the run, and
          // leave the target out rather than leave a hole.
          this.publish();
          return;
        }
        const cursor = this.older;
        await this.readOlder(GAP_PAGE);
        if (this.older === cursor) break;
      }
      this.merge(page.items);
      if (this.oldest() >= oldest) this.older = page.olderCursor;
      this.publish();
    });
  }
}

/** Open in Chat: load the message's page when it is not on screen, then scroll to it. */
export async function revealMessage<T>(
  feed: HistoryFeed<T>,
  id: string,
  scroll: (id: string) => void,
): Promise<void> {
  if (!feed.has(id)) {
    try {
      await feed.around(id);
    } catch {
      /* the message is gone: scroll to nothing, as before */
    }
  }
  scroll(id);
}
