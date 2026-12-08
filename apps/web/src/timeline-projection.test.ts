import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EnginePolicySchema, type InboxRow, type TaskMessage } from "@kith/contracts";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
// The Phase 1 builder, frozen for comparison: the page must still say exactly this.
import { timelineEntries as legacyEntries } from "../../../tests/fixtures/legacy-timeline-entries.js";
import type { ChatMessage, LeadContext } from "./api.js";
import { TaskTimeline } from "./components/TaskTimeline.js";
import { chatInbox, messageStatus } from "./leadInbox.js";
import { projectedEntries, serverItems } from "./projectedTimeline.fixture.js";

const at = (minute: number) => `2026-11-17T09:${String(minute).padStart(2, "0")}:00.000Z`;

function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  minute: number,
  payload: Record<string, unknown> = {},
): TaskMessage {
  return {
    seq: minute,
    id,
    taskId: "task",
    sessionId: null,
    attemptId: null,
    role,
    kind: "message",
    agentId: null,
    agentName: role === "assistant" ? "Lead · Supervisor" : null,
    text,
    reasoning: "",
    payload,
    status: "delivered",
    dedupeKey: null,
    createdAt: at(minute),
    deliveredAt: null,
  } as TaskMessage;
}

const step = (id: string, title: string, status: string, dependsOn: string[] = []) => ({
  id,
  title,
  status,
  dependsOn,
  outcome: null,
});

function richLead(): { lead: LeadContext; messages: TaskMessage[] } {
  const plan1 = [step("a", "Storage", "completed"), step("b", "CLI", "running", ["a"])];
  const plan2 = [...plan1, step("c", "Docs", "pending", ["b"])];
  const decision = (id: string, minute: number, body: Record<string, unknown>) => ({
    decision: {
      protocolVersion: 1,
      id,
      generation: 1,
      expectedRevision: 0,
      reason: `Reason for ${id}. With a second sentence.`,
      ...body,
    },
    revision: minute,
    approval: "approved",
    createdAt: at(minute),
  });
  const worker = (id: string, attemptId: string, minute: number, running: boolean) => ({
    input: {
      id,
      objective: "Build the storage\nmore",
      agentId: "codex",
      scope: [],
      stepIds: ["a"],
      successCriteria: [],
    },
    dispatchState: running ? "running" : "completed",
    reviewState: running ? "pending" : "accepted",
    integrationState: "verified",
    attemptId,
    attemptedAgentIds: [],
    attemptFailures:
      id === "w1" ? [{ agentId: "codex", error: "No session. Try later.", at: at(minute) }] : [],
    report: running
      ? null
      : { status: "completed", summary: "Stored `todo.json`. Done.", failure: null },
    snapshot: running ? undefined : { paths: ["todo.py", "store.py"] },
    startedAt: at(minute),
    finishedAt: running ? null : at(minute + 1),
  });
  const messages = [
    message("u1", "user", "Build a todo app. Keep it small.", 1, { initialPrompt: true }),
    message("u2", "user", "Also add docs please", 20),
    message("r1", "assistant", "I added a docs step.", 21, {
      leadDecisionId: "d-revise",
      answersMessageIds: ["u2"],
      planRevision: 2,
    }),
    message("u3", "user", "What is the status?", 30),
    message("r2", "assistant", "Storage is done.\nCLI is running.", 31, {
      leadDecisionId: "d-reply",
      answersMessageIds: ["u3"],
    }),
    message("u4", "user", "Thanks", 40),
  ];
  const lead = {
    run: {
      taskId: "task",
      policy: EnginePolicySchema.parse({ leadAgentId: "lead", permissionLevel: "workspace" }),
      phase: "working",
      revision: 9,
      generation: 1,
    },
    decisions: [
      decision("d-plan", 2, {
        action: "propose_work",
        plan: plan1,
        helperIds: ["h1", "h2"],
      }),
      decision("d-assign", 3, { action: "request_assignments", assignments: [{}] }),
      decision("d-review", 12, { action: "review_result", assignmentId: "w2", verdict: "accept" }),
      decision("d-revise", 21, { action: "update_plan", plan: plan2 }),
      decision("d-reply", 31, { action: "reply" }),
      decision("d-check", 32, { action: "request_verification" }),
      decision("d-done", 35, { action: "propose_complete" }),
    ],
    assignments: [worker("w1", "att-1", 4, false), worker("w2", "att-2", 10, true)],
    workflow: {
      plan: plan2,
      planRevisions: [
        { decisionId: "d-plan", steps: plan1 },
        { decisionId: "d-revise", steps: plan2 },
      ],
      verification: { status: "passed", runIds: ["run-final"] },
      criteria: [
        { criterion: "Saves todos", outcome: "met", evidence: ["store.py"], reason: "Tested." },
        { criterion: "Has a CLI", outcome: "unverified", evidence: [], reason: "Looked." },
      ],
      stepId: "b",
      lastDecision: null,
      inbox: [],
    },
    helpers: [],
    permissionChanges: [{ id: 7, from: "ask", to: "workspace", at: at(8), allowed: 1 }],
    turnLevels: [
      { attemptId: "att-1", workerId: "w1", level: "ask" },
      { attemptId: "att-2", workerId: "w2", level: "workspace" },
      { attemptId: "lead-1", workerId: null, level: "ask" },
    ],
    active: true,
    enabled: true,
  } as unknown as LeadContext;
  return { lead, messages };
}

const runs = [
  {
    id: "run-1",
    parentTaskId: "task",
    subtaskId: null,
    assignmentId: "w1",
    commandRef: "test",
    commandDisplay: "/bin/sh -lc pnpm test",
    exitCode: 1,
    result: "failed",
    startedAt: at(6),
    endedAt: at(7),
    stdoutDigest: null,
    stdoutExcerpt: "1 failed\nexpected 2",
    stderrDigest: null,
    stderrExcerpt: "",
    artifactPath: null,
  },
  {
    id: "run-final",
    parentTaskId: "task",
    subtaskId: null,
    assignmentId: null,
    commandRef: "test",
    commandDisplay: "pnpm test",
    exitCode: 0,
    result: "passed",
    startedAt: at(33),
    endedAt: at(34),
    stdoutDigest: null,
    stdoutExcerpt: "",
    stderrDigest: null,
    stderrExcerpt: "",
    artifactPath: null,
  },
] as never;

const html = (node: ReactNode) => renderToStaticMarkup(createElement("div", null, node));

/** Every row kind the frozen builder can emit: its `key:` prefixes ("decision:last" is its own). */
function legacyKinds(): string[] {
  const source = readFileSync(
    fileURLToPath(new URL("../../../tests/fixtures/legacy-timeline-entries.tsx", import.meta.url)),
    "utf8",
  );
  const kinds = new Set<string>();
  for (const match of source.matchAll(/key: [`"]([a-z-]+:(?:last|finish)?)/g)) kinds.add(match[1]!);
  return [...kinds].sort();
}
const kindOf = (key: string) =>
  key === "decision:last" || key === "upcoming:finish" ? key : `${key.split(":")[0]}:`;

/** The rich fixture with the rows it lacks: helpers, the lead's own step, a last decision only
 * the workflow records, checks still to run. */
function richLeadMore(): { lead: LeadContext; messages: TaskMessage[] } {
  const { lead, messages } = richLead();
  const workflow = lead.workflow as unknown as Record<string, unknown>;
  workflow.plan = [
    ...lead.workflow!.plan,
    { id: "d", title: "Polish", dependsOn: [], status: "running", outcome: null },
  ];
  workflow.stepId = "d";
  workflow.verification = { status: "not_run", runIds: [] };
  workflow.lastDecision = {
    action: "implement_step",
    reason: "Polish it myself. Now.",
    at: at(45),
  };
  const helper = (id: string, number: number, status: string, minute: number, answer: unknown) => ({
    id,
    number,
    question: `Question ${id}? Explain.`,
    agentIndex: 0,
    selection: { agentId: "codex" },
    status,
    waitingReason: null,
    askedAt: at(minute),
    startedAt: at(minute),
    endedAt: at(minute + 1),
    answer,
    askedInDecisionRound: 1,
    usedInStepIds: [],
    attemptId: null,
    askedBy: { role: "lead", planning: true },
  });
  (lead as { helpers: unknown[] }).helpers = [
    helper("h1", 1, "answered", 2, { answer: "Use JSON. It is simple.", confidence: "high" }),
    helper("h2", 2, "failed", 2, null),
  ];
  return { lead, messages };
}

/** Compare verification content with the frozen timeline after adding its copy control. */
function comparableExtra(extra: ReactNode): string | undefined {
  if (!extra) return undefined;
  return html(extra).replace(
    /<div class="tl-short">Exit (.*?)<\/div><div class="code-snippet">.*?<pre class="code-block small">([\s\S]*?)<\/pre><div role="status"><\/div><\/div>/,
    '<div class="tl-short"><code>$2</code> · exit $1</div>',
  );
}

describe("What happened from the server projection", () => {
  it("the legacy comparison covers every row kind the legacy builder can emit", () => {
    const covered = new Set<string>();
    const agents = [{ id: "codex", name: "Codex" }];
    for (const fixture of [richLead(), richLeadMore()]) {
      const { lead, messages } = fixture;
      const inbox = [{ id: "u4", text: "Thanks", at: at(40), status: "reading" as const }];
      const before = legacyEntries({
        lead: { ...lead, workflow: { ...lead.workflow!, inbox } } as LeadContext,
        agents: agents as never,
        runs,
        messages,
      });
      const after = projectedEntries({ lead, agents, runs, messages, inbox });
      const view = (entry: (typeof after)[number]) => ({
        key: entry.key,
        at: entry.at,
        tone: entry.tone,
        title: html(entry.title),
        who: entry.who,
        short: entry.short,
        full: entry.full,
        tags: entry.tags,
        extra: comparableExtra(entry.extra),
      });
      expect(after.map(view)).toEqual(before.map(view));
      for (const entry of before) covered.add(kindOf(entry.key));
    }
    const kinds = legacyKinds();
    expect(kinds.length).toBeGreaterThan(10);
    expect(kinds.filter((kind) => !covered.has(kind))).toEqual([]);
  });

  it("timeline renders server items with same text as before (port existing timelineEntries assertions to the projection, same expected strings)", () => {
    const { lead, messages } = richLead();
    const inbox = [{ id: "u4", text: "Thanks", at: at(40), status: "reading" as const }];
    const agents = [{ id: "codex", name: "Codex" }];
    const opened: string[] = [];
    const before = legacyEntries({
      lead: {
        ...lead,
        workflow: { ...lead.workflow!, inbox },
      } as LeadContext,
      agents: agents as never,
      runs,
      messages,
      onOpenChat: (id) => opened.push(id),
    });
    const after = projectedEntries({
      lead,
      agents,
      runs,
      messages,
      inbox,
      onOpenChat: (id) => opened.push(id),
    });
    expect(after.map((entry) => entry.key)).toEqual(before.map((entry) => entry.key));
    const check = html(after.find((entry) => entry.key === "run:run-1")!.extra);
    expect(check).toContain('<pre class="code-block small">pnpm test</pre>');
    expect(check).toContain("Copy command");
    const view = (entry: (typeof after)[number]) => ({
      key: entry.key,
      at: entry.at,
      tone: entry.tone,
      title: html(entry.title),
      who: entry.who,
      short: entry.short,
      full: entry.full,
      fullLabel: entry.fullLabel,
      tags: entry.tags,
      extra: comparableExtra(entry.extra),
    });
    expect(after.map(view)).toEqual(before.map(view));
    // The whole section renders the same markup too.
    const items = serverItems({ lead, agents, runs, messages });
    const page = renderToStaticMarkup(
      createElement(TaskTimeline, {
        items,
        lead,
        agents: agents as never,
        inbox,
        hasOlder: true,
        onOpenChat: () => {},
      }),
    );
    expect(page).toContain("Lead updated the plan · because you asked <span");
    expect(page).toContain(
      '<span class="tl-tag tl-level">Auto-approve in the task&#x27;s folder</span>',
    );
    expect(page).toContain("Open in Chat ›");
    // Loading older rows adds no control: the same buttons with or without more to load.
    const buttons = (markup: string) => markup.match(/<button[^>]*>[^<]*/g);
    const done = renderToStaticMarkup(
      createElement(TaskTimeline, {
        items,
        lead,
        agents: agents as never,
        inbox,
        hasOlder: false,
        onOpenChat: () => {},
      }),
    );
    expect(buttons(page)).toEqual(buttons(done));
    expect(page).toBe(done);
  });

  it("renumbers rows already on screen when the plan changes", () => {
    const { lead, messages } = richLead();
    const items = serverItems({ lead, agents: [], runs, messages });
    const reordered = {
      ...lead,
      workflow: { ...lead.workflow!, plan: [lead.workflow!.plan[2]!, ...lead.workflow!.plan] },
    } as LeadContext;
    const page = renderToStaticMarkup(
      createElement(TaskTimeline, { items, lead: reordered, agents: [] }),
    );
    expect(page).toContain("Step 2 · codex worker started");
  });

  it("a live row wins over the stale row of a worker's previous attempt", () => {
    const { lead, messages } = richLead();
    const stale = {
      id: "assignment:w2",
      journalId: 99,
      at: at(11),
      kind: "worker_reported",
      tone: "ok" as const,
      title: "{{Step:a}} · finished",
    };
    const items = [...serverItems({ lead, agents: [], runs, messages }), stale];
    const page = renderToStaticMarkup(createElement(TaskTimeline, { items, lead, agents: [] }));
    expect(page).not.toContain("Step 1 · attempt 2 · finished");
    expect(page.match(/assignment|attempt 2 · working/g)).toEqual(["attempt 2 · working"]);
  });
});

describe("Chat annotations from per-message inbox rows", () => {
  it("Chat annotations derive from inbox rows (Not read · the task was cancelled; Queued · k of n; Lead is reading this now)", () => {
    const row = (id: string, seq: number, status: InboxRow["status"]): InboxRow => ({
      id,
      text: id,
      at: at(seq),
      status,
      seq,
      claimAttemptId: null,
    });
    const items: ChatMessage[] = [
      { ...message("u1", "user", "a", 1), inbox: row("u1", 1, "dropped") },
      message("r1", "assistant", "b", 2),
      { ...message("u2", "user", "c", 3), inbox: row("u2", 3, "reading") },
      { ...message("u4", "user", "e", 5), inbox: row("u4", 5, "queued") },
      { ...message("u3", "user", "d", 4), inbox: row("u3", 4, "queued") },
    ];
    const inbox = chatInbox(items);
    expect(inbox.map(({ id }) => id)).toEqual(["u1", "u2", "u3", "u4"]);
    expect(messageStatus(inbox, "u1", null)).toBe("Not read · the task was cancelled");
    expect(messageStatus(inbox, "u2", null)).toBe("✓ Lead is reading this now");
    expect(messageStatus(inbox, "u3", 2)).toBe("⏳ Queued · 1 of 2");
    expect(messageStatus(inbox, "u4", 2)).toBe("⏳ Queued · 2 of 2");
    expect(messageStatus(chatInbox(items.slice(0, 4)), "u4", 2)).toBe(
      "⏳ Queued · the lead reads this when it finishes step 2",
    );
    // Queued messages on pages not loaded still count: the server gives each its place.
    const placed = chatInbox([
      {
        ...message("u9", "user", "z", 9),
        inbox: { ...row("u9", 9, "queued"), queue: { position: 3, total: 4 } },
      },
    ]);
    expect(messageStatus(placed, "u9", 2)).toBe("⏳ Queued · 3 of 4");
    expect(messageStatus([{ ...placed[0]!, queue: { position: 1, total: 1 } }], "u9", 2)).toBe(
      "⏳ Queued · the lead reads this when it finishes step 2",
    );
    // Nothing comes from the workflow's own inbox copy any more.
    expect(chatInbox([message("x", "user", "x", 9)])).toEqual([]);
  });
});

describe("Plan revisions without Chat pages", () => {
  it("says what you asked from the server's revision data, with the asking message off-page", async () => {
    const { WorkflowProgress } = await import("./components/WorkflowProgress.js");
    const { lead } = richLead();
    const workflow = lead.workflow!;
    workflow.planRevisions[1] = {
      ...workflow.planRevisions[1]!,
      messageIds: ["u2"],
      askedText: "Also add docs please",
    } as never;
    // No Chat messages loaded at all.
    const page = renderToStaticMarkup(createElement(WorkflowProgress, { lead }));
    expect(page).toContain("because you asked: &quot;Also add docs please&quot;");
  });
});
