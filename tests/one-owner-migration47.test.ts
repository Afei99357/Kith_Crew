import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { HarnessError, LeadDecisionSchema, type LeadStep } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import { decisionBody, decisionPayloadHash } from "../apps/server/src/db/decision-records.js";
import {
  applyMigrations,
  currentSchemaVersion,
  MIGRATIONS,
  migrationHooks,
} from "../apps/server/src/db/migrations.js";
import { planRevisionHistory } from "../apps/server/src/db/plan-revisions.js";
import { createLogger } from "../apps/server/src/logger.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import { WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";
import { buildSchema41, dump } from "./fixtures/phase2/schema41.js";

const logger = createLogger({ toStdout: false, level: "error" });
const originalMigrations = [...MIGRATIONS];
const made: string[] = [];
const opened: Array<{ close(): void }> = [];
afterEach(() => {
  delete migrationHooks.onOwned;
  MIGRATIONS.splice(0, MIGRATIONS.length, ...originalMigrations);
  for (const db of opened.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const step = (id: string, title: string): LeadStep => ({
  id,
  title,
  dependsOn: [],
  status: "pending",
  outcome: null,
});

/** The payloads the "draft" task's two runtime-written decisions stored before migration 47. */
const payload = (id: string, action: string, plan: LeadStep[], generation: number) => ({
  protocolVersion: 1,
  id,
  generation,
  expectedRevision: 3,
  reason: `Reason ${id}.`,
  action,
  assignments: [],
  plan,
  answersMessageIds: ["m-x"],
});

/**
 * A real database at schema 46 (the schema-41 fixture upgraded), plus one task whose decisions
 * and plan revisions were written as the runtime wrote them before 47: command rows with their
 * payload, body-less `decision_accepted` facts, `plan_revised` facts, the history in the saved
 * state (with times a few milliseconds before their facts'), and an assignment row.
 */
function at46() {
  const fixtures = buildSchema41();
  made.push(fixtures.dir);
  const raw = new DatabaseSync(fixtures.path);
  opened.push(raw);
  raw.exec("PRAGMA foreign_keys = ON");
  const later = MIGRATIONS.splice(MIGRATIONS.findIndex(({ version }) => version > 46));
  try {
    applyMigrations(raw);
  } finally {
    MIGRATIONS.push(...later);
  }
  expect(currentSchemaVersion(raw)).toBe(46);
  const taskId = fixtures.tasks.draft;
  const run = raw
    .prepare("SELECT generation, revision FROM orchestration_runs WHERE task_id = ?")
    .get(taskId) as { generation: number; revision: number };
  const plan1 = [step("s1", "S1"), step("s2", "S2")];
  const plan2 = [step("s1", "S1"), step("s3", "S3")];
  const decisions = [
    { id: "r1", action: "propose_work", plan: plan1, approval: "approved", revision: 4 },
    { id: "r2", action: "update_plan", plan: plan2, approval: "pending", revision: 5 },
  ];
  const fact = raw.prepare(
    "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at, source_id, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
  );
  for (const [index, d] of decisions.entries()) {
    raw
      .prepare(
        "INSERT INTO orchestration_decisions (task_id, decision_id, generation, revision, payload_json, approval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        taskId,
        d.id,
        run.generation,
        d.revision,
        JSON.stringify(payload(d.id, d.action, d.plan, run.generation)),
        d.approval,
        `2026-03-0${index + 1}T00:00:00.000Z`,
      );
    fact.run(
      taskId,
      run.generation,
      d.revision,
      "decision_accepted",
      JSON.stringify({
        kind: "decision_accepted",
        v: 1,
        decisionId: d.id,
        action: d.action,
        reason: `Reason ${d.id}.`,
        approval: d.approval,
        revision: d.revision,
      }),
      `2026-03-0${index + 1}T00:00:00.005Z`,
      d.id,
    );
    fact.run(
      taskId,
      run.generation,
      d.revision,
      "plan_revised",
      JSON.stringify({
        kind: "plan_revised",
        v: 1,
        decisionId: d.id,
        revision: index + 1,
        steps: d.plan,
        droppedStepIds: index ? ["s2"] : [],
        messageIds: index ? ["m-x"] : [],
      }),
      `2026-03-0${index + 1}T00:00:00.006Z`,
      `${d.id}:${index + 1}`,
    );
  }
  raw
    .prepare(
      "INSERT INTO orchestration_assignments (task_id, id, decision_id, input_json, dispatch_state, created_at) VALUES (?, 'w1', 'r1', '{}', 'queued', '2026-03-01T00:00:00.000Z')",
    )
    .run(taskId);
  const saved = [
    {
      decisionId: "r1",
      steps: plan1,
      createdAt: "2026-03-01T00:00:00.001Z",
      reason: "Reason r1.",
      dropped: [],
    },
    {
      decisionId: "r2",
      steps: plan2,
      createdAt: "2026-03-02T00:00:00.001Z",
      reason: "Reason r2.",
      dropped: [{ id: "s2", title: "S2" }],
      messageIds: ["m-x"],
    },
  ];
  const state = JSON.parse(
    (
      raw
        .prepare("SELECT state_json FROM orchestration_workflows WHERE task_id = ?")
        .get(taskId) as {
        state_json: string;
      }
    ).state_json,
  );
  // As saved before 47: the history right after the plan, no current-revision marker.
  const { latestRevision: _latest, plan: _plan, ...rest } = state;
  raw
    .prepare("UPDATE orchestration_workflows SET state_json = ? WHERE task_id = ?")
    .run(JSON.stringify({ plan: plan2, planRevisions: saved, ...rest }), taskId);
  return { ...fixtures, raw, taskId, saved, run };
}

const sql = (raw: DatabaseSync, text: string, ...params: Array<string | number>) =>
  raw.prepare(text).run(...params);

describe("migration 47: plan revisions and decision content have one owner", () => {
  it("parity passes: bodies move to the facts, hashes match the runtime, history reads the same", () => {
    const { raw, taskId, saved, path } = at46();
    const before = dump(raw);
    const payloads = before.orchestration_decisions as Array<{
      task_id: string;
      decision_id: string;
      payload_json: string;
    }>;
    const states = new Map(
      (before.orchestration_workflows as Array<{ task_id: string; state_json: string }>).map(
        (row) => [row.task_id, JSON.parse(row.state_json) as Record<string, unknown>],
      ),
    );
    let result: unknown;
    migrationHooks.onOwned = (value) => {
      result = value;
    };
    expect(applyMigrations(raw).applied).toEqual(expect.arrayContaining([47, 48]));
    expect(result).toMatchObject({ hashed: payloads.length, bodies: payloads.length });

    // Decisions: identity, approval and FK target stay; the content is the fact's body.
    const columns = (
      raw.prepare("PRAGMA table_info(orchestration_decisions)").all() as Array<{
        name: string;
      }>
    ).map(({ name }) => name);
    expect(columns).not.toContain("payload_json");
    expect(columns).toContain("payload_hash");
    for (const row of payloads) {
      const original = JSON.parse(row.payload_json);
      expect(decisionBody(raw, row.task_id, row.decision_id)).toEqual(original);
      const stored = raw
        .prepare(
          "SELECT payload_hash FROM orchestration_decisions WHERE task_id = ? AND decision_id = ?",
        )
        .get(row.task_id, row.decision_id) as { payload_hash: string };
      expect(stored.payload_hash).toBe(decisionPayloadHash(original));
    }
    // Assignments still reference their decisions.
    expect(raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      raw
        .prepare("SELECT decision_id FROM orchestration_assignments WHERE task_id = ?")
        .all(taskId),
    ).toEqual([{ decision_id: "r1" }]);

    // Plan revisions: the facts read exactly as the state kept them (times included).
    expect(planRevisionHistory(raw, taskId)).toEqual(saved);
    const after = new Map(
      (
        raw.prepare("SELECT task_id, state_json FROM orchestration_workflows").all() as Array<{
          task_id: string;
          state_json: string;
        }>
      ).map((row) => [row.task_id, JSON.parse(row.state_json) as Record<string, unknown>]),
    );
    for (const [id, old] of states) {
      const {
        planRevisions,
        latestRevision: _latest,
        ...kept
      } = old as {
        planRevisions?: Array<{ decisionId: string }>;
        latestRevision?: unknown;
      };
      const now = after.get(id)!;
      expect(now).not.toHaveProperty("planRevisions");
      const { latestRevision, ...rest } = now;
      expect(rest).toEqual(kept);
      const last = planRevisions?.at(-1);
      expect(latestRevision).toEqual(
        last ? { revision: planRevisions!.length, decisionId: last.decisionId } : null,
      );
    }
    raw.close();

    // The runtime over the upgraded database: readers, retries and approval.
    const db = new Database(path, logger);
    opened.push(db);
    const core = new OrchestrationStore(db);
    const workflows = new WorkflowStore(db);
    expect(core.decisions(taskId).map(({ decision }) => decision.id)).toEqual(["r1", "r2"]);
    expect(core.pendingDecision(taskId, 1)?.decision).toMatchObject({
      id: "r2",
      plan: [{ id: "s1" }, { id: "s3" }],
    });
    expect(workflows.planRevisions(taskId)).toEqual(saved);
    // Same id, same content (restart, other transport context) -> no-op: the hashes agree.
    const r2 = LeadDecisionSchema.parse(
      JSON.parse(payloads.find((p) => p.decision_id === "r2")!.payload_json),
    );
    const journal = () => db.raw.prepare("SELECT COUNT(*) AS n FROM orchestration_journal").get();
    const count = journal();
    expect(
      workflows.decision(taskId, { ...r2, expectedRevision: 99, answersMessageIds: [] }, () => {
        throw new Error("a retry must not apply");
      }),
    ).toBe(false);
    expect(journal()).toEqual(count);
    // Same id, different content -> the existing error.
    expect(() =>
      workflows.decision(taskId, { ...r2, reason: "Something else." }, () => {}),
    ).toThrow(
      new HarnessError("VALIDATION_ERROR", "Command ID was reused with different content."),
    );
  });

  const rollback = (
    name: string,
    tamper: (ctx: ReturnType<typeof at46>) => void,
    message: RegExp,
  ) =>
    it(`${name}: parity fails, the migration rolls back and the data stays identical`, () => {
      const ctx = at46();
      tamper(ctx);
      const before = dump(ctx.raw);
      expect(() => applyMigrations(ctx.raw)).toThrow(message);
      expect(currentSchemaVersion(ctx.raw)).toBe(46);
      expect(dump(ctx.raw)).toEqual(before);
    });

  // Item 2: the saved history and its facts must agree.
  rollback(
    "a revision's steps differ from its fact",
    ({ raw, taskId }) =>
      sql(
        raw,
        "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.steps[1].title', 'Changed') WHERE task_id = ? AND kind = 'plan_revised' AND source_id = 'r2:2'",
        taskId,
      ),
    /Migration 47 parity check failed[\s\S]*revision 2: steps differ/,
  );
  rollback(
    "a saved revision without its fact",
    ({ raw, taskId }) =>
      sql(
        raw,
        "DELETE FROM orchestration_journal WHERE task_id = ? AND kind = 'plan_revised' AND source_id = 'r2:2'",
        taskId,
      ),
    /2 saved plan revisions, 1 plan_revised facts/,
  );
  rollback(
    "the requests a revision scheduled differ",
    ({ raw, taskId }) =>
      sql(
        raw,
        "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.messageIds', json('[]')) WHERE task_id = ? AND kind = 'plan_revised' AND source_id = 'r2:2'",
        taskId,
      ),
    /revision 2: messageIds differ/,
  );
  rollback(
    "a fact that already records other titles for its dropped steps",
    ({ raw, taskId }) =>
      sql(
        raw,
        "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.dropped', json('[{\"id\":\"s2\",\"title\":\"Other\"}]')) WHERE task_id = ? AND kind = 'plan_revised' AND source_id = 'r2:2'",
        taskId,
      ),
    /revision 2: dropped step titles differ/,
  );

  it("a dropped step no earlier revision showed (a conflict step) upgrades and keeps its saved title", () => {
    const { raw, taskId, saved } = at46();
    // Kith inserted it into the plan outside a revision; the next revision dropped it.
    const conflict = { id: "update-from-main-1", title: "Bring in the latest main" };
    sql(
      raw,
      "UPDATE orchestration_workflows SET state_json = json_set(state_json, '$.planRevisions[1].dropped', json(?)) WHERE task_id = ?",
      JSON.stringify([{ id: "s2", title: "S2" }, conflict, { title: "No id" }]),
      taskId,
    );
    sql(
      raw,
      "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.droppedStepIds', json(?)) WHERE task_id = ? AND kind = 'plan_revised' AND source_id = 'r2:2'",
      JSON.stringify(["s2", conflict.id]),
      taskId,
    );
    expect(applyMigrations(raw).applied).toEqual(expect.arrayContaining([47, 48]));
    const history = planRevisionHistory(raw, taskId);
    expect(history[1]!.dropped).toEqual([{ id: "s2", title: "S2" }, conflict]);
    expect(history[0]).toEqual(saved[0]);
  });
  rollback(
    "a revision's reason differs from its decision's",
    ({ raw, taskId }) =>
      sql(
        raw,
        "UPDATE orchestration_workflows SET state_json = json_set(state_json, '$.planRevisions[0].reason', 'Other') WHERE task_id = ?",
        taskId,
      ),
    /revision 1: reason differ/,
  );
  // Item 3: the command rows and their facts must agree.
  rollback(
    "a decision without its decision_accepted fact",
    ({ raw, taskId }) =>
      sql(
        raw,
        "DELETE FROM orchestration_journal WHERE task_id = ? AND kind = 'decision_accepted' AND source_id = 'r1'",
        taskId,
      ),
    /decision r1 \(task [^)]+\): no decision_accepted fact/,
  );
  rollback(
    "a fact body that differs from the payload",
    ({ raw, taskId }) =>
      sql(
        raw,
        "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.decision', json('{\"id\":\"r1\"}')) WHERE task_id = ? AND kind = 'decision_accepted' AND source_id = 'r1'",
        taskId,
      ),
    /decision r1 \(task [^)]+\): fact body differs from the payload/,
  );
  rollback(
    "a fact whose action differs from the payload",
    ({ raw, taskId }) =>
      sql(
        raw,
        "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.action', 'reply') WHERE task_id = ? AND kind = 'decision_accepted' AND source_id = 'r2'",
        taskId,
      ),
    /decision r2 \(task [^)]+\): action differs from its fact/,
  );
  rollback(
    "a payload whose generation is not the row's",
    ({ raw, taskId }) =>
      sql(
        raw,
        "UPDATE orchestration_decisions SET payload_json = json_set(payload_json, '$.generation', 7) WHERE task_id = ? AND decision_id = 'r2'",
        taskId,
      ),
    /decision r2 \(task [^)]+\): payload generation differs from the row/,
  );

  it("a fact that already carries the same body passes", () => {
    const { raw, taskId } = at46();
    const row = raw
      .prepare(
        "SELECT payload_json FROM orchestration_decisions WHERE task_id = ? AND decision_id = 'r1'",
      )
      .get(taskId) as { payload_json: string };
    // Same content, other key order.
    const reordered = Object.fromEntries(Object.entries(JSON.parse(row.payload_json)).reverse());
    sql(
      raw,
      "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.decision', json(?)) WHERE task_id = ? AND kind = 'decision_accepted' AND source_id = 'r1'",
      JSON.stringify(reordered),
      taskId,
    );
    expect(applyMigrations(raw).applied).toEqual(expect.arrayContaining([47, 48]));
    expect(decisionBody(raw, taskId, "r1")).toEqual(reordered);
  });

  it("a second startup is a no-op", () => {
    const { raw } = at46();
    applyMigrations(raw);
    const before = dump(raw);
    expect(applyMigrations(raw).applied).toEqual([]);
    expect(dump(raw)).toEqual(before);
  });
});
