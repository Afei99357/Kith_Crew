import type { DatabaseSync } from "node:sqlite";
import type { LeadStep, PlanRevisedFact } from "@kith/contracts";

/** One revision of the plan as the task page and the lead read it (from its facts). */
export interface PlanRevisionEntry {
  decisionId: string;
  steps: LeadStep[];
  createdAt: string;
  /** Why the lead revised the plan, and the unstarted steps it dropped. */
  reason?: string;
  messageIds?: string[];
  dropped?: Array<{ id: string; title: string }>;
}

/**
 * The plan's revision history, oldest first, read from its `plan_revised` facts (their one
 * owner): each with the reason of the decision that made it, its time, the requests it
 * scheduled, and the steps it dropped with the titles its fact recorded. Bounded by the revision
 * cap.
 */
export function planRevisionHistory(db: DatabaseSync, taskId: string): PlanRevisionEntry[] {
  const rows = db
    .prepare(
      `SELECT j.created_at, j.payload_json, json_extract(a.payload_json, '$.reason') AS reason
       FROM orchestration_journal j
       LEFT JOIN orchestration_journal a ON a.task_id = j.task_id AND a.kind = 'decision_accepted'
         AND a.schema_version > 0 AND a.source_id = json_extract(j.payload_json, '$.decisionId')
       WHERE j.task_id = ? AND j.kind = 'plan_revised' AND j.schema_version > 0
       ORDER BY json_extract(j.payload_json, '$.revision'), j.id`,
    )
    .all(taskId) as Array<{ created_at: string; payload_json: string; reason: string | null }>;
  return rows.map((row) => {
    const fact = JSON.parse(row.payload_json) as PlanRevisedFact;
    const titles = new Map((fact.dropped ?? []).map(({ id, title }) => [id, title]));
    return {
      decisionId: fact.decisionId,
      steps: fact.steps,
      createdAt: row.created_at,
      ...(row.reason !== null ? { reason: row.reason } : {}),
      dropped: fact.droppedStepIds.map((id) => ({ id, title: titles.get(id) ?? id })),
      ...(fact.messageIds.length ? { messageIds: fact.messageIds } : {}),
    };
  });
}
