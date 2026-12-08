import { existsSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  compareTimelinePosition,
  renderTimelineItem,
  type TaskFact,
  type TimelineItem,
} from "@kith/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { ConversationRepository } from "../apps/server/src/db/conversation-repository.js";
import { Database } from "../apps/server/src/db/database.js";
import { decisionBody, decisionPayloadHash } from "../apps/server/src/db/decision-records.js";
import {
  applyMigrations,
  currentSchemaVersion,
  MIGRATIONS,
  migrationHooks,
} from "../apps/server/src/db/migrations.js";
import { planRevisionHistory } from "../apps/server/src/db/plan-revisions.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { VerificationRepository } from "../apps/server/src/db/verification-repository.js";
import { TaskCoordinator } from "../apps/server/src/orchestration/coordinator.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import { emptyWorkflow, WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";
import { TaskHistoryService } from "../apps/server/src/services/task-history-service.js";
import type { LeadContext } from "../apps/web/src/api.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";
import { closeInboxFixtures, inboxFixture } from "./fixtures/inbox-db.js";
import { downgradeTo41 } from "./fixtures/phase2/downgrade.js";
import {
  buildSchema41,
  dump,
  FIXTURE_NAMES,
  type FixtureName,
  logger,
  type Phase2Fixtures,
  worker,
} from "./fixtures/phase2/schema41.js";
import {
  apps,
  cleanup,
  finished,
  fixture,
  until,
  WorkflowAdapter,
} from "./fixtures/workflow-app.js";

const originalMigrations = [...MIGRATIONS];
const made: string[] = [];
afterEach(async () => {
  MIGRATIONS.splice(0, MIGRATIONS.length, ...originalMigrations);
  delete migrationHooks.onFact;
  vi.restoreAllMocks();
  closeInboxFixtures();
  await cleanup();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function built(): Phase2Fixtures {
  const fixtures = buildSchema41();
  made.push(fixtures.dir);
  return fixtures;
}

/** Applies migrations up to and including `version` to a raw database. */
function migrateTo(raw: DatabaseSync, version: number) {
  const at = MIGRATIONS.findIndex((m) => m.version > version);
  const later = at < 0 ? [] : MIGRATIONS.splice(at);
  try {
    return applyMigrations(raw);
  } finally {
    MIGRATIONS.push(...later);
  }
}

const HISTORY_KINDS = [
  "worker_started",
  "worker_reported",
  "worker_start_failed",
  "helper_asked",
  "helper_answered",
  "check_run",
  "task_lifecycle",
  "completion_recorded",
  "history_snapshot",
];

function facts(raw: DatabaseSync, taskId: string, kinds = HISTORY_KINDS) {
  return (
    raw
      .prepare(
        `SELECT kind, source_id, payload_json, created_at, schema_version FROM orchestration_journal
         WHERE task_id = ? AND schema_version > 0 AND kind IN (${kinds.map(() => "?").join(",")}) ORDER BY id`,
      )
      .all(taskId, ...kinds) as Array<{
      kind: string;
      source_id: string;
      payload_json: string;
      created_at: string;
    }>
  ).map((row) => ({
    kind: row.kind,
    source: row.source_id,
    at: row.created_at,
    fact: JSON.parse(row.payload_json) as TaskFact,
  }));
}
const keys = (raw: DatabaseSync, taskId: string) =>
  facts(raw, taskId)
    .filter(({ fact }) => !(fact.kind === "history_snapshot" && fact.scope === "inbox-backfill"))
    .map(({ kind, source }) => `${kind}:${source}`);

function upgraded() {
  const fixtures = built();
  const raw = new DatabaseSync(fixtures.path);
  raw.exec("PRAGMA foreign_keys = ON");
  const before = dump(raw);
  const result = applyMigrations(raw);
  return { ...fixtures, raw, before, result };
}

describe("migration 44: history backfill from schema 41", () => {
  it("upgrades every status fixture from 41 through 44", () => {
    const { raw, result } = upgraded();
    try {
      expect(result.applied).toEqual(
        originalMigrations.filter((m) => m.version > 41).map((m) => m.version),
      );
      expect(currentSchemaVersion(raw)).toBe(Math.max(...originalMigrations.map((m) => m.version)));
      expect(originalMigrations.find((m) => m.version === 44)?.name).toBe("history_backfill");
    } finally {
      raw.close();
    }
  });

  it("repairs worker and assignment arrays encoded as text before migration 44", () => {
    const { path, tasks } = built();
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA foreign_keys = ON");
    try {
      migrateTo(raw, 43);
      const taskId = tasks.rehearsal;
      const workflow = raw.prepare(
        "SELECT state_json FROM orchestration_workflows WHERE task_id = ?",
      );
      const state = JSON.parse(
        (workflow.get(taskId) as { state_json: string }).state_json,
      ) as ReturnType<typeof emptyWorkflow>;
      expect(state.workers.length).toBeGreaterThan(0);
      const savedWorkers = state.workers.map((entry) => ({
        ...entry,
        input: { ...entry.input, verificationRefs: [] },
      }));
      raw
        .prepare("UPDATE orchestration_workflows SET state_json = ? WHERE task_id = ?")
        .run(JSON.stringify({ ...state, workers: JSON.stringify(savedWorkers) }), taskId);

      const decision = raw
        .prepare(
          "SELECT task_id, decision_id, payload_json FROM orchestration_decisions WHERE task_id = ? AND decision_id = 'd_proposal'",
        )
        .get(tasks.awaiting_approval) as {
        task_id: string;
        decision_id: string;
        payload_json: string;
      };
      const assignments = state.workers.map((entry) => entry.input);
      const payload = { ...JSON.parse(decision.payload_json), assignments };
      const savedAssignments = assignments.map((assignment) => ({
        ...assignment,
        verificationRefs: [],
      }));
      raw
        .prepare(
          "UPDATE orchestration_decisions SET payload_json = ? WHERE task_id = ? AND decision_id = ?",
        )
        .run(
          JSON.stringify({ ...payload, assignments: JSON.stringify(savedAssignments) }),
          decision.task_id,
          decision.decision_id,
        );

      expect(applyMigrations(raw).applied[0]).toBe(44);
      expect(
        JSON.parse((workflow.get(taskId) as { state_json: string }).state_json).workers,
      ).toEqual(state.workers);
      expect(decisionBody(raw, decision.task_id, decision.decision_id)).toEqual(payload);
      expect(facts(raw, taskId, ["worker_started", "worker_reported"]).length).toBeGreaterThan(0);
    } finally {
      raw.close();
    }
  });

  it("preserves ids, text, statuses, answer links, outcomes, step and revision links", () => {
    const { raw, before, tasks, ids } = upgraded();
    try {
      const after = dump(raw);
      // Tasks, workflow state, decisions, attempts and checks keep every column.
      // Workflow state keeps every field but the copies migrations 45 and 47 retired.
      const retired = (rows: unknown) =>
        (rows as Array<{ state_json: string }>).map((row) => {
          const {
            inbox: _inbox,
            lastDecision: _last,
            planRevisions: _revisions,
            latestRevision: _latest,
            ...rest
          } = JSON.parse(row.state_json);
          return { ...row, state_json: rest };
        });
      expect(retired(after.orchestration_workflows)).toEqual(
        retired(before.orchestration_workflows),
      );
      for (const table of ["tasks", "attempts", "verification_runs", "orchestration_runs"])
        expect(after[table], table).toEqual(before[table]);
      // Decisions keep identity and approval; their content moved to the decision_accepted fact
      // (migration 47) and the row keeps the runtime's fingerprint of it.
      const commands = (rows: unknown) =>
        (rows as Array<Record<string, unknown>>).map(
          ({ payload_json: _payload, payload_hash: _hash, ...rest }) => rest,
        );
      expect(commands(after.orchestration_decisions)).toEqual(
        commands(before.orchestration_decisions),
      );
      for (const row of before.orchestration_decisions as Array<{
        task_id: string;
        decision_id: string;
        payload_json: string;
      }>) {
        const payload = JSON.parse(row.payload_json);
        expect(decisionBody(raw, row.task_id, row.decision_id)).toEqual(payload);
        expect(
          (
            raw
              .prepare(
                "SELECT payload_hash FROM orchestration_decisions WHERE task_id = ? AND decision_id = ?",
              )
              .get(row.task_id, row.decision_id) as { payload_hash: string }
          ).payload_hash,
        ).toBe(decisionPayloadHash(payload));
      }
      // The revision history is read from its facts, as the state kept it.
      for (const row of before.orchestration_workflows as Array<{
        task_id: string;
        state_json: string;
      }>) {
        const saved = (JSON.parse(row.state_json).planRevisions ?? []) as Array<{
          decisionId: string;
        }>;
        expect(
          planRevisionHistory(raw, row.task_id).map(({ decisionId }) => decisionId),
          row.task_id,
        ).toEqual(saved.map(({ decisionId }) => decisionId));
      }
      // Messages keep id, text and payload (the new change_seq column is added).
      const messages = (rows: unknown) =>
        (rows as Array<Record<string, unknown>>).map(({ id, text, payload_json, task_id }) => ({
          id,
          text,
          payload_json,
          task_id,
        }));
      expect(messages(after.task_messages)).toEqual(messages(before.task_messages));
      // Untyped journal rows survive as diagnostics (schema_version 0) with their ids.
      const legacy = (before.orchestration_journal as Array<{ id: number }>).map(({ id }) => id);
      const kept = raw
        .prepare(
          `SELECT id FROM orchestration_journal WHERE schema_version = 0 AND id IN (${legacy.join(",")}) ORDER BY id`,
        )
        .all() as Array<{ id: number }>;
      expect(kept.map(({ id }) => id)).toEqual(legacy);

      const inbox = (taskId: string) =>
        (
          raw
            .prepare(
              "SELECT i.message_id, m.text, i.status, i.claim_attempt_id, i.review_result_id, i.outcome_json, i.answer_json FROM task_inbox i JOIN task_messages m ON m.id = i.message_id WHERE i.task_id = ? ORDER BY i.seq",
            )
            .all(taskId) as Array<Record<string, string | null>>
        ).map(
          (row): Record<string, unknown> => ({
            ...row,
            outcome_json: row.outcome_json ? JSON.parse(row.outcome_json) : null,
            answer_json: row.answer_json ? JSON.parse(row.answer_json) : null,
          }),
        );
      expect(inbox(tasks.paused)).toMatchObject([
        { message_id: ids["paused.queued"], text: "Also update the README.", status: "queued" },
      ]);
      expect(inbox(tasks.interrupted)).toMatchObject([
        { message_id: ids["interrupted.reading"], status: "reading" },
      ]);
      expect(inbox(tasks.interrupted)[0]!.claim_attempt_id as string).toMatch(/^legacy:/);
      expect(inbox(tasks.cancelled)).toMatchObject([
        { message_id: ids["cancelled.dropped"], text: "Never mind.", status: "dropped" },
      ]);
      expect(inbox(tasks.mixed_inbox)).toEqual([
        {
          message_id: ids["mixed_inbox.answered"],
          text: "Add a step.",
          status: "answered",
          claim_attempt_id: null,
          review_result_id: null,
          outcome_json: { kind: "scheduled", stepIds: ["s3"] },
          answer_json: { kind: "plan", decisionId: "d_plan", revision: 1 },
        },
        {
          message_id: ids["mixed_inbox.clarify"],
          text: "Make it nicer.",
          status: "answered",
          claim_attempt_id: null,
          review_result_id: null,
          outcome_json: { kind: "clarification", note: "Nicer how?" },
          answer_json: { kind: "reply", decisionId: "d_reply" },
        },
        {
          message_id: ids["mixed_inbox.reading"],
          text: "Status?",
          status: "reading",
          claim_attempt_id: expect.stringMatching(/^legacy:/),
          review_result_id: null,
          outcome_json: null,
          answer_json: null,
        },
        {
          message_id: ids["mixed_inbox.queued"],
          text: "Ship it.",
          status: "queued",
          claim_attempt_id: null,
          review_result_id: "res_old",
          outcome_json: null,
          answer_json: null,
        },
        {
          message_id: ids["mixed_inbox.dropped"],
          text: "Old ask.",
          status: "dropped",
          claim_attempt_id: null,
          review_result_id: null,
          outcome_json: null,
          answer_json: null,
        },
      ]);
      // Decisions and plan revisions by recorded id; the plan revision keeps its frozen steps.
      const decisions = facts(raw, tasks.mixed_inbox, ["decision_accepted", "plan_revised"]);
      expect(decisions.map(({ kind, source }) => `${kind}:${source}`).sort()).toEqual([
        "decision_accepted:d_plan",
        "decision_accepted:d_reply",
        "plan_revised:d_plan:1",
      ]);
      expect(decisions.find(({ kind }) => kind === "plan_revised")!.fact).toMatchObject({
        steps: [{ id: "s3" }],
        messageIds: [ids["mixed_inbox.answered"]],
      });
      // A step a newer plan no longer has keeps its recorded identity on the worker's facts.
      expect(facts(raw, tasks.awaiting_review, ["worker_started"]).map(({ fact }) => fact)).toEqual(
        [
          {
            kind: "worker_started",
            v: 1,
            workerId: "w9",
            stepId: "s9",
            attemptId: "att_review_1",
            firstAttempt: true,
          },
        ],
      );
    } finally {
      raw.close();
    }
  });

  it("writes exactly the facts each fixture's evidence identifies", () => {
    const { raw, tasks, ids } = upgraded();
    try {
      const expected: Record<FixtureName, string[]> = {
        draft: [],
        active: [
          "worker_started:att_active_1",
          "worker_started:att_active_2",
          "worker_reported:att_active_1",
          "helper_asked:helper-1",
          "helper_answered:helper-1",
          "helper_asked:helper-2",
        ],
        paused: [`task_lifecycle:${ids["paused.paused"]}`],
        interrupted: [],
        awaiting_approval: [],
        awaiting_review: [
          "worker_started:att_review_1",
          "worker_reported:att_review_1",
          "check_run:ver_review_1",
          "check_run:ver_review_2",
          "completion_recorded:res_impl",
        ],
        needs_attention: ["worker_started:att_na_1", "worker_reported:att_na_1"],
        cancelled: [`task_lifecycle:${ids["cancelled.user"]}`],
        done_merged: ["completion_recorded:done"],
        done_kept: ["completion_recorded:done"],
        done_already_satisfied: ["completion_recorded:done"],
        mixed_inbox: [],
        partial: [],
        rehearsal: [
          "worker_started:att_r_cli",
          "worker_started:att_r_tests",
          "worker_started:att_r_docs",
          "worker_started:att_r_repair",
          "worker_reported:att_r_cli",
          "worker_reported:att_r_tests",
          "worker_reported:att_r_docs",
          "worker_reported:att_r_repair",
        ],
      };
      for (const name of FIXTURE_NAMES) {
        const got = keys(raw, tasks[name]).map((key) =>
          key.replace(/^(completion_recorded:done):\d+$/, "$1"),
        );
        expect(got.sort(), name).toEqual(
          [...expected[name], "history_snapshot:history-backfill"].sort(),
        );
      }
      const one = (name: FixtureName, kind: string) =>
        facts(raw, tasks[name], [kind]).map(({ fact }) => fact);
      // The earlier attempt ended as its row recorded; its retry record is no start failure.
      expect(one("active", "worker_start_failed")).toEqual([]);
      expect(one("active", "worker_reported")).toEqual([
        {
          kind: "worker_reported",
          v: 1,
          workerId: "w1",
          stepId: "s1",
          attemptId: "att_active_1",
          verdict: "failed",
        },
      ]);
      expect(one("active", "helper_asked")).toEqual([
        {
          kind: "helper_asked",
          v: 1,
          helperId: "0",
          questionId: "helper-1",
          groupKey: "lead:1",
          question: "Where is the config?",
          opensGroup: true,
        },
        {
          kind: "helper_asked",
          v: 1,
          helperId: "1",
          questionId: "helper-2",
          groupKey: "worker:w1",
          stepId: "s1",
          question: "Which tests?",
          opensGroup: true,
        },
      ]);
      expect(one("active", "helper_answered")).toEqual([
        {
          kind: "helper_answered",
          v: 1,
          helperId: "0",
          questionId: "helper-1",
          status: "answered",
          answer: "In src/config.ts",
          confidence: "high",
        },
      ]);
      expect(one("awaiting_review", "check_run")).toEqual([
        { kind: "check_run", v: 1, runId: "ver_review_1", status: "failed" },
        { kind: "check_run", v: 1, runId: "ver_review_2", status: "passed" },
      ]);
      expect(one("awaiting_review", "completion_recorded")).toEqual([
        {
          kind: "completion_recorded",
          v: 1,
          completionId: "res_impl",
          completionKind: "implemented",
          status: "review",
        },
      ]);
      expect(one("paused", "task_lifecycle")).toEqual([
        { kind: "task_lifecycle", v: 1, transitionId: ids["paused.paused"], transition: "paused" },
      ]);
      expect(one("cancelled", "task_lifecycle")).toEqual([
        {
          kind: "task_lifecycle",
          v: 1,
          transitionId: ids["cancelled.user"],
          transition: "cancelled",
        },
      ]);
      for (const [name, kind] of [
        ["done_merged", "merged"],
        ["done_kept", "kept"],
        ["done_already_satisfied", "already_satisfied"],
      ] as const)
        expect(one(name, "completion_recorded"), name).toMatchObject([
          { completionKind: kind, status: "done" },
        ]);
      // Source timestamps are kept.
      expect(facts(raw, tasks.awaiting_review, ["check_run"]).map(({ at }) => at)).toEqual([
        "2026-01-01T00:08:00.000Z",
        "2026-01-01T00:09:00.000Z",
      ]);
      // Saved current state is kept as one explicit snapshot.
      const snapshot = one("interrupted", "history_snapshot").find(
        (fact) => fact.kind === "history_snapshot" && fact.scope === "history-backfill",
      );
      expect(snapshot).toMatchObject({
        fields: { taskStatus: "interrupted", leadPhase: "paused" },
      });
      // Partial history: the lastDecision is a historical summary, the orphan link makes nothing.
      expect(one("partial", "decision_summary")).toMatchObject([
        { action: "implement_step", reason: "Next step.", historical: true },
      ]);
      expect(
        raw
          .prepare(
            "SELECT COUNT(*) AS n FROM orchestration_journal WHERE schema_version > 0 AND payload_json LIKE '%d_missing%'",
          )
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      raw.close();
    }
  });

  it("never invents a verdict or a transition", () => {
    const { raw, tasks } = upgraded();
    try {
      const reported = (name: FixtureName) =>
        facts(raw, tasks[name], ["worker_reported"]).map(({ fact }) => fact);
      // The running attempt reported nothing (only the earlier one, as its row recorded); the
      // failed worker reported exactly what it saved.
      expect(
        reported("active").map((fact) => fact.kind === "worker_reported" && fact.attemptId),
      ).toEqual(["att_active_1"]);
      expect(reported("needs_attention")).toEqual([
        {
          kind: "worker_reported",
          v: 1,
          workerId: "w2",
          stepId: "s2",
          attemptId: "att_na_1",
          verdict: "failed",
        },
      ]);
      expect(reported("awaiting_review")).toMatchObject([{ verdict: "done" }]);
      // A restart left no event: no paused/interrupted transition is made up for it.
      expect(facts(raw, tasks.interrupted, ["task_lifecycle"])).toEqual([]);
      // Proposed (never started) workers have no start.
      expect(facts(raw, tasks.awaiting_approval, ["worker_started"])).toEqual([]);
      // Journal rows without identities stay diagnostics only.
      expect(
        raw
          .prepare(
            "SELECT kind, schema_version FROM orchestration_journal WHERE task_id = ? AND kind IN ('helper_asked', 'worker_integrated', 'workflow_cancelled')",
          )
          .all(tasks.partial),
      ).toEqual([
        { kind: "helper_asked", schema_version: 0 },
        { kind: "worker_integrated", schema_version: 0 },
        { kind: "workflow_cancelled", schema_version: 0 },
      ]);
    } finally {
      raw.close();
    }
  });

  it("writes no duplicate entries for one verified fact", () => {
    const { raw, tasks } = upgraded();
    try {
      // Pause and cancel each left two journal rows (fence + event); each is one transition.
      expect(facts(raw, tasks.paused, ["task_lifecycle"])).toHaveLength(1);
      expect(facts(raw, tasks.cancelled, ["task_lifecycle"])).toHaveLength(1);
      // The accepted no-change result and the Done record are one outcome.
      expect(facts(raw, tasks.done_already_satisfied, ["completion_recorded"])).toHaveLength(1);
      const groups = raw
        .prepare(
          "SELECT task_id, kind, source_id, COUNT(*) AS n FROM orchestration_journal WHERE schema_version > 0 GROUP BY 1, 2, 3 HAVING n > 1",
        )
        .all();
      expect(groups).toEqual([]);
    } finally {
      raw.close();
    }
  });

  it("an injected failure mid-backfill leaves schema 43 and the data byte-identical", () => {
    const fixtures = built();
    const raw = new DatabaseSync(fixtures.path);
    try {
      migrateTo(raw, 43);
      expect(currentSchemaVersion(raw)).toBe(43);
      const before = dump(raw);
      let written = 0;
      migrationHooks.onFact = (fact) => {
        if (!HISTORY_KINDS.includes(fact.kind)) return;
        written += 1;
        if (written === 5) throw new Error("injected fact failure");
      };
      expect(() => applyMigrations(raw)).toThrow(/injected fact failure/);
      expect(written).toBe(5);
      expect(currentSchemaVersion(raw)).toBe(43);
      expect(dump(raw)).toEqual(before);
      // The next startup (hook gone) completes the upgrade.
      delete migrationHooks.onFact;
      expect(applyMigrations(raw).applied).toContain(44);
    } finally {
      raw.close();
    }
  });

  it("a second startup is a no-op", () => {
    const fixtures = built();
    const first = new Database(fixtures.path, logger);
    first.close();
    const raw = new DatabaseSync(fixtures.path);
    const before = dump(raw);
    raw.close();
    const second = new Database(fixtures.path, logger);
    second.close();
    const again = new DatabaseSync(fixtures.path);
    try {
      expect(applyMigrations(again).applied).toEqual([]);
      expect(dump(again)).toEqual(before);
    } finally {
      again.close();
    }
  });

  it("startup order: lock -> migrate -> recover -> serve", async () => {
    const fixtures = built();
    const dataDir = join(fixtures.dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const order: string[] = [];
    const index = MIGRATIONS.findIndex((m) => m.version === 44);
    const real = MIGRATIONS[index]!;
    MIGRATIONS[index] = {
      ...real,
      up: (db) => {
        order.push(
          existsSync(join(dataDir, "kith.lock")) ? "migrate(locked)" : "migrate(unlocked)",
        );
        if (typeof real.up === "function") real.up(db);
      },
    };
    const recover = TaskCoordinator.prototype.recover;
    vi.spyOn(TaskCoordinator.prototype, "recover").mockImplementation(function (
      this: TaskCoordinator,
    ) {
      order.push("recover");
      return recover.call(this);
    });
    const listen = net.Server.prototype.listen;
    vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (
      this: net.Server,
      ...args: unknown[]
    ) {
      order.push("serve");
      return (listen as (...a: unknown[]) => net.Server).apply(this, args);
    });
    const app = await createApp(
      { dataDir, dbPath: fixtures.path, port: 0, defaultMemoryReserveMb: 0 },
      { skipDiscovery: true },
    );
    try {
      expect(order[0]).toBe("migrate(locked)");
      const recovered = order.indexOf("recover");
      expect(recovered).toBeGreaterThan(0);
      expect(order.indexOf("serve")).toBeGreaterThan(recovered);
      expect(currentSchemaVersion(app.db.raw)).toBeGreaterThanOrEqual(44);
    } finally {
      await app.shutdown();
    }
  });
});

describe("history facts written at runtime", () => {
  function setup() {
    const f = inboxFixture();
    f.db.raw
      .prepare("UPDATE orchestration_runs SET phase = 'working' WHERE task_id = ?")
      .run(f.taskId);
    const workflows = new WorkflowStore(f.db);
    workflows.save(f.taskId, emptyWorkflow());
    const kinds = (only: string[] = HISTORY_KINDS) =>
      facts(f.db.raw, f.taskId, only).map(({ fact }) => fact);
    return { ...f, workflows, kinds };
  }

  it("worker start and report commit with the state change, once", () => {
    const { taskId, workflows, kinds, db } = setup();
    const state = workflows.get(taskId)!;
    state.workers = [worker("w1", ["s1"])];
    workflows.save(taskId, state);
    expect(kinds()).toEqual([]);
    state.workers[0]!.attemptId = "att_1";
    state.workers[0]!.dispatchState = "running";
    // Each transition records its fact at its site, in the save's transaction.
    const started = () =>
      db.transaction(() => {
        workflows.save(taskId, state);
        workflows.recordWorkerStarted(taskId, state.workers[0]!);
      });
    // A failure in the same transaction leaves no fact.
    expect(() =>
      db.transaction(() => {
        started();
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(kinds()).toEqual([]);
    started();
    // A save alone (no transition) records nothing.
    workflows.save(taskId, state);
    state.workers[0]!.dispatchState = "completed";
    state.workers[0]!.report = {
      status: "completed",
      summary: "ok",
      outcome: "done",
      headSha: "h",
      dirty: false,
      changedFiles: 1,
      failure: null,
    };
    const reported = () =>
      db.transaction(() => {
        workflows.save(taskId, state);
        workflows.recordWorkerReported(taskId, state.workers[0]!);
      });
    reported();
    // Recorded again (a replayed site): the attempt's first report stands.
    reported();
    workflows.save(taskId, state);
    expect(kinds()).toEqual([
      {
        kind: "worker_started",
        v: 1,
        workerId: "w1",
        stepId: "s1",
        attemptId: "att_1",
        firstAttempt: true,
      },
      {
        kind: "worker_reported",
        v: 1,
        workerId: "w1",
        stepId: "s1",
        attemptId: "att_1",
        verdict: "done",
      },
    ]);
  });

  it("one step, two attempts: the failed attempt is reported before its retry replaces it", () => {
    const { taskId, workflows, kinds, run } = setup();
    const state = workflows.get(taskId)!;
    state.workers = [worker("w1", ["s1"])];
    workflows.save(taskId, state);
    const mutate = (fn: Parameters<WorkflowStore["mutate"]>[2]) =>
      workflows.mutate(taskId, run.generation, fn);
    mutate((value) => {
      value.workers[0]!.attemptId = "att_1";
      value.workers[0]!.dispatchState = "running";
      workflows.recordWorkerStarted(taskId, value.workers[0]!);
    });
    // The retry site (workflow-session): reports the failed attempt, then requeues it.
    mutate((value) => {
      const record = value.workers[0]!;
      workflows.reportAttempt(taskId, record, record.report?.outcome ?? "failed");
      record.attemptFailures.push({ agentId: "agent-a", error: "crashed", at: "T1" });
      record.dispatchState = "blocked";
    });
    mutate((value) => {
      value.workers[0]!.attemptId = "att_2";
      value.workers[0]!.dispatchState = "running";
      workflows.recordWorkerStarted(taskId, value.workers[0]!);
    });
    mutate((value) => {
      value.workers[0]!.dispatchState = "completed";
      value.workers[0]!.report = {
        status: "completed",
        summary: "ok",
        outcome: "done",
        headSha: "h",
        dirty: false,
        changedFiles: 1,
        failure: null,
      };
      workflows.recordWorkerReported(taskId, value.workers[0]!);
    });
    const base = { v: 1, workerId: "w1", stepId: "s1" };
    expect(kinds()).toEqual([
      { kind: "worker_started", ...base, attemptId: "att_1", firstAttempt: true },
      { kind: "worker_reported", ...base, attemptId: "att_1", verdict: "failed" },
      { kind: "worker_started", ...base, attemptId: "att_2" },
      { kind: "worker_reported", ...base, attemptId: "att_2", verdict: "done" },
    ]);
  });

  it("helper questions and answers, and a result ready for review", () => {
    const { taskId, workflows, kinds, db } = setup();
    const state = workflows.get(taskId)!;
    state.helpers.push({
      id: "helper-1",
      number: 1,
      question: "Why?",
      agentIndex: 0,
      selection: { runtime: "codex", model: "m", profileId: null } as never,
      status: "waiting",
      waitingReason: null,
      askedAt: "T0",
      startedAt: null,
      endedAt: null,
      answer: null,
      askedInDecisionRound: 3,
      usedInStepIds: [],
      attemptId: null,
      askedBy: { role: "lead", stepIds: ["s2"] },
    });
    db.transaction(() => {
      workflows.save(taskId, state);
      workflows.recordHelperAsked(taskId, state, state.helpers[0]!);
    });
    state.helpers[0]!.status = "partial";
    state.helpers[0]!.answer = {
      status: "partial",
      answer: "Part",
      sources: [],
      confidence: "low",
    };
    state.helpers[0]!.endedAt = "T1";
    state.completion = { id: "res_1", kind: "implemented", status: "review" };
    db.transaction(() => {
      workflows.save(taskId, state);
      workflows.recordHelperAnswered(taskId, state.helpers[0]!);
      workflows.recordReview(taskId, state.completion);
    });
    expect(kinds()).toEqual([
      {
        kind: "helper_asked",
        v: 1,
        helperId: "0",
        questionId: "helper-1",
        groupKey: "lead:3",
        stepId: "s2",
        question: "Why?",
        opensGroup: true,
      },
      {
        kind: "helper_answered",
        v: 1,
        helperId: "0",
        questionId: "helper-1",
        status: "partial",
        answer: "Part",
        confidence: "low",
      },
      {
        kind: "completion_recorded",
        v: 1,
        completionId: "res_1",
        completionKind: "implemented",
        status: "review",
      },
    ]);
  });

  it("check runs, pause, cancel and Done each record their fact", () => {
    const { taskId, kinds, db, core } = setup();
    new VerificationRepository(db).recordVerification({
      parentTaskId: taskId,
      subtaskId: null,
      commandRef: "c",
      commandDisplay: "npm test",
      exitCode: 0,
      result: "passed",
      startedAt: "T0",
      endedAt: "T1",
      stdoutDigest: null,
      stdoutExcerpt: "",
      stderrDigest: null,
      stderrExcerpt: "",
      artifactPath: null,
    });
    const run = core.get(taskId)!;
    db.raw.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(taskId);
    const fenced = core.fenceForRecovery(taskId, run.generation, run.revision, "paused");
    core.cancelExecution(taskId, fenced.generation, fenced.revision);
    const journalIds = db.raw
      .prepare(
        "SELECT id, kind FROM orchestration_journal WHERE task_id = ? AND kind IN ('recovery_fenced', 'user_cancelled') ORDER BY id",
      )
      .all(taskId) as Array<{ id: number; kind: string }>;
    db.raw.prepare("UPDATE tasks SET status = 'awaiting_review' WHERE id = ?").run(taskId);
    const done = new Repositories(db).completeTask(taskId, ["awaiting_review"], {
      kind: "merged",
      head: "abc",
      branch: "main",
    });
    expect(kinds().map((fact) => fact)).toEqual([
      { kind: "check_run", v: 1, runId: expect.stringMatching(/^ver/), status: "passed" },
      {
        kind: "task_lifecycle",
        v: 1,
        transitionId: String(journalIds[0]!.id),
        transition: "paused",
      },
      {
        kind: "task_lifecycle",
        v: 1,
        transitionId: String(journalIds[1]!.id),
        transition: "cancelled",
      },
      {
        kind: "completion_recorded",
        v: 1,
        completionId: `done:${done.revision}`,
        completionKind: "merged",
        status: "done",
      },
    ]);
  });
});

describe("upgraded tasks keep working through the real coordinator", () => {
  /** Restarts Kith on an existing data folder (as after an update). */
  async function reopen(app: Awaited<ReturnType<typeof createApp>>, behavior: object) {
    const config = app.config;
    await app.shutdown();
    apps.splice(apps.indexOf(app), 1);
    downgradeTo41(config.dbPath);
    const raw = new DatabaseSync(config.dbPath);
    expect(currentSchemaVersion(raw)).toBe(41);
    raw.close();
    const next = await createApp(
      {
        dataDir: config.dataDir,
        projectsRoot: config.projectsRoot,
        port: 0,
        defaultMemoryReserveMb: 0,
      },
      {
        skipDiscovery: true,
        inventory: {
          runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
          refreshedAt: new Date().toISOString(),
        },
        prepareSandbox: async () => undefined,
        prepareCheckSandbox: async () => undefined,
        adapterFactory: () => new WorkflowAdapter(behavior as never),
      },
    );
    apps.push(next);
    expect(currentSchemaVersion(next.db.raw)).toBeGreaterThanOrEqual(44);
    return next;
  }

  it("a paused task with a queued message resumes after the upgrade and answers it once", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let implementing = false;
    const { app, taskId, behavior } = await fixture({
      onImplementationTurn: async () => {
        implementing = true;
        await gate;
      },
    });
    await app.coordinator.start(taskId);
    await until(() => implementing);
    const { messageId } = (await app.coordinator.start(taskId, "Keep the README.")) as {
      messageId: string;
    };
    await app.coordinator.stop(taskId, false);
    release();
    expect(facts(app.db.raw, taskId, ["task_lifecycle"]).map(({ fact }) => fact)).toMatchObject([
      { transition: "paused" },
    ]);
    behavior.onImplementationTurn = undefined;
    const next = await reopen(app, behavior);
    const inbox = next.coordinator.workflows.leadInbox;
    expect(inbox.list(taskId).map(({ id, status, text }) => ({ id, status, text }))).toEqual([
      { id: messageId, status: "queued", text: "Keep the README." },
    ]);
    // The pause came back from its journal event.
    expect(facts(next.db.raw, taskId, ["task_lifecycle"]).map(({ fact }) => fact)).toMatchObject([
      { transition: "paused" },
    ]);
    await next.coordinator.start(taskId);
    const state = await finished(next, taskId);
    expect(state.inbox.map(({ status }) => status)).toEqual(["answered"]);
    expect(
      facts(next.db.raw, taskId, ["message_answered"]).filter(
        ({ fact }) => fact.kind === "message_answered" && fact.messageId === messageId,
      ),
    ).toHaveLength(1);
    expect(
      facts(next.db.raw, taskId, ["task_lifecycle"]).map(({ fact }) =>
        fact.kind === "task_lifecycle" ? fact.transition : null,
      ),
    ).toEqual(["paused", "resumed"]);
  });

  it("a task in review closes after the upgrade", async () => {
    const { app, taskId, behavior } = await fixture(
      { alreadySatisfied: true, onMessages: () => ({ action: "reply", message: "Noted." }) },
      {},
      false,
    );
    await app.coordinator.start(taskId);
    await finished(app, taskId);
    const result = app.coordinator.workflows.get(taskId)!.completion!;
    expect(result).toMatchObject({ kind: "already_satisfied", status: "review" });
    const next = await reopen(app, behavior);
    expect(next.repos.getTask(taskId)!.status).toBe("awaiting_review");
    await next.coordinator.closeNoChanges(taskId, result.id);
    expect(next.repos.getTask(taskId)!.status).toBe("done");
    const completions = facts(next.db.raw, taskId, ["completion_recorded"]).map(({ fact }) => fact);
    expect(completions).toMatchObject([
      { completionId: result.id, completionKind: "already_satisfied", status: "review" },
      { completionKind: "already_satisfied", status: "done" },
    ]);
  });
});

describe("worker history in a real run", () => {
  const workerFacts = (app: Awaited<ReturnType<typeof createApp>>, taskId: string) =>
    facts(app.db.raw, taskId, ["worker_started", "worker_reported", "worker_start_failed"]).map(
      ({ fact }) => fact,
    );

  it("a failed attempt and its repair: two starts and two reports, the first with its verdict", async () => {
    const ctx = await fixture({ delegate: true, failFirstWorker: true });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const history = workerFacts(ctx.app, ctx.taskId).filter(
      (fact) => "stepId" in fact && fact.stepId === "work-0",
    );
    expect(history.map((fact) => fact.kind)).toEqual([
      "worker_started",
      "worker_reported",
      "worker_started",
      "worker_reported",
    ]);
    expect(history.map((fact) => (fact.kind === "worker_reported" ? fact.verdict : null))).toEqual([
      null,
      "failed",
      null,
      "done",
    ]);
  });

  it("a connected What happened view receives the filed report when the worker is cancelled", async () => {
    const ctx = await fixture({ delegate: true });
    ctx.behavior.workers = [ctx.leadId];
    const coordinator = ctx.app.coordinator;
    const capture = coordinator.workspace.capture.bind(coordinator.workspace);
    let reachedCapture!: () => void;
    const atCapture = new Promise<void>((resolve) => {
      reachedCapture = resolve;
    });
    let resumeCapture!: () => void;
    const holdCapture = new Promise<void>((resolve) => {
      resumeCapture = resolve;
    });
    vi.spyOn(coordinator.workspace, "capture").mockImplementation(async (worker) => {
      // The first capture in the writing turn runs after the report was saved and before its
      // attempt ends. Hold it long enough for the connected view to consume the journal.
      reachedCapture();
      await holdCapture;
      await capture(worker);
    });
    const page = async (after?: string) => {
      const query = new URLSearchParams({ view: "timeline", ...(after ? { after } : {}) });
      const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/history?${query}`);
      expect(response.ok).toBe(true);
      return (await response.json()) as { items: TimelineItem[]; watermark: string };
    };
    let stopping: Promise<unknown> | undefined;
    try {
      const before = await page();
      await coordinator.start(ctx.taskId);
      await atCapture;
      const during = await page(before.watermark);
      expect(during.items.some((row) => row.kind === "worker_started")).toBe(true);
      expect(during.items.some((row) => row.kind === "worker_reported")).toBe(false);
      stopping = coordinator.stop(ctx.taskId, true);
      await until(() => coordinator.core.get(ctx.taskId)?.phase === "cancelled");
      resumeCapture();
      await stopping;

      const caughtUp = await page(during.watermark);
      const reports = caughtUp.items.filter((row) => row.kind === "worker_reported");
      expect(reports).toHaveLength(1);
      expect((await page()).items.find((row) => row.kind === "worker_reported")).toEqual(
        reports[0],
      );
      expect((await page(caughtUp.watermark)).items).toEqual([]);
      expect(
        workerFacts(ctx.app, ctx.taskId).filter((fact) => fact.kind === "worker_reported"),
      ).toMatchObject([{ stepId: "work-0", verdict: "done" }]);
    } finally {
      resumeCapture();
      await stopping;
    }
  });

  it("a task started on this version: its prompt is the row that started it", async () => {
    const ctx = await fixture({});
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const page = (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/history?view=timeline&limit=200`)
    ).json()) as { items: TimelineItem[] };
    const yours = page.items.filter((item) => item.kind === "message_posted");
    expect(yours.map((item) => [item.title, item.short])).toEqual([
      ["You started the task", "“Build result”"],
    ]);
  });

  it("a worker whose dispatch fails before its session runs records a start failure", async () => {
    const ctx = await fixture({ delegate: true });
    const workspace = ctx.app.coordinator.workspace;
    vi.spyOn(workspace, "worker").mockRejectedValueOnce(new Error("worktree could not be made"));
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() =>
      workerFacts(ctx.app, ctx.taskId).some((fact) => fact.kind === "worker_start_failed"),
    );
    const failed = workerFacts(ctx.app, ctx.taskId).filter(
      (fact) => fact.kind === "worker_start_failed",
    );
    expect(failed).toMatchObject([{ reason: "worktree could not be made" }]);
    expect(failed[0]).not.toHaveProperty("attemptId");
    await finished(ctx.app, ctx.taskId);
  });
});

describe("entering review", () => {
  async function racing() {
    const ctx = await fixture({});
    const { enterReview } = await import("../apps/server/src/orchestration/supervisor-protocol.js");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(ctx.app.coordinator.workspace, "protectedFiles").mockImplementation(async () => {
      await gate;
      return { files: [] } as never;
    });
    const reviews = () =>
      ctx.app.events
        .listSince(0, { taskId: ctx.taskId })
        .filter(({ type }) => type === "task.awaiting_review");
    return { ...ctx, enterReview, release, reviews };
  }

  it("two concurrent entries make one review", async () => {
    const { app, taskId, enterReview, release, reviews } = await racing();
    const revision = app.coordinator.core.get(taskId)!.revision;
    const both = Promise.all([
      enterReview(app.coordinator, taskId),
      enterReview(app.coordinator, taskId),
    ]);
    release();
    await both;
    expect(reviews()).toHaveLength(1);
    expect(app.coordinator.core.get(taskId)!.phase).toBe("awaiting_review");
    expect(app.coordinator.core.get(taskId)!.revision).toBe(revision + 1);
  });

  it("a cancel during the check enters no review", async () => {
    const { app, taskId, enterReview, release, reviews } = await racing();
    const entering = enterReview(app.coordinator, taskId);
    const run = app.coordinator.core.get(taskId)!;
    app.coordinator.core.cancelExecution(taskId, run.generation, run.revision);
    release();
    await entering;
    expect(reviews()).toHaveLength(0);
    expect(app.coordinator.core.get(taskId)!.phase).toBe("cancelled");
  });

  it("a stop during the check enters no review and keeps the stop", async () => {
    const { app, taskId, enterReview, release, reviews } = await racing();
    const entering = enterReview(app.coordinator, taskId);
    app.coordinator.block(taskId, "Stopped while checking.");
    release();
    await entering;
    expect(reviews()).toHaveLength(0);
    expect(app.coordinator.core.get(taskId)!.phase).toBe("needs_attention");
    expect(app.coordinator.workflows.get(taskId)!.blocker).toBe("Stopped while checking.");
    expect(app.repos.getTask(taskId)!.status).toBe("needs_attention");
  });
});

/** The web's Phase 1 `timelineEntries`, frozen as a fixture (.tsx: the root typecheck has no JSX). */
const LEGACY_TIMELINE = "./fixtures/legacy-timeline-entries.tsx";
const { timelineEntries } = (await import(/* @vite-ignore */ LEGACY_TIMELINE)) as {
  timelineEntries: (input: {
    lead: LeadContext;
    agents: Array<{ id: string; name: string }>;
    runs: unknown[];
    messages: unknown[];
  }) => Array<{
    key: string;
    at: string | null;
    title: unknown;
    short?: string;
    full?: string;
    fullLabel?: string;
    tone: string;
  }>;
};

/** A Phase 1 title (a string, or JSX with permission tags) as its plain text. */
function text(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  const element = node as { type?: unknown; props?: { children?: unknown } };
  if (typeof element.type === "function")
    return text((element.type as (props: unknown) => unknown)(element.props));
  return text(element.props?.children);
}

describe("upgrade rehearsal: an upgraded task's What happened equals the Phase 1 page", () => {
  /** The migrated task's projected rows and the frozen Phase 1 builder's, for `prefixes`. */
  function compare(
    name: FixtureName,
    prefixes: RegExp,
    prepare?: (db: Database, taskId: string, workflows: WorkflowStore) => void,
    limit = 5,
  ) {
    const fixtures = built();
    const db = new Database(fixtures.path, logger);
    try {
      const taskId = fixtures.tasks[name];
      const workflows = new WorkflowStore(db);
      const core = new OrchestrationStore(db);
      const repos = new Repositories(db);
      const verification = new VerificationRepository(db);
      const conversations = new ConversationRepository(db);
      const agents = [{ id: "agent-a", name: "Agent A" }];
      const service = new TaskHistoryService({
        database: db,
        inbox: workflows.leadInbox,
        verification,
        workflow: (id) => workflows.get(id),
        agents: () => agents,
      });
      prepare?.(db, taskId, workflows);
      const workflow = workflows.get(taskId)!;
      const legacy = timelineEntries({
        lead: {
          run: core.get(taskId)!,
          decisions: core.decisions(taskId),
          assignments: workflow.workers,
          workflow: { ...workflow, planRevisions: workflows.planRevisions(taskId), inbox: [] },
          helpers: workflow.helpers,
          permissionChanges: core.permissionChanges(taskId),
          turnLevels: repos.turnLevels(taskId),
        } as unknown as LeadContext,
        agents,
        runs: verification.listVerification(taskId),
        messages: conversations.listMessages(taskId),
      })
        .filter((entry) => prefixes.test(entry.key) && entry.tone !== "live")
        .map((entry) => ({
          key: entry.key,
          at: entry.at,
          title: text(entry.title),
          short: entry.short,
          full: entry.full,
        }));
      const items: TimelineItem[] = [];
      const pages: string[][] = [];
      let before: string | undefined;
      for (;;) {
        const page = service.timeline(taskId, { limit, ...(before ? { before } : {}) });
        items.push(...page.items);
        pages.push(page.items.map(({ id }) => id));
        if (!page.olderCursor) break;
        before = page.olderCursor;
      }
      const projected = items
        .map((item) => renderTimelineItem(item, workflow.plan))
        .filter((item) => prefixes.test(item.id))
        .map((item) => ({
          key: item.id,
          at: item.at,
          // A Phase 1 title's permission tags are part of its text.
          title: item.title + (item.titleTags ?? []).join(""),
          short: item.short,
          full: item.full,
        }));
      const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
      const time = (at: string | null | undefined) => (at ? Date.parse(at) : Infinity);
      const serverOrder = items.filter(({ id }) => prefixes.test(id)).map(({ id }) => id);
      const shown = [...items]
        .sort(compareTimelinePosition)
        .filter(({ id }) => prefixes.test(id))
        .map(({ id }) => id);
      const legacyShown = [...legacy].sort((a, b) => time(a.at) - time(b.at)).map(({ key }) => key);
      return {
        projected: projected.sort(byKey),
        legacy: legacy.sort(byKey),
        shown,
        legacyShown,
        pages,
        serverOrder,
      };
    } finally {
      db.close();
    }
  }

  it("the opening message and every later message keep their rows (R1, R2)", () => {
    const { projected, legacy } = compare("rehearsal", /^message:/);
    expect(legacy.map(({ title }) => title)).toEqual([
      "You sent a message",
      "You sent a message",
      "You sent a message",
      "You started the task",
    ]);
    expect(legacy.filter(({ full }) => full)).toHaveLength(1);
    expect(projected).toEqual(legacy);
  });

  it("a worker cancelled after it filed a report keeps its report row (R3)", () => {
    const { projected, legacy } = compare("rehearsal", /^assignment(-start)?:/);
    expect(legacy.find(({ key }) => key === "assignment:assign-tests")).toMatchObject({
      title: expect.stringMatching(/^Step 2 · failed/),
      short: "Worker reported partial: two suites still fail.",
    });
    expect(projected).toEqual(legacy);
  });

  it("a migrated current attempt start precedes its report even when the attempt row started later (R4)", () => {
    const { raw, tasks } = upgraded();
    try {
      const workerFacts = facts(raw, tasks.rehearsal, ["worker_started", "worker_reported"]).filter(
        ({ source }) => source === "att_r_tests",
      );
      expect(workerFacts.map(({ kind, at }) => [kind, at])).toEqual([
        ["worker_started", "2026-01-01T00:24:00.000Z"],
        ["worker_reported", "2026-01-01T00:24:00.000Z"],
      ]);
    } finally {
      raw.close();
    }
  });

  it("equal-time starts precede cancelled reports with lower ids across pages and in the browser (R4)", () => {
    const start = "assignment-start:assign-tests";
    const report = "assignment:assign-tests";
    const { projected, pages, serverOrder, shown, legacyShown } = compare(
      "rehearsal",
      /^assignment(-start)?:/,
      (db, taskId) => {
        const setId = db.raw.prepare("UPDATE orchestration_journal SET id = ? WHERE id = ?");
        const ids = db.raw
          .prepare(
            "SELECT id FROM orchestration_journal WHERE task_id = ? AND source_id = 'att_r_tests' AND kind IN ('worker_started', 'worker_reported') ORDER BY id",
          )
          .all(taskId) as Array<{ id: number }>;
        const [low, high] = ids.map(({ id }) => id);
        // Exercise misordered stored facts even though the fixed migration writes them in order.
        setId.run(-1, low!);
        setId.run(low!, high!);
        setId.run(high!, -1);
      },
      2,
    );
    expect(projected.find(({ key }) => key === report)?.at).toBe(
      projected.find(({ key }) => key === start)?.at,
    );
    expect(pages.findIndex((page) => page.includes(report))).toBeLessThan(
      pages.findIndex((page) => page.includes(start)),
    );
    expect(serverOrder).toEqual([...legacyShown].reverse());
    expect(shown).toEqual(legacyShown);
  });

  it("the first message that is only whitespace (JS trim set) does not start the task (M1)", () => {
    const { projected } = compare("rehearsal", /^message:/, (db, taskId) => {
      db.raw
        .prepare(
          "INSERT INTO task_messages (id, task_id, role, kind, text, payload_json, status, created_at, seq) VALUES ('msg_blank', ?, 'user', 'message', ?, '{}', 'delivered', '2026-01-01T00:19:00.000Z', -1)",
        )
        .run(taskId, "\u00a0\v\f\u2028\ufeff");
    });
    expect(projected.find(({ key }) => key === "message:msg_rehearsal_opening")?.title).toBe(
      "You started the task",
    );
  });

  it("a report filed while the worker is still running shows no durable row yet (M2)", () => {
    const { projected, legacy } = compare(
      "rehearsal",
      /^assignment(-start)?:/,
      (_db, taskId, workflows) => {
        const state = workflows.get(taskId)!;
        const live = state.workers.find((entry) => entry.input.id === "tests-repair-2")!;
        live.dispatchState = "running";
        live.finishedAt = null;
        workflows.database.transaction(() => {
          workflows.save(taskId, state);
          workflows.recordReportFiled(taskId, live);
        });
      },
    );
    expect(projected.map(({ key }) => key)).not.toContain("assignment:tests-repair-2");
    expect(projected).toEqual(legacy);
  });

  it("the cancelled worker's report fact carries the report's own outcome", () => {
    const { raw, tasks } = upgraded();
    try {
      expect(
        facts(raw, tasks.rehearsal, ["worker_reported"]).map(({ fact }) => fact),
      ).toContainEqual({
        kind: "worker_reported",
        v: 1,
        workerId: "assign-tests",
        stepId: "r2",
        attemptId: "att_r_tests",
        verdict: "partial",
      });
      // Every inbox post has its fact, once.
      const posted = facts(raw, tasks.rehearsal, ["message_posted"]).map(({ source }) => source);
      expect(posted.sort()).toEqual(
        [
          "msg_rehearsal_opening",
          "msg_rehearsal_m1",
          "msg_rehearsal_m2",
          "msg_rehearsal_m3",
        ].sort(),
      );
    } finally {
      raw.close();
    }
  });

  it("migration preserves a filed report for a worker whose task was paused", () => {
    const fixture = built();
    const taskId = fixture.tasks.rehearsal;
    const raw = new DatabaseSync(fixture.path);
    try {
      // A Phase 1 pause leaves the assignment blocked and keeps its saved report.
      const result = raw
        .prepare(
          "UPDATE orchestration_workflows SET state_json = json_set(state_json, '$.workers[1].dispatchState', 'blocked') WHERE task_id = ? AND json_extract(state_json, '$.workers[1].attemptId') = 'att_r_tests'",
        )
        .run(taskId);
      expect(result.changes).toBe(1);
      applyMigrations(raw);
      expect(facts(raw, taskId, ["worker_reported"])).toContainEqual(
        expect.objectContaining({
          source: "att_r_tests",
          fact: expect.objectContaining({ verdict: "partial" }),
        }),
      );
    } finally {
      raw.close();
    }
  });
});
