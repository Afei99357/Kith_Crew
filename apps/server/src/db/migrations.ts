import type { DatabaseSync } from "node:sqlite";
import {
  factSourceId,
  LeadStepSchema,
  TASK_FACT_VERSION,
  type TaskFact,
  TaskFactSchema,
  timelineLifecycleRank,
} from "@kith/contracts";
import { z } from "zod";
import { DECISION_COMPLETE_INDEX_DDL, decisionPayloadHash } from "./decision-records.js";
import {
  attemptReported,
  completionReview,
  type DatedFact,
  helperAnswered,
  helperAsked,
  helperGroupKey,
  type LooseState,
  workerReported,
  workerStarted,
} from "./history-facts.js";
import { HISTORY_LABEL_INDEX_DDL, PHASE2_JOURNAL_DDL } from "./task-journal.js";

export interface Migration {
  version: number;
  name: string;
  /** SQL, or a function for data migrations; either runs inside the migration's BEGIN IMMEDIATE. */
  up: string | ((db: DatabaseSync) => void);
  /**
   * Runs with foreign keys off (SQLite's way to rebuild a table others refer to: dropping the old
   * one would otherwise delete their rows); every reference is checked before it commits.
   */
  foreignKeysOff?: true;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial",
    up: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        canonical_path TEXT NOT NULL UNIQUE,
        git_common_dir TEXT,
        is_git_repo INTEGER NOT NULL DEFAULT 0,
        base_ref TEXT,
        default_selection_json TEXT NOT NULL,
        harness_instructions TEXT,
        concurrency_override INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE runtime_profiles (
        id TEXT PRIMARY KEY,
        runtime TEXT NOT NULL,
        label TEXT NOT NULL,
        native_config_root TEXT,
        config_profile TEXT,
        display_identity TEXT,
        validation_status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE runtime_installations (
        runtime TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        discovered_at TEXT NOT NULL
      );

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        acceptance_criteria TEXT,
        base_ref TEXT,
        selection_json TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 2,
        status TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        active_attempt_id TEXT,
        worktree_id TEXT,
        last_result_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_tasks_project_status ON tasks(project_id, status);
      CREATE INDEX idx_tasks_status ON tasks(status);

      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        path TEXT NOT NULL UNIQUE,
        branch TEXT NOT NULL UNIQUE,
        base_sha TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        verified_at TEXT
      );

      CREATE TABLE attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        runtime TEXT NOT NULL,
        profile_id TEXT,
        model TEXT,
        native_session_id TEXT,
        native_thread_id TEXT,
        state TEXT NOT NULL,
        pid INTEGER,
        process_started_at_ms INTEGER,
        process_group_id INTEGER,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        exit_code INTEGER,
        exit_signal TEXT,
        error TEXT
      );
      CREATE INDEX idx_attempts_task ON attempts(task_id);
      CREATE INDEX idx_attempts_state ON attempts(state);

      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
        native_turn_id TEXT,
        role TEXT NOT NULL,
        outcome TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_turns_attempt ON turns(attempt_id);

      CREATE TABLE interactions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
        native_session_id TEXT,
        native_request_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        operation TEXT NOT NULL,
        resource TEXT,
        display_summary TEXT NOT NULL,
        details_json TEXT NOT NULL,
        allowed_responses_json TEXT NOT NULL,
        status TEXT NOT NULL,
        reply_json TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        UNIQUE(attempt_id, native_request_id)
      );
      CREATE INDEX idx_interactions_status ON interactions(status);
      CREATE INDEX idx_interactions_task ON interactions(task_id);

      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        task_id TEXT,
        attempt_id TEXT,
        project_id TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX idx_events_task_id ON events(task_id, id);
      CREATE INDEX idx_events_project_id ON events(project_id, id);

      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        details_json TEXT
      );
    `,
  },
];

MIGRATIONS.push({
  version: 2,
  name: "m2_plans_and_subtasks",
  up: `
    ALTER TABLE projects ADD COLUMN verification_commands_json TEXT;
    ALTER TABLE projects ADD COLUMN selected_skills_json TEXT;
    ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'direct';
    ALTER TABLE tasks ADD COLUMN selected_skills_json TEXT;
    ALTER TABLE attempts ADD COLUMN subtask_id TEXT;

    CREATE TABLE task_plans (
      id TEXT PRIMARY KEY,
      parent_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
      backend TEXT NOT NULL DEFAULT 'native',
      state TEXT NOT NULL,
      current_revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE plan_revisions (
      id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL REFERENCES task_plans(id) ON DELETE CASCADE,
      rev_number INTEGER NOT NULL,
      source TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      content_json TEXT NOT NULL,
      diff_json TEXT,
      status TEXT NOT NULL,
      proposed_at TEXT NOT NULL,
      approved_at TEXT,
      approved_by TEXT,
      UNIQUE(plan_id, rev_number)
    );

    CREATE TABLE subtasks (
      id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL REFERENCES task_plans(id) ON DELETE CASCADE,
      parent_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      stable_key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      acceptance_json TEXT NOT NULL,
      verification_refs_json TEXT NOT NULL,
      status TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 2,
      lease_id TEXT,
      lease_expires_at TEXT,
      blocked_reason TEXT,
      repair_count INTEGER NOT NULL DEFAULT 0,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      revision_introduced INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(plan_id, stable_key)
    );
    CREATE INDEX idx_subtasks_parent_status ON subtasks(parent_task_id, status);
    CREATE INDEX idx_subtasks_plan ON subtasks(plan_id);

    CREATE TABLE subtask_dependencies (
      plan_id TEXT NOT NULL REFERENCES task_plans(id) ON DELETE CASCADE,
      subtask_id TEXT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
      depends_on_id TEXT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
      PRIMARY KEY (subtask_id, depends_on_id)
    );
    CREATE INDEX idx_subtask_dependencies_plan ON subtask_dependencies(plan_id);

    CREATE TABLE subtask_attempts (
      id TEXT PRIMARY KEY,
      subtask_id TEXT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
      attempt_id TEXT REFERENCES attempts(id) ON DELETE SET NULL,
      lease_id TEXT,
      retry_index INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX idx_subtask_attempts_subtask ON subtask_attempts(subtask_id);

    CREATE TABLE verification_runs (
      id TEXT PRIMARY KEY,
      parent_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      subtask_id TEXT REFERENCES subtasks(id) ON DELETE SET NULL,
      command_ref TEXT NOT NULL,
      command_display TEXT NOT NULL,
      exit_code INTEGER,
      result TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      stdout_digest TEXT,
      stdout_excerpt TEXT NOT NULL DEFAULT '',
      stderr_digest TEXT,
      stderr_excerpt TEXT NOT NULL DEFAULT '',
      artifact_path TEXT
    );
    CREATE INDEX idx_verification_runs_parent ON verification_runs(parent_task_id);
    CREATE INDEX idx_verification_runs_subtask ON verification_runs(subtask_id);

    CREATE TABLE task_budgets (
      parent_task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      planning_attempts INTEGER NOT NULL DEFAULT 0,
      repairs INTEGER NOT NULL DEFAULT 0,
      revisions INTEGER NOT NULL DEFAULT 1,
      elapsed_ms INTEGER NOT NULL DEFAULT 0,
      policy_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `,
});

MIGRATIONS.push({
  version: 3,
  name: "skills_v1_library",
  up: `
    ALTER TABLE projects ADD COLUMN skill_defaults_json TEXT;
    ALTER TABLE tasks ADD COLUMN selected_skill_ids_json TEXT;

    CREATE TABLE skills (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      directory TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_skills_scope_name ON skills(IFNULL(project_id, ''), name);
    CREATE INDEX idx_skills_project ON skills(project_id);

    CREATE TABLE task_skill_snapshots (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL,
      name TEXT NOT NULL,
      project_id TEXT,
      content_hash TEXT NOT NULL,
      snapshot_directory TEXT NOT NULL,
      provisioned_paths_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      UNIQUE(task_id, skill_id)
    );
    CREATE INDEX idx_task_skill_snapshots_task ON task_skill_snapshots(task_id);
  `,
});

MIGRATIONS.push({
  version: 4,
  name: "conversation_workspace",
  up: `
    CREATE TABLE agent_sessions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      runtime TEXT NOT NULL,
      model TEXT,
      native_session_id TEXT,
      native_thread_id TEXT,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      closed_at TEXT,
      last_activity_at TEXT NOT NULL
    );
    CREATE INDEX idx_agent_sessions_task ON agent_sessions(task_id);
    ALTER TABLE attempts ADD COLUMN session_id TEXT;

    CREATE TABLE task_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      session_id TEXT,
      attempt_id TEXT,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL,
      dedupe_key TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      UNIQUE(task_id, dedupe_key)
    );
    CREATE INDEX idx_task_messages_task_seq ON task_messages(task_id, seq);
    CREATE INDEX idx_task_messages_status ON task_messages(task_id, status);
  `,
});

MIGRATIONS.push({
  version: 5,
  name: "remove_plan_approval_state",
  up: `
    UPDATE task_plans SET state = 'paused' WHERE state = 'approved';
    UPDATE plan_revisions SET status = 'proposed' WHERE status = 'approved';
  `,
});

MIGRATIONS.push({
  version: 6,
  name: "project_agents_and_webhooks",
  up: `
    CREATE TABLE project_agents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      runtime TEXT NOT NULL,
      profile_id TEXT,
      provider TEXT,
      model TEXT,
      reasoning_effort TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      color TEXT NOT NULL DEFAULT '#6ea8fe',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, name)
    );
    CREATE INDEX idx_project_agents_project ON project_agents(project_id);

    ALTER TABLE tasks ADD COLUMN agent_id TEXT;
    ALTER TABLE subtasks ADD COLUMN agent_id TEXT;
    ALTER TABLE task_messages ADD COLUMN agent_id TEXT;
    ALTER TABLE task_messages ADD COLUMN agent_name TEXT;

    CREATE TABLE project_webhooks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      url_encrypted TEXT NOT NULL,
      secret_encrypted TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      paused INTEGER NOT NULL DEFAULT 0,
      events_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_project_webhooks_project ON project_webhooks(project_id);

    CREATE TABLE webhook_deliveries (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL REFERENCES project_webhooks(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      task_id TEXT,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      response_status INTEGER,
      response_excerpt TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE(webhook_id, event_id)
    );
    CREATE INDEX idx_webhook_deliveries_status ON webhook_deliveries(status, next_attempt_at);
  `,
});

MIGRATIONS.push({
  version: 7,
  name: "cezar_style_webhook_settings",
  up: `
    ALTER TABLE project_webhooks ADD COLUMN profile TEXT NOT NULL DEFAULT 'minimal';
    ALTER TABLE project_webhooks ADD COLUMN preset TEXT NOT NULL DEFAULT 'attention';
    ALTER TABLE project_webhooks ADD COLUMN grace_seconds INTEGER NOT NULL DEFAULT 180;
    ALTER TABLE project_webhooks ADD COLUMN last_test TEXT NOT NULL DEFAULT 'none';
  `,
});

MIGRATIONS.push({
  version: 8,
  name: "agent_account_defaults_and_project_runtimes",
  up: `
    ALTER TABLE runtime_profiles ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE projects ADD COLUMN enabled_runtimes_json TEXT;
  `,
});

MIGRATIONS.push({
  version: 9,
  name: "project_worktree_retention_and_scripts",
  up: `
    ALTER TABLE projects ADD COLUMN worktree_retention INTEGER NOT NULL DEFAULT 10;
    ALTER TABLE projects ADD COLUMN worktree_setup_script TEXT;
    ALTER TABLE projects ADD COLUMN worktree_cleanup_script TEXT;
  `,
});

MIGRATIONS.push({
  version: 10,
  name: "autonomous_supervision",
  up: `
    ALTER TABLE tasks ADD COLUMN supervision_enabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE plan_revisions ADD COLUMN reason TEXT;
    ALTER TABLE plan_revisions ADD COLUMN decision_json TEXT;
    ALTER TABLE subtasks ADD COLUMN supersedes_subtask_id TEXT;

    CREATE TABLE task_supervision (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'idle',
      cycles_used INTEGER NOT NULL DEFAULT 0,
      no_progress_count INTEGER NOT NULL DEFAULT 0,
      max_cycles INTEGER NOT NULL DEFAULT 5,
      max_tasks INTEGER NOT NULL DEFAULT 20,
      max_no_progress INTEGER NOT NULL DEFAULT 2,
      last_assessment_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE supervisor_cycles (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      cycle_number INTEGER NOT NULL,
      trigger TEXT NOT NULL,
      plan_revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      decision_json TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      applied_at TEXT,
      UNIQUE(task_id, cycle_number)
    );
    CREATE INDEX idx_supervisor_cycles_task ON supervisor_cycles(task_id, cycle_number);
  `,
});

MIGRATIONS.push({
  version: 11,
  name: "supervisor_sessions_and_checkpoints",
  up: `
    CREATE TABLE supervisor_sessions (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      attempt_id TEXT,
      runtime TEXT NOT NULL,
      profile_id TEXT,
      model TEXT,
      native_session_id TEXT,
      native_thread_id TEXT,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE supervisor_checkpoints (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      cycle_number INTEGER NOT NULL,
      phase TEXT NOT NULL,
      plan_revision INTEGER NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_supervisor_checkpoints_task ON supervisor_checkpoints(task_id, created_at);
  `,
});

MIGRATIONS.push({
  version: 12,
  name: "task_archiving",
  up: `
    ALTER TABLE tasks ADD COLUMN archived_at TEXT;
  `,
});

MIGRATIONS.push({
  version: 13,
  name: "task_change_snapshots",
  up: `CREATE TABLE task_change_snapshots (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    captured_at TEXT NOT NULL,
    snapshot_json TEXT NOT NULL
  );`,
});

MIGRATIONS.push({
  version: 14,
  name: "lead_agent_orchestration_core",
  up: `
    ALTER TABLE tasks ADD COLUMN engine_version TEXT NOT NULL DEFAULT 'legacy';
    CREATE TABLE orchestration_runs (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      policy_json TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'queued',
      revision INTEGER NOT NULL DEFAULT 0,
      generation INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE orchestration_decisions (
      task_id TEXT NOT NULL REFERENCES orchestration_runs(task_id) ON DELETE CASCADE,
      decision_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      approval TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, decision_id)
    );
    CREATE TABLE orchestration_assignments (
      task_id TEXT NOT NULL REFERENCES orchestration_runs(task_id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      decision_id TEXT NOT NULL,
      input_json TEXT NOT NULL,
      dispatch_state TEXT NOT NULL,
      review_state TEXT NOT NULL DEFAULT 'pending',
      integration_state TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, id),
      FOREIGN KEY (task_id, decision_id) REFERENCES orchestration_decisions(task_id, decision_id)
    );
    CREATE TABLE orchestration_journal (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES orchestration_runs(task_id) ON DELETE CASCADE,
      generation INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX orchestration_journal_task ON orchestration_journal(task_id, id);
    CREATE INDEX orchestration_assignments_state ON orchestration_assignments(task_id, dispatch_state);
  `,
});

MIGRATIONS.push({
  version: 15,
  name: "remove_accepted_task_status",
  up: `
    UPDATE tasks SET status = 'awaiting_review' WHERE status = 'accepted';
  `,
});

MIGRATIONS.push({
  version: 16,
  name: "lead_worker_assignment_execution",
  up: `
    ALTER TABLE orchestration_assignments ADD COLUMN attempt_id TEXT;
    ALTER TABLE orchestration_assignments ADD COLUMN worktree_path TEXT;
    ALTER TABLE orchestration_assignments ADD COLUMN branch TEXT;
    ALTER TABLE orchestration_assignments ADD COLUMN report_json TEXT;
    ALTER TABLE orchestration_assignments ADD COLUMN started_at TEXT;
    ALTER TABLE orchestration_assignments ADD COLUMN finished_at TEXT;
    CREATE INDEX orchestration_assignments_attempt ON orchestration_assignments(attempt_id);
  `,
});

MIGRATIONS.push({
  version: 17,
  name: "lead_worker_fallback_attempts",
  up: `
    ALTER TABLE orchestration_assignments ADD COLUMN attempted_agent_ids_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE orchestration_assignments ADD COLUMN attempt_failures_json TEXT NOT NULL DEFAULT '[]';
  `,
});

MIGRATIONS.push({
  version: 18,
  name: "supervisor_workflow_state_and_ownership",
  up: `
    ALTER TABLE verification_runs ADD COLUMN assignment_id TEXT;
    CREATE TABLE orchestration_workflows (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE orchestration_ownership (
      resource TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      owner_pid INTEGER NOT NULL,
      owner_started REAL,
      account_key TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE orchestration_requests (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      action TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (task_id, request_id)
    );
    CREATE TABLE orchestration_ready (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      ticket INTEGER NOT NULL
    );
  `,
});

MIGRATIONS.push({
  version: 19,
  name: "retire_legacy_task_modes",
  // The direct / plan-and-execute engine was removed. Delete its tasks (child rows cascade)
  // and drop its tables. task_plans and subtasks stay, empty, because verification_runs
  // still carries a foreign key to subtasks.
  up: `
    DELETE FROM tasks
      WHERE engine_version = 'legacy'
        AND id NOT IN (SELECT task_id FROM orchestration_runs);
    DELETE FROM events WHERE task_id IS NOT NULL AND task_id NOT IN (SELECT id FROM tasks);
    DELETE FROM subtasks;
    DELETE FROM task_plans;
    DROP TABLE IF EXISTS supervisor_checkpoints;
    DROP TABLE IF EXISTS supervisor_sessions;
    DROP TABLE IF EXISTS supervisor_cycles;
    DROP TABLE IF EXISTS task_supervision;
    DROP TABLE IF EXISTS task_budgets;
    DROP TABLE IF EXISTS subtask_attempts;
    DROP TABLE IF EXISTS subtask_dependencies;
    DROP TABLE IF EXISTS plan_revisions;
  `,
});

MIGRATIONS.push({
  version: 20,
  name: "project_permission_level",
  up: `ALTER TABLE projects ADD COLUMN permission_level TEXT NOT NULL DEFAULT 'ask';`,
});

MIGRATIONS.push({
  version: 21,
  name: "task_issue_links",
  up: `
    CREATE TABLE IF NOT EXISTS task_issue_links (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      identifier TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tracker_posts (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      post_key TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, post_key)
    );
  `,
});

MIGRATIONS.push({
  version: 22,
  name: "task_workflows",
  up: `
    CREATE TABLE IF NOT EXISTS task_workflows (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_workflow_items (
      workflow_id TEXT NOT NULL REFERENCES task_workflows(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      PRIMARY KEY (workflow_id, task_id)
    );
    CREATE TABLE IF NOT EXISTS task_workflow_edges (
      workflow_id TEXT NOT NULL REFERENCES task_workflows(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      after_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      PRIMARY KEY (workflow_id, task_id, after_task_id)
    );
  `,
});

MIGRATIONS.push({
  version: 23,
  name: "chat_connections",
  up: `
    CREATE TABLE IF NOT EXISTS chat_threads (
      platform TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      thread_ref TEXT NOT NULL,
      PRIMARY KEY (platform, task_id)
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      platform TEXT NOT NULL,
      message_key TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      message_ref TEXT,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (platform, message_key)
    );
  `,
});

/** Runs one migration's body on `db` without its transaction or version bookkeeping. */
export function runMigrationUp(db: DatabaseSync, migration: Migration): void {
  if (typeof migration.up === "string") db.exec(migration.up);
  else migration.up(db);
}

export function applyMigrations(db: DatabaseSync): {
  applied: number[];
  current: number;
} {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{
    version: number;
  }>;
  const applied = new Set(rows.map((row) => row.version));
  const newlyApplied: number[] = [];
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    // A no-op inside a transaction: set before BEGIN, put back after it ends, however it ends.
    const keysWereOn =
      migration.foreignKeysOff === true &&
      (db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys === 1;
    let begun = false;
    try {
      if (keysWereOn) db.exec("PRAGMA foreign_keys = OFF");
      db.exec("BEGIN IMMEDIATE");
      begun = true;
      // Only references the migration broke count: one broken before (made while keys were off
      // elsewhere) does not stop it. Counted by table, parent and reference, not by rowid.
      const broken = () => {
        const counts = new Map<string, number>();
        for (const row of db.prepare("PRAGMA foreign_key_check").all() as Array<{
          table: string;
          parent: string;
          fkid: number;
        }>) {
          const key = JSON.stringify([row.table, row.parent, row.fkid]);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return counts;
      };
      const before = migration.foreignKeysOff ? broken() : null;
      runMigrationUp(db, migration);
      if (before && [...broken()].some(([key, count]) => count > (before.get(key) ?? 0)))
        throw new Error(`Migration ${migration.version} left rows that refer to nothing.`);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
      newlyApplied.push(migration.version);
    } catch (error) {
      if (begun) db.exec("ROLLBACK");
      throw error;
    } finally {
      if (keysWereOn) db.exec("PRAGMA foreign_keys = ON");
    }
  }
  const currentRow = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as
    | { version: number | null }
    | undefined;
  return { applied: newlyApplied, current: currentRow?.version ?? 0 };
}

export function currentSchemaVersion(db: DatabaseSync): number {
  try {
    const row = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as
      | { version: number | null }
      | undefined;
    return row?.version ?? 0;
  } catch {
    return 0;
  }
}

// Gemini CLI was retired for Antigravity CLI. Existing Gemini agents become Antigravity agents
// (on the CLI's default model); Gemini is dropped from provider switches, so Antigravity stays
// off until it is switched on.
MIGRATIONS.push({
  version: 24,
  name: "retire_gemini_cli",
  up: `
    UPDATE project_agents SET runtime = 'antigravity', model = NULL, provider = NULL
      WHERE runtime = 'gemini';
    DELETE FROM runtime_installations WHERE runtime = 'gemini';
    UPDATE projects SET enabled_runtimes_json =
      REPLACE(REPLACE(REPLACE(enabled_runtimes_json, ',"gemini"', ''), '"gemini",', ''), '"gemini"', '')
      WHERE enabled_runtimes_json LIKE '%"gemini"%';
    UPDATE settings SET value_json =
      REPLACE(REPLACE(REPLACE(value_json, ',"gemini"', ''), '"gemini",', ''), '"gemini"', '')
      WHERE key = 'providers' AND value_json LIKE '%"gemini"%';
  `,
});

// What an agent was thinking, kept beside the message it wrote (shown folded in the chat).
MIGRATIONS.push({
  version: 25,
  name: "message_reasoning",
  up: `ALTER TABLE task_messages ADD COLUMN reasoning TEXT NOT NULL DEFAULT '';`,
});

// One global "Agents at once" limit replaces the per-account and per-task session limits. The
// stored global and per-provider values are dropped (they meant something else) and the global
// limit starts at 2; the old per-project concurrency override is dropped. Logins can now have an optional cap and be put on hold when they report a
// usage limit.
MIGRATIONS.push({
  version: 26,
  name: "agents_at_once",
  up: `
    ALTER TABLE projects DROP COLUMN concurrency_override;
    ALTER TABLE runtime_profiles ADD COLUMN max_sessions INTEGER;
    CREATE TABLE login_holds (
      account_key TEXT PRIMARY KEY,
      until TEXT,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    UPDATE orchestration_runs SET policy_json = json_remove(policy_json, '$.maxParallelWorkers', '$.maxAgentSessions');
    UPDATE settings SET value_json = json_remove(value_json, '$.sessionsAtOnce') WHERE key = 'providers';
    UPDATE settings SET value_json = json_set(json_remove(value_json, '$.sessionsPerAccount'), '$.agentsAtOnce', 2) WHERE key = 'execution';
  `,
});

// The version-1 lead engine is gone. Its unfinished runs cannot continue, so they are cancelled
// (the workspace and conversation stay), and no stored policy names a workflow version any more.
MIGRATIONS.push({
  version: 27,
  name: "retire_v1_engine",
  up: `
    CREATE TEMP TABLE retired_v1_runs AS
      SELECT r.task_id FROM orchestration_runs r JOIN tasks t ON t.id = r.task_id
      WHERE coalesce(json_extract(r.policy_json, '$.workflowVersion'), 1) != 2
        AND r.phase NOT IN ('cancelled', 'failed')
        AND t.status NOT IN ('merged', 'cancelled', 'failed');
    UPDATE orchestration_runs
      SET phase = 'cancelled', generation = generation + 1, revision = revision + 1,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE task_id IN (SELECT task_id FROM retired_v1_runs);
    UPDATE tasks
      SET status = 'cancelled', active_attempt_id = NULL, revision = revision + 1,
          last_result_summary = 'Created by an older Kith version; start it again.',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id IN (SELECT task_id FROM retired_v1_runs);
    UPDATE orchestration_assignments SET dispatch_state = 'cancelled'
      WHERE task_id IN (SELECT task_id FROM retired_v1_runs)
        AND dispatch_state IN ('proposed', 'queued', 'running');
    UPDATE attempts SET state = 'interrupted', ended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE task_id IN (SELECT task_id FROM retired_v1_runs) AND state IN ('starting', 'running');
    DROP TABLE retired_v1_runs;
    UPDATE orchestration_runs SET policy_json = json_remove(policy_json, '$.workflowVersion');
  `,
});

// Criteria read honestly: the stand-in criterion is "Overall result", and evidence Kith can't see
// is a neutral note rather than a warning. Rewrite what earlier versions stored.
MIGRATIONS.push({
  version: 28,
  name: "criteria_notes",
  up: `
    UPDATE orchestration_workflows SET state_json =
      REPLACE(state_json, '"criterion":"The task objective"', '"criterion":"Overall result"')
      WHERE state_json LIKE '%"criterion":"The task objective"%';
    UPDATE orchestration_workflows SET state_json =
      REPLACE(state_json, '"warning":"Kith could not confirm the cited evidence."',
        '"warning":null,"note":"The cited files or checks aren''t among this task''s tracked changes or Kith''s check runs (for example files outside Git), so Kith couldn''t confirm them."')
      WHERE state_json LIKE '%"warning":"Kith could not confirm the cited evidence."%';
  `,
});

// Saved "Always…" permission answers per project (sites and folders; allow or deny).
MIGRATIONS.push({
  version: 29,
  name: "project_permission_rules",
  up: `ALTER TABLE projects ADD COLUMN permission_rules_json TEXT NOT NULL DEFAULT '[]';`,
});

// Helper agents: per-project helper switch and rows (seeded from each project's default
// agent so helpers are on by default; a project without one starts with helpers off), ownership kinds for helper sessions, and the global limit
// renamed to say which agents it counts.
MIGRATIONS.push({
  version: 30,
  name: "helper_agents",
  up: `
    ALTER TABLE projects ADD COLUMN helper_agents_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE projects ADD COLUMN helpers_enabled INTEGER NOT NULL DEFAULT 1;
    UPDATE projects SET helper_agents_json = (
      SELECT json_array(json_object(
        'runtime', a.runtime, 'profileId', a.profile_id, 'provider', a.provider,
        'model', a.model, 'reasoningEffort', a.reasoning_effort))
      FROM project_agents a WHERE a.project_id = projects.id AND a.is_default = 1
      ORDER BY a.sort_order LIMIT 1
    ) WHERE EXISTS (
      SELECT 1 FROM project_agents a WHERE a.project_id = projects.id AND a.is_default = 1
    );
    UPDATE projects SET helpers_enabled = 0 WHERE helper_agents_json = '[]';
    ALTER TABLE orchestration_ownership ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent';
    UPDATE settings SET value_json = json_set(json_remove(value_json, '$.agentsAtOnce'),
        '$.maxLeadWorkerAgents', json_extract(value_json, '$.agentsAtOnce'))
      WHERE key = 'execution' AND json_extract(value_json, '$.agentsAtOnce') IS NOT NULL;
  `,
});

// "Total assignments" (maxSubtasks) is retired: stored policies no longer carry it.
MIGRATIONS.push({
  version: 31,
  name: "retire_total_assignments",
  up: `UPDATE orchestration_runs SET policy_json = json_remove(policy_json, '$.maxSubtasks');`,
});

MIGRATIONS.push({
  version: 32,
  name: "derived_assignment_dependencies",
  // Kith now derives which assignment waits for which from the plan; drop the dependencies
  // leads used to state on assignments (strictly parsed, so they would no longer load).
  up: `
    UPDATE orchestration_assignments SET input_json = json_remove(input_json, '$.dependsOn')
      WHERE json_type(input_json, '$.dependsOn') IS NOT NULL;
    UPDATE orchestration_decisions SET payload_json = json_set(payload_json, '$.assignments', json((
        SELECT json_group_array(json(json_remove(value, '$.dependsOn')))
        FROM (SELECT value FROM json_each(payload_json, '$.assignments') ORDER BY key)
      )))
      WHERE json_type(payload_json, '$.assignments') = 'array';
    UPDATE orchestration_workflows SET state_json = json_set(state_json, '$.workers', json((
        SELECT json_group_array(json(json_remove(value, '$.input.dependsOn')))
        FROM (SELECT value FROM json_each(state_json, '$.workers') ORDER BY key)
      )))
      WHERE json_type(state_json, '$.workers') = 'array';
  `,
});

MIGRATIONS.push({
  version: 33,
  name: "retire_assignment_verification_refs",
  // Assignments no longer name checks: Kith runs the project's checks on every assignment.
  // Drop the refs leads used to state (strictly parsed, so they would no longer load).
  up: `
    UPDATE orchestration_assignments SET input_json = json_remove(input_json, '$.verificationRefs')
      WHERE json_type(input_json, '$.verificationRefs') IS NOT NULL;
    UPDATE orchestration_decisions SET payload_json = json_set(payload_json, '$.assignments', json((
        SELECT json_group_array(json(json_remove(value, '$.verificationRefs')))
        FROM (SELECT value FROM json_each(payload_json, '$.assignments') ORDER BY key)
      )))
      WHERE json_type(payload_json, '$.assignments') = 'array';
    UPDATE orchestration_workflows SET state_json = json_set(state_json, '$.workers', json((
        SELECT json_group_array(json(json_remove(value, '$.input.verificationRefs')))
        FROM (SELECT value FROM json_each(state_json, '$.workers') ORDER BY key)
      )))
      WHERE json_type(state_json, '$.workers') = 'array';
  `,
});

MIGRATIONS.push({
  version: 34,
  name: "drop_subtasks_verification_refs",
  // subtasks is an empty table kept only for a foreign key; nothing reads or writes its
  // verification refs any more.
  up: `
    ALTER TABLE subtasks DROP COLUMN verification_refs_json;
  `,
});

MIGRATIONS.push({
  version: 35,
  name: "attempt_permission_level",
  // The permission level each writing session started under: a task's level can change while
  // it runs, and Kith's git writes and the timeline need what each session actually ran with.
  up: `
    ALTER TABLE attempts ADD COLUMN permission_level TEXT;
  `,
});

MIGRATIONS.push({
  version: 36,
  name: "journal_runtime_activity_index",
  // Watch and the worker activity lists read one role's session events from a task's journal,
  // newest first; the index finds them without reading the task's whole journal.
  up: `
    CREATE INDEX orchestration_journal_runtime ON orchestration_journal(
      task_id,
      kind,
      json_extract(payload_json, '$.role'),
      id
    );
  `,
});

MIGRATIONS.push({
  version: 37,
  name: "session_restart_marker",
  // A step's session now also restarts to take up a changed permission level, not only for
  // allowed folders: the marker is renamed for what it is.
  up: `
    UPDATE orchestration_workflows
      SET state_json = json_remove(
        json_set(state_json, '$.sessionRestart', json(json_extract(state_json, '$.folderRestart'))),
        '$.folderRestart'
      )
      WHERE json_type(state_json, '$.folderRestart') IS NOT NULL;
  `,
});

MIGRATIONS.push({
  version: 38,
  name: "lead_inbox",
  up: `
    UPDATE orchestration_workflows
      SET state_json = json_remove(state_json, '$.guidance' || 'Pending');
    UPDATE orchestration_workflows
      SET state_json = json_remove(
        json_set(state_json, '$.sessionRestarts', json_object(
          json_extract(state_json, '$.sessionRestart.contextKey'),
          json(json_extract(state_json, '$.sessionRestart'))
        )),
        '$.sessionRestart'
      )
      WHERE json_type(state_json, '$.sessionRestart') = 'object';
  `,
});

MIGRATIONS.push({
  version: 39,
  name: "task_completion_result",
  up: `
    UPDATE orchestration_workflows
      SET state_json = json_remove(
        json_set(state_json, '$.completion', json_object(
          'id', 'implemented-' || task_id,
          'kind', 'implemented',
          'status', 'review'
        )),
        '$.reviewReady'
      )
      WHERE json_extract(state_json, '$.reviewReady') = 1;
    UPDATE orchestration_workflows SET state_json = json_remove(state_json, '$.reviewReady');
    ALTER TABLE task_workflow_items ADD COLUMN start_block TEXT;
  `,
});

MIGRATIONS.push({
  version: 40,
  name: "done_task_status",
  up: `
    ALTER TABLE tasks ADD COLUMN completion_json TEXT;
    UPDATE tasks SET status = 'done', revision = revision + 1,
      completion_json = json_object('kind', 'already_satisfied')
      WHERE status = 'completed_no_changes';
    UPDATE tasks SET status = 'done', revision = revision + 1,
      completion_json = (
        SELECT CASE
          WHEN json_extract(payload_json, '$.inPlace') = 1 THEN
            json_object('kind', 'kept', 'commit', json_extract(payload_json, '$.commitSha'))
          WHEN json_extract(payload_json, '$.mergedSha') IS NOT NULL THEN
            json_object('kind', 'merged', 'head', json_extract(payload_json, '$.mergedSha'),
              'branch', json_extract(payload_json, '$.destinationBranch'))
        END
        FROM events WHERE task_id = tasks.id AND type = 'task.merged'
        ORDER BY id DESC LIMIT 1
      )
      WHERE status = 'merged';
    UPDATE orchestration_runs SET phase = 'done', revision = revision + 1
      WHERE task_id IN (SELECT id FROM tasks WHERE status = 'done') AND phase <> 'done';
  `,
});

MIGRATIONS.push({
  version: 41,
  name: "backfill_done_completion_history",
  up: `
    UPDATE tasks SET completion_json = (
      SELECT json_object(
        'kind', 'merged',
        'head', json_extract(details_json, '$.mergedSha'),
        'branch', json_extract(details_json, '$.destinationBranch')
      )
      FROM audit_events
      WHERE target = tasks.id AND action = 'git.merge_completed'
        AND json_extract(details_json, '$.mergedSha') IS NOT NULL
      ORDER BY id DESC LIMIT 1
    )
    WHERE status = 'done' AND completion_json IS NULL;

    UPDATE tasks SET completion_json = (
      SELECT json_object('kind', 'kept', 'commit', json_extract(payload_json, '$.committed.sha'))
      FROM orchestration_journal
      WHERE task_id = tasks.id AND kind = 'in_place_changes_kept'
      ORDER BY id DESC LIMIT 1
    )
    WHERE status = 'done' AND completion_json IS NULL;
  `,
});

interface LegacyInboxMessage {
  id: string;
  at?: string;
  status?: string;
  answeredAt?: string;
  reviewResultId?: string;
  outcome?: unknown;
  answer?: unknown;
}

/**
 * Moves each workflow's `state.inbox` to `task_inbox` (the JSON copy stays until migration 45),
 * each with the `message_posted` fact its post would have written (tasks with a run only).
 * A message being read keeps its claim only when the lead's restart marker recorded the turn;
 * otherwise it goes back in line, as Phase 1 did at startup. Messages whose transcript row is
 * gone cannot be rows (they reference it): they are counted and kept in a `history_snapshot`.
 */
export function migrateInboxToTable(db: DatabaseSync): { rows: number; skipped: number } {
  const workflows = db
    .prepare(
      "SELECT w.task_id, w.state_json, r.generation, r.revision FROM orchestration_workflows w LEFT JOIN orchestration_runs r ON r.task_id = w.task_id",
    )
    .all() as Array<{
    task_id: string;
    state_json: string;
    generation: number | null;
    revision: number | null;
  }>;
  const message = db.prepare(
    "SELECT seq, created_at FROM task_messages WHERE id = ? AND task_id = ?",
  );
  const insert = db.prepare(
    `INSERT OR IGNORE INTO task_inbox (task_id, message_id, seq, status, claim_attempt_id, review_result_id, outcome_json, answer_json, answered_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let rows = 0;
  let skipped = 0;
  for (const workflow of workflows) {
    let state: {
      inbox?: LegacyInboxMessage[];
      sessionRestarts?: Record<
        string,
        { generation?: number; leadTurn?: { messageIds?: string[] } }
      >;
    };
    try {
      state = JSON.parse(workflow.state_json);
    } catch {
      continue;
    }
    const inbox = Array.isArray(state.inbox) ? state.inbox : [];
    const marker = state.sessionRestarts?.supervisor;
    const claimed =
      marker?.leadTurn && workflow.generation !== null && marker.generation === workflow.generation
        ? marker.leadTurn
        : null;
    const attemptId = `legacy:${workflow.generation}`;
    const missing: string[] = [];
    let reading = 0;
    for (const item of inbox) {
      if (!item?.id) continue;
      const found = message.get(item.id, workflow.task_id) as
        | { seq: number; created_at: string }
        | undefined;
      if (!found) {
        missing.push(item.id);
        continue;
      }
      let status = ["queued", "reading", "answered", "dropped"].includes(item.status ?? "")
        ? item.status!
        : "queued";
      const held = status === "reading" && !!claimed?.messageIds?.includes(item.id);
      if (status === "reading" && !held) status = "queued";
      if (held) reading += 1;
      insert.run(
        workflow.task_id,
        item.id,
        found.seq,
        status,
        held ? attemptId : null,
        item.reviewResultId ?? null,
        item.outcome ? JSON.stringify(item.outcome) : null,
        item.answer ? JSON.stringify(item.answer) : null,
        item.answeredAt ?? null,
        item.at ?? found.created_at,
      );
      rows += 1;
      // The post's history fact, as `InboxRepository.post` writes it (same identity: the
      // message id). The row stays untouched (`updated_journal_id` null) for migration 45.
      if (workflow.generation !== null)
        insertMigrationFact(
          db,
          workflow.task_id,
          workflow.generation,
          workflow.revision ?? 0,
          {
            kind: "message_posted",
            v: 1,
            messageId: item.id,
            transcriptId: item.id,
            ...(item.reviewResultId ? { reviewResultId: item.reviewResultId } : {}),
          },
          item.at ?? found.created_at,
        );
    }
    if (claimed && reading)
      db.prepare(
        "INSERT OR IGNORE INTO lead_turn_claims (task_id, attempt_id, generation, turn_json, state, created_at) VALUES (?, ?, ?, ?, 'open', ?)",
      ).run(
        workflow.task_id,
        attemptId,
        workflow.generation,
        JSON.stringify(claimed),
        new Date().toISOString(),
      );
    skipped += missing.length;
    // Typed facts need a run row (orchestration_journal references it).
    if (missing.length && workflow.generation !== null)
      db.prepare(
        `INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at, source_id, schema_version)
         VALUES (?, ?, ?, 'history_snapshot', ?, ?, 'inbox-backfill', 1)
         ON CONFLICT (task_id, kind, source_id) WHERE source_id IS NOT NULL DO NOTHING`,
      ).run(
        workflow.task_id,
        workflow.generation,
        workflow.revision ?? 0,
        JSON.stringify({
          kind: "history_snapshot",
          v: 1,
          scope: "inbox-backfill",
          fields: { inbox: inbox.filter((item) => missing.includes(item?.id)) },
        }),
        new Date().toISOString(),
      );
  }
  return { rows, skipped };
}

MIGRATIONS.push({
  version: 42,
  name: "typed_journal_and_inbox",
  up: (db) => {
    db.exec(PHASE2_JOURNAL_DDL);
    migrateInboxToTable(db);
  },
});

/** Test seam: runs before each migration fact insert (a throw aborts that migration). */
export const migrationHooks: {
  onFact?: (fact: TaskFact) => void;
  /** Migration 45 result: answer facts written, workflows stripped, workflows kept (no run). */
  onRetired?: (result: { answers: number; stripped: number; kept: number }) => void;
  /** Migration 47 result: bodies backfilled, hashes set, workflows stripped, workflows kept. */
  onOwned?: (result: { bodies: number; hashed: number; stripped: number; kept: number }) => void;
} = {};

/** Inserts one typed fact during a migration; an existing fact with the same identity wins. */
function insertMigrationFact(
  db: DatabaseSync,
  taskId: string,
  generation: number,
  revision: number,
  fact: TaskFact,
  at: string,
): boolean {
  return writeMigrationFact(db, taskId, generation, revision, fact, at) !== "invalid";
}

/** As `insertMigrationFact`, telling a new row from one whose identity was already recorded. */
function writeMigrationFact(
  db: DatabaseSync,
  taskId: string,
  generation: number,
  revision: number,
  fact: TaskFact,
  at: string,
): "inserted" | "exists" | "invalid" {
  const parsed = TaskFactSchema.safeParse(fact);
  if (!parsed.success) return "invalid";
  migrationHooks.onFact?.(parsed.data);
  const result = db
    .prepare(
      `INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at, source_id, schema_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (task_id, kind, source_id) WHERE source_id IS NOT NULL DO NOTHING`,
    )
    .run(
      taskId,
      generation,
      revision,
      parsed.data.kind,
      JSON.stringify(parsed.data),
      at,
      factSourceId(parsed.data),
      TASK_FACT_VERSION,
    );
  return Number(result.changes) > 0 ? "inserted" : "exists";
}

/**
 * Backfills decision history as typed facts. Matching uses recorded identity only (decision ids):
 * each `orchestration_decisions` row becomes `decision_accepted`, each `planRevisions` snapshot
 * `plan_revised` (frozen steps), each untyped permission row `permission_changed` keyed by its
 * id. `state.lastDecision` carries no id, so it is never matched to a command: a task with a
 * `lastDecision` and no command record at all gets one `decision_summary` (historical). Nothing
 * is matched by reason text or timestamps and no verdict is invented. A decision's transcript
 * row is linked only when exactly one message records its id; more than one is counted ambiguous.
 * Backfilled `decision_accepted` facts carry `approvalObservedAt: "migration"`. Tasks without a run row
 * cannot hold facts (the journal references the run): they are counted as skipped.
 */
export function migrateDecisionFacts(db: DatabaseSync): {
  facts: number;
  skipped: number;
  ambiguous: number;
} {
  let facts = 0;
  let skipped = 0;
  const runs = new Map(
    (
      db
        .prepare("SELECT task_id, generation, revision, created_at FROM orchestration_runs")
        .all() as Array<{
        task_id: string;
        generation: number;
        revision: number;
        created_at: string;
      }>
    ).map((run) => [run.task_id, run]),
  );
  // A decision's transcript row, matched only by its recorded id (payload.leadDecisionId).
  const transcripts = db.prepare(
    "SELECT id FROM task_messages WHERE task_id = ? AND json_extract(payload_json, '$.leadDecisionId') = ? LIMIT 2",
  );
  let ambiguous = 0;
  const decisions = db
    .prepare(
      "SELECT task_id, decision_id, generation, revision, payload_json, approval, created_at FROM orchestration_decisions ORDER BY task_id, created_at, decision_id",
    )
    .all() as Array<{
    task_id: string;
    decision_id: string;
    generation: number;
    revision: number;
    payload_json: string;
    approval: string;
    created_at: string;
  }>;
  const commanded = new Set<string>();
  for (const row of decisions) {
    commanded.add(row.task_id);
    if (!runs.has(row.task_id)) {
      skipped += 1;
      continue;
    }
    let payload: { action?: unknown; reason?: unknown };
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      skipped += 1;
      continue;
    }
    const linked = transcripts.all(row.task_id, row.decision_id) as Array<{ id: string }>;
    if (linked.length > 1) ambiguous += 1;
    const ok = insertMigrationFact(
      db,
      row.task_id,
      row.generation,
      row.revision,
      {
        kind: "decision_accepted",
        v: 1,
        decisionId: row.decision_id,
        action: String(payload.action ?? ""),
        reason: typeof payload.reason === "string" ? payload.reason : "",
        approval: row.approval as "pending" | "approved" | "invalidated",
        revision: row.revision,
        ...(linked.length === 1 ? { transcriptId: linked[0]!.id } : {}),
        approvalObservedAt: "migration",
      },
      row.created_at,
    );
    if (ok) facts += 1;
    else skipped += 1;
  }
  const workflows = db
    .prepare("SELECT task_id, state_json FROM orchestration_workflows ORDER BY task_id")
    .all() as Array<{ task_id: string; state_json: string }>;
  for (const workflow of workflows) {
    let state: {
      planRevisions?: Array<{
        decisionId?: string;
        steps?: unknown;
        createdAt?: string;
        messageIds?: string[];
        dropped?: Array<{ id?: string }>;
      }>;
      lastDecision?: { action?: string; reason?: string; at?: string };
    };
    try {
      state = JSON.parse(workflow.state_json);
    } catch {
      continue;
    }
    const revisions = Array.isArray(state.planRevisions) ? state.planRevisions : [];
    const last = state.lastDecision;
    const run = runs.get(workflow.task_id);
    if (!run) {
      skipped += revisions.length + (last ? 1 : 0);
      continue;
    }
    revisions.forEach((revision, index) => {
      const ok =
        !!revision?.decisionId &&
        insertMigrationFact(
          db,
          workflow.task_id,
          run.generation,
          run.revision,
          {
            kind: "plan_revised",
            v: 1,
            decisionId: revision.decisionId,
            revision: index + 1,
            steps: revision.steps as never,
            droppedStepIds: (revision.dropped ?? []).flatMap(({ id }) => (id ? [id] : [])),
            messageIds: revision.messageIds ?? [],
          },
          revision.createdAt ?? run.created_at,
        );
      if (ok) facts += 1;
      else skipped += 1;
    });
    if (last && !commanded.has(workflow.task_id)) {
      const at = last.at ?? run.created_at;
      const ok = insertMigrationFact(
        db,
        workflow.task_id,
        run.generation,
        run.revision,
        {
          kind: "decision_summary",
          v: 1,
          action: last.action ?? "",
          reason: last.reason ?? "",
          at,
          historical: true,
        },
        at,
      );
      if (ok) facts += 1;
      else skipped += 1;
    }
  }
  const permissions = db
    .prepare(
      `SELECT j.id, j.task_id, j.generation, j.revision, j.payload_json, j.created_at,
         (SELECT COUNT(*) FROM interactions i WHERE i.task_id = j.task_id
            AND json_extract(i.reply_json, '$.permissionChange') = j.id) AS allowed
       FROM orchestration_journal j
       WHERE j.kind = 'permission_changed' AND j.schema_version = 0 ORDER BY j.id`,
    )
    .all() as Array<{
    id: number;
    task_id: string;
    generation: number;
    revision: number;
    payload_json: string;
    created_at: string;
    allowed: number;
  }>;
  for (const row of permissions) {
    let payload: { from?: unknown; to?: unknown };
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      skipped += 1;
      continue;
    }
    const ok = insertMigrationFact(
      db,
      row.task_id,
      row.generation,
      row.revision,
      {
        kind: "permission_changed",
        v: 1,
        changeId: String(row.id),
        from: payload.from as "ask",
        to: payload.to as "ask",
        allowed: Number(row.allowed),
      },
      row.created_at,
    );
    if (ok) facts += 1;
    else skipped += 1;
  }
  return { facts, skipped, ambiguous };
}

MIGRATIONS.push({
  version: 43,
  name: "decision_facts",
  up: (db) => {
    migrateDecisionFacts(db);
  },
});

/** Attempt row states that mean the attempt ended (its recorded result). */
const ENDED_ATTEMPT = ["completed", "failed", "interrupted", "cancelled"];

/**
 * Backfills the rest of the task history as typed facts (migration 44), from the evidence each
 * kind actually has, matched by recorded identity only:
 * - `worker_started`: every worker attempt row (`attempts.subtask_id`), plus a worker's current
 *   attempt missing from that table; the step is the one the assignment recorded, kept even when
 *   a newer plan dropped it.
 * - `worker_reported`: a worker's current attempt with a saved report
 *   (verdict = the report's outcome, else status); every earlier attempt whose row
 *   recorded an end (verdict = that row's state: failed, interrupted, ...). Never inferred.
 * - `worker_start_failed`: none. `attemptFailures` entries are attempts that ran and failed
 *   (covered by their attempt rows); a failure to start left no per-worker record before.
 * - `helper_asked` / `helper_answered`: saved helper questions; answers only once finished.
 * - `check_run`: every `verification_runs` row.
 * - `task_lifecycle`: journal rows that identify one transition, keyed by their id:
 *   `workflow_paused` (paused) and `user_cancelled` (cancelled). Their twins (`recovery_fenced`,
 *   `workflow_cancelled`) are the same transitions and make none; a restart's interruption and a
 *   resume left no identifying row, so none is invented.
 * - `completion_recorded`: a Done task's `completion_json` (`done:<task revision>`) and a result
 *   awaiting review (its id). An accepted result is the Done record, so it makes no second one.
 * - `history_snapshot` (scope `history-backfill`): one per task, the saved current state
 *   (status, phase, blocker, checks, completion, workers) that no event stands for.
 * Facts are inserted per task ordered by source time, ties broken by lifecycle and source id.
 * Old journal rows stay as diagnostics (`schema_version` 0); `events` rows carry no identity
 * these sources lack, so none is read. Tasks without a run cannot hold facts and are skipped.
 */
export function migrateHistoryFacts(db: DatabaseSync): { facts: number; skipped: number } {
  let facts = 0;
  let skipped = 0;
  const rows = db
    .prepare(
      `SELECT r.task_id, r.generation, r.revision, r.phase, r.created_at AS run_at,
         t.status, t.revision AS task_revision, t.completion_json, t.updated_at, w.state_json
       FROM orchestration_runs r JOIN tasks t ON t.id = r.task_id
       LEFT JOIN orchestration_workflows w ON w.task_id = r.task_id
       ORDER BY r.task_id`,
    )
    .all() as Array<{
    task_id: string;
    generation: number;
    revision: number;
    phase: string;
    run_at: string;
    status: string;
    task_revision: number;
    completion_json: string | null;
    updated_at: string;
    state_json: string | null;
  }>;
  const openingPrompt = db.prepare(
    "SELECT id, created_at FROM task_messages WHERE task_id = ? AND dedupe_key = 'task-prompt'",
  );
  const attempts = db.prepare(
    "SELECT id, subtask_id, state, started_at, ended_at FROM attempts WHERE task_id = ? AND subtask_id IS NOT NULL ORDER BY started_at, id",
  );
  const checks = db.prepare(
    "SELECT id, result, ended_at FROM verification_runs WHERE parent_task_id = ? ORDER BY ended_at, id",
  );
  const lifecycle = db.prepare(
    "SELECT id, kind, created_at FROM orchestration_journal WHERE task_id = ? AND schema_version = 0 AND kind IN ('workflow_paused', 'user_cancelled') ORDER BY id",
  );
  const parse = <T>(json: string | null): T | null => {
    if (!json) return null;
    try {
      return JSON.parse(json) as T;
    } catch {
      return null;
    }
  };
  for (const row of rows) {
    const state = parse<
      LooseState & {
        blocker?: string | null;
        verification?: { status?: string; runIds?: string[] };
      }
    >(row.state_json);
    const dated: Array<DatedFact & { at: string }> = [];
    const add = (fact: TaskFact | null, at: string | null | undefined) => {
      if (fact) dated.push({ fact, at: at || row.run_at });
      else skipped += 1;
    };
    const workers = state?.workers ?? [];
    const byId = new Map(workers.map((worker) => [worker.input?.id, worker] as const));
    const started = new Set<string>();
    for (const attempt of attempts.all(row.task_id) as Array<{
      id: string;
      subtask_id: string;
      state: string;
      started_at: string;
      ended_at: string | null;
    }>) {
      started.add(attempt.id);
      const worker = byId.get(attempt.subtask_id) ?? { input: { id: attempt.subtask_id } };
      const current = worker.attemptId === attempt.id;
      // Dispatch records the assignment start before it opens the attempt row. A current
      // report without a finish time uses the assignment start too.
      const startedAt = (current ? worker.startedAt : null) ?? attempt.started_at;
      add(workerStarted(worker, attempt.id), startedAt);
      // An attempt that is not the worker's current one ended as its own row recorded.
      if (!current && ENDED_ATTEMPT.includes(attempt.state))
        add(
          attemptReported(worker, attempt.id, attempt.state),
          attempt.ended_at ?? attempt.started_at,
        );
    }
    for (const worker of workers) {
      if (worker.attemptId && !started.has(worker.attemptId))
        add(workerStarted(worker, worker.attemptId), worker.startedAt);
      // Copy the report the assignment actually saved. Pause or restart can leave the
      // assignment blocked, with a report and without a finish timestamp.
      const report = workerReported(worker, true);
      if (report) add(report, worker.finishedAt ?? worker.startedAt);
    }
    const groups = new Set<string>();
    for (const question of state?.helpers ?? []) {
      const group = helperGroupKey(question);
      add(helperAsked(question, !groups.has(group)), question.askedAt);
      groups.add(group);
      const answer = helperAnswered(question);
      if (answer) add(answer, question.endedAt ?? question.askedAt);
    }
    // The task's opening prompt: the transcript row Kith wrote for it (never an inbox post).
    const opening = openingPrompt.get(row.task_id) as
      | { id: string; created_at: string }
      | undefined;
    if (opening)
      add(
        { kind: "message_posted", v: 1, messageId: opening.id, transcriptId: opening.id },
        opening.created_at,
      );
    for (const check of checks.all(row.task_id) as Array<{
      id: string;
      result: string;
      ended_at: string;
    }>)
      add({ kind: "check_run", v: 1, runId: check.id, status: check.result }, check.ended_at);
    for (const event of lifecycle.all(row.task_id) as Array<{
      id: number;
      kind: string;
      created_at: string;
    }>)
      add(
        {
          kind: "task_lifecycle",
          v: 1,
          transitionId: String(event.id),
          transition: event.kind === "user_cancelled" ? "cancelled" : "paused",
        },
        event.created_at,
      );
    const review = completionReview(state?.completion);
    if (review) add(review, row.updated_at);
    const done = parse<{ kind?: string }>(row.completion_json);
    if (row.status === "done" && done?.kind)
      add(
        {
          kind: "completion_recorded",
          v: 1,
          completionId: `done:${row.task_revision}`,
          completionKind: done.kind as "merged",
          status: "done",
        },
        row.updated_at,
      );
    dated.sort(
      (a, b) =>
        (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) ||
        timelineLifecycleRank(a.fact.kind) - timelineLifecycleRank(b.fact.kind) ||
        (factSourceId(a.fact) < factSourceId(b.fact)
          ? -1
          : factSourceId(a.fact) > factSourceId(b.fact)
            ? 1
            : 0),
    );
    // Each worker's first recorded start is marked (attempt numbers count workers at a step by it).
    const startedWorkers = new Set<string>();
    for (const entry of dated)
      if (entry.fact.kind === "worker_started" && !startedWorkers.has(entry.fact.workerId)) {
        startedWorkers.add(entry.fact.workerId);
        entry.fact = { ...entry.fact, firstAttempt: true };
      }
    dated.push({
      fact: {
        kind: "history_snapshot",
        v: 1,
        scope: "history-backfill",
        fields: {
          taskStatus: row.status,
          leadPhase: row.phase,
          blocker: state?.blocker ?? null,
          verification: state?.verification?.status ?? null,
          checkRunIds: state?.verification?.runIds ?? [],
          completion: done,
          result: state?.completion ?? null,
          workers: workers.map((worker) => ({
            id: worker.input?.id ?? null,
            stepIds: worker.input?.stepIds ?? [],
            dispatchState: worker.dispatchState ?? null,
            reviewState: worker.reviewState ?? null,
            attemptId: worker.attemptId ?? null,
          })),
        },
      },
      at: row.updated_at,
    });
    for (const { fact, at } of dated) {
      if (insertMigrationFact(db, row.task_id, row.generation, row.revision, fact, at)) facts += 1;
      else skipped += 1;
    }
  }
  return { facts, skipped };
}

// Some SQLite versions lost the JSON subtype of the aggregate in migrations 32 and 33.
// Repair upgrades that already wrote the arrays as strings, including fields migration 33 skipped.
function repairEncodedAssignmentLists(db: DatabaseSync): void {
  db.exec(`
    UPDATE orchestration_workflows SET state_json = json_set(state_json, '$.workers', json((
        SELECT json_group_array(json(json_remove(value, '$.input.dependsOn', '$.input.verificationRefs')))
        FROM (SELECT value FROM json_each(json_extract(state_json, '$.workers')) ORDER BY key)
      )))
      WHERE json_type(state_json, '$.workers') = 'text'
        AND CASE WHEN json_valid(json_extract(state_json, '$.workers'))
                 THEN json_type(json_extract(state_json, '$.workers')) = 'array' END;
    UPDATE orchestration_decisions SET payload_json = json_set(payload_json, '$.assignments', json((
        SELECT json_group_array(json(json_remove(value, '$.dependsOn', '$.verificationRefs')))
        FROM (SELECT value FROM json_each(json_extract(payload_json, '$.assignments')) ORDER BY key)
      )))
      WHERE json_type(payload_json, '$.assignments') = 'text'
        AND CASE WHEN json_valid(json_extract(payload_json, '$.assignments'))
                 THEN json_type(json_extract(payload_json, '$.assignments')) = 'array' END;
  `);
}

MIGRATIONS.push({
  version: 44,
  name: "history_backfill",
  up: (db) => {
    repairEncodedAssignmentLists(db);
    db.exec(HISTORY_LABEL_INDEX_DDL);
    migrateHistoryFacts(db);
  },
});

const INBOX_STATUSES = ["queued", "reading", "answered", "dropped"];

/**
 * Moves the last transcript copies of answer links into facts: a lead reply whose payload records
 * the decision it delivered and the messages it answered gets one `message_answered` fact per
 * answered message (recorded ids only; an existing fact for the same message and decision wins).
 * The answer kind is the inbox row's when its answer names the same decision; otherwise "plan"
 * when the payload records a revision, "reply" for a reply decision, else "other".
 */
function migrateReplyAnswers(db: DatabaseSync): number {
  const replies = db
    .prepare(
      `SELECT m.id, m.task_id, m.created_at, m.payload_json, r.generation, r.revision
       FROM task_messages m JOIN orchestration_runs r ON r.task_id = m.task_id
       WHERE json_array_length(m.payload_json, '$.answersMessageIds') > 0
         AND json_type(m.payload_json, '$.leadDecisionId') = 'text'
       ORDER BY m.seq`,
    )
    .all() as Array<{
    id: string;
    task_id: string;
    created_at: string;
    payload_json: string;
    generation: number;
    revision: number;
  }>;
  const inboxAnswer = db.prepare(
    "SELECT answer_json FROM task_inbox WHERE task_id = ? AND message_id = ?",
  );
  const action = db.prepare(
    "SELECT json_extract(payload_json, '$.action') AS action FROM orchestration_decisions WHERE task_id = ? AND decision_id = ?",
  );
  let facts = 0;
  for (const reply of replies) {
    const payload = JSON.parse(reply.payload_json) as {
      leadDecisionId: string;
      answersMessageIds: unknown[];
      planRevision?: unknown;
    };
    const decisionId = payload.leadDecisionId;
    const revision =
      typeof payload.planRevision === "number" && payload.planRevision > 0
        ? payload.planRevision
        : undefined;
    const decided = (action.get(reply.task_id, decisionId) as { action?: string } | undefined)
      ?.action;
    for (const messageId of payload.answersMessageIds) {
      if (typeof messageId !== "string" || !messageId) continue;
      const row = inboxAnswer.get(reply.task_id, messageId) as
        | { answer_json: string | null }
        | undefined;
      const recorded = row?.answer_json
        ? (JSON.parse(row.answer_json) as { kind?: string; decisionId?: string })
        : null;
      const kind =
        recorded?.decisionId === decisionId &&
        (recorded.kind === "reply" || recorded.kind === "plan" || recorded.kind === "other")
          ? recorded.kind
          : revision
            ? "plan"
            : decided === "reply" || decided === "confirm_no_changes"
              ? "reply"
              : "other";
      const written = writeMigrationFact(
        db,
        reply.task_id,
        reply.generation,
        reply.revision,
        {
          kind: "message_answered",
          v: 1,
          messageId,
          answer: { kind, decisionId, ...(revision ? { revision } : {}) },
          transcriptId: reply.id,
        },
        reply.created_at,
      );
      if (written === "inserted") facts += 1;
    }
  }
  return facts;
}

/**
 * Checks that `task_inbox` and the decision facts carry everything the saved `state.inbox` and
 * `state.lastDecision` recorded, then removes both from `state_json`. Any mismatch throws, so the
 * migration rolls back and the saved copies stay. Rules per saved inbox entry (with an id):
 * - its row exists with the same review binding (`reviewResultId`), or its transcript row is gone and the `inbox-backfill` snapshot holds it;
 * - a row untouched since the backfill (`updated_journal_id` null) has the backfilled status
 *   (a reading entry without the recorded lead turn went back to queued), and the same outcome
 *   and answer decision id;
 * - a row the runtime changed since may have moved on, but never back: a queued/reading entry
 *   may now be any status; an answered or dropped one keeps that status.
 * A saved `lastDecision` needs a `decision_accepted` or `decision_summary` fact for the task.
 * Tasks without a run row cannot hold facts (migrations 42/43 counted them as skipped): their
 * saved JSON is left as it is, since nothing else holds that evidence; the result counts them
 * as `kept`. Answered = a `message_answered` fact exists (no transcript payload is read later).
 */
export function retireStateInbox(db: DatabaseSync): { stripped: number; kept: number } {
  const workflows = db
    .prepare(
      `SELECT w.task_id, w.state_json, r.generation FROM orchestration_workflows w
       LEFT JOIN orchestration_runs r ON r.task_id = w.task_id
       WHERE json_type(w.state_json, '$.inbox') IS NOT NULL OR json_type(w.state_json, '$.lastDecision') IS NOT NULL`,
    )
    .all() as Array<{ task_id: string; state_json: string; generation: number | null }>;
  const row = db.prepare(
    "SELECT status, outcome_json, answer_json, review_result_id, updated_journal_id FROM task_inbox WHERE task_id = ? AND message_id = ?",
  );
  const message = db.prepare("SELECT 1 FROM task_messages WHERE id = ? AND task_id = ?");
  const snapshot = db.prepare(
    "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'history_snapshot' AND source_id = 'inbox-backfill'",
  );
  const decided = db.prepare(
    "SELECT 1 FROM orchestration_journal WHERE task_id = ? AND kind IN ('decision_accepted', 'decision_summary') AND schema_version > 0 LIMIT 1",
  );
  const strip = db.prepare(
    "UPDATE orchestration_workflows SET state_json = json_remove(state_json, '$.inbox', '$.lastDecision') WHERE task_id = ?",
  );
  const problems: string[] = [];
  let stripped = 0;
  let kept = 0;
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const workflow of workflows) {
    if (workflow.generation === null) {
      kept += 1;
      continue;
    }
    const state = JSON.parse(workflow.state_json) as {
      inbox?: unknown;
      lastDecision?: unknown;
      sessionRestarts?: Record<
        string,
        { generation?: number; leadTurn?: { messageIds?: string[] } }
      >;
    };
    const before = problems.length;
    const fail = (why: string) => problems.push(`${workflow.task_id}: ${why}`);
    const inbox = Array.isArray(state.inbox) ? (state.inbox as LegacyInboxMessage[]) : [];
    const marker = state.sessionRestarts?.supervisor;
    const claimed =
      marker?.leadTurn && marker.generation === workflow.generation
        ? (marker.leadTurn.messageIds ?? [])
        : [];
    const snapped = snapshot.get(workflow.task_id) as { payload_json: string } | undefined;
    const snappedIds = new Set(
      snapped
        ? (
            (JSON.parse(snapped.payload_json) as { fields?: { inbox?: Array<{ id?: string }> } })
              .fields?.inbox ?? []
          ).map((item) => item?.id)
        : [],
    );
    for (const item of inbox) {
      if (!item?.id) continue;
      const found = row.get(workflow.task_id, item.id) as
        | {
            status: string;
            outcome_json: string | null;
            answer_json: string | null;
            review_result_id: string | null;
            updated_journal_id: number | null;
          }
        | undefined;
      if (!found) {
        if (!message.get(item.id, workflow.task_id) && snappedIds.has(item.id)) continue;
        fail(`inbox message ${item.id} has no task_inbox row`);
        continue;
      }
      let saved = INBOX_STATUSES.includes(item.status ?? "") ? item.status! : "queued";
      if (saved === "reading" && !claimed.includes(item.id)) saved = "queued";
      const outcome = found.outcome_json ? JSON.parse(found.outcome_json) : null;
      const answer = found.answer_json
        ? (JSON.parse(found.answer_json) as { decisionId?: string })
        : null;
      // The review a message was bound to never changes after it is posted.
      if ((item.reviewResultId ?? null) !== found.review_result_id)
        fail(`inbox message ${item.id} review binding differs`);
      if (found.updated_journal_id === null) {
        if (found.status !== saved)
          fail(`inbox message ${item.id} is ${found.status}, saved as ${saved}`);
        if (!same(outcome, item.outcome)) fail(`inbox message ${item.id} outcome differs`);
        if (answer?.decisionId !== (item.answer as { decisionId?: string } | undefined)?.decisionId)
          fail(`inbox message ${item.id} answer differs`);
      } else if ((saved === "answered" || saved === "dropped") && found.status !== saved)
        fail(`inbox message ${item.id} went from ${saved} to ${found.status}`);
    }
    if (state.lastDecision && !decided.get(workflow.task_id))
      fail("lastDecision has no decision fact");
    if (problems.length > before) continue;
    strip.run(workflow.task_id);
    stripped += 1;
  }
  if (problems.length)
    throw new Error(
      `Migration 45 parity check failed; nothing was changed:\n${problems.slice(0, 20).join("\n")}`,
    );
  return { stripped, kept };
}

MIGRATIONS.push({
  version: 45,
  name: "retire_state_inbox_last_decision",
  up: (db) => {
    const answers = migrateReplyAnswers(db);
    const { stripped, kept } = retireStateInbox(db);
    migrationHooks.onRetired?.({ answers, stripped, kept });
  },
});

/**
 * One owner for permission changes (migration 46): the typed `permission_changed` fact. Every
 * untyped row must have its typed fact (keyed by the row id as `changeId`, same levels), and
 * every question a change answered must point at an untyped row of its own task; otherwise
 * nothing changes. Then each question's `reply_json.permissionChange` is remapped to the typed
 * fact's journal id and the untyped rows are removed.
 */
export function retireUntypedPermissionRows(db: DatabaseSync): {
  remapped: number;
  removed: number;
} {
  const legacy = db
    .prepare(
      "SELECT id, task_id, payload_json, created_at FROM orchestration_journal WHERE kind = 'permission_changed' AND schema_version = 0 ORDER BY id",
    )
    .all() as Array<{ id: number; task_id: string; payload_json: string; created_at: string }>;
  const typed = db.prepare(
    "SELECT id, payload_json, created_at FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' AND schema_version > 0 AND json_extract(payload_json, '$.changeId') = ?",
  );
  const problems: string[] = [];
  const target = new Map<number, { taskId: string; typedId: number }>();
  const retimed: Array<{ id: number; at: string }> = [];
  for (const row of legacy) {
    const fact = typed.get(row.task_id, String(row.id)) as
      | { id: number; payload_json: string; created_at: string }
      | undefined;
    let levels: { from?: unknown; to?: unknown } = {};
    try {
      levels = JSON.parse(row.payload_json);
    } catch {
      problems.push(`permission row ${row.id}: unreadable payload`);
      continue;
    }
    if (!fact) {
      problems.push(`permission row ${row.id} (task ${row.task_id}): no typed fact`);
      continue;
    }
    let parsed: { from?: unknown; to?: unknown };
    try {
      parsed = JSON.parse(fact.payload_json);
    } catch {
      problems.push(`permission row ${row.id} (task ${row.task_id}): unreadable typed fact`);
      continue;
    }
    if (parsed.from !== levels.from || parsed.to !== levels.to) {
      problems.push(`permission row ${row.id} (task ${row.task_id}): levels differ from its fact`);
      continue;
    }
    target.set(Number(row.id), { taskId: row.task_id, typedId: Number(fact.id) });
    // The card's time was the untyped row's; the typed fact keeps it.
    if (fact.created_at !== row.created_at)
      retimed.push({ id: Number(fact.id), at: row.created_at });
  }
  const references = db
    .prepare(
      "SELECT id, task_id, json_extract(reply_json, '$.permissionChange') AS change FROM interactions WHERE json_extract(reply_json, '$.permissionChange') IS NOT NULL ORDER BY id",
    )
    .all() as Array<{ id: string; task_id: string; change: number }>;
  for (const reference of references) {
    const mapped = target.get(Number(reference.change));
    if (!mapped || mapped.taskId !== reference.task_id)
      problems.push(
        `interaction ${reference.id}: permission change ${reference.change} has no untyped row of its task`,
      );
  }
  if (problems.length)
    throw new Error(
      `Migration 46 permission parity check failed; nothing was changed:\n${problems.slice(0, 20).join("\n")}`,
    );
  const remap = db.prepare(
    "UPDATE interactions SET reply_json = json_set(reply_json, '$.permissionChange', ?) WHERE id = ?",
  );
  for (const reference of references)
    remap.run(target.get(Number(reference.change))!.typedId, reference.id);
  const retime = db.prepare("UPDATE orchestration_journal SET created_at = ? WHERE id = ?");
  for (const { id, at } of retimed) retime.run(at, id);
  const removed = db
    .prepare(
      "DELETE FROM orchestration_journal WHERE kind = 'permission_changed' AND schema_version = 0",
    )
    .run();
  return { remapped: references.length, removed: Number(removed.changes) };
}

MIGRATIONS.push({
  version: 46,
  name: "one_owner_per_kind",
  up: (db) => {
    retireUntypedPermissionRows(db);
  },
});

/** JSON with object keys sorted, so equal values compare equal whatever their key order. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : inner,
  );
}

function parsedOrNull<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/**
 * One owner for decision content and plan revision history (migration 47), checked for parity
 * before anything is removed:
 * - Each `orchestration_decisions` row must have its `decision_accepted` fact (same action; a body
 *   it already carries must equal the row's payload) and a payload whose generation is the row's.
 *   The fact gets the payload as its body (`decision`), the row gets `payload_hash` (the same
 *   `decisionPayloadHash` the runtime uses), and `payload_json` is dropped.
 * - Each saved workflow's `planRevisions` must equal its `plan_revised` facts one to one: revision
 *   number, decision id, steps (normalized as facts store them), requests scheduled, dropped step
 *   ids (entries without an id skipped, as in 43), titles where the fact already records them, and
 *   the reason its decision recorded. Each fact then records its dropped steps' saved titles.
 *   Each fact takes its revision's saved time; the state keeps `latestRevision` (the current
 *   revision's number and decision) instead of the history. A workflow without a run row cannot
 *   hold facts: it is left as it is and counted as kept.
 * Any mismatch throws and the migration's transaction rolls back with nothing changed.
 */
export function retireDuplicateHistory(db: DatabaseSync): {
  bodies: number;
  hashed: number;
  stripped: number;
  kept: number;
} {
  const problems: string[] = [];
  // Decisions: identity and approval stay; content moves to the fact.
  const decisions = db
    .prepare(
      "SELECT task_id, decision_id, generation, payload_json FROM orchestration_decisions ORDER BY task_id, revision, decision_id",
    )
    .all() as Array<{
    task_id: string;
    decision_id: string;
    generation: number;
    payload_json: string;
  }>;
  const accepted = db.prepare(
    "SELECT id, payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'decision_accepted' AND schema_version > 0 AND source_id = ?",
  );
  const bodies: Array<{ factId: number; body: string }> = [];
  const hashes: Array<{ taskId: string; decisionId: string; hash: string }> = [];
  for (const row of decisions) {
    const label = `decision ${row.decision_id} (task ${row.task_id})`;
    const payload = parsedOrNull<Record<string, unknown>>(row.payload_json);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      problems.push(`${label}: unreadable payload`);
      continue;
    }
    const fact = accepted.get(row.task_id, row.decision_id) as
      | { id: number; payload_json: string }
      | undefined;
    if (!fact) {
      problems.push(`${label}: no decision_accepted fact`);
      continue;
    }
    const parsed = parsedOrNull<{ action?: unknown; reason?: unknown; decision?: unknown }>(
      fact.payload_json,
    );
    if (!parsed) {
      problems.push(`${label}: unreadable decision_accepted fact`);
      continue;
    }
    if (parsed.action !== String(payload.action ?? "")) {
      problems.push(`${label}: action differs from its fact`);
      continue;
    }
    if (payload.generation !== row.generation) {
      problems.push(`${label}: payload generation differs from the row`);
      continue;
    }
    if (parsed.decision !== undefined && sortedJson(parsed.decision) !== sortedJson(payload)) {
      problems.push(`${label}: fact body differs from the payload`);
      continue;
    }
    if (parsed.decision === undefined)
      bodies.push({ factId: Number(fact.id), body: row.payload_json });
    hashes.push({
      taskId: row.task_id,
      decisionId: row.decision_id,
      hash: decisionPayloadHash(payload),
    });
  }
  // Plan revisions: the facts are the history; the state keeps the current revision.
  const workflows = db
    .prepare(
      `SELECT w.task_id, w.state_json, r.task_id AS run FROM orchestration_workflows w
       LEFT JOIN orchestration_runs r ON r.task_id = w.task_id ORDER BY w.task_id`,
    )
    .all() as Array<{ task_id: string; state_json: string; run: string | null }>;
  const revisedFacts = db.prepare(
    "SELECT id, created_at, payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'plan_revised' AND schema_version > 0 ORDER BY json_extract(payload_json, '$.revision'), id",
  );
  const factReason = db.prepare(
    "SELECT json_extract(payload_json, '$.reason') AS reason FROM orchestration_journal WHERE task_id = ? AND kind = 'decision_accepted' AND schema_version > 0 AND source_id = ?",
  );
  const steps = z.array(LeadStepSchema);
  const retimed: Array<{ id: number; at: string }> = [];
  const titled: Array<{ id: number; dropped: string }> = [];
  const latest: Array<{ taskId: string; value: string }> = [];
  let kept = 0;
  for (const workflow of workflows) {
    const state = parsedOrNull<{ planRevisions?: unknown }>(workflow.state_json);
    if (!state || typeof state !== "object") {
      problems.push(`workflow ${workflow.task_id}: unreadable state`);
      continue;
    }
    if (!("planRevisions" in state)) continue;
    if (workflow.run === null) {
      kept += 1;
      continue;
    }
    const saved = Array.isArray(state.planRevisions)
      ? (state.planRevisions as Array<{
          decisionId?: unknown;
          steps?: unknown;
          createdAt?: unknown;
          reason?: unknown;
          messageIds?: unknown;
          dropped?: Array<{ id?: unknown; title?: unknown }>;
        }>)
      : null;
    if (!saved) {
      problems.push(`workflow ${workflow.task_id}: planRevisions is not a list`);
      continue;
    }
    const facts = (
      revisedFacts.all(workflow.task_id) as Array<{
        id: number;
        created_at: string;
        payload_json: string;
      }>
    ).map((row) => ({ ...row, fact: parsedOrNull<Record<string, unknown>>(row.payload_json) }));
    if (facts.length !== saved.length) {
      problems.push(
        `workflow ${workflow.task_id}: ${saved.length} saved plan revisions, ${facts.length} plan_revised facts`,
      );
      continue;
    }
    saved.forEach((revision, index) => {
      const label = `workflow ${workflow.task_id} revision ${index + 1}`;
      const { fact, id, created_at } = facts[index]!;
      const normalized = steps.safeParse(revision?.steps);
      if (!fact) {
        problems.push(`${label}: unreadable plan_revised fact`);
        return;
      }
      if (!normalized.success) {
        problems.push(`${label}: saved steps are not readable`);
        return;
      }
      // Entries without an id are skipped, as migration 43 skipped them.
      const dropped = (Array.isArray(revision.dropped) ? revision.dropped : []).flatMap((step) =>
        step?.id ? [{ id: String(step.id), title: String(step.title ?? step.id) }] : [],
      );
      const differs =
        fact.revision !== index + 1
          ? "revision number"
          : fact.decisionId !== revision.decisionId
            ? "decision id"
            : sortedJson(fact.steps) !== sortedJson(normalized.data)
              ? "steps"
              : sortedJson(fact.messageIds) !==
                  sortedJson(Array.isArray(revision.messageIds) ? revision.messageIds : [])
                ? "messageIds"
                : sortedJson(fact.droppedStepIds) !== sortedJson(dropped.map((step) => step.id))
                  ? "dropped steps"
                  : fact.dropped !== undefined && sortedJson(fact.dropped) !== sortedJson(dropped)
                    ? "dropped step titles"
                    : typeof revision.reason === "string" &&
                        revision.reason !==
                          (
                            factReason.get(workflow.task_id, String(revision.decisionId)) as
                              | { reason: string | null }
                              | undefined
                          )?.reason
                      ? "reason"
                      : null;
      if (differs) {
        problems.push(`${label}: ${differs} differ from its plan_revised fact`);
        return;
      }
      if (typeof revision.createdAt === "string" && revision.createdAt !== created_at)
        retimed.push({ id: Number(id), at: revision.createdAt });
      // The fact records its dropped steps' titles (as saved) from now on.
      if (fact.dropped === undefined)
        titled.push({ id: Number(id), dropped: JSON.stringify(dropped) });
    });
    const last = saved.at(-1);
    latest.push({
      taskId: workflow.task_id,
      value: JSON.stringify(
        last ? { revision: saved.length, decisionId: String(last.decisionId) } : null,
      ),
    });
  }
  if (problems.length)
    throw new Error(
      `Migration 47 parity check failed; nothing was changed:\n${problems.slice(0, 20).join("\n")}`,
    );
  const setBody = db.prepare(
    "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.decision', json(?)) WHERE id = ?",
  );
  for (const { factId, body } of bodies) setBody.run(body, factId);
  const setHash = db.prepare(
    "UPDATE orchestration_decisions SET payload_hash = ? WHERE task_id = ? AND decision_id = ?",
  );
  for (const { taskId, decisionId, hash } of hashes) setHash.run(hash, taskId, decisionId);
  const retime = db.prepare("UPDATE orchestration_journal SET created_at = ? WHERE id = ?");
  for (const { id, at } of retimed) retime.run(at, id);
  const setDropped = db.prepare(
    "UPDATE orchestration_journal SET payload_json = json_set(payload_json, '$.dropped', json(?)) WHERE id = ?",
  );
  for (const { id, dropped } of titled) setDropped.run(dropped, id);
  const strip = db.prepare(
    "UPDATE orchestration_workflows SET state_json = json_set(json_remove(state_json, '$.planRevisions'), '$.latestRevision', json(?)) WHERE task_id = ?",
  );
  for (const { taskId, value } of latest) strip.run(value, taskId);
  return { bodies: bodies.length, hashed: hashes.length, stripped: latest.length, kept };
}

MIGRATIONS.push({
  version: 47,
  name: "one_owner_plan_revisions_and_decisions",
  up: (db) => {
    db.exec("ALTER TABLE orchestration_decisions ADD COLUMN payload_hash TEXT NOT NULL DEFAULT ''");
    const result = retireDuplicateHistory(db);
    db.exec(`
      DROP INDEX IF EXISTS orchestration_decisions_complete;
      ALTER TABLE orchestration_decisions DROP COLUMN payload_json;
      ${DECISION_COMPLETE_INDEX_DDL}
    `);
    migrationHooks.onOwned?.(result);
  },
});

/**
 * Retires the saved routing field `next` (Phase 3): what can start is decided from current facts.
 * Each saved value becomes the facts that resume the same work: "implementation" keeps the lead's
 * selected step (`stepId`, or the step it was running), "verification" marks the completion checks
 * as pending again, and every other value clears the selection. Nothing else changes and no
 * history is written.
 */
export function retireSavedRouting(db: DatabaseSync): number {
  const rows = db
    .prepare("SELECT task_id, state_json FROM orchestration_workflows")
    .all() as Array<{ task_id: string; state_json: string }>;
  const save = db.prepare("UPDATE orchestration_workflows SET state_json = ? WHERE task_id = ?");
  let changed = 0;
  for (const row of rows) {
    const state = JSON.parse(row.state_json) as Record<string, unknown> & {
      next?: string;
      stepId?: string | null;
      plan?: Array<{ id: string; status: string }>;
      verification?: { status: string };
    };
    if (!("next" in state)) continue;
    const { next } = state;
    delete state.next;
    if (next === "implementation")
      state.stepId ??= state.plan?.find((step) => step.status === "running")?.id ?? null;
    else state.stepId = null;
    if (next === "verification" && state.verification) state.verification.status = "not_run";
    save.run(JSON.stringify(state), row.task_id);
    changed++;
  }
  return changed;
}

MIGRATIONS.push({
  version: 48,
  name: "retire_saved_routing",
  up: (db) => {
    retireSavedRouting(db);
  },
});

MIGRATIONS.push({
  version: 49,
  name: "project_agent_fallback",
  up: (db) => {
    db.exec(
      `ALTER TABLE projects ADD COLUMN agent_fallback_json TEXT NOT NULL DEFAULT '{"enabled":true,"order":[]}'`,
    );
  },
});

MIGRATIONS.push({
  version: 50,
  name: "project_secret_file_hiding",
  up: (db) => {
    db.exec("ALTER TABLE projects ADD COLUMN hide_secret_files INTEGER NOT NULL DEFAULT 0");
  },
});

MIGRATIONS.push({
  version: 51,
  name: "task_attachments",
  up: (db) => {
    db.exec(`
      CREATE TABLE task_attachments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        message_id TEXT REFERENCES task_messages(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        initial_page INTEGER,
        bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        CHECK ((task_id IS NULL) = (message_id IS NULL))
      );
      CREATE INDEX idx_attachments_task_message ON task_attachments(task_id, message_id);
    `);
  },
});

MIGRATIONS.push({
  version: 52,
  name: "provider_usage",
  up: (db) => {
    db.exec(`
      CREATE TABLE provider_usage_records (
        source_id TEXT PRIMARY KEY,
        recorded_at INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        agent_id TEXT,
        role TEXT NOT NULL,
        runtime TEXT NOT NULL,
        model TEXT,
        billing TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        estimated_cost_nanos INTEGER,
        rates_json TEXT
      );
      CREATE INDEX idx_provider_usage_runtime_time ON provider_usage_records(runtime, recorded_at);
      CREATE TABLE provider_usage_checkpoints (
        session_key TEXT PRIMARY KEY,
        tokens_json TEXT NOT NULL
      );
    `);
  },
});

MIGRATIONS.push({
  version: 53,
  name: "provider_allowances",
  up: (db) => {
    db.exec(`
      CREATE TABLE provider_allowances (
        runtime TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        metric TEXT NOT NULL,
        limit_units INTEGER NOT NULL,
        refilled_after INTEGER NOT NULL,
        PRIMARY KEY (runtime, project_id, model, metric)
      );
      CREATE INDEX idx_provider_usage_runtime_project ON provider_usage_records(runtime, project_id);
    `);
  },
});

MIGRATIONS.push({
  version: 54,
  name: "provider_allowance_enforcement",
  up: (db) => {
    // NULL: a reporting-only cost limit whose history predates enforcement.
    db.exec("ALTER TABLE provider_allowances ADD COLUMN enforced_after INTEGER");
  },
});

MIGRATIONS.push({
  version: 55,
  name: "opencode_installations",
  up: (db) => {
    const columns = db.prepare("PRAGMA table_info(runtime_profiles)").all();
    if (!columns.some((column) => column.name === "opencode_json"))
      db.exec("ALTER TABLE runtime_profiles ADD COLUMN opencode_json TEXT;");
  },
});

MIGRATIONS.push({
  version: 56,
  name: "project_agent_access",
  up: (db) => {
    // Per-project switches narrowing agents' access; {} means the open defaults.
    const columns = db.prepare("PRAGMA table_info(projects)").all();
    if (!columns.some((column) => column.name === "agent_access_json"))
      db.exec("ALTER TABLE projects ADD COLUMN agent_access_json TEXT NOT NULL DEFAULT '{}'");
  },
});

MIGRATIONS.push({
  version: 57,
  name: "project_worktree_retention_follows_kith",
  up: (db) => {
    // NULL: the project keeps the Kith-wide number of task folders. A project that had changed
    // the old default of 10 keeps its own number.
    db.exec(`
      ALTER TABLE projects ADD COLUMN worktree_keep INTEGER;
      UPDATE projects SET worktree_keep = worktree_retention WHERE worktree_retention != 10;
      ALTER TABLE projects DROP COLUMN worktree_retention;
      ALTER TABLE projects RENAME COLUMN worktree_keep TO worktree_retention;
    `);
  },
});

MIGRATIONS.push({
  version: 58,
  name: "pages",
  up: (db) => {
    // A page is not a task: its own tables. Removing a project keeps its pages, with no project.
    db.exec(`
      CREATE TABLE pages (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        runtime TEXT NOT NULL CHECK (runtime IN ('codex', 'claude')),
        model TEXT NOT NULL,
        reasoning TEXT,
        status TEXT NOT NULL DEFAULT 'idle'
          CHECK (status IN ('idle', 'working', 'needs_you', 'interrupted')),
        native_session TEXT,
        session_identity TEXT,
        usage_hold_until TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_pages_project ON pages(project_id);
      CREATE TABLE page_folders (
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        PRIMARY KEY (page_id, path)
      );
      CREATE TABLE page_versions (
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        n INTEGER NOT NULL CHECK (n > 0),
        what_changed TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        script_error TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (page_id, n)
      );
      CREATE TABLE page_messages (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        text TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('queued', 'reading', 'streaming', 'done', 'failed', 'interrupted')),
        part_json TEXT,
        version_n INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_page_messages_page ON page_messages(page_id);
      CREATE TABLE page_secret_overrides (
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        value_sha256 TEXT NOT NULL,
        PRIMARY KEY (page_id, value_sha256)
      );
    `);
  },
});

MIGRATIONS.push({
  version: 59,
  name: "page_version_changes",
  up: (db) => {
    // Which sections each version added, removed or changed, and each section's hash to compare
    // the next version with; both null on versions saved before.
    db.exec(`
      ALTER TABLE page_versions ADD COLUMN changed_json TEXT;
      ALTER TABLE page_versions ADD COLUMN sections_json TEXT;
    `);
  },
});

MIGRATIONS.push({
  version: 60,
  name: "page_message_parts",
  up: (db) => {
    // A message carries several comments on parts of the page. A message stored with one part
    // becomes one comment: the part, with the message's text as the comment.
    db.exec(`
      ALTER TABLE page_messages ADD COLUMN parts_json TEXT NOT NULL DEFAULT '[]';
      UPDATE page_messages
        SET parts_json = json_array(json_object('part', json(part_json), 'comment', text))
        WHERE part_json IS NOT NULL;
      ALTER TABLE page_messages DROP COLUMN part_json;
    `);
  },
});

MIGRATIONS.push({
  version: 61,
  name: "page_attachments",
  up: (db) => {
    // Files the user attached to page messages. `page_id` and `message_id` null: uploaded before
    // the page exists; `message_id` null: uploaded for the page, not sent yet. `file` is the name
    // Kith stored it under; `name` is only shown.
    db.exec(`
      CREATE TABLE page_attachments (
        id TEXT PRIMARY KEY,
        page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
        message_id TEXT REFERENCES page_messages(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        file TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_page_attachments_page ON page_attachments(page_id);
      CREATE INDEX idx_page_attachments_message ON page_attachments(message_id);
    `);
  },
});

MIGRATIONS.push({
  version: 62,
  name: "page_skills",
  up: (db) => {
    // Skills that come with Kith and are not edited in place (the page skills), and each
    // project's skills for new pages (null: never set, the built-in page skills).
    const has = (table: string, column: string) =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((row) => row.name === column);
    if (!has("skills", "built_in"))
      db.exec("ALTER TABLE skills ADD COLUMN built_in INTEGER NOT NULL DEFAULT 0");
    if (!has("projects", "page_skill_defaults_json"))
      db.exec("ALTER TABLE projects ADD COLUMN page_skill_defaults_json TEXT");
  },
});

// 63 is Pages M3's: the page version a task started from.
MIGRATIONS.push({
  version: 63,
  name: "task_page_links",
  up: `
    -- The page version a task started from. No reference to pages: a page may be deleted later,
    -- and the task keeps its link record (shown as "page deleted").
    CREATE TABLE task_page_links (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      page_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      sections_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `,
});

MIGRATIONS.push({
  version: 64,
  name: "page_version_rest",
  up: (db) => {
    // The hash of a version with its sections taken out, to tell when what lies outside every
    // section changed; null on versions saved before.
    db.exec("ALTER TABLE page_versions ADD COLUMN rest_sha256 TEXT");
  },
});

MIGRATIONS.push({
  version: 65,
  name: "page_libraries",
  up: (db) => {
    // Settings → Pages → Libraries. A row per library the user added (`release_json`: its current
    // release; `removed`: hidden from new pages, kept while a page version uses it), and per
    // built-in library the user turned off or on (`built_in` = 1, no release). Each version keeps
    // the library releases it was published with (`libraries_json`; null on versions saved before:
    // the built-in ones). A Kith message in a page's Chat may carry an agent's library request.
    // Safe to run again (like 62): every step checks first.
    const has = (table: string, column: string) =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((row) => row.name === column);
    db.exec(`
      CREATE TABLE IF NOT EXISTS page_libraries (
        id TEXT PRIMARY KEY,
        built_in INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        removed INTEGER NOT NULL DEFAULT 0,
        source TEXT CHECK (source IS NULL OR source IN ('npm', 'file')),
        release_json TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    if (!has("page_versions", "libraries_json"))
      db.exec("ALTER TABLE page_versions ADD COLUMN libraries_json TEXT");
    if (!has("page_messages", "library_request_json"))
      db.exec("ALTER TABLE page_messages ADD COLUMN library_request_json TEXT");
  },
});

// 66: Pages M4 (tasks make pages); 65 and 67: Pages M5. Built on parallel branches, merged in
// this order. The runner applies by the set of applied versions, so a database that got 65 and 67
// before 66 still runs 66.
MIGRATIONS.push({
  version: 66,
  name: "task_pages",
  up: (db) => {
    // The task (and its step) whose agent made the page; null for a page made in Pages. No
    // reference to tasks: a task deleted later leaves its pages, which keep the id.
    const has = (column: string) =>
      db
        .prepare("PRAGMA table_info(pages)")
        .all()
        .some((row) => row.name === column);
    if (!has("task_id")) db.exec("ALTER TABLE pages ADD COLUMN task_id TEXT");
    if (!has("step_id")) db.exec("ALTER TABLE pages ADD COLUMN step_id TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS idx_pages_task ON pages(task_id)");
  },
});

MIGRATIONS.push({
  version: 67,
  name: "task_page_link_dismissed",
  up: (db) => {
    // The page version whose "a running task uses an older version" notice the user left alone
    // (Leave the task as it is); the notice comes back with a newer version.
    const has = db
      .prepare("PRAGMA table_info(task_page_links)")
      .all()
      .some((row) => row.name === "dismissed_version");
    if (!has) db.exec("ALTER TABLE task_page_links ADD COLUMN dismissed_version INTEGER");
  },
});

MIGRATIONS.push({
  version: 68,
  name: "page_runtimes",
  foreignKeysOff: true,
  up: (db) => {
    // OpenCode and pi make pages too. SQLite cannot change a CHECK in place: the table is made again
    // from its current definition (with the columns later migrations added), with the new list,
    // and its rows and indexes are kept. Its messages, versions and folders keep referring to it.
    const table = db
      .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'pages'")
      .get() as { sql: string } | undefined;
    const check = /CHECK \(runtime IN \([^)]*\)\)/;
    if (!table || !check.test(table.sql)) throw new Error("The pages table has no runtime check.");
    // Views are checked against the schema while the table is renamed: set aside, made again.
    const views = db
      .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'view' AND sql IS NOT NULL")
      .all() as Array<{ name: string; sql: string }>;
    for (const view of views) db.exec(`DROP VIEW "${view.name.replaceAll('"', '""')}"`);
    // Its indexes and triggers go with the old table: made again on the new one.
    const attached = (
      db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type IN ('index', 'trigger') AND tbl_name = 'pages' AND sql IS NOT NULL",
        )
        .all() as Array<{ sql: string }>
    ).map((row) => row.sql);
    const next = table.sql
      .replace(/^CREATE TABLE "?pages"?/, "CREATE TABLE pages_next")
      .replace(check, "CHECK (runtime IN ('codex', 'claude', 'opencode', 'pi'))");
    db.exec(next);
    // Rows keep their rowids: the table's own order, and references checked by row stay the same.
    const columns = (db.prepare("PRAGMA table_info(pages)").all() as Array<{ name: string }>)
      .map((column) => `"${column.name.replaceAll('"', '""')}"`)
      .join(", ");
    db.exec(`INSERT INTO pages_next (rowid, ${columns}) SELECT rowid, ${columns} FROM pages`);
    db.exec("DROP TABLE pages");
    db.exec("ALTER TABLE pages_next RENAME TO pages");
    for (const sql of attached) db.exec(sql);
    for (const view of views) db.exec(view.sql);
  },
});

MIGRATIONS.push({
  version: 69,
  name: "page_needs_bigger_model",
  up: (db) => {
    // The last turn did not start or fit in the model's context: the page asks for another model.
    const has = db
      .prepare("PRAGMA table_info(pages)")
      .all()
      .some((row) => row.name === "needs_bigger_model");
    if (!has) db.exec("ALTER TABLE pages ADD COLUMN needs_bigger_model INTEGER NOT NULL DEFAULT 0");
  },
});

MIGRATIONS.push({
  version: 70,
  name: "page_access",
  up: (db) => {
    const has = (table: string, column: string) =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((row) => (row as { name: string }).name === column);
    // Which websites the page's agent may open; every page asks about each new site at first.
    if (!has("pages", "websites_mode"))
      db.exec(
        "ALTER TABLE pages ADD COLUMN websites_mode TEXT NOT NULL DEFAULT 'ask' CHECK (websites_mode IN ('ask', 'none', 'any'))",
      );
    // The user's "for this page" answers: sites allowed or denied, folders denied (the folders
    // allowed are page_folders).
    db.exec(`
      CREATE TABLE IF NOT EXISTS page_access (
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('site', 'folder')),
        value TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('allow', 'deny')),
        PRIMARY KEY (page_id, kind, value)
      );
    `);
    // Kith's note of an "Always" answer: where the rule was saved.
    if (!has("page_messages", "saved_rule_json"))
      db.exec("ALTER TABLE page_messages ADD COLUMN saved_rule_json TEXT");
  },
});

MIGRATIONS.push({
  version: 71,
  name: "page_settings",
  up: (db) => {
    const has = (column: string) =>
      db
        .prepare("PRAGMA table_info(pages)")
        .all()
        .some((row) => (row as { name: string }).name === column);
    // "Look here first": the paths chosen on New page, editable later (pages made before: none).
    if (!has("point_at_json"))
      db.exec("ALTER TABLE pages ADD COLUMN point_at_json TEXT NOT NULL DEFAULT '[]'");
    // The skills chosen for the page, by id; null for a page made before (its copies are named).
    if (!has("skill_ids_json")) db.exec("ALTER TABLE pages ADD COLUMN skill_ids_json TEXT");
  },
});

MIGRATIONS.push({
  version: 72,
  name: "page_draft_cards",
  up: (db) => {
    const has = db
      .prepare("PRAGMA table_info(page_messages)")
      .all()
      .some((row) => (row as { name: string }).name === "draft_json");
    // Kith's card of a draft the agent left unpublished (Preview, Publish, Discard).
    if (!has) db.exec("ALTER TABLE page_messages ADD COLUMN draft_json TEXT");
  },
});

MIGRATIONS.push({
  version: 73,
  name: "skill_roles",
  up: (db) => {
    // The roles a skill is for (lead, worker, helper); NULL: every role, as before.
    const has = db
      .prepare("PRAGMA table_info(skills)")
      .all()
      .some((row) => (row as { name: string }).name === "roles_json");
    if (!has) db.exec("ALTER TABLE skills ADD COLUMN roles_json TEXT");
  },
});

MIGRATIONS.push({
  version: 74,
  name: "worktree_removed_at",
  up: (db) => {
    // When a task's folder was removed (cleaned up); NULL for folders removed before.
    const has = db
      .prepare("PRAGMA table_info(worktrees)")
      .all()
      .some((row) => (row as { name: string }).name === "removed_at");
    if (!has) db.exec("ALTER TABLE worktrees ADD COLUMN removed_at TEXT");
  },
});

MIGRATIONS.push({
  version: 75,
  name: "worktree_removed_outputs",
  up: (db) => {
    // What a task's folder held when it was removed: its produced files (not tool caches), and how
    // many of them never reached the project. NULL for folders removed before (unknown).
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(worktrees)")
        .all()
        .map((row) => (row as { name: string }).name),
    );
    if (!columns.has("removed_outputs"))
      db.exec("ALTER TABLE worktrees ADD COLUMN removed_outputs INTEGER");
    if (!columns.has("removed_unplaced"))
      db.exec("ALTER TABLE worktrees ADD COLUMN removed_unplaced INTEGER");
  },
});

MIGRATIONS.push({
  version: 76,
  name: "task_page_links_questions",
  up: (db) => {
    // The page's open questions as the task's prompt carried them ([{id,text}]), which the lead's
    // first plan must ask or settle, and the page's words (everything the draft took from the page
    // or Kith wrote, normalized), which a settled question's because may not quote. Recorded when
    // the task is made: the page may be deleted later. NULL for tasks made before (no check).
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(task_page_links)")
        .all()
        .map((row) => (row as { name: string }).name),
    );
    if (!columns.has("questions_json"))
      db.exec("ALTER TABLE task_page_links ADD COLUMN questions_json TEXT");
    if (!columns.has("page_words"))
      db.exec("ALTER TABLE task_page_links ADD COLUMN page_words TEXT");
  },
});

MIGRATIONS.push({
  version: 77,
  name: "pages_without_kind",
  up: (db) => {
    // Pages have no kind any more: the agent designs each page for the request.
    const has = db
      .prepare("PRAGMA table_info(pages)")
      .all()
      .some((row) => (row as { name: string }).name === "kind");
    if (has) db.exec("ALTER TABLE pages DROP COLUMN kind");
  },
});
