import {
  type AgentFallback,
  type AssignmentAttemptFailure,
  AssignmentAttemptFailureSchema,
  type AssignmentInput,
  AssignmentInputSchema,
  type AssignmentReport,
  AssignmentReportSchema,
  type EnginePolicy,
  EnginePolicySchema,
  type EventEnvelope,
  HarnessError,
  type LeadDecision,
  LeadDecisionSchema,
  type LeadPhase,
  type PermissionChange,
  PermissionChangeSchema,
  type PermissionLevel,
  permissionsChangeable,
  type RuntimeSelection,
} from "@kith/contracts";
import type { Database } from "../db/database.js";
import { decisionBodies, decisionBody } from "../db/decision-records.js";
import { TaskJournal } from "../db/task-journal.js";

export interface LeadRun {
  taskId: string;
  policy: EnginePolicy;
  phase: LeadPhase;
  revision: number;
  generation: number;
}
interface RunRow {
  task_id: string;
  policy_json: string;
  phase: LeadPhase;
  revision: number;
  generation: number;
}
export interface AssignmentRecord {
  input: AssignmentInput;
  dispatchState: string;
  reviewState: string;
  integrationState: string;
  attemptId: string | null;
  attemptedAgentIds: string[];
  attemptFailures: AssignmentAttemptFailure[];
  worktreePath: string | null;
  branch: string | null;
  report: AssignmentReport | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Durable policy core. External work is performed only after these transactions commit. */
export class OrchestrationStore {
  constructor(readonly database: Database) {}
  private get db() {
    return this.database.raw;
  }
  private transaction<T>(work: () => T): T {
    return this.database.transaction(() => work());
  }
  get(taskId: string): LeadRun | null {
    const row = this.db
      .prepare("SELECT * FROM orchestration_runs WHERE task_id = ?")
      .get(taskId) as unknown as RunRow | undefined;
    return row
      ? {
          taskId: row.task_id,
          policy: EnginePolicySchema.parse(JSON.parse(row.policy_json)),
          phase: row.phase,
          revision: row.revision,
          generation: row.generation,
        }
      : null;
  }
  list(): LeadRun[] {
    const rows = this.db
      .prepare("SELECT task_id FROM orchestration_runs ORDER BY created_at")
      .all() as { task_id: string }[];
    return rows.map((row) => this.get(row.task_id)!);
  }
  /** Journals an event of the run's current generation; returns its journal id. */
  recordEvent(taskId: string, generation: number, kind: string, payload: unknown): number {
    const run = this.require(taskId, generation);
    const encoded = JSON.stringify(payload);
    const bytes = Buffer.byteLength(encoded);
    return this.journal(
      run,
      kind,
      bytes > 256 * 1024
        ? {
            truncated: true,
            originalBytes: bytes,
            excerpt: Buffer.from(encoded)
              .subarray(0, 256 * 1024)
              .toString("utf8"),
          }
        : payload,
    );
  }
  decisions(
    taskId: string,
  ): Array<{ decision: LeadDecision; approval: string; revision: number; createdAt: string }> {
    const rows = this.db
      .prepare(
        "SELECT decision_id, approval, revision, created_at FROM orchestration_decisions WHERE task_id = ? ORDER BY revision",
      )
      .all(taskId) as {
      decision_id: string;
      approval: string;
      revision: number;
      created_at: string;
    }[];
    // Each decision's content is its decision_accepted fact's body (one owner).
    const bodies = decisionBodies(
      this.db,
      taskId,
      rows.map((row) => row.decision_id),
    );
    return rows.map((row) => ({
      decision: LeadDecisionSchema.parse(bodies.get(row.decision_id)),
      approval: row.approval,
      revision: row.revision,
      createdAt: row.created_at,
    }));
  }
  /** The oldest decision of `generation` still waiting for approval (one bounded read). */
  pendingDecision(taskId: string, generation: number): { decision: LeadDecision } | null {
    const row = this.db
      .prepare(
        "SELECT decision_id FROM orchestration_decisions WHERE task_id = ? AND approval = 'pending' AND generation = ? ORDER BY revision LIMIT 1",
      )
      .get(taskId, generation) as { decision_id: string } | undefined;
    return row
      ? { decision: LeadDecisionSchema.parse(decisionBody(this.db, taskId, row.decision_id)) }
      : null;
  }
  /** The user's answers to the task's "needs you" items, oldest first (one per answer). */
  needAnswers(taskId: string): Array<Record<string, unknown> & { at: string }> {
    const rows = this.db
      .prepare(
        "SELECT payload_json, created_at FROM orchestration_journal WHERE task_id = ? AND kind = 'need_answered' ORDER BY id",
      )
      .all(taskId) as { payload_json: string; created_at: string }[];
    return rows.map((row) => ({ at: row.created_at, ...JSON.parse(row.payload_json) }));
  }
  history(taskId: string, after = 0, limit = 100): Array<Record<string, unknown>> {
    const rows = this.db
      .prepare(
        "SELECT id, generation, revision, kind, payload_json, created_at FROM orchestration_journal WHERE task_id = ? AND id > ? ORDER BY id LIMIT ?",
      )
      .all(taskId, after, Math.max(1, Math.min(200, limit))) as {
      id: number;
      generation: number;
      revision: number;
      kind: string;
      payload_json: string;
      created_at: string;
    }[];
    return rows.map((row) => ({
      id: row.id,
      generation: row.generation,
      revision: row.revision,
      kind: row.kind,
      payload: JSON.parse(row.payload_json),
      createdAt: row.created_at,
    }));
  }
  /**
   * Agent session activity from the task's own journal (kept as long as the task, unlike the
   * trimmed live event stream), in the live stream's shape: the newest `limit` events of the
   * given role, optionally of one attempt and of some event types, oldest first. An entry too
   * large to keep whole was truncated and carries no event: it is left out.
   */
  runtimeActivity(
    taskId: string,
    filter: { role?: string; attemptId?: string; callId?: string; types?: string[] },
    limit = 3000,
  ): EventEnvelope[] {
    const conditions = ["task_id = ?", "kind = 'runtime_event'"];
    const values: Array<string | number> = [taskId];
    if (filter.role) {
      conditions.push("json_extract(payload_json, '$.role') = ?");
      values.push(filter.role);
    }
    if (filter.callId) {
      conditions.push("json_extract(payload_json, '$.event.callId') = ?");
      values.push(filter.callId);
    }
    if (filter.attemptId) {
      conditions.push("json_extract(payload_json, '$.attemptId') = ?");
      values.push(filter.attemptId);
    }
    if (filter.types) {
      conditions.push(
        `json_extract(payload_json, '$.event.type') IN (${filter.types.map(() => "?").join(", ")})`,
      );
      values.push(...filter.types);
    }
    const rows = this.db
      .prepare(
        `SELECT id, payload_json, created_at FROM orchestration_journal WHERE ${conditions.join(" AND ")} ORDER BY id DESC LIMIT ?`,
      )
      .all(...values, limit) as { id: number; payload_json: string; created_at: string }[];
    return rows.reverse().map((row) => {
      const { attemptId, ...payload } = JSON.parse(row.payload_json) as {
        attemptId: string | null;
      } & Record<string, unknown>;
      return {
        id: row.id,
        timestamp: row.created_at,
        type: "process.output" as const,
        taskId,
        attemptId: attemptId ?? null,
        projectId: null,
        payload,
      };
    });
  }
  private require(taskId: string, generation: number, revision?: number): LeadRun {
    const run = this.get(taskId);
    if (!run) throw new HarnessError("NOT_FOUND", "Lead execution does not exist.");
    if (run.generation !== generation || (revision !== undefined && run.revision !== revision))
      throw new HarnessError("INVALID_STATE_TRANSITION", "Stale execution generation or revision.");
    return run;
  }
  private journal(run: LeadRun, kind: string, payload: unknown): number {
    const result = this.db
      .prepare(
        "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        run.taskId,
        run.generation,
        run.revision,
        kind,
        JSON.stringify(payload),
        new Date().toISOString(),
      );
    return Number(result.lastInsertRowid);
  }
  initialize(taskId: string, rawPolicy: unknown, initializeWorkflow?: () => void): LeadRun {
    const policy = EnginePolicySchema.parse(rawPolicy);
    return this.transaction(() => {
      const existing = this.get(taskId);
      if (existing) {
        if (JSON.stringify(existing.policy) !== JSON.stringify(policy))
          throw new HarnessError(
            "INVALID_STATE_TRANSITION",
            "Execution policy is immutable after initialization.",
          );
        return existing;
      }
      const task = this.db
        .prepare("SELECT status, engine_version FROM tasks WHERE id = ?")
        .get(taskId) as { status: string; engine_version: string } | undefined;
      if (!task) throw new HarnessError("NOT_FOUND", "Task does not exist.");
      if (task.status !== "draft" || task.engine_version !== "legacy")
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "Only a new draft task can opt into lead execution.",
        );
      this.db.prepare("UPDATE tasks SET engine_version = 'lead-v1' WHERE id = ?").run(taskId);
      const now = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO orchestration_runs (task_id, policy_json, created_at, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(taskId, JSON.stringify(policy), now, now);
      initializeWorkflow?.();
      const run = this.get(taskId)!;
      this.journal(run, "initialized", { policy });
      return run;
    });
  }
  /**
   * Replace the execution settings of a task that has not started. Checked in the same
   * transaction as the write: once the task leaves draft or its run moves on, settings are fixed.
   */
  replaceDraftPolicy(taskId: string, rawPolicy: unknown): LeadRun {
    const policy = EnginePolicySchema.parse(rawPolicy);
    return this.transaction(() => {
      const run = this.get(taskId);
      const task = this.db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as
        | { status: string }
        | undefined;
      if (!run || task?.status !== "draft" || run.phase !== "queued" || run.generation !== 1)
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "Settings are fixed once a task starts.",
        );
      this.db
        .prepare(
          "UPDATE orchestration_runs SET policy_json = ?, revision = revision + 1, updated_at = ? WHERE task_id = ?",
        )
        .run(JSON.stringify(policy), new Date().toISOString(), taskId);
      const updated = this.get(taskId)!;
      this.journal(updated, "policy_changed", { policy });
      return updated;
    });
  }
  /**
   * Change a started task's permission level; nothing else in its settings changes. Checked in
   * the same transaction as the write: refused before the task starts and once it finished. The
   * run's revision stays: the plan and pending decisions are unchanged, and turns already running
   * keep the level they started with.
   */
  changePermission(
    taskId: string,
    level: PermissionLevel,
    /**
     * Decides which waiting questions the new level answers (returns how many, for the fact) and
     * records them as this change's once its fact exists (`record` gets the fact's journal id).
     * Both run in the change's transaction.
     */
    answer?: (change: { from: PermissionLevel; to: PermissionLevel }) => {
      allowed: number;
      record: (changeId: number) => void;
    },
  ): PermissionChange | null {
    return this.transaction(() => {
      const run = this.get(taskId);
      const task = this.db
        .prepare("SELECT status, archived_at FROM tasks WHERE id = ?")
        .get(taskId) as { status: string; archived_at: string | null } | undefined;
      if (!run || !task) throw new HarnessError("NOT_FOUND", "Lead execution does not exist.");
      if (task.status === "draft")
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "This task has not started: change its permissions in its settings.",
        );
      if (!permissionsChangeable({ status: task.status, archivedAt: task.archived_at }))
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "This task has finished: its permissions can no longer change.",
        );
      const from = run.policy.permissionLevel;
      if (from === level) return null;
      const policy = EnginePolicySchema.parse({ ...run.policy, permissionLevel: level });
      this.db
        .prepare("UPDATE orchestration_runs SET policy_json = ?, updated_at = ? WHERE task_id = ?")
        .run(JSON.stringify(policy), new Date().toISOString(), taskId);
      // One owner: the typed fact. Its journal id is the change's id (interactions point at it).
      const answered = answer?.({ from, to: level });
      const journal = new TaskJournal(this.database);
      // A change's identity: its place among the task's changes (facts are never removed).
      const earlier = this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' AND schema_version > 0",
        )
        .get(taskId) as { n: number };
      const { id } = journal.append(taskId, run.generation, run.revision, {
        kind: "permission_changed",
        v: 1,
        changeId: `change-${Number(earlier.n) + 1}`,
        from,
        to: level,
        allowed: answered?.allowed ?? 0,
      });
      answered?.record(id);
      return this.permissionChanges(taskId).at(-1)!;
    });
  }
  /**
   * Change a started task's worker fallback setting (switch agents when a worker's login runs
   * out); nothing else in its settings changes. Guarded and recorded like `changePermission`.
   * False when the value is unchanged. Running work is not restarted.
   */
  changeWorkerFallback(taskId: string, value: AgentFallback): boolean {
    return this.transaction(() => {
      const run = this.get(taskId);
      const task = this.db
        .prepare("SELECT status, archived_at FROM tasks WHERE id = ?")
        .get(taskId) as { status: string; archived_at: string | null } | undefined;
      if (!run || !task) throw new HarnessError("NOT_FOUND", "Lead execution does not exist.");
      if (task.status === "draft")
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "This task has not started: change it in its settings.",
        );
      if (!permissionsChangeable({ status: task.status, archivedAt: task.archived_at }))
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "This task has finished: its settings can no longer change.",
        );
      const parsed = EnginePolicySchema.safeParse({
        ...run.policy,
        agentFallback: value,
      });
      if (!parsed.success)
        throw new HarnessError(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Invalid worker fallback setting.",
        );
      const policy = parsed.data;
      const next = policy.agentFallback!;
      const from = run.policy.agentFallback ?? run.policy.workerFallback;
      if (
        from.enabled === next.enabled &&
        from.order.length === next.order.length &&
        from.order.every((agentId, index) => agentId === next.order[index])
      )
        return false;
      this.db
        .prepare("UPDATE orchestration_runs SET policy_json = ?, updated_at = ? WHERE task_id = ?")
        .run(JSON.stringify(policy), new Date().toISOString(), taskId);
      const earlier = this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM orchestration_journal WHERE task_id = ? AND kind = 'worker_fallback_changed' AND schema_version > 0",
        )
        .get(taskId) as { n: number };
      new TaskJournal(this.database).append(taskId, run.generation, run.revision, {
        kind: "worker_fallback_changed",
        v: 1,
        changeId: `change-${Number(earlier.n) + 1}`,
        enabled: next.enabled,
        order: next.order,
      });
      return true;
    });
  }
  switchLeadAgent(
    taskId: string,
    expectedAgentId: string,
    to: { agentId: string; label: string; selection: RuntimeSelection },
    fromLabel: string,
    by: "user" | "fallback",
  ): boolean {
    return this.transaction(() => {
      const run = this.get(taskId);
      if (!run || run.policy.leadAgentId !== expectedAgentId) return false;
      const at = new Date().toISOString();
      const policy = { ...run.policy, leadAgentId: to.agentId, leadSelection: to.selection };
      this.db
        .prepare("UPDATE orchestration_runs SET policy_json = ?, updated_at = ? WHERE task_id = ?")
        .run(JSON.stringify(policy), at, taskId);
      this.db
        .prepare(
          "UPDATE tasks SET agent_id = ?, selection_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
        )
        .run(to.agentId, JSON.stringify(to.selection), at, taskId);
      new TaskJournal(this.database).append(taskId, run.generation, run.revision, {
        kind: "lead_agent_changed",
        v: 1,
        changeId: `lead:${crypto.randomUUID()}`,
        from: expectedAgentId,
        to: to.agentId,
        fromLabel,
        toLabel: to.label,
        at,
        by,
      });
      return true;
    });
  }

  /** Permission changes in `order` of id, at most `limit` (all when null). */
  private readPermissionChanges(
    taskId: string,
    order: "ASC" | "DESC",
    limit: number | null,
  ): PermissionChange[] {
    const rows = this.db
      .prepare(
        `SELECT j.id, j.payload_json, j.created_at,
           (SELECT COUNT(*) FROM interactions i WHERE i.task_id = j.task_id
              AND json_extract(i.reply_json, '$.permissionChange') = j.id) AS allowed
         FROM orchestration_journal j
         WHERE j.task_id = ? AND j.kind = 'permission_changed' AND j.schema_version > 0
         ORDER BY j.id ${order} LIMIT ?`,
      )
      .all(taskId, limit ?? -1) as {
      id: number;
      payload_json: string;
      created_at: string;
      allowed: number;
    }[];
    return rows.map((row) =>
      PermissionChangeSchema.parse({
        ...JSON.parse(row.payload_json),
        id: row.id,
        at: row.created_at,
        allowed: row.allowed,
      }),
    );
  }

  /** The newest permission change (one bounded read). */
  lastPermissionChange(taskId: string): PermissionChange | null {
    return this.readPermissionChanges(taskId, "DESC", 1)[0] ?? null;
  }

  /**
   * The task's first permission change (its starting level) and its newest `newest`, oldest
   * first: a bounded read for the task page (the full list stays with the lead's own route).
   */
  boundedPermissionChanges(taskId: string, newest = 19): PermissionChange[] {
    const changes = new Map<number, PermissionChange>();
    for (const change of [
      ...this.readPermissionChanges(taskId, "ASC", 1),
      ...this.readPermissionChanges(taskId, "DESC", newest).reverse(),
    ])
      changes.set(change.id, change);
    return [...changes.values()];
  }

  /**
   * Every change of the task's permission level while it ran, oldest first, with how many
   * questions waiting at the time the new level answered (recorded on those questions).
   */
  permissionChanges(taskId: string): PermissionChange[] {
    return this.readPermissionChanges(taskId, "ASC", null);
  }

  listAssignments(taskId: string): AssignmentRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM orchestration_assignments WHERE task_id = ? ORDER BY rowid")
      .all(taskId) as unknown as Array<{
      input_json: string;
      dispatch_state: string;
      review_state: string;
      integration_state: string;
      attempt_id: string | null;
      attempted_agent_ids_json: string;
      attempt_failures_json: string;
      worktree_path: string | null;
      branch: string | null;
      report_json: string | null;
      started_at: string | null;
      finished_at: string | null;
    }>;
    return rows.map((row) => ({
      input: AssignmentInputSchema.parse(JSON.parse(row.input_json)),
      dispatchState: row.dispatch_state,
      reviewState: row.review_state,
      integrationState: row.integration_state,
      attemptId: row.attempt_id,
      attemptedAgentIds: JSON.parse(row.attempted_agent_ids_json) as string[],
      attemptFailures: AssignmentAttemptFailureSchema.array().parse(
        JSON.parse(row.attempt_failures_json),
      ),
      worktreePath: row.worktree_path,
      branch: row.branch,
      report: row.report_json ? AssignmentReportSchema.parse(JSON.parse(row.report_json)) : null,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    }));
  }

  cancelExecution(taskId: string, generation: number, revision: number): LeadRun {
    return this.transaction(() => {
      const run = this.require(taskId, generation, revision);
      const task = this.db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as {
        status: string;
      };
      if (task.status === "done")
        throw new HarnessError("INVALID_STATE_TRANSITION", "A completed task cannot be cancelled.");
      if (run.phase === "cancelled" && task.status === "cancelled") return run;
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE orchestration_runs SET phase = 'cancelled', generation = generation + 1, revision = revision + 1, updated_at = ? WHERE task_id = ?",
        )
        .run(now, taskId);
      this.db
        .prepare(
          "UPDATE tasks SET status = 'cancelled', revision = revision + 1, last_result_summary = ?, updated_at = ? WHERE id = ?",
        )
        .run("Cancelled by user. Conversation, commits and workspace were preserved.", now, taskId);
      this.database.taskStatusWritten(taskId, "cancelled");
      this.db
        .prepare(
          "UPDATE orchestration_assignments SET dispatch_state = 'cancelled' WHERE task_id = ? AND dispatch_state IN ('proposed', 'queued', 'running')",
        )
        .run(taskId);
      this.db
        .prepare(
          "UPDATE orchestration_decisions SET approval = 'invalidated' WHERE task_id = ? AND approval = 'pending'",
        )
        .run(taskId);
      const updated = this.get(taskId)!;
      const id = this.journal(updated, "user_cancelled", {
        previousTaskStatus: task.status,
        previousLeadPhase: run.phase,
      });
      // The cancel's journal row identifies this transition.
      new TaskJournal(this.database).append(taskId, updated.generation, updated.revision, {
        kind: "task_lifecycle",
        v: 1,
        transitionId: String(id),
        transition: "cancelled",
      });
      return updated;
    });
  }
  /**
   * Fences old callbacks; process/workspace reconciliation must happen before execution resumes.
   * `transition` says why (the user paused, or a restart interrupted the task) and records it as
   * a `task_lifecycle` fact keyed by the fence's journal row; absent, no transition is recorded
   * (e.g. a restart finding a task that was already paused).
   */
  fenceForRecovery(
    taskId: string,
    generation: number,
    revision: number,
    transition?: "paused" | "interrupted",
  ): LeadRun {
    return this.transaction(() => {
      const run = this.require(taskId, generation, revision);
      if (["cancelled", "failed", "awaiting_review"].includes(run.phase)) return run;
      this.db
        .prepare(
          "UPDATE orchestration_decisions SET approval = 'invalidated' WHERE task_id = ? AND generation = ? AND approval = 'pending'",
        )
        .run(taskId, generation);
      this.db
        .prepare(
          "UPDATE orchestration_assignments SET dispatch_state = 'cancelled' WHERE task_id = ? AND dispatch_state = 'proposed'",
        )
        .run(taskId);
      this.db
        .prepare(
          "UPDATE orchestration_runs SET generation = generation + 1, revision = revision + 1, phase = 'paused', updated_at = ? WHERE task_id = ?",
        )
        .run(new Date().toISOString(), taskId);
      this.db
        .prepare(
          "UPDATE orchestration_assignments SET dispatch_state = 'blocked' WHERE task_id = ? AND dispatch_state = 'running'",
        )
        .run(taskId);
      const updated = this.get(taskId)!;
      const id = this.journal(updated, "recovery_fenced", {
        previousGeneration: generation,
        ...(transition ? { transition } : {}),
      });
      if (transition)
        new TaskJournal(this.database).append(taskId, updated.generation, updated.revision, {
          kind: "task_lifecycle",
          v: 1,
          transitionId: String(id),
          transition,
        });
      return updated;
    });
  }
}
