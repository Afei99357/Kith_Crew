import {
  compareTimelinePosition,
  type HelperQuestion,
  type HistoryPage,
  type Interaction,
  type ListEntry,
  type RightNow,
  type TimelineItem,
  type VerificationRun,
} from "@kith/contracts";
import type {
  ChatMessage,
  LeadContext,
  PlanRevision,
  SummaryLead,
  TaskContext,
  TaskCounts,
  TaskLists,
} from "./api.js";
import { HistoryFeed, type PageQuery } from "./historyFeed.js";

type Decision = LeadContext["decisions"][number];

/** A paged task list (decisions, check runs, helpers, plan revisions) in the list's own order. */
export function listFeed<T>(
  fetchPage: (query: PageQuery) => Promise<HistoryPage<ListEntry<T>>>,
  key: (value: T) => string,
  onChange?: (items: Array<ListEntry<T>>) => void,
): HistoryFeed<ListEntry<T>> {
  return new HistoryFeed<ListEntry<T>>({
    fetchPage,
    key: (entry) => key(entry.value),
    order: (entry) => entry.n,
    ...(onChange ? { onChange } : {}),
  });
}

/** Loads every older page (tests; and the plan's "fully loaded" view). */
export async function loadAll<T>(feed: HistoryFeed<T>): Promise<void> {
  while (feed.hasOlder) await feed.loadOlder();
}

/** The lists the task page reads in pages, as loaded so far (oldest first). */
export interface LoadedLists {
  decisions: Decision[];
  helpers: HelperQuestion[];
  planRevisions: PlanRevision[];
}

/**
 * The lead as the page's components read it: the bounded summary, the lists loaded so far, and
 * the server's totals (headers and counts never depend on what is loaded). The current entries
 * the summary carries (the pending and latest decision, open helper questions) are merged in, so
 * they show before their list's page arrives.
 */
export function pagedLead(
  summary: SummaryLead | null,
  counts: TaskCounts,
  lists: LoadedLists,
  loadOlder?: LeadContext["loadOlder"],
): LeadContext | null {
  if (!summary) return null;
  const { lastDecision, pendingDecision, lastPermissionChange: _last, ...lead } = summary;
  const decisions = new Map(lists.decisions.map((entry) => [entry.decision.id, entry]));
  for (const extra of [pendingDecision, lastDecision])
    if (extra && !decisions.has(extra.decision.id))
      decisions.set(extra.decision.id, {
        ...extra,
        ...(extra === lastDecision ? { number: counts.decisions } : {}),
      });
  const open = summary.workflow?.helpers ?? [];
  const openIds = new Set(open.map((question) => question.id));
  const loadedIds = new Set(lists.helpers.map((question) => question.id));
  const helpers = [
    ...lists.helpers.map((question) =>
      openIds.has(question.id) ? open.find((entry) => entry.id === question.id)! : question,
    ),
    ...open.filter((question) => !loadedIds.has(question.id)),
  ];
  return {
    ...lead,
    decisions: [...decisions.values()].sort((a, b) => a.revision - b.revision),
    helpers,
    workflow: summary.workflow
      ? (() => {
          const { helpers: _open, ...workflow } = summary.workflow;
          return { ...workflow, planRevisions: lists.planRevisions };
        })()
      : null,
    totals: {
      decisions: counts.decisions,
      planRevisions: counts.planRevisions,
      droppedSteps: counts.droppedSteps,
      helpers: counts.helpers,
      helperAnswers: counts.helperAnswers,
      helperAnswered: counts.helperAnswered,
      helperStatus: counts.helperStatus,
    },
    ...(loadOlder ? { loadOlder } : {}),
  };
}

/**
 * Each interaction a Chat permission card or "Needs you" may need: the copy its Chat item
 * carries, then the open questions from the latest summary, then any re-read after it stopped
 * waiting (newest wins).
 */
export function interactionsFor(
  messages: ChatMessage[],
  open: Interaction[],
  reread: Map<string, Interaction>,
): Map<string, Interaction> {
  const byId = new Map<string, Interaction>();
  for (const message of messages)
    if (message.interaction) byId.set(message.interaction.id, message.interaction);
  for (const interaction of open) byId.set(interaction.id, interaction);
  for (const [id, interaction] of reread) byId.set(id, interaction);
  return byId;
}

/**
 * Right now `elapsed` ms after it was read: each clock and each provider silence moves on, and
 * "No reply from the agent for …" appears once the silence reaches half the limit, as the server
 * would say it then.
 */
export function liveRightNow(rightNow: RightNow, elapsed: number): RightNow {
  if (elapsed <= 0) return rightNow;
  const limit = rightNow.silenceLimitMs;
  return {
    ...rightNow,
    active: rightNow.active.map((entry) => {
      const { silentMs: _shown, ...rest } = entry;
      const moved = { ...rest, sinceMs: entry.sinceMs + elapsed };
      if (entry.silenceMs === undefined || limit === undefined) return { ...entry, ...moved };
      const silence = entry.silenceMs + elapsed;
      return {
        ...moved,
        silenceMs: silence,
        ...(silence >= limit / 2 ? { silentMs: silence } : {}),
      };
    }),
  };
}

export interface ListsState extends LoadedLists {
  checks: VerificationRun[];
  hasOlder: Record<keyof TaskLists, boolean>;
}

const LIST_KEYS: { [K in keyof TaskLists]: (value: TaskLists[K]) => string } = {
  decisions: (entry) => entry.decision.id,
  checks: (run) => run.id,
  helpers: (question) => question.id,
  "plan-revisions": (revision) => revision.decisionId,
};

const LIST_PAGE_SIZE = 100;

/** Matches the server's bound on entries re-read by key per catch-up. */
export const LIST_REREAD_MAX = 50;

/** Entries that may still change: a decision waiting for approval, a helper not finished. */
const STILL_OPEN: { [K in keyof TaskLists]: (value: TaskLists[K]) => boolean } = {
  decisions: (entry) => entry.approval === "pending",
  // Check runs are recorded once finished; plan revisions never change.
  checks: () => false,
  helpers: (question) => question.status === "waiting" || question.status === "running",
  "plan-revisions": () => false,
};

/** How long after a summary read a task event may prompt the next one. */
export const SUMMARY_THROTTLE_MS = 1500;
/** How long task events gather before the pages catch up. */
export const CATCH_UP_DEBOUNCE_MS = 150;

/**
 * What the task page reads, and when: the bounded `/context` once, then again only when a task
 * event (or a stream gap) prompts it, at most every 1.5 s; Chat, What happened and the lists
 * catch up on the same prompts. Nothing is read on a timer: Right now's clocks move on their own
 * (`liveRightNow`).
 */
export class TaskPageSync {
  readonly chat: HistoryFeed<ChatMessage>;
  readonly timeline: HistoryFeed<TimelineItem>;
  readonly lists: { [K in keyof TaskLists]: HistoryFeed<ListEntry<TaskLists[K]>> };
  private disposed = false;
  private contextAt = 0;
  private firstListPages?: Promise<unknown>;
  private contextTimer: ReturnType<typeof setTimeout> | null = null;
  private promptTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: {
      fetchContext: () => Promise<TaskContext>;
      fetchList: <K extends keyof TaskLists>(
        name: K,
        query: PageQuery,
      ) => Promise<HistoryPage<ListEntry<TaskLists[K]>>>;
      fetchChat: (query: PageQuery) => Promise<HistoryPage<ChatMessage>>;
      fetchTimeline: (query: PageQuery) => Promise<HistoryPage<TimelineItem>>;
      onContext: (context: TaskContext) => void;
      onLists: (lists: ListsState) => void;
      onChat: (items: ChatMessage[], hasOlder: boolean) => void;
      onTimeline: (items: TimelineItem[], hasOlder: boolean) => void;
      onError: (error: unknown) => void;
    },
  ) {
    this.chat = new HistoryFeed<ChatMessage>({
      fetchPage: options.fetchChat,
      key: (message) => message.id,
      order: (message) => message.seq,
      onChange: (items) => {
        if (!this.disposed) options.onChat(items, this.chat.hasOlder);
      },
    });
    this.timeline = new HistoryFeed<TimelineItem>({
      fetchPage: options.fetchTimeline,
      key: (item) => item.id,
      order: (item) => item.journalId ?? 0,
      compare: compareTimelinePosition,
      onChange: (items) => {
        if (!this.disposed) options.onTimeline(items, this.timeline.hasOlder);
      },
    });
    // The newest page is always refreshed. Rotate the requests for older open entries
    // so repeated catch-ups also reach entries far behind it.
    const feed = <K extends keyof TaskLists>(name: K) => {
      let newest = new Set<string>();
      let lastReread = Number.NEGATIVE_INFINITY;
      const key = LIST_KEYS[name];
      const list: HistoryFeed<ListEntry<TaskLists[K]>> = listFeed<TaskLists[K]>(
        async (query) => {
          if (query.before !== undefined) return options.fetchList(name, query);
          const candidates =
            query.after === undefined
              ? []
              : list.items.filter(
                  (entry) => STILL_OPEN[name](entry.value) && !newest.has(key(entry.value)),
                );
          const start = Math.max(
            0,
            candidates.findIndex((entry) => entry.n > lastReread),
          );
          const reread = [...candidates.slice(start), ...candidates.slice(0, start)].slice(
            0,
            LIST_REREAD_MAX,
          );
          const ids = reread.map((entry) => key(entry.value));
          const page = await options.fetchList(name, {
            ...query,
            limit: LIST_PAGE_SIZE,
            ...(ids.length ? { ids } : {}),
          });
          newest = new Set(page.items.slice(0, LIST_PAGE_SIZE).map((entry) => key(entry.value)));
          lastReread = reread.at(-1)?.n ?? lastReread;
          return page;
        },
        key,
        () => this.publishLists(),
      );
      return list;
    };
    this.lists = {
      decisions: feed("decisions"),
      checks: feed("checks"),
      helpers: feed("helpers"),
      "plan-revisions": feed("plan-revisions"),
    };
  }

  private publishLists() {
    if (this.disposed) return;
    const values = <T>(feed: HistoryFeed<ListEntry<T>>) => feed.items.map((entry) => entry.value);
    this.options.onLists({
      decisions: values(this.lists.decisions),
      checks: values(this.lists.checks),
      helpers: values(this.lists.helpers),
      planRevisions: values(this.lists["plan-revisions"]),
      hasOlder: {
        decisions: this.lists.decisions.hasOlder,
        checks: this.lists.checks.hasOlder,
        helpers: this.lists.helpers.hasOlder,
        "plan-revisions": this.lists["plan-revisions"].hasOlder,
      },
    });
  }

  start(): void {
    const fail = (caught: unknown) => {
      if (!this.disposed) this.options.onError(caught);
    };
    this.chat.start().catch(fail);
    // A task without a lead has no What happened (and no lead lists).
    this.timeline.start().catch(() => {});
    // First load: the summary (section totals) shows together with each list's first page, so
    // no header ever shows a total over rows not loaded yet. Both are read at once.
    this.firstListPages = Promise.allSettled(Object.values(this.lists).map((feed) => feed.start()));
    void this.loadContext();
  }

  /** Read immediately, but publish only after the first list pages settle. */
  private async loadContext(): Promise<void> {
    this.contextAt = Date.now();
    try {
      const context = await this.options.fetchContext();
      await this.firstListPages;
      if (!this.disposed) this.options.onContext(context);
    } catch (caught) {
      if (!this.disposed) this.options.onError(caught);
    }
  }

  /** Chat, What happened and the lists catch up from their watermarks, now. */
  async catchUp(): Promise<void> {
    try {
      await Promise.all([
        this.chat.prompt(),
        this.timeline.prompt(),
        ...Object.values(this.lists).map((feed) => feed.prompt().catch(() => {})),
      ]);
    } catch (caught) {
      if (!this.disposed) this.options.onError(caught);
    }
  }

  /** Everything, now (after one of your own actions). */
  async load(): Promise<void> {
    await Promise.all([this.loadContext(), this.catchUp()]);
  }

  /** A task event or a stream gap: coalesce page reads without waiting for the stream to stop. */
  prompt(): void {
    if (this.disposed) return;
    if (this.promptTimer === null)
      this.promptTimer = setTimeout(() => {
        this.promptTimer = null;
        void this.catchUp();
      }, CATCH_UP_DEBOUNCE_MS);
    if (this.contextTimer !== null) return;
    const wait = Math.max(0, this.contextAt + SUMMARY_THROTTLE_MS - Date.now());
    this.contextTimer = setTimeout(() => {
      this.contextTimer = null;
      void this.loadContext();
    }, wait);
  }

  /** A list's next older page (its section scrolled near its end). */
  loadOlder(name: keyof TaskLists): Promise<void> {
    return this.lists[name].loadOlder().catch(() => {});
  }

  dispose(): void {
    this.disposed = true;
    if (this.promptTimer !== null) clearTimeout(this.promptTimer);
    if (this.contextTimer !== null) clearTimeout(this.contextTimer);
  }
}

/** Nothing loaded yet. */
export const EMPTY_LISTS: ListsState = {
  decisions: [],
  checks: [],
  helpers: [],
  planRevisions: [],
  hasOlder: { decisions: false, checks: false, helpers: false, "plan-revisions": false },
};
