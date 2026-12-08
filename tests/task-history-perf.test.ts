import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { decisionPayloadHash } from "../apps/server/src/db/decision-records.js";
import {
  EARLIER_AT_STEP_SQL,
  EARLIER_LEAD_GROUP_SQL,
  FIRST_START_SQL,
  GROUP_MEMBERS_SQL,
} from "../apps/server/src/db/task-journal.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import { emptyWorkflow, WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";
import { TaskHistoryService } from "../apps/server/src/services/task-history-service.js";
import { FAKE_SELECTION } from "./fixtures/fake-adapter.js";

/** Bounds this test holds the task page's reads to (stated in the Task 7 report). */
const TIMELINE_PAGE_BYTES = 256 * 1024;
const CHAT_PAGE_BYTES = 256 * 1024;
const CONTEXT_SUMMARY_BYTES = 32 * 1024;

const DECISIONS = 2_000;
const MESSAGES = 3_000;
const DIAGNOSTICS = 8_000;
const RETRIES = 500;
const GROUP = 300;

const dirs: string[] = [];
const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function bigTask() {
  const dir = mkdtempSync(join(tmpdir(), "kith-history-perf-"));
  dirs.push(dir);
  mkdirSync(join(dir, "repo"));
  const app = await createApp(
    { dataDir: join(dir, "data"), port: 0, defaultMemoryReserveMb: 0 },
    { skipDiscovery: true },
  );
  apps.push(app);
  const project = app.repos.createProject({
    name: "Perf",
    canonicalPath: join(dir, "repo"),
    gitCommonDir: null,
    isGitRepo: true,
    baseRef: "main",
    defaultSelection: FAKE_SELECTION,
    harnessInstructions: null,
  });
  const task = app.repos.createTask({
    projectId: project.id,
    title: "Big",
    prompt: "Do a lot",
    acceptanceCriteria: "Works",
    baseRef: "main",
    selection: FAKE_SELECTION,
    priority: 2,
  });
  const taskId = task.id;
  new OrchestrationStore(app.db).initialize(taskId, { leadAgentId: "lead" });
  new WorkflowStore(app.db).save(taskId, emptyWorkflow());
  const raw = app.db.raw;
  const fact = raw.prepare(
    "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at, source_id, schema_version) VALUES (?, 1, 0, ?, ?, ?, ?, 1)",
  );
  const diagnostic = raw.prepare(
    "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at) VALUES (?, 1, 0, ?, ?, ?)",
  );
  const decision = raw.prepare(
    "INSERT INTO orchestration_decisions (task_id, decision_id, generation, revision, payload_hash, approval, created_at) VALUES (?, ?, 1, ?, ?, 'approved', ?)",
  );
  const message = raw.prepare(
    "INSERT INTO task_messages (id, task_id, role, kind, text, payload_json, status, created_at, seq, change_seq) VALUES (?, ?, ?, 'message', ?, '{}', 'delivered', ?, ?, ?)",
  );
  const at = (n: number) => new Date(Date.parse("2026-11-01T00:00:00Z") + n * 1000).toISOString();
  let n = 0;
  let seq = 0;
  app.db.transaction(() => {
    for (let index = 0; index < MESSAGES + DECISIONS + DIAGNOSTICS; index++) {
      const kind = index % 11;
      n++;
      if (kind < 5 && seq < MESSAGES) {
        seq++;
        const id = `m${seq}`;
        const user = seq % 2 === 1;
        message.run(
          id,
          taskId,
          user ? "user" : "assistant",
          `Message ${seq}. ${"words ".repeat(30)}`,
          at(n),
          seq,
          seq,
        );
        if (user)
          fact.run(
            taskId,
            "message_posted",
            JSON.stringify({ kind: "message_posted", v: 1, messageId: id, transcriptId: id }),
            at(n),
            id,
          );
      } else if (kind < 8 && n % 3 === 0) {
        const id = `d${n}`;
        const reason = `Decision ${n}. ${"because ".repeat(20)}`;
        const body = {
          protocolVersion: 1,
          id,
          generation: 1,
          expectedRevision: 0,
          reason,
          action: "update_plan",
          assignments: [],
        };
        decision.run(taskId, id, n, decisionPayloadHash(body), at(n));
        fact.run(
          taskId,
          "decision_accepted",
          JSON.stringify({
            kind: "decision_accepted",
            v: 1,
            decisionId: id,
            action: "update_plan",
            reason,
            approval: "approved",
            revision: n,
            decision: body,
          }),
          at(n),
          id,
        );
      } else
        diagnostic.run(
          taskId,
          index % 2 ? "runtime_event" : "worker_event",
          JSON.stringify({ tool: "bash", output: "raw tool output ".repeat(40) }),
          at(n),
        );
    }
  });
  // A worker retried RETRIES times and one helper group of GROUP questions: one row each.
  app.db.transaction(() => {
    const state = app.coordinator.workflows.get(taskId)!;
    state.plan = [{ id: "s1", title: "Step", dependsOn: [], status: "running", outcome: null }];
    state.workers = [
      {
        input: {
          id: "w1",
          objective: "Do it",
          stepIds: ["s1"],
          agentId: "codex",
          scope: ["src"],
          successCriteria: ["ok"],
        },
        selection: { runtime: "codex", provider: "fake", model: "m" },
        dispatchState: "running",
        reviewState: "pending",
        integrationState: "pending",
        attemptId: `a${RETRIES - 1}`,
        attemptedAgentIds: [],
        attemptFailures: [],
        worktreePath: null,
        branch: null,
        report: null,
        startedAt: at(n),
        finishedAt: null,
      } as never,
    ];
    state.helpers = Array.from({ length: GROUP }, (_, index) => ({
      id: `q${index}`,
      number: index + 1,
      question: `Question ${index}?`,
      agentIndex: 0,
      selection: { runtime: "opencode", provider: "fake", model: "m" },
      status: "waiting",
      waitingReason: null,
      askedAt: at(n + index),
      startedAt: null,
      endedAt: null,
      answer: null,
      askedInDecisionRound: 1,
      usedInStepIds: [],
      attemptId: null,
      askedBy: { role: "lead", planning: true },
    })) as never;
    raw
      .prepare("UPDATE orchestration_workflows SET state_json = ? WHERE task_id = ?")
      .run(JSON.stringify(state), taskId);
    for (let attempt = 0; attempt < RETRIES; attempt++)
      fact.run(
        taskId,
        "worker_started",
        JSON.stringify({
          kind: "worker_started",
          v: 1,
          workerId: "w1",
          stepId: "s1",
          attemptId: `a${attempt}`,
          ...(attempt === 0 ? { firstAttempt: true } : {}),
        }),
        at(++n),
        `a${attempt}`,
      );
    for (let index = 0; index < GROUP; index++)
      fact.run(
        taskId,
        "helper_asked",
        JSON.stringify({
          kind: "helper_asked",
          v: 1,
          helperId: "0",
          questionId: `q${index}`,
          groupKey: "lead:1",
          question: `Question ${index}?`,
          ...(index === 0 ? { opensGroup: true } : {}),
        }),
        at(++n),
        `q${index}`,
      );
  });
  const counts = raw
    .prepare(
      "SELECT COUNT(*) AS total, SUM(schema_version > 0) AS typed FROM orchestration_journal WHERE task_id = ?",
    )
    .get(taskId) as { total: number; typed: number };
  const origin = `http://127.0.0.1:${app.config.port}`;
  const get = async (path: string) => {
    const started = performance.now();
    const response = await fetch(`${origin}${path}`);
    const text = await response.text();
    expect(response.status).toBe(200);
    return {
      ms: performance.now() - started,
      bytes: Buffer.byteLength(text),
      body: JSON.parse(text),
    };
  };
  return { app, taskId, counts, get };
}

function plan(raw: DatabaseSync, sql: string, params: unknown[]): string[] {
  return (
    raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{
      detail: string;
    }>
  ).map((row) => row.detail);
}

describe("task history at scale", () => {
  it("10,000+ journal rows fixture: indexed history paging and bounded reads and payloads", async () => {
    const { app, taskId, counts, get } = await bigTask();
    expect(counts.total).toBeGreaterThanOrEqual(10_000);
    expect(counts.total - counts.typed).toBeGreaterThanOrEqual(DIAGNOSTICS / 2);
    const raw = app.db.raw;
    const service = new TaskHistoryService({
      database: app.db,
      inbox: app.coordinator.workflows.leadInbox,
      verification: undefined as never,
      workflow: (id) => app.coordinator.workflows.get(id),
      agents: () => [],
    });

    // Timeline branches use chronological index ranges, except for current worker attempts,
    // looked up individually by source ID for the assignment's recorded display time.
    const timelineSql = service.timelineSql();
    const timelinePlan = plan(raw, timelineSql, Array(timelineSql.split("?").length - 1).fill(0));
    const journalSteps = timelinePlan.filter((detail) => /orchestration_journal/.test(detail));
    expect(
      journalSteps.filter((detail) => detail.includes("orchestration_journal_fact")),
    ).toHaveLength(2);
    expect(
      journalSteps.some((detail) => detail.includes("orchestration_journal_task_kind_time")),
    ).toBe(true);
    for (const detail of journalSteps)
      expect(detail).toMatch(
        /USING (COVERING )?INDEX orchestration_journal_(task_kind_time|fact)\b/,
      );
    expect(timelinePlan.join("\n")).not.toMatch(/SCAN orchestration_journal\b(?! USING)/);
    const chatPlan = plan(
      raw,
      "SELECT * FROM task_messages WHERE task_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
      [taskId, 10, 101],
    );
    expect(chatPlan.join("\n")).toMatch(/idx_task_messages_task_seq/);
    const changePlan = plan(
      raw,
      "SELECT * FROM task_messages WHERE task_id = ? AND change_seq > ? AND change_seq <= ? ORDER BY change_seq LIMIT ?",
      [taskId, 1, 2, 101],
    );
    expect(changePlan.join("\n")).toMatch(/task_messages_change/);
    const inboxPlan = plan(
      raw,
      "SELECT message_id FROM task_inbox WHERE task_id = ? AND status IN ('queued','reading') ORDER BY seq",
      [taskId],
    );
    expect(inboxPlan.join("\n")).toMatch(/task_inbox_status/);
    const streamingPlan = plan(
      raw,
      "SELECT * FROM task_messages WHERE task_id = ? AND status = 'streaming' ORDER BY seq",
      [taskId],
    );
    expect(streamingPlan.join("\n")).toMatch(/idx_task_messages_status/);

    // Rows the page reads: count every row any statement returns during one page read.
    let returned = 0;
    const prepare = raw.prepare.bind(raw);
    (raw as { prepare: typeof raw.prepare }).prepare = (sql: string) => {
      const statement = prepare(sql);
      const all = statement.all.bind(statement);
      const one = statement.get.bind(statement);
      statement.all = (...args: never[]) => {
        const rows = all(...args);
        returned += rows.length;
        return rows;
      };
      statement.get = (...args: never[]) => {
        const row = one(...args);
        if (row) returned++;
        return row;
      };
      return statement;
    };
    const limit = 100;
    let page: ReturnType<TaskHistoryService["timeline"]>;
    try {
      page = service.timeline(taskId, { limit });
    } finally {
      (raw as { prepare: typeof raw.prepare }).prepare = prepare;
    }
    expect(page.items).toHaveLength(limit);
    // k = 3 lookups per visible fact (the fact, its decision or message, its reply) + fixed reads.
    // Hidden facts (old attempts, a group's other questions) are never read by the page query;
    // the one helper group on the page reads its GROUP members to label its row.
    expect(returned).toBeLessThanOrEqual(limit * 3 + 20 + GROUP);
    const older = service.timeline(taskId, { limit, before: page.olderCursor! });
    expect(older.items).toHaveLength(limit);
    expect(page.items.filter((item) => item.id === "assignment-start:w1")).toHaveLength(1);
    expect(page.items.filter((item) => item.id.startsWith("helper:"))).toHaveLength(1);

    // Over HTTP: bounded bytes, newest first, and a fast page.
    const timeline = await get(`/api/lead/tasks/${taskId}/history?view=timeline`);
    expect(timeline.body.items).toHaveLength(limit);
    expect(timeline.bytes).toBeLessThan(TIMELINE_PAGE_BYTES);
    const chat = await get(`/api/tasks/${taskId}/messages?limit=100`);
    expect(chat.body.items[0].id).toBe(`m${MESSAGES}`);
    expect(chat.bytes).toBeLessThan(CHAT_PAGE_BYTES);
    const summary = await get(`/api/tasks/${taskId}/context?view=summary`);
    expect(summary.bytes).toBeLessThan(CONTEXT_SUMMARY_BYTES);
    expect(summary.body.counts.decisions).toBeGreaterThan(500);
    // The page's initial read (the default /context) is the bounded one too (Task 8b).
    const initial = await get(`/api/tasks/${taskId}/context`);
    expect(initial.bytes).toBeLessThan(CONTEXT_SUMMARY_BYTES);
    expect(initial.body.counts.decisions).toBe(summary.body.counts.decisions);
    // Every list page stays bounded too.
    for (const name of ["decisions", "checks", "helpers", "plan-revisions"]) {
      const list = await get(`/api/tasks/${taskId}/lists/${name}?limit=100`);
      expect(list.bytes).toBeLessThan(TIMELINE_PAGE_BYTES * 4);
    }
    console.info(
      JSON.stringify({
        journalRows: counts.total,
        typedFacts: counts.typed,
        timeline: { bytes: timeline.bytes, ms: Math.round(timeline.ms) },
        chat: { bytes: chat.bytes, ms: Math.round(chat.ms) },
        contextSummary: { bytes: summary.bytes, ms: Math.round(summary.ms) },
        contextInitial: { bytes: initial.bytes, ms: Math.round(initial.ms) },
        rowsReturnedForTimelinePage: returned,
        timelinePlan,
      }),
    );
  }, 60_000);
});

/** Counts every row any statement returns while `fn` runs. */
function countRows<T>(raw: DatabaseSync, fn: () => T): { value: T; rows: number } {
  let rows = 0;
  const prepare = raw.prepare.bind(raw);
  (raw as { prepare: typeof raw.prepare }).prepare = (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    const one = statement.get.bind(statement);
    statement.all = (...args: never[]) => {
      const out = all(...args);
      rows += out.length;
      return out;
    };
    statement.get = (...args: never[]) => {
      const out = one(...args);
      if (out) rows++;
      return out;
    };
    return statement;
  };
  try {
    return { value: fn(), rows };
  } finally {
    (raw as { prepare: typeof raw.prepare }).prepare = prepare;
  }
}

describe("label lookups at scale", () => {
  it("helper groups, attempt numbers and earlier lead groups read by index, bounded by the page", async () => {
    const STEPS = 20;
    const PER_STEP = 3;
    const TRIES = 5;
    const GROUPS = 40;
    const QUESTIONS = 8;
    const dir = mkdtempSync(join(tmpdir(), "kith-history-labels-"));
    dirs.push(dir);
    mkdirSync(join(dir, "repo"));
    const app = await createApp(
      { dataDir: join(dir, "data"), port: 0, defaultMemoryReserveMb: 0 },
      { skipDiscovery: true },
    );
    apps.push(app);
    const project = app.repos.createProject({
      name: "Labels",
      canonicalPath: join(dir, "repo"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const taskId = app.repos.createTask({
      projectId: project.id,
      title: "Labels",
      prompt: "Do",
      acceptanceCriteria: "Works",
      baseRef: "main",
      selection: FAKE_SELECTION,
      priority: 2,
    }).id;
    new OrchestrationStore(app.db).initialize(taskId, { leadAgentId: "lead" });
    new WorkflowStore(app.db).save(taskId, emptyWorkflow());
    const raw = app.db.raw;
    const fact = raw.prepare(
      "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at, source_id, schema_version) VALUES (?, 1, 0, ?, ?, ?, ?, 1)",
    );
    const diagnostic = raw.prepare(
      "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at) VALUES (?, 1, 0, 'runtime_event', '{}', ?)",
    );
    let n = 0;
    const at = () => new Date(Date.parse("2026-11-01T00:00:00Z") + ++n * 1000).toISOString();
    const state = app.coordinator.workflows.get(taskId)!;
    state.plan = Array.from({ length: STEPS }, (_, index) => ({
      id: `s${index}`,
      title: `Step ${index}`,
      dependsOn: [],
      status: "completed",
      outcome: null,
    }));
    app.db.transaction(() => {
      for (let round = 0; round < 3_000; round++) diagnostic.run(taskId, at());
      for (let index = 0; index < STEPS * PER_STEP; index++) {
        const workerId = `w${index}`;
        const stepId = `s${index % STEPS}`;
        for (let attempt = 0; attempt < TRIES; attempt++) {
          const attemptId = `${workerId}-a${attempt}`;
          fact.run(
            taskId,
            "worker_started",
            JSON.stringify({
              kind: "worker_started",
              v: 1,
              workerId,
              stepId,
              attemptId,
              ...(attempt === 0 ? { firstAttempt: true } : {}),
            }),
            at(),
            attemptId,
          );
        }
        const current = `${workerId}-a${TRIES - 1}`;
        fact.run(
          taskId,
          "worker_reported",
          JSON.stringify({
            kind: "worker_reported",
            v: 1,
            workerId,
            stepId,
            attemptId: current,
            verdict: "done",
          }),
          at(),
          current,
        );
        state.workers.push({
          input: {
            id: workerId,
            objective: "Do",
            stepIds: [stepId],
            agentId: "codex",
            scope: ["src"],
            successCriteria: ["ok"],
          },
          selection: { runtime: "codex", provider: "fake", model: "m" },
          dispatchState: "completed",
          reviewState: "accepted",
          integrationState: "pending",
          attemptId: current,
          attemptedAgentIds: [],
          attemptFailures: [],
          worktreePath: null,
          branch: null,
          report: { status: "completed", summary: "Done.", headSha: null, dirty: false },
          startedAt: at(),
          finishedAt: at(),
        } as never);
        if (index < GROUPS)
          for (let question = 0; question < QUESTIONS; question++) {
            const questionId = `g${index}-q${question}`;
            fact.run(
              taskId,
              "helper_asked",
              JSON.stringify({
                kind: "helper_asked",
                v: 1,
                helperId: "0",
                questionId,
                groupKey: `lead:${index}`,
                question: `Question ${questionId}?`,
                ...(question === 0 ? { opensGroup: true } : {}),
              }),
              at(),
              questionId,
            );
            state.helpers.push({
              id: questionId,
              number: question + 1,
              question: `Question ${questionId}?`,
              agentIndex: 0,
              selection: { runtime: "opencode", provider: "fake", model: "m" },
              status: "waiting",
              waitingReason: null,
              askedAt: at(),
              startedAt: null,
              endedAt: null,
              answer: null,
              askedInDecisionRound: index,
              usedInStepIds: [],
              attemptId: null,
              askedBy: { role: "lead", planning: true },
            } as never);
          }
      }
      raw
        .prepare("UPDATE orchestration_workflows SET state_json = ? WHERE task_id = ?")
        .run(JSON.stringify(state), taskId);
    });
    // Each label lookup is a range on its own index, never the task's whole kind.
    const uses = (sql: string, params: unknown[], index: string) =>
      expect(
        (
          raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{
            detail: string;
          }>
        )
          .map((row) => row.detail)
          .join("\n"),
      ).toMatch(new RegExp(`USING (COVERING )?INDEX ${index}\\b`));
    uses(GROUP_MEMBERS_SQL, [taskId, "lead:1"], "orchestration_journal_helper_group");
    uses(EARLIER_LEAD_GROUP_SQL, [taskId, 10], "orchestration_journal_lead_group");
    uses(FIRST_START_SQL, [taskId, "w1"], "orchestration_journal_worker_start");
    uses(EARLIER_AT_STEP_SQL, [taskId, "s1", 10], "orchestration_journal_step_first");

    const service = new TaskHistoryService({
      database: app.db,
      inbox: app.coordinator.workflows.leadInbox,
      verification: undefined as never,
      workflow: (id) => app.coordinator.workflows.get(id),
      agents: () => [{ id: "codex", name: "Codex" }],
    });
    const limit = 50;
    let before: string | undefined;
    let pages = 0;
    for (;;) {
      const { value: page, rows } = countRows(raw, () =>
        service.timeline(taskId, { limit, ...(before ? { before } : {}) }),
      );
      pages++;
      const groupsOnPage = page.items.filter((item) => item.id.startsWith("helper:")).length;
      const workersOnPage = page.items.filter((item) => item.id.startsWith("assignment")).length;
      // Bounded by what the page shows: its facts and their lookups, each rendered group's
      // members, and per worker row its first start and one count.
      expect(rows).toBeLessThanOrEqual(
        limit * 3 + 20 + groupsOnPage * QUESTIONS + workersOnPage * 2,
      );
      for (const item of page.items.filter((entry) => entry.id.startsWith("assignment-start:")))
        expect(item.title).toMatch(/^\{\{Step:s\d+\}\}( · attempt [23])? · Codex worker started$/);
      if (!page.olderCursor) break;
      expect(page.items).toHaveLength(limit);
      before = page.olderCursor;
    }
    // 60 workers × 2 rows + 40 groups.
    expect(pages).toBe(Math.ceil((STEPS * PER_STEP * 2 + GROUPS) / limit));
  }, 60_000);
});
