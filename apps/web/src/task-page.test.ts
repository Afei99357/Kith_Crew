import {
  EnginePolicySchema,
  type HelperQuestion,
  type HistoryPage,
  type Interaction,
  type ListEntry,
  type TimelineItem,
  type VerificationRun,
} from "@kith/contracts";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRightNow } from "../../server/src/orchestration/right-now.js";
import type {
  ChatMessage,
  LeadContext,
  PlanRevision,
  SummaryLead,
  TaskContext,
  TaskCounts,
} from "./api.js";
import { HelperList } from "./components/HelperList.js";
import { LeadPlanHistory } from "./components/LeadTaskPanel.js";
import { RightNow } from "./components/RightNow.js";
import { WorkflowProgress } from "./components/WorkflowProgress.js";
import type { PageQuery } from "./historyFeed.js";
import { CheckRunsFold } from "./pages/TaskWorkspace.js";
import {
  interactionsFor,
  listFeed,
  liveRightNow,
  loadAll,
  pagedLead,
  SUMMARY_THROTTLE_MS,
  TaskPageSync,
} from "./taskPage.js";

const at = (second: number) => new Date(Date.parse("2026-11-17T09:00:00.000Z") + second * 1000);
const iso = (second: number) => at(second).toISOString();
const html = (node: ReactNode) => renderToStaticMarkup(createElement("div", null, node));
const step = (id: string, status = "completed") => ({
  id,
  title: `Step ${id}`,
  dependsOn: [],
  status,
  outcome: null,
});

/** A fake list route over a whole list (oldest first): newest first, numbered like the server. */
function listServer<T>(all: T[], value: (item: T, index: number) => unknown = (item) => item) {
  const calls: PageQuery[] = [];
  const fetch = async (q: PageQuery): Promise<HistoryPage<ListEntry<never>>> => {
    calls.push(q);
    const end = q.before !== undefined && q.after === undefined ? Number(q.before) : all.length;
    const start = Math.max(0, end - (q.limit ?? 100));
    const items = [];
    for (let index = end - 1; index >= start; index--)
      items.push({ n: index + 1, value: value(all[index]!, index) as never });
    return {
      items,
      olderCursor: start > 0 ? String(start) : null,
      watermark: "0",
      complete: true,
    };
  };
  return { fetch, calls };
}

function longLead() {
  const decisions = Array.from({ length: 250 }, (_, index) => ({
    decision: {
      protocolVersion: 1,
      id: `d${index}`,
      generation: 1,
      expectedRevision: index,
      action: "reply",
      reason: `Decision ${index}. More.`,
    },
    approval: index === 249 ? "pending" : "approved",
    revision: index + 1,
    createdAt: iso(index),
  })) as unknown as LeadContext["decisions"];
  const helpers = Array.from({ length: 130 }, (_, index) => ({
    id: `h${index}`,
    number: index + 1,
    question: `Question ${index}? Explain.`,
    agentIndex: 0,
    selection: { runtime: "codex", provider: "fake", model: "m" },
    status: (["answered", "failed", "running", "partial", "waiting"] as const)[index % 5],
    waitingReason: null,
    askedAt: iso(index),
    startedAt: iso(index),
    endedAt: index % 5 === 2 || index % 5 === 4 ? null : iso(index + 1),
    answer:
      index % 5 === 0 || index % 5 === 3
        ? { answer: `Answer ${index}.`, confidence: "high", sources: [] }
        : null,
    askedInDecisionRound: 1,
    usedInStepIds: [],
    attemptId: null,
    askedBy: { role: "lead", planning: true },
  })) as unknown as HelperQuestion[];
  const steps = [step("a")];
  const planRevisions: PlanRevision[] = [];
  for (let index = 0; index < 110; index++) {
    steps.push(step(`s${index}`, index === 109 ? "running" : "completed"));
    planRevisions.push({
      decisionId: `r${index}`,
      steps: [...steps],
      createdAt: iso(index),
      ...(index % 7 === 3 ? { messageIds: [`m${index}`], askedText: `Ask ${index}` } : {}),
      ...(index % 11 === 5
        ? { reason: "Because. Then more.", dropped: [{ id: `x${index}`, title: "Old" }] }
        : {}),
    });
  }
  const lead = {
    run: {
      taskId: "task",
      policy: EnginePolicySchema.parse({ leadAgentId: "lead" }),
      phase: "working",
      revision: 250,
      generation: 1,
    },
    decisions,
    assignments: [],
    workflow: {
      plan: steps,
      planRevisions,
      verification: { status: "passed", runIds: [] },
      criteria: [],
      stepId: null,
    },
    helpers,
    permissionChanges: [],
    turnLevels: [],
    active: true,
    enabled: true,
  } as unknown as LeadContext;
  return lead;
}

/** The server's counts and current entries for `lead` (what `/context` sends). */
function summaryOf(lead: LeadContext): { summary: SummaryLead; counts: TaskCounts } {
  const { decisions, helpers, ...rest } = lead;
  const workflow = lead.workflow!;
  const first = new Map<string, boolean>();
  for (const revision of workflow.planRevisions)
    for (const entry of revision.steps)
      if (!first.has(entry.id)) first.set(entry.id, Boolean(revision.messageIds?.length));
  const status = (s: HelperQuestion["status"]) =>
    (helpers ?? []).filter((question) => question.status === s).length;
  return {
    summary: {
      ...rest,
      workflow: {
        ...workflow,
        planRevisions: workflow.planRevisions.slice(-2),
        helpers: (helpers ?? []).filter((question) => !question.endedAt).slice(-20),
      } as never,
      askedStepIds: workflow.plan.flatMap((entry) => (first.get(entry.id) ? [entry.id] : [])),
      lastDecision: decisions.at(-1) ?? null,
      pendingDecision: decisions.findLast((entry) => entry.approval === "pending") ?? null,
      lastPermissionChange: null,
    },
    counts: {
      decisions: decisions.length,
      planRevisions: workflow.planRevisions.length,
      helpers: helpers?.length ?? 0,
      helperAnswers: (helpers ?? []).filter((q) => q.answer !== null && q.status !== "failed")
        .length,
      helperAnswered: (helpers ?? []).filter((q) => q.answer !== null).length,
      helperStatus: {
        waiting: status("waiting"),
        running: status("running"),
        answered: status("answered"),
        partial: status("partial"),
        failed: status("failed"),
      },
      droppedSteps: workflow.planRevisions.reduce((sum, r) => sum + (r.dropped?.length ?? 0), 0),
      interactions: 0,
      verification: 0,
      verificationPassed: 0,
      verificationFailed: 0,
      attempts: 0,
      sessions: 0,
      permissionChanges: 0,
      messages: 0,
    },
  };
}

/** Today's lead, read through the paged routes until every older page is loaded. */
async function pagedFromServer(lead: LeadContext) {
  const { summary, counts } = summaryOf(lead);
  const revisions = lead.workflow!.planRevisions;
  const decisions = listFeed(
    listServer(lead.decisions, (entry, index) => ({ ...entry, number: index + 1 })).fetch,
    (entry: LeadContext["decisions"][number]) => entry.decision.id,
  );
  const helpers = listFeed(
    listServer(lead.helpers ?? []).fetch,
    (entry: HelperQuestion) => entry.id,
  );
  const planRevisions = listFeed(
    listServer(revisions, (revision, index) => {
      const before = new Set(revisions[index - 1]?.steps.map((entry) => entry.id) ?? []);
      return {
        ...revision,
        n: index,
        addedStepIds: revision.steps.map((entry) => entry.id).filter((id) => !before.has(id)),
      };
    }).fetch,
    (entry: PlanRevision) => entry.decisionId,
  );
  // Each starts with its newest page only.
  const feeds = [decisions, helpers, planRevisions] as Array<{ start(): Promise<void> }>;
  for (const feed of feeds) await feed.start();
  const partial = pagedLead(summary, counts, {
    decisions: decisions.items.map((entry) => entry.value),
    helpers: helpers.items.map((entry) => entry.value),
    planRevisions: planRevisions.items.map((entry) => entry.value),
  });
  // Scrolling near each section's end loads the rest.
  for (const feed of [decisions, helpers, planRevisions] as never[]) await loadAll(feed);
  const loaded = pagedLead(summary, counts, {
    decisions: decisions.items.map((entry) => entry.value),
    helpers: helpers.items.map((entry) => entry.value),
    planRevisions: planRevisions.items.map((entry) => entry.value),
  });
  return { partial: partial!, loaded: loaded! };
}

describe("Task page lists read in pages render as today when fully loaded (Task 8b)", () => {
  it("decisions: 'Why this work?' and Earlier decisions (N), with the total from the server", async () => {
    const lead = longLead();
    const view = (l: LeadContext) =>
      html(
        createElement(LeadPlanHistory, { lead: { ...l, workflow: null }, agents: [], events: [] }),
      );
    const { partial, loaded } = await pagedFromServer(lead);
    expect(view(loaded)).toBe(view(lead));
    // Before the older pages load, the header already says the whole count.
    expect(view(partial)).toContain("Earlier decisions (249)");
    expect(view(partial)).toContain("Decision 250 · Awaiting approval");
  });

  it("helpers: Helpers section counts and rows", async () => {
    const lead = longLead();
    const view = (l: LeadContext) => html(createElement(HelperList, { lead: l, taskId: "task" }));
    const { partial, loaded } = await pagedFromServer(lead);
    expect(view(loaded)).toBe(view(lead));
    const counts = (markup: string) =>
      /<span class="muted small"> · ([^<]*)<\/span>/.exec(markup)?.[1];
    expect(counts(view(partial))).toBe(counts(view(lead)));
  });

  it("plan revisions: Plan & progress (revision list, dropped total, 'added because you asked')", async () => {
    const lead = longLead();
    const view = (l: LeadContext) => html(createElement(WorkflowProgress, { lead: l }));
    const { partial, loaded } = await pagedFromServer(lead);
    expect(view(loaded)).toBe(view(lead));
    expect(view(partial)).toContain("Plan revisions (110)");
    expect(view(lead)).toContain("added because you asked");
  });

  it("check runs: the Check runs fold (header totals from the server's counts)", () => {
    const runs = Array.from({ length: 140 }, (_, index) => ({
      id: `run-${index}`,
      parentTaskId: "task",
      subtaskId: null,
      assignmentId: null,
      commandRef: "test",
      commandDisplay: "pnpm test",
      exitCode: index % 4 ? 0 : 1,
      result: index % 4 ? "passed" : index % 8 ? "failed" : "error",
      startedAt: iso(index),
      endedAt: iso(index + 1),
      stdoutDigest: null,
      stdoutExcerpt: "",
      stderrDigest: null,
      stderrExcerpt: "",
      artifactPath: null,
    })) as unknown as VerificationRun[];
    const commands = [{ id: "t", label: "test", command: "pnpm test", enabled: true }] as never;
    const today = html(createElement(CheckRunsFold, { runs, lead: null, commands }));
    const totals = {
      total: runs.length,
      passed: runs.filter((run) => run.result === "passed").length,
    };
    const loaded = html(createElement(CheckRunsFold, { runs, totals, lead: null, commands }));
    expect(loaded).toBe(today);
    const partial = html(
      createElement(CheckRunsFold, { runs: runs.slice(-100), totals, lead: null, commands }),
    );
    expect(partial).toContain("Check runs (140)");
    expect(partial).toContain(`${140 - totals.passed} failed`);
  });

  it("interactions: each permission card's question travels with its Chat item", () => {
    const question = (id: string, status: Interaction["status"]) =>
      ({ id, status, allowedResponses: ["once"] }) as unknown as Interaction;
    const card = (id: string, interaction: Interaction) =>
      ({
        id: `m-${id}`,
        kind: "permission",
        payload: { interactionId: id },
        interaction,
      }) as unknown as ChatMessage;
    const all = [question("i1", "resolved"), question("i2", "pending"), question("i3", "pending")];
    const today = new Map(all.map((entry) => [entry.id, entry]));
    const messages = [card("i1", all[0]!), card("i2", all[1]!)];
    // i3 waits with its card on an older page: Needs you still finds it (open questions).
    const byId = interactionsFor(messages, [all[1]!, all[2]!], new Map());
    for (const id of ["i1", "i2", "i3"]) expect(byId.get(id)).toEqual(today.get(id));
    // An answer elsewhere: the newer read of the question wins over the Chat item's copy.
    const answered = question("i2", "resolved");
    expect(interactionsFor(messages, [], new Map([["i2", answered]])).get("i2")).toEqual(answered);
  });
});

describe("Right now moves on its own; no full /context over time (Task 8b A4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function syncWith(active: boolean) {
    const reads = { context: 0, lists: 0 };
    const context = {
      task: { id: "task" },
      lead: { active },
      counts: {},
    } as unknown as TaskContext;
    const empty = async () => ({ items: [], olderCursor: null, watermark: "0", complete: true });
    const sync = new TaskPageSync({
      fetchContext: async () => {
        reads.context++;
        return context;
      },
      fetchList: async () => {
        reads.lists++;
        return empty();
      },
      fetchChat: empty,
      fetchTimeline: empty,
      onContext: () => {},
      onLists: () => {},
      onChat: () => {},
      onTimeline: () => {},
      onError: () => {},
    });
    return { sync, reads };
  }

  it("an active task makes no /context request over time; an event prompts one summary read", async () => {
    const { sync, reads } = syncWith(true);
    sync.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(reads.context).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads.context).toBe(1);
    // A burst of task events reads the summary once (throttled), lists catch up.
    const lists = reads.lists;
    for (let i = 0; i < 20; i++) sync.prompt();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads.context).toBe(2);
    expect(reads.lists).toBeGreaterThan(lists);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads.context).toBe(2);
    sync.dispose();
  });

  it("catches up during a continuous stream of task events", async () => {
    const { sync, reads } = syncWith(true);
    sync.start();
    await vi.advanceTimersByTimeAsync(10);
    const initial = reads.lists;
    for (let i = 0; i < 16; i++) {
      sync.prompt();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(reads.lists).toBeGreaterThan(initial);
    sync.dispose();
  });

  it("'No reply from the agent' appears at the same threshold, from the server's timestamps alone", () => {
    const limit = 300_000;
    const started = at(0).getTime();
    const silentSince = at(60).getTime();
    const input = (now: Date) =>
      ({
        state: { plan: [], helpers: [], workers: [], consumedMs: 0, stepId: null },
        run: {
          taskId: "task",
          policy: EnginePolicySchema.parse({ leadAgentId: "lead" }),
          phase: "working",
        },
        executions: [
          {
            role: "supervisor",
            workerId: null,
            selection: { runtime: "codex" },
            started,
            silentSince,
          },
        ],
        running: [],
        limits: {
          maxLeadWorkerAgents: 3,
          loginCap: () => null,
          hold: () => null,
          helperCap: () => 4,
        },
        accountLabels: () => "Codex",
        now,
        silenceLimitMs: limit,
      }) as never;
    const read = buildRightNow(input(at(61)))!;
    const view = (rightNow: unknown) =>
      html(createElement(RightNow, { rightNow: rightNow as never }));
    for (const seconds of [61, 120, 209, 210, 211, 400]) {
      const elapsed = (seconds - 61) * 1000;
      // What the page shows `elapsed` after its one read = what a fresh read would say then.
      expect(view(liveRightNow(read, elapsed))).toBe(view(buildRightNow(input(at(seconds)))));
    }
    expect(view(liveRightNow(read, (209 - 61) * 1000))).not.toContain("No reply from the agent");
    expect(view(liveRightNow(read, (210 - 61) * 1000))).toContain(
      "No reply from the agent for 3 min",
    );
  });

  it.each(["initial", "task event", "manual refresh"])(
    "first load waits for every list page before publishing the summary (%s)",
    async (trigger) => {
      const order: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const page = { items: [], olderCursor: null, watermark: "0", complete: true };
      const fetchContext = vi.fn(async () => ({ counts: {} }) as never);
      const sync = new TaskPageSync({
        fetchContext,
        fetchList: async (name, query) => {
          if (name !== "helpers" || query.after !== undefined) return page;
          await gate;
          return {
            ...page,
            items: [{ n: 1, value: { id: "helper", status: "running" } }],
          } as never;
        },
        fetchChat: async () => page,
        fetchTimeline: async () => page,
        onContext: () => order.push("context"),
        onLists: ({ helpers }) => {
          if (helpers.length) order.push("helper row");
        },
        onChat: () => {},
        onTimeline: () => {},
        onError: () => {},
      });

      sync.start();
      if (trigger === "task event") sync.prompt();
      if (trigger === "manual refresh") void sync.load();
      await vi.advanceTimersByTimeAsync(SUMMARY_THROTTLE_MS);
      const summaryReads = trigger === "initial" ? 1 : 2;
      expect(fetchContext).toHaveBeenCalledTimes(summaryReads);
      expect(order).not.toContain("context");

      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(order.filter((entry) => entry === "context")).toHaveLength(summaryReads);
      expect(order[0]).toBe("helper row");
      sync.dispose();
    },
  );

  it("catch-up rotates through older open helpers instead of rereading the newest page by key", async () => {
    const helpers = Array.from({ length: 160 }, (_, index) => ({
      id: `h${index}`,
      status: "running",
    }));
    const queries: PageQuery[] = [];
    const server = listServer(helpers);
    let lists: { helpers: Array<{ id: string; status: string }> } = { helpers: [] };
    const empty = { items: [], olderCursor: null, watermark: "0", complete: true };
    const sync = new TaskPageSync({
      fetchContext: async () => ({ counts: {} }) as never,
      fetchList: async (name, query) => {
        if (name !== "helpers") return empty;
        queries.push(query);
        const result = await server.fetch(query);
        if (query.after === undefined) return result as never;
        const extra = (query.ids ?? []).flatMap((id) => {
          const index = helpers.findIndex((entry) => entry.id === id);
          return index < 0 ? [] : [{ n: index + 1, value: helpers[index] as never }];
        });
        return { ...result, items: [...result.items, ...extra] } as never;
      },
      fetchChat: async () => empty,
      fetchTimeline: async () => empty,
      onContext: () => {},
      onLists: (next) => {
        lists = next as never;
      },
      onChat: () => {},
      onTimeline: () => {},
      onError: () => {},
    });
    sync.start();
    await vi.advanceTimersByTimeAsync(10);
    await sync.loadOlder("helpers");
    expect(lists.helpers[0]).toEqual({ id: "h0", status: "running" });
    helpers[59] = { id: "h59", status: "answered" };
    sync.prompt();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(queries.at(-1)?.ids).toEqual(helpers.slice(0, 50).map(({ id }) => id));
    expect(lists.helpers[59]).toEqual({ id: "h59", status: "running" });
    sync.prompt();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(queries.at(-1)?.ids?.slice(0, 10)).toEqual(helpers.slice(50, 60).map(({ id }) => id));
    expect(queries.at(-1)?.ids).toHaveLength(50);
    expect(lists.helpers[59]).toEqual({ id: "h59", status: "answered" });
    sync.dispose();
  });
});

describe("What happened paging", () => {
  it("uses the display boundary for live reports with journal ids outside chronological order", async () => {
    const item = (id: string, kind: string, time: number, journalId: number): TimelineItem => ({
      id,
      kind,
      at: at(time).toISOString(),
      journalId,
      title: id,
    });
    const earlier = item("earlier-report", "worker_reported", 4, 15);
    const start = item("start", "worker_started", 5, 7);
    const report = item("report", "worker_reported", 5, 6);
    const later = item("later-message", "message_posted", 6, 8);
    const empty = { items: [], olderCursor: null, watermark: "0", complete: true };
    const sync = new TaskPageSync({
      fetchContext: async () => ({ counts: {} }) as never,
      fetchList: async () => empty,
      fetchChat: async () => empty,
      fetchTimeline: async (query) => {
        if (query.after) return { ...empty, items: [report, earlier], watermark: "15" };
        if (query.before) return { ...empty, items: [earlier], watermark: "15" };
        return { ...empty, items: [later, start], olderCursor: "start-position", watermark: "8" };
      },
      onContext: () => {},
      onLists: () => {},
      onChat: () => {},
      onTimeline: () => {},
      onError: () => {},
    });
    await sync.timeline.start();
    await sync.timeline.prompt();
    expect(sync.timeline.items).toEqual([start, report, later]);
    await sync.timeline.loadOlder();
    expect(sync.timeline.items).toEqual([earlier, start, report, later]);
    sync.dispose();
  });
});
