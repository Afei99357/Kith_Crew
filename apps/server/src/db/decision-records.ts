import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { LeadDecisionSchema } from "@kith/contracts";

/**
 * Decision content has one owner: the `decision_accepted` fact carries the whole decision
 * (`decision`). `orchestration_decisions` keeps the command's identity, approval, the foreign-key
 * target for assignments, and `payload_hash`, a fingerprint used only to tell a retry of the same
 * command from a reused id with different content.
 */

/**
 * The content a retry is compared on: the decision normalized through its schema (defaults, key
 * order) without transport context (`expectedRevision`, and `answersMessageIds`, which Kith sets
 * while applying). A stored payload the schema no longer reads is fingerprinted as stored, so no
 * retry ever matches it (as before, when its parse failed the retry).
 */
function normalizedDecision(value: unknown): string {
  const parsed = LeadDecisionSchema.safeParse({
    ...(value as Record<string, unknown>),
    expectedRevision: 0,
    answersMessageIds: undefined,
  });
  return parsed.success ? JSON.stringify(parsed.data) : `unreadable:${JSON.stringify(value)}`;
}

/** `orchestration_decisions.payload_hash`: one function for the runtime and migration 47. */
export function decisionPayloadHash(value: unknown): string {
  return createHash("sha256").update(normalizedDecision(value)).digest("hex");
}

const BODY_SQL =
  "SELECT source_id AS id, json_extract(payload_json, '$.decision') AS body FROM orchestration_journal WHERE task_id = ? AND kind = 'decision_accepted' AND schema_version > 0 AND source_id IN (SELECT value FROM json_each(?))";

/** The recorded bodies of a task's decisions, by decision id (one indexed read). */
export function decisionBodies(
  db: DatabaseSync,
  taskId: string,
  decisionIds: string[],
): Map<string, Record<string, unknown>> {
  if (!decisionIds.length) return new Map();
  const rows = db.prepare(BODY_SQL).all(taskId, JSON.stringify(decisionIds)) as Array<{
    id: string;
    body: string | null;
  }>;
  const bodies = new Map<string, Record<string, unknown>>();
  for (const row of rows)
    if (row.body !== null) bodies.set(row.id, JSON.parse(row.body) as Record<string, unknown>);
  for (const id of decisionIds)
    if (!bodies.has(id)) throw new Error(`Decision ${id} of task ${taskId} has no recorded body.`);
  return bodies;
}

/** One decision's recorded body. */
export function decisionBody(
  db: DatabaseSync,
  taskId: string,
  decisionId: string,
): Record<string, unknown> {
  return decisionBodies(db, taskId, [decisionId]).get(decisionId)!;
}

/**
 * The newest `propose_complete` decision of a task, optionally below a command revision (index
 * `orchestration_journal_decision_complete`, migration 47).
 */
export function latestCompleteDecision(
  db: DatabaseSync,
  taskId: string,
  belowRevision?: number,
): string | undefined {
  const below =
    belowRevision === undefined ? "" : " AND json_extract(payload_json, '$.revision') < ?";
  const row = db
    .prepare(
      `SELECT source_id FROM orchestration_journal WHERE task_id = ? AND kind = 'decision_accepted' AND schema_version > 0 AND json_extract(payload_json, '$.action') = 'propose_complete'${below} ORDER BY json_extract(payload_json, '$.revision') DESC, id DESC LIMIT 1`,
    )
    .get(...(belowRevision === undefined ? [taskId] : [taskId, belowRevision])) as
    | { source_id: string }
    | undefined;
  return row?.source_id;
}

/** Index for `latestCompleteDecision` (migration 47). */
export const DECISION_COMPLETE_INDEX_DDL = `
  CREATE INDEX orchestration_journal_decision_complete ON orchestration_journal(task_id, json_extract(payload_json, '$.revision'))
    WHERE kind = 'decision_accepted' AND schema_version > 0 AND json_extract(payload_json, '$.action') = 'propose_complete';
`;
