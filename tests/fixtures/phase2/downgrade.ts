import { DatabaseSync } from "node:sqlite";
import { planRevisionHistory } from "../../../apps/server/src/db/plan-revisions.js";

/**
 * Turns a database a current Kith wrote back into the schema-41 shape Phase 1 left: the inbox
 * moves back into `state.inbox`, typed facts and the Phase 2 tables/columns go, and the schema
 * version returns to 41. Lets an upgrade test start from a task a real app ran (a real
 * workspace, real results) instead of hand-written rows. Refuses open lead-turn claims, which
 * Phase 1 kept in `sessionRestarts` (not needed by the scenarios that use it).
 */
export function downgradeTo41(path: string): void {
  const raw = new DatabaseSync(path);
  try {
    raw.exec("BEGIN IMMEDIATE");
    const open = raw
      .prepare("SELECT COUNT(*) AS n FROM lead_turn_claims WHERE state = 'open'")
      .get() as {
      n: number;
    };
    if (open.n) throw new Error("downgradeTo41 does not carry open lead-turn claims.");
    const workflows = raw
      .prepare("SELECT task_id, state_json FROM orchestration_workflows")
      .all() as Array<{ task_id: string; state_json: string }>;
    const rows = raw.prepare(
      `SELECT i.message_id, m.text, i.status, i.review_result_id, i.outcome_json, i.answer_json, i.answered_at, i.created_at
       FROM task_inbox i JOIN task_messages m ON m.id = i.message_id WHERE i.task_id = ? ORDER BY i.seq`,
    );
    for (const workflow of workflows) {
      const parsed = JSON.parse(workflow.state_json) as Record<string, unknown>;
      // Before migration 47 the state kept the revision history (right after the plan).
      const { latestRevision: _latest, ...saved } = parsed;
      const history = planRevisionHistory(raw, workflow.task_id);
      const state = Object.fromEntries(
        Object.entries(saved).flatMap(([key, value]) =>
          key === "plan"
            ? [
                [key, value],
                ["planRevisions", history],
              ]
            : [[key, value]],
        ),
      ) as Record<string, unknown>;
      state.inbox = (
        rows.all(workflow.task_id) as Array<{
          message_id: string;
          text: string;
          status: string;
          review_result_id: string | null;
          outcome_json: string | null;
          answer_json: string | null;
          answered_at: string | null;
          created_at: string;
        }>
      ).map((row) => ({
        id: row.message_id,
        text: row.text,
        at: row.created_at,
        status: row.status,
        ...(row.answered_at ? { answeredAt: row.answered_at } : {}),
        ...(row.review_result_id ? { reviewResultId: row.review_result_id } : {}),
        ...(row.outcome_json ? { outcome: JSON.parse(row.outcome_json) } : {}),
        ...(row.answer_json ? { answer: JSON.parse(row.answer_json) } : {}),
      }));
      raw
        .prepare("UPDATE orchestration_workflows SET state_json = ? WHERE task_id = ?")
        .run(JSON.stringify(state), workflow.task_id);
    }
    // Before migration 47 each command row kept its decision's content.
    raw.exec(`
      ALTER TABLE orchestration_decisions ADD COLUMN payload_json TEXT NOT NULL DEFAULT '';
      UPDATE orchestration_decisions SET payload_json = (
        SELECT json_extract(j.payload_json, '$.decision') FROM orchestration_journal j
        WHERE j.task_id = orchestration_decisions.task_id AND j.kind = 'decision_accepted'
          AND j.schema_version > 0 AND j.source_id = orchestration_decisions.decision_id);
      DROP INDEX orchestration_journal_decision_complete;
      ALTER TABLE orchestration_decisions DROP COLUMN payload_hash;
    `);
    raw.exec(`
      DELETE FROM orchestration_journal WHERE schema_version > 0;
      DROP INDEX orchestration_journal_fact;
      DROP INDEX orchestration_journal_task_kind;
      DROP INDEX orchestration_journal_task_kind_time;
      DROP INDEX orchestration_journal_helper_group;
      DROP INDEX orchestration_journal_lead_group;
      DROP INDEX orchestration_journal_worker_start;
      DROP INDEX orchestration_journal_step_first;
      DROP INDEX orchestration_journal_answer_reply;
      DROP INDEX orchestration_journal_decision_reply;
      DROP INDEX orchestration_decisions_task_revision;
      DROP INDEX verification_runs_parent_started;
      DROP INDEX interactions_permission_change;
      ALTER TABLE orchestration_journal DROP COLUMN source_id;
      ALTER TABLE orchestration_journal DROP COLUMN schema_version;
      DROP TABLE provider_allowances;
      DROP TABLE provider_usage_records;
      DROP TABLE provider_usage_checkpoints;
      DROP TABLE task_attachments;
      DROP TABLE task_inbox;
      DROP TABLE lead_turn_claims;
      DROP TABLE page_libraries;
      DROP TABLE page_attachments;
      DROP TABLE page_secret_overrides;
      DROP TABLE page_messages;
      DROP TABLE page_versions;
      DROP TABLE page_folders;
      DROP TABLE page_access;
      DROP TABLE pages;
      DROP TABLE task_page_links;
      ALTER TABLE orchestration_requests DROP COLUMN result_json;
      DROP INDEX task_messages_change;
      ALTER TABLE task_messages DROP COLUMN change_seq;
      ALTER TABLE projects DROP COLUMN agent_fallback_json;
      ALTER TABLE projects DROP COLUMN hide_secret_files;
      ALTER TABLE projects DROP COLUMN agent_access_json;
      DELETE FROM schema_migrations WHERE version > 41;
    `);
    raw.exec("COMMIT");
  } catch (error) {
    raw.exec("ROLLBACK");
    throw error;
  } finally {
    raw.close();
  }
}
