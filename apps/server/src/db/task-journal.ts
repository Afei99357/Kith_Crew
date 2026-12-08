import {
  factSourceId,
  HarnessError,
  TASK_FACT_VERSION,
  type TaskFact,
  TaskFactSchema,
} from "@kith/contracts";
import type { Database } from "./database.js";

/**
 * Schema for typed task facts and their projections. Migration 42 (`typed_journal_and_inbox`)
 * applies this DDL verbatim; tests apply it directly until that migration ships.
 */
export const PHASE2_JOURNAL_DDL = `
  ALTER TABLE orchestration_journal ADD COLUMN source_id TEXT;
  ALTER TABLE orchestration_journal ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX orchestration_journal_fact ON orchestration_journal(task_id, kind, source_id) WHERE source_id IS NOT NULL;
  CREATE INDEX orchestration_journal_task_kind ON orchestration_journal(task_id, kind, id);
  CREATE TABLE task_inbox (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES task_messages(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','reading','answered','dropped')),
    claim_attempt_id TEXT,
    review_result_id TEXT,
    outcome_json TEXT,
    answer_json TEXT,
    answered_at TEXT,
    updated_journal_id INTEGER,
    created_at TEXT NOT NULL,
    PRIMARY KEY (task_id, message_id)
  );
  CREATE INDEX task_inbox_status ON task_inbox(task_id, status, seq);
  CREATE INDEX task_inbox_claim ON task_inbox(task_id, claim_attempt_id) WHERE claim_attempt_id IS NOT NULL;
  CREATE TABLE lead_turn_claims (
    task_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    turn_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','committed','released','handed_off')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (task_id, attempt_id)
  );
  ALTER TABLE orchestration_requests ADD COLUMN result_json TEXT;
  ALTER TABLE task_messages ADD COLUMN change_seq INTEGER;
  CREATE INDEX task_messages_change ON task_messages(task_id, change_seq);
`;

/**
 * Indexes for "What happened" labels (migration 44): each lookup a label needs is a range on
 * its own partial expression index, so it reads what the row shows, not the task's history.
 * The queries below repeat the indexed expressions exactly so SQLite uses them.
 * `orchestration_decisions_complete` is dropped by migration 47 with the column it reads; its
 * lookup moved to the facts (`DECISION_COMPLETE_INDEX_DDL` in decision-records.ts).
 */
export const HISTORY_LABEL_INDEX_DDL = `
  CREATE INDEX orchestration_journal_task_kind_time ON orchestration_journal(task_id, kind, created_at, id)
    WHERE schema_version > 0;
  CREATE INDEX orchestration_journal_helper_group ON orchestration_journal(task_id, json_extract(payload_json, '$.groupKey'), id)
    WHERE kind = 'helper_asked' AND schema_version > 0;
  CREATE INDEX orchestration_journal_lead_group ON orchestration_journal(task_id, id)
    WHERE kind = 'helper_asked' AND schema_version > 0 AND json_extract(payload_json, '$.opensGroup') = 1
      AND substr(json_extract(payload_json, '$.groupKey'), 1, 5) = 'lead:';
  CREATE INDEX orchestration_journal_worker_start ON orchestration_journal(task_id, json_extract(payload_json, '$.workerId'), id)
    WHERE kind = 'worker_started' AND schema_version > 0;
  CREATE INDEX orchestration_journal_step_first ON orchestration_journal(task_id, json_extract(payload_json, '$.stepId'), id)
    WHERE kind = 'worker_started' AND schema_version > 0 AND json_extract(payload_json, '$.firstAttempt') = 1;
  CREATE INDEX orchestration_journal_answer_reply ON orchestration_journal(task_id, json_extract(payload_json, '$.transcriptId'))
    WHERE kind = 'message_answered' AND schema_version > 0;
  CREATE INDEX orchestration_journal_decision_reply ON orchestration_journal(task_id, json_extract(payload_json, '$.transcriptId'))
    WHERE kind = 'decision_accepted' AND schema_version > 0;
  CREATE INDEX orchestration_decisions_complete ON orchestration_decisions(task_id, revision)
    WHERE json_extract(payload_json, '$.action') = 'propose_complete';
  CREATE INDEX orchestration_decisions_task_revision ON orchestration_decisions(task_id, revision);
  CREATE INDEX verification_runs_parent_started ON verification_runs(parent_task_id, started_at);
  CREATE INDEX interactions_permission_change ON interactions(task_id, json_extract(reply_json, '$.permissionChange'))
    WHERE json_extract(reply_json, '$.permissionChange') IS NOT NULL;
`;

/** A helper group's questions, oldest first (index `orchestration_journal_helper_group`). */
export const GROUP_MEMBERS_SQL =
  "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'helper_asked' AND schema_version > 0 AND json_extract(payload_json, '$.groupKey') = ? ORDER BY id";
/** Whether a lead question group opened before this one (index `orchestration_journal_lead_group`). */
export const EARLIER_LEAD_GROUP_SQL =
  // INDEXED BY: without statistics SQLite rates (task_id, kind, id) as good, but that range
  // holds every question of the task; this one holds only lead groups' first questions.
  "SELECT 1 FROM orchestration_journal INDEXED BY orchestration_journal_lead_group WHERE task_id = ? AND kind = 'helper_asked' AND schema_version > 0 AND json_extract(payload_json, '$.opensGroup') = 1 AND substr(json_extract(payload_json, '$.groupKey'), 1, 5) = 'lead:' AND id < ? ORDER BY id DESC LIMIT 1";
/** A worker's first start (index `orchestration_journal_worker_start`). */
export const FIRST_START_SQL =
  "SELECT id FROM orchestration_journal WHERE task_id = ? AND kind = 'worker_started' AND schema_version > 0 AND json_extract(payload_json, '$.workerId') = ? ORDER BY id LIMIT 1";
/** Workers whose first attempt at a step started before `id` (index `orchestration_journal_step_first`). */
export const EARLIER_AT_STEP_SQL =
  "SELECT COUNT(*) AS n FROM orchestration_journal WHERE task_id = ? AND kind = 'worker_started' AND schema_version > 0 AND json_extract(payload_json, '$.firstAttempt') = 1 AND json_extract(payload_json, '$.stepId') = ? AND id < ?";

/** JSON with object keys sorted, so equal facts compare equal regardless of key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : inner,
  );
}

export interface FactQuery {
  kinds?: TaskFact["kind"][];
  afterId?: number;
  beforeId?: number;
  limit: number;
  order: "asc" | "desc";
}

/** Typed, idempotent writer for task facts in `orchestration_journal`. Facts are never truncated. */
export class TaskJournal {
  constructor(private readonly database: Database) {}

  /**
   * Writes inside the caller's transaction. Replays of the same fact compare payloads;
   * generation and revision describe the original write and may differ on replay.
   */
  append(
    taskId: string,
    generation: number,
    revision: number,
    fact: TaskFact,
    at: string = new Date().toISOString(),
  ): { id: number; created: boolean } {
    if (!this.database.inTransaction)
      throw new Error("TaskJournal.append must run inside a transaction.");
    const parsed = TaskFactSchema.parse(fact);
    const sourceId = factSourceId(parsed);
    const payload = JSON.stringify(parsed);
    const db = this.database.raw;
    const inserted = db
      .prepare(
        `INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at, source_id, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (task_id, kind, source_id) WHERE source_id IS NOT NULL DO NOTHING
         RETURNING id`,
      )
      .get(taskId, generation, revision, parsed.kind, payload, at, sourceId, TASK_FACT_VERSION) as
      | { id: number }
      | undefined;
    if (inserted) return { id: Number(inserted.id), created: true };
    const existing = db
      .prepare(
        "SELECT id, payload_json FROM orchestration_journal WHERE task_id = ? AND kind = ? AND source_id = ?",
      )
      .get(taskId, parsed.kind, sourceId) as { id: number; payload_json: string };
    if (canonical(JSON.parse(existing.payload_json)) !== canonical(parsed))
      throw new HarnessError("VALIDATION_ERROR", "Command ID was reused with different content.");
    return { id: Number(existing.id), created: false };
  }

  /**
   * For facts derived from a state change (not a command): the first record of an identity
   * stands and a later one with the same identity is ignored. Inside the caller's transaction.
   */
  appendOnce(
    taskId: string,
    generation: number,
    revision: number,
    fact: TaskFact,
    at: string = new Date().toISOString(),
  ): boolean {
    if (!this.database.inTransaction)
      throw new Error("TaskJournal.appendOnce must run inside a transaction.");
    const parsed = TaskFactSchema.parse(fact);
    const result = this.database.raw
      .prepare(
        `INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at, source_id, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (task_id, kind, source_id) WHERE source_id IS NOT NULL DO NOTHING`,
      )
      .run(
        taskId,
        generation,
        revision,
        parsed.kind,
        JSON.stringify(parsed),
        at,
        factSourceId(parsed),
        TASK_FACT_VERSION,
      );
    return Number(result.changes) > 0;
  }

  facts(taskId: string, opts: FactQuery): Array<{ id: number; at: string; fact: TaskFact }> {
    const conditions = ["task_id = ?", "schema_version > 0"];
    const params: Array<string | number> = [taskId];
    if (opts.kinds) {
      if (opts.kinds.length === 0) return [];
      conditions.push(`kind IN (${opts.kinds.map(() => "?").join(", ")})`);
      params.push(...opts.kinds);
    }
    if (opts.afterId !== undefined) {
      conditions.push("id > ?");
      params.push(opts.afterId);
    }
    if (opts.beforeId !== undefined) {
      conditions.push("id < ?");
      params.push(opts.beforeId);
    }
    params.push(Math.max(1, Math.floor(opts.limit)));
    const rows = this.database.raw
      .prepare(
        `SELECT id, created_at, payload_json FROM orchestration_journal WHERE ${conditions.join(" AND ")} ORDER BY id ${opts.order === "desc" ? "DESC" : "ASC"} LIMIT ?`,
      )
      .all(...params) as Array<{ id: number; created_at: string; payload_json: string }>;
    return rows.map((row) => ({
      id: Number(row.id),
      at: row.created_at,
      fact: TaskFactSchema.parse(JSON.parse(row.payload_json)),
    }));
  }

  /** Highest journal id for the task (typed or diagnostic); 0 when it has none. */
  watermark(taskId: string): number {
    const row = this.database.raw
      .prepare("SELECT MAX(id) AS id FROM orchestration_journal WHERE task_id = ?")
      .get(taskId) as { id: number | null };
    return Number(row.id ?? 0);
  }
}
