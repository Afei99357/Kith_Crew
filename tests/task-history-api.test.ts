import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HistoryPage, renderTimelineItem, type TimelineItem } from "@kith/contracts";
import { isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { migrateHistoryFacts } from "../apps/server/src/db/migrations.js";
import { createLogger } from "../apps/server/src/logger.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import {
  emptyWorkflow,
  nextPlanRevision,
  WorkflowStore,
} from "../apps/server/src/orchestration/workflow-store.js";
import {
  type ChatItem,
  PAGE_DEFAULT,
  PAGE_MAX,
} from "../apps/server/src/services/task-history-service.js";
import { checkOutputLine } from "../apps/server/src/services/timeline-labels.js";
import { TranscriptService } from "../apps/server/src/services/transcript-service.js";
import type { LeadContext } from "../apps/web/src/api.js";
import { FAKE_SELECTION } from "./fixtures/fake-adapter.js";
import {
  AGENTS,
  type HistoryWorld,
  helper,
  historyWorld,
  richHistory,
  worker,
} from "./fixtures/history-world.js";
import { closeInboxFixtures } from "./fixtures/inbox-db.js";

afterEach(closeInboxFixtures);

/** The web's Phase 1 `timelineEntries`, frozen as a fixture (.tsx: the root typecheck has no JSX). */
type WebEntry = {
  key: string;
  at: string | null;
  tone: string;
  title: ReactNode;
  who?: string;
  short?: string;
  full?: string;
  fullLabel?: string;
  tags?: string[];
  extra?: ReactNode;
};
const WEB_TIMELINE = "./fixtures/legacy-timeline-entries.tsx";
const { timelineEntries } = (await import(/* @vite-ignore */ WEB_TIMELINE)) as {
  timelineEntries: (input: {
    lead: LeadContext;
    agents: Array<{ id: string; name: string }>;
    runs: unknown[];
    messages: unknown[];
    onOpenChat?: (id: string) => void;
  }) => WebEntry[];
};

/** Every page of a newest-first read, joined. */
function allPages<T>(read: (before?: string) => HistoryPage<T>): { items: T[]; pages: number } {
  const items: T[] = [];
  let before: string | undefined;
  let pages = 0;
  for (;;) {
    const page = read(before);
    pages++;
    items.push(...page.items);
    if (!page.olderCursor) return { items, pages };
    before = page.olderCursor;
  }
}

function messages(w: HistoryWorld, count: number) {
  const ids: string[] = [];
  for (let index = 0; index < count; index++)
    ids.push(
      w.conversations.createMessage({
        taskId: w.taskId,
        role: index % 2 ? "assistant" : "user",
        kind: "message",
        text: `message ${index}`,
      }).id,
    );
  return ids;
}

describe("Chat projection", () => {
  it("newest page first, default 100, max 200 (limit=500 -> 200)", () => {
    const w = historyWorld();
    const ids = messages(w, 450);
    const first = w.service.chat(w.taskId, {});
    expect(first.items).toHaveLength(PAGE_DEFAULT);
    expect(first.items[0]!.id).toBe(ids.at(-1));
    expect(first.items.map((m) => m.seq)).toEqual(
      [...first.items.map((m) => m.seq)].sort((a, b) => b - a),
    );
    expect(w.service.chat(w.taskId, { limit: 500 }).items).toHaveLength(PAGE_MAX);
    expect(first.complete).toBe(true);
    expect(first.olderCursor).not.toBeNull();
  });

  it("keeps worker transcripts out of Chat pages and catch-up but keeps worker permissions", () => {
    const w = historyWorld();
    const [opening] = messages(w, 1);
    const before = w.service.chat(w.taskId, {});
    const attempt = w.repos.createAttempt({
      taskId: w.taskId,
      subtaskId: "worker",
      ...FAKE_SELECTION,
      state: "running",
    });
    const log = w.conversations.createMessage({
      taskId: w.taskId,
      attemptId: attempt.id,
      role: "assistant",
      kind: "message",
      dedupeKey: `workflow:${attempt.id}`,
      text: "A worker's running commentary",
    });
    const permission = w.conversations.createMessage({
      taskId: w.taskId,
      attemptId: attempt.id,
      role: "system",
      kind: "permission",
      text: "Run Python",
    });
    w.conversations.appendMessageText(log.id, " and a later update.");
    const page = w.service.chat(w.taskId, { limit: 1 });
    expect(page.items.map(({ id }) => id)).toEqual([permission.id]);
    expect(w.service.chat(w.taskId, { before: page.olderCursor!, limit: 1 }).items[0]!.id).toBe(
      opening,
    );
    expect(w.service.locate(w.taskId, log.id)).toBeNull();
    expect(w.service.chat(w.taskId, { around: permission.id, limit: 1 }).items[0]!.id).toBe(
      permission.id,
    );
    const after = w.service.chat(w.taskId, { after: before.watermark, limit: 1 });
    expect(after.items.map(({ id }) => id)).toEqual([permission.id]);
    expect(after.complete).toBe(true);
    expect(after.watermark).toBe(page.watermark);
    expect(w.conversations.findMessageByDedupe(w.taskId, `workflow:${attempt.id}`)?.text).toContain(
      "later update",
    );
  });

  it("olderCursor exclusive, pages join without gap/dup across 3 pages", () => {
    const w = historyWorld();
    const ids = messages(w, 25);
    const { items, pages } = allPages((before) =>
      w.service.chat(w.taskId, { limit: 10, ...(before ? { before } : {}) }),
    );
    expect(pages).toBe(3);
    expect(items.map((m) => m.id)).toEqual([...ids].reverse());
  });

  it("watermark read in same snapshot: write committed between page and catch-up appears in after-page, not lost", () => {
    const w = historyWorld();
    messages(w, 3);
    const page = w.service.chat(w.taskId, {});
    const [late] = messages(w, 1);
    const after = w.service.chat(w.taskId, { after: page.watermark });
    expect(after.items.map((m) => m.id)).toEqual([late]);
    expect(after.complete).toBe(true);
    // Nothing new: an empty, complete page with the same watermark.
    const again = w.service.chat(w.taskId, { after: after.watermark });
    expect(again.items).toEqual([]);
    expect(again.watermark).toBe(after.watermark);
  });

  it("after-page returns updated message row (answered) by id", () => {
    const w = historyWorld();
    const id = w.post("question?");
    const reply = w.assistant("");
    const page = w.service.chat(w.taskId, {});
    expect(page.items.find((m) => m.id === id)!.inbox!.status).toBe("queued");
    // The reply streams (same row, updated) and the inbox answers the question.
    w.conversations.appendMessageText(reply, "Here is ");
    w.conversations.appendMessageText(reply, "the answer.");
    w.db.transaction(() => {
      w.workflows.leadInbox.claim(
        w.taskId,
        "a1",
        w.run.generation,
        (queued) =>
          ({
            messageIds: queued.map((m) => m.id),
            stage: { kind: "replying" },
          }) as never,
      );
      w.workflows.leadInbox.answer(
        w.taskId,
        "a1",
        [id],
        { kind: "reply", decisionId: "d1" },
        new Date().toISOString(),
        reply,
      );
    });
    const after = w.service.chat(w.taskId, { after: page.watermark });
    expect(after.items.map((m) => m.id)).toEqual([id, reply]);
    expect(after.items[0]!.inbox!.status).toBe("answered");
    expect(after.items[1]!.text).toBe("Here is the answer.");
  });

  it("streaming chunks/raw tool output excluded before LIMIT", () => {
    const w = historyWorld();
    const ids = messages(w, 5);
    // A streaming reply grows by many chunks; diagnostics (raw tool output) pile up in the journal.
    const streaming = w.assistant("", {});
    for (let index = 0; index < 300; index++)
      w.conversations.appendMessageText(streaming, `chunk ${index} `);
    const insert = w.db.raw.prepare(
      "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at) VALUES (?, 1, 0, 'runtime_event', ?, ?)",
    );
    for (let index = 0; index < 300; index++)
      insert.run(
        w.taskId,
        JSON.stringify({ tool: "bash", output: "x".repeat(100) }),
        new Date().toISOString(),
      );
    const page = w.service.chat(w.taskId, { limit: 6 });
    expect(page.items.map((m) => m.id)).toEqual([streaming, ...[...ids].reverse()]);
    // The catch-up after the first chunk returns the streaming row once, not once per chunk.
    const after = w.service.chat(w.taskId, { after: "0.0", limit: 200 });
    expect(after.items.filter((m) => m.id === streaming)).toHaveLength(1);
    expect(after.complete).toBe(true);
    // What happened reads only visible typed facts: 300 diagnostics do not crowd the page.
    w.mutate(() => {});
    const timeline = w.service.timeline(w.taskId, { limit: 3 });
    expect(timeline.items.every((item) => item.journalId !== null)).toBe(true);
  });

  it("an incomplete after-page says how far it got, and continuing from there loses nothing", () => {
    const w = historyWorld();
    const page = w.service.chat(w.taskId, {});
    const ids = messages(w, 7);
    const seen: string[] = [];
    let mark = page.watermark;
    for (let guard = 0; guard < 10; guard++) {
      const after = w.service.chat(w.taskId, { after: mark, limit: 3 });
      seen.push(...after.items.map((m) => m.id));
      mark = after.watermark;
      if (after.complete) break;
    }
    expect(seen).toEqual(ids);
  });

  it("around=<id> returns page containing target", () => {
    const w = historyWorld();
    const ids = messages(w, 300);
    const target = ids[37]!;
    const located = w.service.locate(w.taskId, target, 100);
    expect(located).not.toBeNull();
    const page = w.service.chat(w.taskId, { around: target, limit: 100 });
    expect(page.items.map((m) => m.id)).toContain(target);
    expect(w.service.chat(w.taskId, { before: located!.cursor, limit: 100 }).items).toEqual(
      page.items,
    );
    // Newer neighbours are on the page too, so the target is not at its edge.
    expect(page.items[0]!.id).not.toBe(target);
    expect(w.service.locate(w.taskId, "missing")).toBeNull();
  });

  it("around=<id> counts only this task's newer rows, though other tasks share the numbering", () => {
    const w = historyWorld();
    // A second task whose messages take the sequence numbers in between.
    w.db.raw
      .prepare(
        "INSERT INTO tasks SELECT 'tsk_other', project_id, title, prompt, acceptance_criteria, base_ref, selection_json, priority, status, revision, NULL, NULL, last_result_summary, created_at, updated_at, mode, selected_skills_json, selected_skill_ids_json, agent_id, supervision_enabled, archived_at, engine_version, completion_json FROM tasks WHERE id = ?",
      )
      .run(w.taskId);
    const ids: string[] = [];
    for (let index = 0; index < 60; index++) {
      ids.push(
        w.conversations.createMessage({
          taskId: w.taskId,
          role: "user",
          kind: "message",
          text: `mine ${index}`,
        }).id,
      );
      for (let other = 0; other < 50; other++)
        w.conversations.createMessage({
          taskId: "tsk_other",
          role: "user",
          kind: "message",
          text: `other ${index}.${other}`,
        });
    }
    const page = w.service.chat(w.taskId, { around: ids[5]!, limit: 10 });
    const newest = page.items[0]!;
    const newerOfMine = ids.length - 1 - ids.indexOf(newest.id);
    expect(page.newerCount).toBe(newerOfMine);
  });

  it("user messages carry their inbox row", () => {
    const w = historyWorld();
    const id = w.post("hello");
    const item = w.service.chat(w.taskId, {}).items.find((m) => m.id === id) as ChatItem;
    expect(item.inbox).toMatchObject({ id, status: "queued" });
  });
});

/** A web timeline title (string, or JSX with `tl-tag` spans) as text plus tags. */
function flatten(node: ReactNode): { text: string; tags: string[] } {
  const out = { text: "", tags: [] as string[] };
  const walk = (value: ReactNode, inTag: boolean) => {
    if (value === null || value === undefined || typeof value === "boolean") return;
    if (typeof value === "string" || typeof value === "number") {
      if (inTag) out.tags.push(String(value));
      else out.text += String(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, inTag);
      return;
    }
    if (isValidElement(value)) {
      const props = value.props as { className?: string; children?: ReactNode };
      if (typeof value.type === "function")
        return walk((value.type as (p: unknown) => ReactNode)(props), inTag);
      if (!inTag && props.className?.split(" ").includes("tl-tag")) {
        const inner = flatten(props.children);
        out.tags.push(inner.text);
        return;
      }
      return walk(props.children, inTag);
    }
  };
  walk(node, false);
  return { text: out.text.trim(), tags: out.tags };
}

/** Everything a web entry's `extra` shows, in the server's structured terms. */
function webExtra(extra: ReactNode): { chat?: string; extra?: unknown } {
  if (!isValidElement(extra)) return {};
  const props = extra.props as Record<string, unknown> & { children?: ReactNode };
  if (extra.type === "button") {
    (props.onClick as () => void)();
    return { chat: lastOpened };
  }
  if (typeof extra.type === "function" && extra.type.name === "Criteria")
    return { extra: { kind: "criteria" } };
  const text = (node: ReactNode): string =>
    node === null || node === undefined || typeof node === "boolean"
      ? ""
      : typeof node === "string" || typeof node === "number"
        ? String(node)
        : Array.isArray(node)
          ? node.map(text).join("")
          : isValidElement(node)
            ? text((node.props as { children?: ReactNode }).children)
            : "";
  if (props.className === "tl-short muted small") {
    const count = Number(/Based on (\d+)/.exec(text(props.children))![1]);
    return { extra: { kind: "helper_count", count } };
  }
  return { extra: { text: text(extra) } };
}
let lastOpened: string | undefined;

function serverExtra(item: TimelineItem): { chat?: string; extra?: unknown } {
  if (item.chatMessageId) return { chat: item.chatMessageId };
  if (!item.extra) return {};
  if (item.extra.kind === "check_output")
    return { extra: { text: checkOutputLine(item.extra) + item.extra.outputTail } };
  return { extra: item.extra };
}

const LIVE = /^(lead-step|reading|upcoming):/;

/**
 * The transcript as Phase 1 stored it, for the frozen builder: each lead reply carried copies of
 * its `message_answered` facts in its payload (retired by migration 45).
 */
function legacyPayloads(w: ReturnType<typeof historyWorld>) {
  const links = new Map<string, Record<string, unknown>>();
  const rows = w.db.raw
    .prepare(
      "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'message_answered' ORDER BY id",
    )
    .all(w.taskId) as Array<{ payload_json: string }>;
  for (const row of rows) {
    const fact = JSON.parse(row.payload_json);
    const link = links.get(fact.transcriptId) ?? {
      leadDecisionId: fact.answer.decisionId,
      answersMessageIds: [],
      ...(fact.answer.revision ? { planRevision: fact.answer.revision } : {}),
    };
    (link.answersMessageIds as string[]).push(fact.messageId);
    links.set(fact.transcriptId, link);
  }
  return w.conversations
    .listMessages(w.taskId)
    .map((message) => ({ ...message, payload: { ...message.payload, ...links.get(message.id) } }));
}

describe("What happened projection", () => {
  it("timeline labels for each Phase 1 entry kind equal current timelineEntries output on the same fixture (golden from Task 1 inventory)", () => {
    const w = historyWorld();
    richHistory(w);
    const workflow = w.workflows.get(w.taskId)!;
    const lead = {
      run: w.core.get(w.taskId)!,
      decisions: w.core.decisions(w.taskId),
      assignments: workflow.workers,
      // The revisions as the task page receives them (read from their facts).
      workflow: { ...workflow, planRevisions: w.workflows.planRevisions(w.taskId), inbox: [] },
      helpers: workflow.helpers,
      permissionChanges: w.core.permissionChanges(w.taskId),
      turnLevels: w.repos.turnLevels(w.taskId),
    } as unknown as LeadContext;
    const web = timelineEntries({
      lead,
      agents: AGENTS as never,
      runs: w.verification.listVerification(w.taskId),
      messages: legacyPayloads(w),
      onOpenChat: (id) => {
        lastOpened = id;
      },
    }).filter((entry) => !LIVE.test(entry.key) && entry.tone !== "live");
    const received = allPages((before) =>
      w.service.timeline(w.taskId, { limit: 5, ...(before ? { before } : {}) }),
    );
    const pages = received.pages;
    expect(pages).toBeGreaterThan(3);
    // Step numbers are tokens by step id; the page renders them with the current plan.
    expect(received.items.some((item) => item.stepRefs?.length)).toBe(true);
    for (const item of received.items) expect(item.title).not.toMatch(/\b[Ss]tep \d/);
    const items = received.items.map((item) => renderTimelineItem(item, workflow.plan));
    const server = new Map(items.map((item) => [item.id, item]));
    expect([...server.keys()].sort()).toEqual(web.map((entry) => entry.key).sort());
    expect(items).toHaveLength(server.size);
    for (const entry of web) {
      const item = server.get(entry.key)!;
      const title = flatten(entry.title);
      expect({ key: entry.key, title: item.title, tags: item.titleTags ?? [] }).toEqual({
        key: entry.key,
        title: title.text,
        tags: title.tags,
      });
      const pick = (value: Record<string, unknown>) =>
        Object.fromEntries(
          ["at", "tone", "who", "short", "full", "fullLabel", "tags"].map((field) => [
            field,
            value[field] ?? undefined,
          ]),
        );
      expect({ key: entry.key, ...pick(item) }).toEqual({ key: entry.key, ...pick(entry) });
      expect({ key: entry.key, ...serverExtra(item) }).toEqual({
        key: entry.key,
        ...webExtra(entry.extra),
      });
    }
    // Every durable inventory row kind is covered by this fixture.
    const kinds = new Set(web.map((entry) => entry.key.split(":")[0]));
    for (const kind of [
      "permission",
      "decision",
      "reply",
      "start-failure",
      "assignment-start",
      "assignment",
      "helper",
      "helper-answer",
      "run",
      "message",
    ])
      expect(kinds).toContain(kind);
    const titles = items.map((item) => item.title);
    for (const title of [
      "You started the task",
      "Lead updated the plan · because you asked",
      "Lead replied · no plan change",
      "Lead asked for changes to step 2",
      "Lead confirmed step 1 is done",
      "Lead asked for a retry of step 3",
      "Lead handed 1 step to workers",
      "Lead combined a worker's result",
      "Lead asked Kith to run the checks",
      "Lead asked for your help",
      "Lead said the task is complete",
      "confirm_no_changes",
      "Done · 1 met, 1 judged met by the lead",
      "Step 2 · Codex worker started",
    ])
      expect(titles).toContain(title);
  });

  it("the workflow's own newest decision (no decision rows) is one historical row", () => {
    const w = historyWorld();
    w.opening();
    const recordedAt = "2026-11-01T09:00:00.000Z";
    w.mutate((state) => {
      state.stepId = null;
      (state as unknown as { lastDecision: unknown }).lastDecision = {
        action: "propose_work",
        reason: "Looked around. Then planned.",
        at: recordedAt,
      };
    });
    w.db.transaction(() =>
      w.journal.append(
        w.taskId,
        1,
        0,
        {
          kind: "decision_summary",
          v: 1,
          action: "propose_work",
          reason: "Looked around. Then planned.",
          at: recordedAt,
          historical: true,
        },
        recordedAt,
      ),
    );
    const workflow = w.workflows.get(w.taskId)!;
    const web = timelineEntries({
      lead: {
        run: w.core.get(w.taskId)!,
        decisions: [],
        assignments: [],
        // The revisions as the task page receives them (read from their facts).
        workflow: { ...workflow, planRevisions: w.workflows.planRevisions(w.taskId), inbox: [] },
        helpers: [],
        permissionChanges: [],
        turnLevels: [],
      } as unknown as LeadContext,
      agents: [],
      runs: [],
      messages: w.conversations.listMessages(w.taskId),
    }).filter((entry) => !LIVE.test(entry.key));
    const items = w.service.timeline(w.taskId, {}).items;
    expect(items.map((item) => [item.id, item.title, item.short])).toEqual(
      web
        .sort((a, b) => Date.parse(b.at!) - Date.parse(a.at!))
        .map((entry) => [entry.key, entry.title, entry.short]),
    );
  });

  it("pages join without gap or duplicate and after-pages catch up", () => {
    const w = historyWorld();
    richHistory(w);
    const whole = w.service.timeline(w.taskId, { limit: 200 });
    const { items } = allPages((before) =>
      w.service.timeline(w.taskId, { limit: 4, ...(before ? { before } : {}) }),
    );
    expect(items.map((item) => item.id)).toEqual(whole.items.map((item) => item.id));
    const late = w.post("Late message.");
    const after = w.service.timeline(w.taskId, { after: whole.watermark });
    expect(after.complete).toBe(true);
    expect(after.items.map((item) => item.id)).toEqual([`message:${late}`]);
  });
});

describe("routes", () => {
  const dirs: string[] = [];
  const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.shutdown();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function app() {
    const dir = mkdtempSync(join(tmpdir(), "kith-history-api-"));
    dirs.push(dir);
    mkdirSync(join(dir, "repo"));
    const instance = await createApp(
      { dataDir: join(dir, "data"), port: 0, defaultMemoryReserveMb: 0 },
      { skipDiscovery: true },
    );
    apps.push(instance);
    const project = instance.repos.createProject({
      name: "History",
      canonicalPath: join(dir, "repo"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const task = instance.repos.createTask({
      projectId: project.id,
      title: "Lead task",
      prompt: "Do it",
      acceptanceCriteria: "Works",
      baseRef: "main",
      selection: FAKE_SELECTION,
      priority: 2,
    });
    new OrchestrationStore(instance.db).initialize(task.id, { leadAgentId: "lead" });
    new WorkflowStore(instance.db).save(task.id, emptyWorkflow());
    const origin = `http://127.0.0.1:${instance.config.port}`;
    const get = async (path: string) => {
      const response = await fetch(`${origin}${path}`);
      const text = await response.text();
      return { status: response.status, bytes: Buffer.byteLength(text), body: JSON.parse(text) };
    };
    return { instance, taskId: task.id, get };
  }

  it("GET /messages pages, catches up and finds a message; the legacy list shows the newest", async () => {
    const { instance, taskId, get } = await app();
    for (let index = 0; index < 1100; index++)
      instance.db.raw
        .prepare(
          "INSERT INTO task_messages (id, task_id, role, kind, text, payload_json, status, created_at, seq, change_seq) VALUES (?, ?, 'assistant', 'message', ?, '{}', 'delivered', ?, ?, ?)",
        )
        .run(`m${index}`, taskId, `text ${index}`, new Date().toISOString(), index + 2, index + 2);
    const legacy = await get(`/api/tasks/${taskId}/messages?after=0`);
    expect(legacy.body.at(-1).id).toBe("m1099");
    const page = await get(`/api/tasks/${taskId}/messages?limit=500`);
    expect(page.body.items).toHaveLength(200);
    expect(page.body.items[0].id).toBe("m1099");
    expect(typeof page.body.watermark).toBe("string");
    const older = await get(`/api/tasks/${taskId}/messages?before=${page.body.olderCursor}`);
    expect(older.body.items[0].id).toBe("m899");
    const around = await get(`/api/tasks/${taskId}/messages?around=m5`);
    expect(around.body.items.map((m: { id: string }) => m.id)).toContain("m5");
    const after = await get(`/api/tasks/${taskId}/messages?after=${page.body.watermark}`);
    expect(after.body).toMatchObject({ items: [], complete: true });
    const timeline = await get(`/api/lead/tasks/${taskId}/history?view=timeline`);
    expect(timeline.body).toMatchObject({ olderCursor: null, complete: true });
  });

  it("/context has no unbounded arrays (decisions, interactions, verification, attempts, sessions, permissionChanges -> current summaries + counts)", async () => {
    const { taskId, get } = await app();
    // The default read is the bounded one (Task 8b): the page reads its lists in pages.
    const context = await get(`/api/tasks/${taskId}/context`);
    const summary = await get(`/api/tasks/${taskId}/context?view=summary`);
    expect(context.body).toEqual(summary.body);
    for (const field of ["attempts", "interactions", "verification", "sessions", "skillSnapshots"])
      expect(summary.body).not.toHaveProperty(field);
    for (const field of ["decisions", "helpers"])
      expect(summary.body.lead).not.toHaveProperty(field);
    // Bounded stand-ins: the starting level and newest changes, current sessions' levels.
    expect(summary.body.lead).toMatchObject({
      permissionChanges: [],
      turnLevels: [],
      askedStepIds: [],
    });
    expect(summary.body.counts).toEqual({
      decisions: 0,
      verificationPassed: 0,
      verificationFailed: 0,
      droppedSteps: 0,
      helperAnswers: 0,
      helperAnswered: 0,
      helperStatus: { waiting: 0, running: 0, answered: 0, partial: 0, failed: 0 },
      planRevisions: 0,
      helpers: 0,
      interactions: 0,
      verification: 0,
      attempts: 0,
      sessions: 0,
      permissionChanges: 0,
      messages: 0,
    });
    expect(summary.body.lead).toMatchObject({ lastDecision: null, lastPermissionChange: null });
  });
});

describe("review fixes", () => {
  const fullRead = (w: HistoryWorld) =>
    allPages((before) =>
      w.service.timeline(w.taskId, { limit: 200, ...(before ? { before } : {}) }),
    ).items;

  it.each([5, 200])(
    "a page never holds more than limit rows: reply decisions at limit=%i",
    (limit) => {
      const w = historyWorld();
      w.opening();
      // Each decision answered your message without revising the plan: two rows (reply + decision).
      for (let index = 0; index < 150; index++) {
        const asked = w.post(`Question ${index}?`);
        const reply = w.assistant(`Answer ${index}.`);
        w.decide(w.make(`d${index}`, { action: "request_verification" }), () => {}, reply);
        w.answered(reply, `d${index}`, [asked]);
      }
      const pages: TimelineItem[][] = [];
      let before: string | undefined;
      for (;;) {
        const page = w.service.timeline(w.taskId, { limit, ...(before ? { before } : {}) });
        expect(page.items.length).toBeLessThanOrEqual(limit);
        if (page.olderCursor) expect(page.items.length).toBeGreaterThanOrEqual(limit - 1);
        pages.push(page.items);
        if (!page.olderCursor) break;
        before = page.olderCursor;
      }
      const joined = pages.flat();
      expect(joined.map((item) => item.id)).toEqual(fullRead(w).map((item) => item.id));
      expect(new Set(joined.map((item) => item.id)).size).toBe(joined.length);
      expect(joined).toHaveLength(150 * 3 + 1);
      // A decision's two rows are never split across pages.
      for (const page of pages)
        for (const item of page.filter((entry) => entry.id.startsWith("reply:")))
          expect(page.map((entry) => entry.id)).toContain(
            `decision:${item.id.slice("reply:".length)}`,
          );
    },
  );

  it("hidden facts are never selected: every page with older data is full and complete/olderCursor are truthful", () => {
    const w = historyWorld();
    w.opening();
    for (let index = 0; index < 20; index++) w.post(`Message ${index}`);
    // One worker retried 40 times: only its current attempt is a row.
    w.mutate((state) => {
      state.plan = [
        { id: "s1", title: "Step", dependsOn: [], status: "running", outcome: null } as never,
      ];
      state.workers = [worker("w1", "s1", "codex")];
    });
    for (let attempt = 0; attempt < 40; attempt++)
      w.mutate((state) => {
        state.workers[0]!.attemptId = `att-${attempt}`;
        state.workers[0]!.startedAt = w.tick();
        w.workflows.recordWorkerStarted(w.taskId, state.workers[0]!);
      });
    // One helper group with 40 questions: one row.
    w.mutate((state) => {
      state.helpers = Array.from({ length: 40 }, (_, index) =>
        helper(`q${index}`, { askedAt: w.tick(), askedBy: { role: "lead", planning: true } }),
      );
      for (const question of state.helpers)
        w.workflows.recordHelperAsked(w.taskId, state, question);
    });
    // A decision fact whose command row is missing, and reply decisions with nothing answered.
    w.db.transaction(() =>
      w.workflows.fact(w.taskId, {
        kind: "decision_accepted",
        v: 1,
        decisionId: "ghost",
        action: "update_plan",
        reason: "x",
        approval: "approved",
        revision: 1,
      }),
    );
    for (let index = 0; index < 30; index++) w.decide(w.make(`r${index}`, { action: "reply" }));
    for (let index = 0; index < 5; index++) w.post(`Later ${index}`);
    const expected = fullRead(w).map((item) => item.id);
    expect(expected).toHaveLength(1 + 20 + 1 + 1 + 5);
    for (const limit of [2, 3, 7]) {
      const seen: string[] = [];
      let before: string | undefined;
      for (;;) {
        const page = w.service.timeline(w.taskId, { limit, ...(before ? { before } : {}) });
        seen.push(...page.items.map((item) => item.id));
        if (!page.olderCursor) {
          expect(page.items.length).toBeGreaterThan(0);
          break;
        }
        expect(page.items).toHaveLength(limit);
        before = page.olderCursor;
      }
      expect(seen).toEqual(expected);
    }
  });

  it("after= re-sends rows whose label changed; replacing by key gives exactly a fresh read", () => {
    const w = historyWorld();
    richHistory(w);
    w.mutate((state) => {
      state.workers[0]!.reviewState = "pending";
    });
    const first = w.service.timeline(w.taskId, { limit: 200 });
    // Another question in the lead's planning group, an accepted worker, a newer final answer.
    w.mutate((state) => {
      state.helpers.push(
        helper("q4", { askedAt: w.tick(), askedBy: { role: "lead", planning: true } }),
      );
      w.workflows.recordHelperAsked(w.taskId, state, state.helpers.at(-1)!);
    });
    w.decide(
      w.make("d14", { action: "review_result", assignmentId: "w1", verdict: "accept" }),
      (state) => {
        state.workers[0]!.reviewState = "accepted";
      },
    );
    w.decide(w.make("d15", { action: "propose_complete" }));
    const merged = new Map(first.items.map((item) => [item.id, item]));
    let mark = first.watermark;
    for (let guard = 0; guard < 10; guard++) {
      const after = w.service.timeline(w.taskId, { after: mark, limit: 2 });
      expect(after.items.length).toBeLessThanOrEqual(2);
      for (const item of after.items) merged.set(item.id, item);
      mark = after.watermark;
      if (after.complete) break;
    }
    const fresh = new Map(fullRead(w).map((item) => [item.id, item]));
    expect([...merged.keys()].sort()).toEqual([...fresh.keys()].sort());
    for (const [key, item] of fresh) expect(merged.get(key)).toEqual(item);
    expect(fresh.get("helper:lead:1")!.title).toContain("Lead (planning) asked 3 helper questions");
    expect(fresh.get("assignment:w1")!.tone).toBe("ok");
    expect(fresh.get("decision:d12")!.title).toBe("Lead said the task is complete");
  });

  it("the opening prompt has a message_posted fact from its write site and from the v44 backfill", () => {
    const w = historyWorld();
    const transcript = new TranscriptService(
      w.conversations,
      w.repos,
      new EventStore(w.db),
      createLogger({ toStdout: false, level: "error" }),
    );
    transcript.ensureInitial(w.taskId);
    transcript.ensureInitial(w.taskId);
    const posted = () =>
      w.db.raw
        .prepare(
          "SELECT source_id FROM orchestration_journal WHERE task_id = ? AND kind = 'message_posted'",
        )
        .all(w.taskId) as Array<{ source_id: string }>;
    const opening = w.conversations.findMessageByDedupe(w.taskId, "task-prompt")!;
    expect(posted()).toEqual([{ source_id: opening.id }]);
    expect(w.service.timeline(w.taskId, {}).items.map((item) => item.title)).toEqual([
      "You started the task",
    ]);
    // A task migrated without one gets it from the backfill, once.
    w.db.raw.prepare("DELETE FROM orchestration_journal WHERE kind = 'message_posted'").run();
    migrateHistoryFacts(w.db.raw);
    migrateHistoryFacts(w.db.raw);
    expect(posted()).toEqual([{ source_id: opening.id }]);
  });

  it("listMessages pages forward oldest first from a cursor, newest first without one", () => {
    const w = historyWorld();
    const ids = messages(w, 6);
    expect(w.conversations.listMessages(w.taskId, 0, 2).map((m) => m.id)).toEqual(ids.slice(4));
    const firstSeq = w.conversations.getMessage(ids[0]!)!.seq;
    expect(w.conversations.listMessages(w.taskId, firstSeq, 2).map((m) => m.id)).toEqual(
      ids.slice(1, 3),
    );
  });
});

describe("step references", () => {
  it("re-rendering received items with a renumbered plan equals a fresh read", () => {
    const w = historyWorld();
    richHistory(w);
    const read = () =>
      allPages((before) =>
        w.service.timeline(w.taskId, { limit: 200, ...(before ? { before } : {}) }),
      ).items;
    const received = read();
    const before = new Map(
      received.map((item) => [item.id, renderTimelineItem(item, w.workflows.get(w.taskId)!.plan)]),
    );
    expect(before.get("decision:d4")!.title).toBe("Lead started step 1 itself");
    // The lead revises the plan: the steps are renumbered.
    const reordered = [...w.workflows.get(w.taskId)!.plan].reverse();
    w.decide(w.make("d20", { action: "update_plan", plan: reordered }), (state) => {
      state.plan = reordered;
      nextPlanRevision(state, "d20");
      return { steps: reordered, createdAt: w.tick() };
    });
    const plan = w.workflows.get(w.taskId)!.plan;
    const fresh = new Map(read().map((item) => [item.id, renderTimelineItem(item, plan)]));
    for (const item of received) expect(renderTimelineItem(item, plan)).toEqual(fresh.get(item.id));
    expect(fresh.get("decision:d4")!.title).toBe("Lead started step 3 itself");
    expect(fresh.get("assignment-start:w1")!.title).toBe("Step 2 · Codex worker started");
  });
});
