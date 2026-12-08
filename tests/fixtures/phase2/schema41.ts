import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Database } from "../../../apps/server/src/db/database.js";
import { MIGRATIONS } from "../../../apps/server/src/db/migrations.js";
import { Repositories } from "../../../apps/server/src/db/repositories.js";
import { createLogger } from "../../../apps/server/src/logger.js";
import { OrchestrationStore } from "../../../apps/server/src/orchestration/store.js";
import {
  emptyWorkflow,
  type WorkerRecord,
  type WorkflowState,
} from "../../../apps/server/src/orchestration/workflow-store.js";
import { FAKE_SELECTION } from "../fake-adapter.js";

/**
 * Schema-41 databases for the Phase 2 history migration: one lead task per status the upgrade
 * must carry, built with the schema-41 code paths plus direct row inserts (as Phase 1 left them).
 */

export const logger = createLogger({ toStdout: false, level: "error" });

export type FixtureName =
  | "draft"
  | "active"
  | "paused"
  | "interrupted"
  | "awaiting_approval"
  | "awaiting_review"
  | "needs_attention"
  | "cancelled"
  | "done_merged"
  | "done_kept"
  | "done_already_satisfied"
  | "mixed_inbox"
  | "partial"
  | "rehearsal";

export const FIXTURE_NAMES: FixtureName[] = [
  "draft",
  "active",
  "paused",
  "interrupted",
  "awaiting_approval",
  "awaiting_review",
  "needs_attention",
  "cancelled",
  "done_merged",
  "done_kept",
  "done_already_satisfied",
  "mixed_inbox",
  "partial",
  "rehearsal",
];

export function worker(
  id: string,
  stepIds: string[] | undefined,
  extra: Partial<WorkerRecord> = {},
): WorkerRecord {
  return {
    input: {
      id,
      objective: `Do ${id}`,
      ...(stepIds ? { stepIds } : {}),
      agentId: "agent-a",
      scope: ["src"],
      successCriteria: ["works"],
    },
    selection: FAKE_SELECTION,
    dispatchState: "queued",
    reviewState: "pending",
    integrationState: "pending",
    inputSha: null,
    sourceSha: null,
    snapshot: null,
    integration: null,
    attemptId: null,
    attemptedAgentIds: [],
    attemptFailures: [],
    worktreePath: null,
    branch: null,
    report: null,
    startedAt: null,
    finishedAt: null,
    reviewed: false,
    retries: 0,
    ...extra,
  };
}

const step = (id: string, status = "pending") => ({
  id,
  title: `Step ${id}`,
  dependsOn: [],
  status,
  outcome: null,
});

export interface Phase2Fixtures {
  dir: string;
  path: string;
  /** Task id per fixture. */
  tasks: Record<FixtureName, string>;
  /** Named ids recorded while building (messages, attempts, runs, journal rows). */
  ids: Record<string, string>;
}

/** Builds every fixture in one schema-41 database and closes it. */
export function buildSchema41(): Phase2Fixtures {
  const dir = mkdtempSync(join(tmpdir(), "kith-phase2-"));
  const path = join(dir, "kith.sqlite");
  const later = MIGRATIONS.splice(MIGRATIONS.findIndex(({ version }) => version > 41));
  const ids: Record<string, string> = {};
  const tasks = {} as Record<FixtureName, string>;
  try {
    const db = new Database(path, logger);
    const raw = db.raw;
    const repos = new Repositories(db);
    const core = new OrchestrationStore(db);
    const project = repos.createProject({
      name: "Phase 2",
      canonicalPath: join(dir, "repo"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    for (const name of FIXTURE_NAMES) {
      const id = repos.createTask({
        projectId: project.id,
        title: `Fixture ${name}`,
        prompt: "Do it",
        acceptanceCriteria: "Works",
        baseRef: "main",
        selection: FAKE_SELECTION,
        priority: 2,
      }).id;
      core.initialize(id, { leadAgentId: "lead" });
      tasks[name] = id;
    }
    const setTask = (
      name: FixtureName,
      status: string,
      phase: string,
      // Saved before migration 45: the legacy inbox copy and last-decision summary.
      state: WorkflowState & {
        inbox?: unknown[];
        lastDecision?: { action: string; reason: string; at: string };
        /** Saved before migration 47 moved the revision history to its facts. */
        planRevisions?: unknown[];
      },
      completion?: unknown,
    ) => {
      raw
        .prepare("UPDATE tasks SET status = ?, completion_json = ?, updated_at = ? WHERE id = ?")
        .run(
          status,
          completion ? JSON.stringify(completion) : null,
          "2026-01-02T00:00:00.000Z",
          tasks[name],
        );
      raw
        .prepare("UPDATE orchestration_runs SET phase = ? WHERE task_id = ?")
        .run(phase, tasks[name]);
      raw
        .prepare("INSERT OR REPLACE INTO orchestration_workflows VALUES (?, ?, ?)")
        .run(tasks[name], JSON.stringify(state), "2026-01-02T00:00:00.000Z");
    };
    const message = (
      name: FixtureName,
      key: string,
      text: string,
      at: string,
      payload: unknown = {},
      role = "user",
    ) => {
      const id = `msg_${name}_${key}`;
      raw
        .prepare(
          "INSERT INTO task_messages (id, task_id, role, kind, text, payload_json, status, created_at) VALUES (?, ?, ?, 'message', ?, ?, 'delivered', ?)",
        )
        .run(id, tasks[name], role, text, JSON.stringify(payload), at);
      ids[`${name}.${key}`] = id;
      return id;
    };
    const attempt = (
      name: FixtureName,
      id: string,
      workerId: string | null,
      at: string,
      state = "completed",
    ) => {
      raw
        .prepare(
          "INSERT INTO attempts (id, task_id, subtask_id, runtime, profile_id, model, state, started_at, ended_at, permission_level) VALUES (?, ?, ?, 'codex', NULL, 'm', ?, ?, ?, 'workspace')",
        )
        .run(id, tasks[name], workerId, state, at, state === "running" ? null : at);
      return id;
    };
    const journal = (name: FixtureName, kind: string, payload: unknown, at: string) => {
      const run = core.get(tasks[name])!;
      const result = raw
        .prepare(
          "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(tasks[name], run.generation, run.revision, kind, JSON.stringify(payload), at);
      return String(result.lastInsertRowid);
    };
    const check = (name: FixtureName, id: string, result: string, at: string) => {
      raw
        .prepare(
          "INSERT INTO verification_runs (id, parent_task_id, subtask_id, command_ref, command_display, exit_code, result, started_at, ended_at) VALUES (?, ?, NULL, 'check', 'npm test', ?, ?, ?, ?)",
        )
        .run(id, tasks[name], result === "passed" ? 0 : 1, result, at, at);
    };
    const decision = (name: FixtureName, decisionId: string, action: string, approval: string) => {
      const run = core.get(tasks[name])!;
      raw
        .prepare(
          "INSERT INTO orchestration_decisions (task_id, decision_id, generation, revision, payload_json, approval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          tasks[name],
          decisionId,
          run.generation,
          run.revision,
          JSON.stringify({
            protocolVersion: 1,
            id: decisionId,
            generation: run.generation,
            expectedRevision: run.revision,
            action,
            reason: `Reason ${decisionId}`,
          }),
          approval,
          "2026-01-01T00:00:10.000Z",
        );
    };

    // draft: nothing happened yet.
    setTask("draft", "draft", "queued", emptyWorkflow());

    // active: a worker running its second attempt after a start failure; helpers asked.
    attempt("active", "att_active_1", "w1", "2026-01-01T00:01:00.000Z", "failed");
    attempt("active", "att_active_2", "w1", "2026-01-01T00:02:00.000Z", "running");
    setTask("active", "running", "waiting_workers", {
      ...emptyWorkflow(),
      approved: true,
      startedAt: "2026-01-01T00:00:00.000Z",
      plan: [step("s1", "running")] as never,
      workers: [
        worker("w1", ["s1"], {
          dispatchState: "running",
          attemptId: "att_active_2",
          startedAt: "2026-01-01T00:02:00.000Z",
          attemptFailures: [
            { agentId: "agent-a", error: "spawn failed", at: "2026-01-01T00:01:30.000Z" },
          ],
        }),
      ],
      helpers: [
        {
          id: "helper-1",
          number: 1,
          question: "Where is the config?",
          agentIndex: 0,
          selection: FAKE_SELECTION,
          status: "answered",
          waitingReason: null,
          askedAt: "2026-01-01T00:00:30.000Z",
          startedAt: "2026-01-01T00:00:31.000Z",
          endedAt: "2026-01-01T00:00:40.000Z",
          answer: {
            status: "answered",
            answer: "In src/config.ts",
            sources: [],
            confidence: "high",
          },
          askedInDecisionRound: 1,
          usedInStepIds: [],
          attemptId: null,
          askedBy: { role: "lead", planning: true },
        },
        {
          id: "helper-2",
          number: 2,
          question: "Which tests?",
          agentIndex: 1,
          selection: FAKE_SELECTION,
          status: "waiting",
          waitingReason: null,
          askedAt: "2026-01-01T00:02:30.000Z",
          startedAt: null,
          endedAt: null,
          answer: null,
          askedInDecisionRound: 2,
          usedInStepIds: [],
          attemptId: null,
          askedBy: { role: "worker", workerId: "w1", stepIds: ["s1"] },
        },
      ],
    });

    // paused: the user paused; a message waits in the queue.
    message("paused", "queued", "Also update the README.", "2026-01-01T00:03:00.000Z");
    setTask("paused", "interrupted", "paused", {
      ...emptyWorkflow(),
      startedAt: "2026-01-01T00:00:00.000Z",
      inbox: [
        {
          id: ids["paused.queued"]!,
          text: "Also update the README.",
          at: "2026-01-01T00:03:00.000Z",
          status: "queued",
        },
      ],
    });
    ids["paused.fenced"] = journal(
      "paused",
      "recovery_fenced",
      { previousGeneration: 1 },
      "2026-01-01T00:04:00.000Z",
    );
    ids["paused.paused"] = journal(
      "paused",
      "workflow_paused",
      { workspacePreserved: true },
      "2026-01-01T00:04:00.000Z",
    );

    // interrupted: Kith restarted during a claimed lead turn (no pause event exists).
    message("interrupted", "reading", "Is this done?", "2026-01-01T00:05:00.000Z");
    const interruptedRun = core.get(tasks.interrupted)!;
    setTask("interrupted", "interrupted", "paused", {
      ...emptyWorkflow(),
      startedAt: "2026-01-01T00:00:00.000Z",
      inbox: [
        {
          id: ids["interrupted.reading"]!,
          text: "Is this done?",
          at: "2026-01-01T00:05:00.000Z",
          status: "reading",
        },
      ],
      sessionRestarts: {
        supervisor: {
          contextKey: "supervisor",
          stepKey: "",
          generation: interruptedRun.generation,
          folders: [],
          leadTurn: {
            stage: { kind: "plan" },
            actions: ["reply"],
            messageIds: [ids["interrupted.reading"]!],
            proposalId: null,
            approved: false,
          },
        } as never,
      },
    });
    ids["interrupted.fenced"] = journal(
      "interrupted",
      "recovery_fenced",
      { previousGeneration: 1 },
      "2026-01-01T00:06:00.000Z",
    );

    // awaiting_approval: a pending proposal with proposed workers (never started).
    decision("awaiting_approval", "d_proposal", "propose_work", "pending");
    setTask("awaiting_approval", "awaiting_approval", "awaiting_approval", {
      ...emptyWorkflow(),
      startedAt: "2026-01-01T00:00:00.000Z",
      plan: [step("s1")] as never,
      workers: [worker("w1", ["s1"], { dispatchState: "proposed" })],
    });

    // awaiting_review: the implemented result; its worker's step was later removed from the plan.
    attempt("awaiting_review", "att_review_1", "w9", "2026-01-01T00:07:00.000Z");
    check("awaiting_review", "ver_review_1", "failed", "2026-01-01T00:08:00.000Z");
    check("awaiting_review", "ver_review_2", "passed", "2026-01-01T00:09:00.000Z");
    setTask("awaiting_review", "awaiting_review", "awaiting_review", {
      ...emptyWorkflow(),
      approved: true,
      startedAt: "2026-01-01T00:00:00.000Z",
      plan: [step("s1", "completed")] as never,
      workers: [
        worker("w9", ["s9"], {
          dispatchState: "completed",
          reviewState: "accepted",
          attemptId: "att_review_1",
          startedAt: "2026-01-01T00:07:00.000Z",
          finishedAt: "2026-01-01T00:07:30.000Z",
          report: {
            status: "completed",
            summary: "Did s9.",
            outcome: "done",
            headSha: "abc",
            dirty: false,
            changedFiles: 1,
            failure: null,
          },
        }),
      ],
      verification: {
        status: "passed",
        runIds: ["ver_review_1", "ver_review_2"],
        fingerprint: "f",
      },
      completion: { id: "res_impl", kind: "implemented", status: "review" },
    });

    // needs_attention: a worker failed; the lead stopped to ask.
    attempt("needs_attention", "att_na_1", "w2", "2026-01-01T00:10:00.000Z", "failed");
    setTask("needs_attention", "needs_attention", "needs_attention", {
      ...emptyWorkflow(),
      approved: true,
      startedAt: "2026-01-01T00:00:00.000Z",
      blocker: "Worker failed: tests do not compile.",
      plan: [step("s2", "failed")] as never,
      workers: [
        worker("w2", ["s2"], {
          dispatchState: "failed",
          attemptId: "att_na_1",
          startedAt: "2026-01-01T00:10:00.000Z",
          report: {
            status: "failed",
            summary: "Could not compile.",
            headSha: null,
            dirty: true,
            changedFiles: 0,
            failure: "tests do not compile",
          },
        }),
      ],
    });

    // cancelled: the user cancelled; the unread message was dropped.
    message("cancelled", "dropped", "Never mind.", "2026-01-01T00:11:00.000Z");
    setTask("cancelled", "cancelled", "cancelled", {
      ...emptyWorkflow(),
      startedAt: "2026-01-01T00:00:00.000Z",
      inbox: [
        {
          id: ids["cancelled.dropped"]!,
          text: "Never mind.",
          at: "2026-01-01T00:11:00.000Z",
          status: "dropped",
        },
      ],
    });
    ids["cancelled.user"] = journal(
      "cancelled",
      "user_cancelled",
      { previousTaskStatus: "running", previousLeadPhase: "working" },
      "2026-01-01T00:12:00.000Z",
    );
    journal(
      "cancelled",
      "workflow_cancelled",
      { workspacePreserved: true },
      "2026-01-01T00:12:00.000Z",
    );

    // Done outcomes.
    setTask(
      "done_merged",
      "done",
      "done",
      { ...emptyWorkflow(), startedAt: "2026-01-01T00:00:00.000Z" },
      { kind: "merged", head: "abc123", branch: "main" },
    );
    setTask(
      "done_kept",
      "done",
      "done",
      { ...emptyWorkflow(), startedAt: "2026-01-01T00:00:00.000Z" },
      {
        kind: "kept",
        commit: null,
        repository: "/repo/.git",
        path: "/repo",
        tree: "tree1",
        committed: false,
      },
    );
    setTask(
      "done_already_satisfied",
      "done",
      "done",
      {
        ...emptyWorkflow(),
        startedAt: "2026-01-01T00:00:00.000Z",
        completion: {
          id: "res_as",
          kind: "already_satisfied",
          status: "accepted",
          head: "h",
          tree: "t",
          committedTree: "t",
          baseline: "b",
          repository: "/repo/.git",
          checks: "[]",
          permissionLevel: "workspace",
          requestIds: [],
          approval: { at: "2026-01-01T00:13:00.000Z", source: "review" },
        },
      },
      { kind: "already_satisfied" },
    );

    // mixed inbox: all four statuses, a clarification, scheduled work with step links, a review binding.
    decision("mixed_inbox", "d_plan", "update_plan", "approved");
    decision("mixed_inbox", "d_reply", "reply", "approved");
    const answered = message("mixed_inbox", "answered", "Add a step.", "2026-01-01T00:14:00.000Z");
    const clarify = message("mixed_inbox", "clarify", "Make it nicer.", "2026-01-01T00:14:10.000Z");
    const reading = message("mixed_inbox", "reading", "Status?", "2026-01-01T00:14:20.000Z");
    const queued = message("mixed_inbox", "queued", "Ship it.", "2026-01-01T00:14:30.000Z");
    const dropped = message("mixed_inbox", "dropped", "Old ask.", "2026-01-01T00:14:40.000Z");
    message(
      "mixed_inbox",
      "reply",
      "Added step s3.",
      "2026-01-01T00:14:05.000Z",
      { leadDecisionId: "d_plan", answersMessageIds: [answered], planRevision: 1 },
      "assistant",
    );
    const mixedRun = core.get(tasks.mixed_inbox)!;
    setTask("mixed_inbox", "running", "working", {
      ...emptyWorkflow(),
      approved: true,
      startedAt: "2026-01-01T00:00:00.000Z",
      plan: [step("s3", "running")] as never,
      planRevisions: [
        {
          decisionId: "d_plan",
          steps: [step("s3")] as never,
          createdAt: "2026-01-01T00:14:05.000Z",
          messageIds: [answered],
        },
      ],
      inbox: [
        {
          id: answered,
          text: "Add a step.",
          at: "2026-01-01T00:14:00.000Z",
          status: "answered",
          answeredAt: "2026-01-01T00:14:05.000Z",
          outcome: { kind: "scheduled", stepIds: ["s3"] },
          answer: { kind: "plan", decisionId: "d_plan", revision: 1 },
        },
        {
          id: clarify,
          text: "Make it nicer.",
          at: "2026-01-01T00:14:10.000Z",
          status: "answered",
          answeredAt: "2026-01-01T00:14:15.000Z",
          outcome: { kind: "clarification", note: "Nicer how?" },
          answer: { kind: "reply", decisionId: "d_reply" },
        },
        { id: reading, text: "Status?", at: "2026-01-01T00:14:20.000Z", status: "reading" },
        {
          id: queued,
          text: "Ship it.",
          at: "2026-01-01T00:14:30.000Z",
          status: "queued",
          reviewResultId: "res_old",
        },
        { id: dropped, text: "Old ask.", at: "2026-01-01T00:14:40.000Z", status: "dropped" },
      ],
      sessionRestarts: {
        supervisor: {
          contextKey: "supervisor",
          stepKey: "",
          generation: mixedRun.generation,
          folders: [],
          leadTurn: {
            stage: { kind: "plan" },
            actions: ["reply"],
            messageIds: [reading],
            proposalId: null,
            approved: true,
          },
        } as never,
      },
    });

    // partial: lastDecision without a command record, journal events without ids, and a
    // transcript reply linking a decision that does not exist.
    message(
      "partial",
      "orphan_reply",
      "Done as asked.",
      "2026-01-01T00:15:00.000Z",
      { leadDecisionId: "d_missing" },
      "assistant",
    );
    setTask("partial", "running", "working", {
      ...emptyWorkflow(),
      startedAt: "2026-01-01T00:00:00.000Z",
      lastDecision: {
        action: "implement_step",
        reason: "Next step.",
        at: "2026-01-01T00:15:30.000Z",
      },
    });
    journal("partial", "helper_asked", {}, "2026-01-01T00:16:00.000Z");
    journal("partial", "worker_integrated", { note: "no ids" }, "2026-01-01T00:16:10.000Z");
    journal("partial", "workflow_cancelled", "not an object", "2026-01-01T00:16:20.000Z");
    // rehearsal (from a real upgrade): the opening prompt as task creation wrote it, three later
    // messages through the inbox (one long), and a worker cancelled after it filed a report.
    raw
      .prepare(
        "INSERT INTO task_messages (id, task_id, role, kind, text, payload_json, status, dedupe_key, created_at) VALUES (?, ?, 'user', 'message', ?, ?, 'delivered', 'task-prompt', ?)",
      )
      .run(
        "msg_rehearsal_opening",
        tasks.rehearsal,
        "Build the CLI.",
        // As `TaskService.createTask` writes it: no `initialPrompt` payload.
        JSON.stringify({}),
        "2026-01-01T00:20:00.000Z",
      );
    ids["rehearsal.opening"] = "msg_rehearsal_opening";
    const later1 = message("rehearsal", "m1", "Use yargs.", "2026-01-01T00:21:00.000Z");
    const later2 = message(
      "rehearsal",
      "m2",
      `Please also cover the edge cases. ${"Every flag needs a test and a doc line. ".repeat(8)}`,
      "2026-01-01T00:22:00.000Z",
    );
    const later3 = message("rehearsal", "m3", "Ship it.", "2026-01-01T00:40:00.000Z");
    attempt("rehearsal", "att_r_cli", "assign-cli", "2026-01-01T00:23:00.000Z");
    // The attempt row was opened just after the assignment recorded its start.
    attempt("rehearsal", "att_r_tests", "assign-tests", "2026-01-01T00:24:00.012Z", "cancelled");
    attempt("rehearsal", "att_r_docs", "assign-docs", "2026-01-01T00:25:00.000Z");
    attempt("rehearsal", "att_r_repair", "tests-repair-2", "2026-01-01T00:30:00.000Z");
    const report = (
      summary: string,
      outcome: string,
      status = "completed",
      failure = null as string | null,
    ) => ({
      status,
      summary,
      outcome,
      headSha: "abc",
      dirty: false,
      changedFiles: 1,
      failure,
    });
    setTask("rehearsal", "running", "working", {
      ...emptyWorkflow(),
      approved: true,
      startedAt: "2026-01-01T00:20:00.000Z",
      plan: [step("r1", "completed"), step("r2", "completed"), step("r3", "completed")] as never,
      workers: [
        worker("assign-cli", ["r1"], {
          dispatchState: "completed",
          reviewState: "accepted",
          attemptId: "att_r_cli",
          startedAt: "2026-01-01T00:23:00.000Z",
          finishedAt: "2026-01-01T00:23:30.000Z",
          report: report("Built the CLI.", "done") as never,
        }),
        worker("assign-tests", ["r2"], {
          dispatchState: "cancelled",
          reviewState: "pending",
          attemptId: "att_r_tests",
          startedAt: "2026-01-01T00:24:00.000Z",
          // No finish time: its report row's time is its start's (a tie with worker_started).
          report: report(
            "Wrote half the tests.",
            "partial",
            "failed",
            "Worker reported partial: two suites still fail.",
          ) as never,
        }),
        worker("assign-docs", ["r3"], {
          dispatchState: "completed",
          reviewState: "accepted",
          attemptId: "att_r_docs",
          startedAt: "2026-01-01T00:25:00.000Z",
          finishedAt: "2026-01-01T00:25:30.000Z",
          report: report("Wrote the docs.", "done") as never,
        }),
        worker("tests-repair-2", ["r2"], {
          dispatchState: "completed",
          reviewState: "accepted",
          attemptId: "att_r_repair",
          startedAt: "2026-01-01T00:30:00.000Z",
          finishedAt: "2026-01-01T00:30:30.000Z",
          report: report("Fixed the suites.", "done") as never,
        }),
      ],
      inbox: [
        { id: later1, text: "Use yargs.", at: "2026-01-01T00:21:00.000Z", status: "answered" },
        {
          id: later2,
          text: "Please also cover",
          at: "2026-01-01T00:22:00.000Z",
          status: "answered",
        },
        { id: later3, text: "Ship it.", at: "2026-01-01T00:40:00.000Z", status: "queued" },
      ],
    });
    db.close();
  } finally {
    MIGRATIONS.push(...later);
  }
  return { dir, path, tasks, ids };
}

/** Every table's rows and the schema, for byte-identical comparisons. */
export function dump(raw: DatabaseSync): Record<string, unknown> {
  const tables = raw
    .prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name")
    .all() as Array<{ name: string; sql: string }>;
  const out: Record<string, unknown> = { schema: tables.map(({ sql }) => sql) };
  for (const { name } of raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>)
    out[name] = raw.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all();
  return out;
}
