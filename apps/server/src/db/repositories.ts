import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type {
  Attempt,
  AttemptState,
  Interaction,
  InteractionKind,
  InteractionStatus,
  LoginHold,
  PermissionLevel,
  PermissionRule,
  PermissionRuleKey,
  Priority,
  Project,
  RuntimeInstallation,
  RuntimeName,
  RuntimeProfile,
  RuntimeSelection,
  RuntimeValidationStatus,
  Task,
  TaskCompletion,
  TaskMode,
  TaskStatus,
  TurnLevel,
  VerificationCommand,
  Worktree,
  WorktreeState,
} from "@kith/contracts";
import {
  AgentAccessSchema,
  HarnessError,
  PERMISSION_LEVELS,
  PermissionLevelSchema,
  PermissionRuleSchema,
} from "@kith/contracts";
import type { Database } from "./database.js";
import { nowIso, parseJson } from "./database.js";
import { TaskJournal } from "./task-journal.js";

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

interface ProjectRow {
  id: string;
  name: string;
  canonical_path: string;
  git_common_dir: string | null;
  is_git_repo: number;
  base_ref: string | null;
  default_selection_json: string;
  harness_instructions: string | null;
  verification_commands_json: string | null;
  skill_defaults_json: string | null;
  page_skill_defaults_json: string | null;
  selected_skills_json: string | null;
  enabled_runtimes_json: string | null;
  worktree_retention: number | null;
  worktree_setup_script: string | null;
  worktree_cleanup_script: string | null;
  permission_level: string;
  helper_agents_json: string;
  helpers_enabled: number;
  agent_fallback_json: string;
  hide_secret_files: number;
  agent_access_json: string;
  created_at: string;
  updated_at: string;
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    canonicalPath: row.canonical_path,
    gitCommonDir: row.git_common_dir,
    isGitRepo: row.is_git_repo === 1,
    baseRef: row.base_ref,
    defaultSelection: parseJson<RuntimeSelection>(row.default_selection_json, {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    }),
    harnessInstructions: row.harness_instructions,
    verificationCommands: parseJson<VerificationCommand[]>(row.verification_commands_json, []),
    skillDefaults: parseJson<string[]>(row.skill_defaults_json, []),
    pageSkillIds:
      row.page_skill_defaults_json === null
        ? null
        : parseJson<string[] | null>(row.page_skill_defaults_json, null),
    selectedSkills: parseJson<string[]>(row.selected_skills_json, []),
    enabledRuntimes: parseJson<Project["enabledRuntimes"]>(row.enabled_runtimes_json, [
      "codex",
      "opencode",
    ]),
    worktreeRetention: row.worktree_retention,
    worktreeSetupScript: row.worktree_setup_script,
    worktreeCleanupScript: row.worktree_cleanup_script,
    permissionLevel: PermissionLevelSchema.catch("ask").parse(row.permission_level),
    helpersEnabled: row.helpers_enabled === 1,
    helperAgents: parseJson<RuntimeSelection[]>(row.helper_agents_json, []),
    agentFallback: parseJson(row.agent_fallback_json, { enabled: true, order: [] }),
    hideSecretFiles: row.hide_secret_files === 1,
    agentAccess: AgentAccessSchema.parse(JSON.parse(row.agent_access_json || "{}")),
    // Checked on every read: the folder may be deleted or moved outside Kith at any time.
    folderMissing: !existsSync(row.canonical_path),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface TaskRow {
  engine_version: "legacy" | "lead-v1";
  id: string;
  project_id: string;
  title: string;
  prompt: string;
  acceptance_criteria: string | null;
  base_ref: string | null;
  selection_json: string;
  mode: string | null;
  supervision_enabled: number;
  agent_id: string | null;
  selected_skill_ids_json: string | null;
  selected_skills_json: string | null;
  priority: number;
  status: string;
  completion_json: string | null;
  archived_at: string | null;
  revision: number;
  active_attempt_id: string | null;
  worktree_id: string | null;
  last_result_summary: string | null;
  created_at: string;
  updated_at: string;
}

function mapTask(row: TaskRow): Task {
  return {
    engineVersion: row.engine_version ?? "legacy",
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    prompt: row.prompt,
    acceptanceCriteria: row.acceptance_criteria,
    baseRef: row.base_ref,
    selection: parseJson<RuntimeSelection>(row.selection_json, {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    }),
    mode: (row.mode as TaskMode | null) ?? "direct",
    supervisionEnabled: row.supervision_enabled === 1,
    agentId: row.agent_id,
    selectedSkillIds: parseJson<string[]>(row.selected_skill_ids_json, []),
    selectedSkills: parseJson<string[]>(row.selected_skills_json, []),
    priority: row.priority as Priority,
    status: row.status as TaskStatus,
    completion: parseJson<TaskCompletion | null>(row.completion_json, null),
    archivedAt: row.archived_at,
    revision: row.revision,
    activeAttemptId: row.active_attempt_id,
    worktreeId: row.worktree_id,
    lastResultSummary: row.last_result_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface AttemptRow {
  id: string;
  task_id: string;
  subtask_id: string | null;
  permission_level: string | null;
  runtime: string;
  profile_id: string | null;
  model: string | null;
  native_session_id: string | null;
  native_thread_id: string | null;
  state: string;
  pid: number | null;
  process_started_at_ms: number | null;
  process_group_id: number | null;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  exit_signal: string | null;
  error: string | null;
}

function mapAttempt(row: AttemptRow): Attempt {
  return {
    id: row.id,
    taskId: row.task_id,
    subtaskId: row.subtask_id,
    runtime: row.runtime as RuntimeName,
    profileId: row.profile_id,
    model: row.model,
    nativeSessionId: row.native_session_id,
    nativeThreadId: row.native_thread_id,
    state: row.state as AttemptState,
    pid: row.pid,
    processStartedAtMs: row.process_started_at_ms,
    processGroupId: row.process_group_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    exitCode: row.exit_code,
    exitSignal: row.exit_signal,
    error: row.error,
    // An unreadable stored level counts as the safest one.
    permissionLevel: row.permission_level
      ? PermissionLevelSchema.catch("ask").parse(row.permission_level)
      : null,
  };
}

interface WorktreeRow {
  id: string;
  project_id: string;
  task_id: string;
  path: string;
  branch: string;
  base_sha: string;
  state: string;
  created_at: string;
  verified_at: string | null;
  removed_at: string | null;
  removed_outputs?: number | null;
  removed_unplaced?: number | null;
}

function mapWorktree(row: WorktreeRow): Worktree {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    path: row.path,
    branch: row.branch,
    baseSha: row.base_sha,
    state: row.state as WorktreeState,
    createdAt: row.created_at,
    verifiedAt: row.verified_at,
    removedAt: row.removed_at ?? null,
    removedOutputs: row.removed_outputs ?? null,
    removedUnplaced: row.removed_unplaced ?? null,
  };
}

interface InteractionRow {
  id: string;
  task_id: string;
  attempt_id: string;
  native_session_id: string | null;
  native_request_id: string;
  kind: string;
  operation: string;
  resource: string | null;
  display_summary: string;
  details_json: string;
  allowed_responses_json: string;
  status: string;
  reply_json: string | null;
  created_at: string;
  resolved_at: string | null;
}

function mapInteraction(row: InteractionRow): Interaction {
  return {
    id: row.id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    nativeSessionId: row.native_session_id,
    nativeRequestId: row.native_request_id,
    kind: row.kind as InteractionKind,
    operation: row.operation,
    resource: row.resource,
    displaySummary: row.display_summary,
    details: parseJson<Record<string, unknown>>(row.details_json, {}),
    allowedResponses: parseJson<string[]>(row.allowed_responses_json, []),
    status: row.status as InteractionStatus,
    reply: parseJson<Record<string, unknown> | null>(row.reply_json, null),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

export interface CreateProjectRecord {
  name: string;
  canonicalPath: string;
  gitCommonDir: string | null;
  isGitRepo: boolean;
  baseRef: string | null;
  defaultSelection: RuntimeSelection;
  harnessInstructions: string | null;
  verificationCommands?: VerificationCommand[];
  skillDefaults?: string[];
  selectedSkills?: string[];
  enabledRuntimes?: Project["enabledRuntimes"];
}

export interface CreateTaskRecord {
  projectId: string;
  title: string;
  prompt: string;
  acceptanceCriteria: string | null;
  baseRef: string | null;
  selection: RuntimeSelection;
  mode?: TaskMode;
  supervisionEnabled?: boolean;
  agentId?: string | null;
  selectedSkillIds?: string[];
  selectedSkills?: string[];
  priority: Priority;
}

export interface CreateAttemptRecord {
  taskId: string;
  subtaskId?: string | null;
  runtime: RuntimeName;
  profileId: string | null;
  model: string | null;
  state: AttemptState;
  /** Set for a writing session: the level it starts under. */
  permissionLevel?: PermissionLevel | null;
}

export class Repositories {
  constructor(private readonly database: Database) {}

  saveChangeSnapshot(taskId: string, snapshot: unknown): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO task_change_snapshots (task_id, captured_at, snapshot_json) VALUES (?, ?, ?)",
      )
      .run(taskId, new Date().toISOString(), JSON.stringify(snapshot));
  }

  getChangeSnapshot(taskId: string): unknown {
    const row = this.db
      .prepare("SELECT snapshot_json FROM task_change_snapshots WHERE task_id = ?")
      .get(taskId) as { snapshot_json: string } | undefined;
    return row ? JSON.parse(row.snapshot_json) : null;
  }

  private get db() {
    return this.database.raw;
  }

  /** Runs `fn` in one transaction (joining an open one): its writes land together or not at all. */
  transaction<T>(fn: () => T): T {
    return this.database.transaction(() => fn());
  }

  createProject(input: CreateProjectRecord): Project {
    const id = newId("prj");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO projects (id, name, canonical_path, git_common_dir, is_git_repo, base_ref,
          default_selection_json, harness_instructions, verification_commands_json,
          skill_defaults_json, selected_skills_json, enabled_runtimes_json,
          worktree_setup_script, worktree_cleanup_script, helpers_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.canonicalPath,
        input.gitCommonDir,
        input.isGitRepo ? 1 : 0,
        input.baseRef,
        JSON.stringify(input.defaultSelection),
        input.harnessInstructions,
        JSON.stringify(input.verificationCommands ?? []),
        JSON.stringify(input.skillDefaults ?? []),
        JSON.stringify(input.selectedSkills ?? []),
        JSON.stringify(input.enabledRuntimes ?? ["codex", "opencode"]),
        null,
        null,
        // Helper agents turn on once its first row is seeded from the project's default agent.
        now,
        now,
      );
    return this.getProject(id)!;
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
      | ProjectRow
      | undefined;
    return row ? mapProject(row) : null;
  }

  /**
   * The level Kith's own git writes for a task (commits, merges, worktree checkouts) run under:
   * the lowest of the task's level now and every level its writing sessions ran under, since the
   * checkout may hold files (git hooks) any of them wrote. Its run's policy, else its project's;
   * "ask" when unknown (the safe default).
   */
  gitWriteLevel(taskId: string): PermissionLevel {
    const row = this.db
      .prepare(
        `SELECT json_extract(r.policy_json, '$.permissionLevel') AS run_level, p.permission_level AS project_level
         FROM tasks t JOIN projects p ON p.id = t.project_id
         LEFT JOIN orchestration_runs r ON r.task_id = t.id WHERE t.id = ?`,
      )
      .get(taskId) as { run_level: string | null; project_level: string | null } | undefined;
    const levels = [
      PermissionLevelSchema.catch("ask").parse(row?.run_level ?? row?.project_level),
      ...this.turnLevels(taskId).map((turn) => turn.level),
    ];
    return PERMISSION_LEVELS.find((level) => levels.includes(level))!;
  }

  /** The level each writing session of a task started under, oldest first. */
  turnLevels(taskId: string): TurnLevel[] {
    const rows = this.db
      .prepare(
        "SELECT id, subtask_id, permission_level FROM attempts WHERE task_id = ? AND permission_level IS NOT NULL ORDER BY started_at, rowid",
      )
      .all(taskId) as { id: string; subtask_id: string | null; permission_level: string }[];
    return rows.map((row) => ({
      attemptId: row.id,
      workerId: row.subtask_id,
      level: PermissionLevelSchema.catch("ask").parse(row.permission_level),
    }));
  }

  /** The project's saved "Always…" permission answers. */
  getPermissionRules(projectId: string): PermissionRule[] {
    const row = this.db
      .prepare("SELECT permission_rules_json FROM projects WHERE id = ?")
      .get(projectId) as { permission_rules_json: string } | undefined;
    const stored = parseJson<unknown>(row?.permission_rules_json ?? "[]", []);
    // Entries that are not a valid rule (any other kind) are not rules.
    return (Array.isArray(stored) ? stored : []).flatMap((entry) => {
      const parsed = PermissionRuleSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  }

  /** Save a rule; a rule for the same kind and value is replaced (the latest answer wins). */
  addPermissionRule(projectId: string, rule: PermissionRule): PermissionRule[] {
    const next = [
      ...this.getPermissionRules(projectId).filter(
        (entry) => entry.kind !== rule.kind || entry.value !== rule.value,
      ),
      PermissionRuleSchema.parse(rule),
    ];
    this.db
      .prepare("UPDATE projects SET permission_rules_json = ? WHERE id = ?")
      .run(JSON.stringify(next), projectId);
    return next;
  }

  /** Remove the saved rule for this kind and value (nothing to remove is not an error). */
  removePermissionRule(projectId: string, key: PermissionRuleKey): PermissionRule[] {
    const next = this.getPermissionRules(projectId).filter(
      (entry) => entry.kind !== key.kind || entry.value !== key.value,
    );
    this.db
      .prepare("UPDATE projects SET permission_rules_json = ? WHERE id = ?")
      .run(JSON.stringify(next), projectId);
    return next;
  }

  findProjectByPath(canonicalPath: string): Project | null {
    const row = this.db
      .prepare("SELECT * FROM projects WHERE canonical_path = ?")
      .get(canonicalPath) as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  findProjectByGitCommonDir(gitCommonDir: string): Project | null {
    const row = this.db
      .prepare("SELECT * FROM projects WHERE git_common_dir = ?")
      .get(gitCommonDir) as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  listProjects(): Project[] {
    return (
      this.db
        .prepare("SELECT * FROM projects ORDER BY name COLLATE NOCASE")
        .all() as unknown as ProjectRow[]
    ).map(mapProject);
  }

  updateProject(id: string, patch: Partial<Omit<Project, "id" | "createdAt">>): Project {
    const current = this.getProject(id);
    if (!current) throw new HarnessError("NOT_FOUND", `Project ${id} not found`);
    const next: Project = { ...current, ...patch, id, updatedAt: nowIso() };
    this.db
      .prepare(
        `UPDATE projects SET name=?, canonical_path=?, git_common_dir=?, is_git_repo=?, base_ref=?,
          default_selection_json=?, harness_instructions=?,
          verification_commands_json=?, skill_defaults_json=?, page_skill_defaults_json=?,
          selected_skills_json=?,
          enabled_runtimes_json=?, worktree_retention=?, worktree_setup_script=?,
          worktree_cleanup_script=?, permission_level=?, helpers_enabled=?, helper_agents_json=?,
          agent_fallback_json=?, hide_secret_files=?, agent_access_json=?, updated_at=? WHERE id=?`,
      )
      .run(
        next.name,
        next.canonicalPath,
        next.gitCommonDir,
        next.isGitRepo ? 1 : 0,
        next.baseRef,
        JSON.stringify(next.defaultSelection),
        next.harnessInstructions,
        JSON.stringify(next.verificationCommands),
        JSON.stringify(next.skillDefaults),
        next.pageSkillIds === null || next.pageSkillIds === undefined
          ? null
          : JSON.stringify(next.pageSkillIds),
        JSON.stringify(next.selectedSkills),
        JSON.stringify(next.enabledRuntimes),
        next.worktreeRetention,
        next.worktreeSetupScript,
        next.worktreeCleanupScript,
        next.permissionLevel,
        next.helpersEnabled ? 1 : 0,
        JSON.stringify(next.helperAgents),
        JSON.stringify(next.agentFallback ?? { enabled: true, order: [] }),
        next.hideSecretFiles ? 1 : 0,
        JSON.stringify(next.agentAccess),
        next.updatedAt,
        id,
      );
    return next;
  }

  removeProject(id: string): void {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  createTask(input: CreateTaskRecord): Task {
    const id = newId("tsk");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO tasks (id, project_id, title, prompt, acceptance_criteria, base_ref,
          selection_json, mode, supervision_enabled, agent_id, selected_skill_ids_json,
          selected_skills_json, priority, status, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.title,
        input.prompt,
        input.acceptanceCriteria,
        input.baseRef,
        JSON.stringify(input.selection),
        input.mode ?? "direct",
        input.supervisionEnabled ? 1 : 0,
        input.agentId ?? null,
        JSON.stringify(input.selectedSkillIds ?? []),
        JSON.stringify(input.selectedSkills ?? []),
        input.priority,
        now,
        now,
      );
    return this.getTask(id)!;
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    return row ? mapTask(row) : null;
  }

  listTasks(projectId?: string, includeArchived = false): Task[] {
    const archivedClause = includeArchived ? "" : " AND archived_at IS NULL";
    const rows = projectId
      ? (this.db
          .prepare(
            `SELECT * FROM tasks WHERE project_id = ?${archivedClause} ORDER BY created_at DESC`,
          )
          .all(projectId) as unknown as TaskRow[])
      : (this.db
          .prepare(`SELECT * FROM tasks WHERE 1=1${archivedClause} ORDER BY created_at DESC`)
          .all() as unknown as TaskRow[]);
    return rows.map(mapTask);
  }

  setTaskArchivedAt(id: string, archivedAt: string | null): Task {
    this.db.prepare("UPDATE tasks SET archived_at = ? WHERE id = ?").run(archivedAt, id);
    return this.getTask(id)!;
  }

  updateTaskFields(
    id: string,
    patch: Partial<
      Pick<
        Task,
        | "title"
        | "prompt"
        | "acceptanceCriteria"
        | "baseRef"
        | "selection"
        | "mode"
        | "supervisionEnabled"
        | "agentId"
        | "selectedSkillIds"
        | "selectedSkills"
        | "priority"
      >
    >,
  ): Task {
    const current = this.getTask(id);
    if (!current) throw new HarnessError("NOT_FOUND", `Task ${id} not found`);
    const next = { ...current, ...patch, updatedAt: nowIso() };
    this.db
      .prepare(
        `UPDATE tasks SET title=?, prompt=?, acceptance_criteria=?, base_ref=?, selection_json=?,
          mode=?, supervision_enabled=?, agent_id=?, selected_skill_ids_json=?, selected_skills_json=?,
          priority=?, revision=revision+1, updated_at=? WHERE id=?`,
      )
      .run(
        next.title,
        next.prompt,
        next.acceptanceCriteria,
        next.baseRef,
        JSON.stringify(next.selection),
        next.mode,
        next.supervisionEnabled ? 1 : 0,
        next.agentId,
        JSON.stringify(next.selectedSkillIds),
        JSON.stringify(next.selectedSkills),
        next.priority,
        next.updatedAt,
        id,
      );
    return this.getTask(id)!;
  }

  completeTask(
    id: string,
    fromStatuses: TaskStatus[],
    completion: TaskCompletion,
    lastResultSummary?: string,
  ): Task {
    // The Done outcome and its `completion_recorded` fact commit together. Inside a caller's
    // transaction the savepoint keeps a refused transition from spoiling the caller's writes.
    const complete = () =>
      this.completeInTransaction(id, fromStatuses, completion, lastResultSummary);
    return this.database.inTransaction ? complete() : this.database.transaction(complete);
  }

  private completeInTransaction(
    id: string,
    fromStatuses: TaskStatus[],
    completion: TaskCompletion,
    lastResultSummary?: string,
  ): Task {
    this.db.exec("SAVEPOINT complete_task");
    try {
      const task = this.transitionTask(id, fromStatuses, "done", {
        completion,
        ...(lastResultSummary !== undefined && { lastResultSummary }),
      });
      this.db
        .prepare(
          "UPDATE orchestration_runs SET phase = 'done', revision = revision + 1, updated_at = ? WHERE task_id = ? AND phase <> 'done'",
        )
        .run(nowIso(), id);
      this.closeLeadQuestions(id);
      const run = this.db
        .prepare("SELECT generation, revision FROM orchestration_runs WHERE task_id = ?")
        .get(id) as { generation: number; revision: number } | undefined;
      if (run)
        new TaskJournal(this.database).append(id, run.generation, run.revision, {
          kind: "completion_recorded",
          v: 1,
          completionId: `done:${task.revision}`,
          completionKind: completion.kind,
          status: "done",
        });
      this.db.exec("RELEASE complete_task");
      return task;
    } catch (error) {
      this.db.exec("ROLLBACK TO complete_task; RELEASE complete_task");
      throw error;
    }
  }

  /**
   * A finished task closes the lead's questions still waiting (open, or answered and not yet
   * read): nothing will read their answers. Callers that hold the workflow state in memory and
   * save it after close them there too (`closeQuestions`).
   */
  private closeLeadQuestions(taskId: string): void {
    const row = this.db
      .prepare("SELECT state_json FROM orchestration_workflows WHERE task_id = ?")
      .get(taskId) as { state_json: string } | undefined;
    if (!row) return;
    const state = JSON.parse(row.state_json) as { questions?: Array<{ status: string }> };
    const holding = (state.questions ?? []).filter(
      (question) => question.status === "open" || question.status === "answered",
    );
    if (!holding.length) return;
    for (const question of holding) question.status = "closed";
    this.db
      .prepare(
        "UPDATE orchestration_workflows SET state_json = ?, updated_at = ? WHERE task_id = ?",
      )
      .run(JSON.stringify(state), nowIso(), taskId);
  }

  transitionTask(
    id: string,
    fromStatuses: TaskStatus[],
    toStatus: TaskStatus,
    extra: {
      activeAttemptId?: string | null;
      worktreeId?: string | null;
      lastResultSummary?: string | null;
      completion?: TaskCompletion;
    } = {},
  ): Task {
    const placeholders = fromStatuses.map(() => "?").join(",");
    const sets = ["status = ?", "revision = revision + 1", "updated_at = ?"];
    const values: any[] = [toStatus, nowIso()];
    if ("activeAttemptId" in extra) {
      sets.push("active_attempt_id = ?");
      values.push(extra.activeAttemptId ?? null);
    }
    if ("worktreeId" in extra) {
      sets.push("worktree_id = ?");
      values.push(extra.worktreeId ?? null);
    }
    if ("lastResultSummary" in extra) {
      sets.push("last_result_summary = ?");
      values.push(extra.lastResultSummary ?? null);
    }
    if (extra.completion) {
      sets.push("completion_json = ?");
      values.push(JSON.stringify(extra.completion));
    }
    values.push(id, ...fromStatuses);
    const result = this.db
      .prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ? AND status IN (${placeholders})`)
      .run(...values);
    if (Number(result.changes) === 0) {
      const current = this.getTask(id);
      if (!current) throw new HarnessError("NOT_FOUND", `Task ${id} not found`);
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        `Task ${id} is in status ${current.status}, expected one of ${fromStatuses.join(", ")}`,
        false,
        { current: current.status, expected: fromStatuses, target: toStatus },
      );
    }
    this.database.taskStatusWritten(id, toStatus);
    return this.getTask(id)!;
  }

  setTaskWorktree(id: string, worktreeId: string | null): void {
    this.db
      .prepare("UPDATE tasks SET worktree_id = ?, updated_at = ? WHERE id = ?")
      .run(worktreeId, nowIso(), id);
  }

  removeTask(id: string): void {
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  }

  createWorktree(input: {
    projectId: string;
    taskId: string;
    path: string;
    branch: string;
    baseSha: string;
    state: WorktreeState;
  }): Worktree {
    const id = newId("wtr");
    this.db
      .prepare(
        `INSERT INTO worktrees (id, project_id, task_id, path, branch, base_sha, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.taskId,
        input.path,
        input.branch,
        input.baseSha,
        input.state,
        nowIso(),
      );
    return this.getWorktree(id)!;
  }

  getWorktree(id: string): Worktree | null {
    const row = this.db.prepare("SELECT * FROM worktrees WHERE id = ?").get(id) as
      | WorktreeRow
      | undefined;
    return row ? mapWorktree(row) : null;
  }

  getWorktreeByTask(taskId: string): Worktree | null {
    const row = this.db.prepare("SELECT * FROM worktrees WHERE task_id = ?").get(taskId) as
      | WorktreeRow
      | undefined;
    return row ? mapWorktree(row) : null;
  }

  listWorktrees(projectId?: string): Worktree[] {
    const rows = projectId
      ? (this.db
          .prepare("SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at")
          .all(projectId) as unknown as WorktreeRow[])
      : (this.db
          .prepare("SELECT * FROM worktrees ORDER BY created_at")
          .all() as unknown as WorktreeRow[]);
    return rows.map(mapWorktree);
  }

  /**
   * A removal records its date (once: marking a removed folder removed again keeps it) and, when
   * known, what the folder held (`removal`); any other state leaves both as they were.
   */
  updateWorktreeState(
    id: string,
    state: WorktreeState,
    verified = false,
    removal?: { outputs: number; unplaced: number } | null,
  ): Worktree {
    const removing = state === "removed" ? 1 : 0;
    this.db
      .prepare(
        `UPDATE worktrees SET
           removed_at = CASE WHEN ? = 1 AND (state <> 'removed' OR removed_at IS NULL) THEN ? ELSE removed_at END,
           removed_outputs = CASE WHEN ? = 1 AND state <> 'removed' THEN ? ELSE removed_outputs END,
           removed_unplaced = CASE WHEN ? = 1 AND state <> 'removed' THEN ? ELSE removed_unplaced END,
           state = ?, verified_at = ?
         WHERE id = ?`,
      )
      .run(
        removing,
        nowIso(),
        removing,
        removal?.outputs ?? null,
        removing,
        removal?.unplaced ?? null,
        state,
        verified ? nowIso() : null,
        id,
      );
    return this.getWorktree(id)!;
  }

  createAttempt(input: CreateAttemptRecord): Attempt {
    const id = newId("att");
    this.db
      .prepare(
        `INSERT INTO attempts (id, task_id, subtask_id, runtime, profile_id, model, state, started_at, permission_level)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.subtaskId ?? null,
        input.runtime,
        input.profileId,
        input.model,
        input.state,
        nowIso(),
        input.permissionLevel ?? null,
      );
    return this.getAttempt(id)!;
  }

  getAttempt(id: string): Attempt | null {
    const row = this.db.prepare("SELECT * FROM attempts WHERE id = ?").get(id) as
      | AttemptRow
      | undefined;
    return row ? mapAttempt(row) : null;
  }

  listAttempts(taskId: string): Attempt[] {
    return (
      this.db
        .prepare("SELECT * FROM attempts WHERE task_id = ? ORDER BY started_at DESC")
        .all(taskId) as unknown as AttemptRow[]
    ).map(mapAttempt);
  }

  listAttemptsForActiveTasks(): Attempt[] {
    return (
      this.db
        .prepare(
          `SELECT a.* FROM attempts a JOIN tasks t ON t.id = a.task_id
           WHERE t.status IN ('preparing','running','needs_attention')
           ORDER BY a.started_at`,
        )
        .all() as unknown as AttemptRow[]
    ).map(mapAttempt);
  }

  updateAttempt(
    id: string,
    patch: Partial<{
      nativeSessionId: string | null;
      nativeThreadId: string | null;
      state: AttemptState;
      pid: number | null;
      processStartedAtMs: number | null;
      processGroupId: number | null;
      endedAt: string | null;
      exitCode: number | null;
      exitSignal: string | null;
      error: string | null;
    }>,
  ): Attempt {
    const current = this.getAttempt(id);
    if (!current) throw new HarnessError("NOT_FOUND", `Attempt ${id} not found`);
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE attempts SET native_session_id=?, native_thread_id=?, state=?, pid=?,
          process_started_at_ms=?, process_group_id=?, ended_at=?, exit_code=?, exit_signal=?, error=?
         WHERE id=?`,
      )
      .run(
        next.nativeSessionId,
        next.nativeThreadId,
        next.state,
        next.pid,
        next.processStartedAtMs,
        next.processGroupId,
        next.endedAt,
        next.exitCode,
        next.exitSignal,
        next.error,
        id,
      );
    return this.getAttempt(id)!;
  }

  createInteraction(input: {
    taskId: string;
    attemptId: string;
    nativeSessionId: string | null;
    nativeRequestId: string;
    kind: InteractionKind;
    operation: string;
    resource: string | null;
    displaySummary: string;
    details: Record<string, unknown>;
    allowedResponses: string[];
  }): Interaction {
    // The same request delivered again while it waits is the same question. One already answered
    // cannot be asked again under its id: the caller gets an error instead of a question nobody
    // sees (which would leave the agent waiting forever).
    const existing = this.findInteractionByRequest(input.attemptId, input.nativeRequestId);
    if (existing?.status === "pending" || existing?.status === "responding") return existing;
    if (existing)
      throw new HarnessError(
        "INTERACTION_ALREADY_RESOLVED",
        `The agent asked again under the id of a question already answered (${input.nativeRequestId}).`,
      );
    const id = newId("itx");
    this.db
      .prepare(
        `INSERT INTO interactions (id, task_id, attempt_id, native_session_id, native_request_id, kind,
          operation, resource, display_summary, details_json, allowed_responses_json, status, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?)`,
      )
      .run(
        id,
        input.taskId,
        input.attemptId,
        input.nativeSessionId,
        input.nativeRequestId,
        input.kind,
        input.operation,
        input.resource,
        input.displaySummary,
        JSON.stringify(input.details),
        JSON.stringify(input.allowedResponses),
        nowIso(),
      );
    return this.getInteraction(id)!;
  }

  getInteraction(id: string): Interaction | null {
    const row = this.db.prepare("SELECT * FROM interactions WHERE id = ?").get(id) as
      | InteractionRow
      | undefined;
    return row ? mapInteraction(row) : null;
  }

  findInteractionByRequest(attemptId: string, nativeRequestId: string): Interaction | null {
    const row = this.db
      .prepare("SELECT * FROM interactions WHERE attempt_id = ? AND native_request_id = ?")
      .get(attemptId, nativeRequestId) as InteractionRow | undefined;
    return row ? mapInteraction(row) : null;
  }

  listInteractions(filter: { status?: InteractionStatus; taskId?: string } = {}): Interaction[] {
    const conditions: string[] = [];
    const values: any[] = [];
    if (filter.status) {
      conditions.push("status = ?");
      values.push(filter.status);
    }
    if (filter.taskId) {
      conditions.push("task_id = ?");
      values.push(filter.taskId);
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    return (
      this.db
        .prepare(`SELECT * FROM interactions${where} ORDER BY created_at ASC`)
        .all(...values) as unknown as InteractionRow[]
    ).map(mapInteraction);
  }

  markInteractionResponding(id: string): Interaction {
    const result = this.db
      .prepare("UPDATE interactions SET status = 'responding' WHERE id = ? AND status = 'pending'")
      .run(id);
    if (Number(result.changes) === 0) {
      const current = this.getInteraction(id);
      if (!current) throw new HarnessError("NOT_FOUND", `Interaction ${id} not found`);
      throw new HarnessError(
        "INTERACTION_ALREADY_RESOLVED",
        `Interaction ${id} is already ${current.status}`,
        false,
        { status: current.status },
      );
    }
    return this.getInteraction(id)!;
  }

  resolveInteraction(
    id: string,
    reply: Record<string, unknown>,
    status: InteractionStatus = "resolved",
  ): Interaction {
    this.db
      .prepare("UPDATE interactions SET status = ?, reply_json = ?, resolved_at = ? WHERE id = ?")
      .run(status, JSON.stringify(reply), nowIso(), id);
    return this.getInteraction(id)!;
  }

  markInteractionsStale(attemptId: string): void {
    this.db
      .prepare(
        "UPDATE interactions SET status = 'stale', resolved_at = ? WHERE attempt_id = ? AND status IN ('pending','responding')",
      )
      .run(nowIso(), attemptId);
  }

  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = ?").get(key) as
      | { value_json: string }
      | undefined;
    return row ? parseJson<T>(row.value_json, fallback) : fallback;
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso());
  }

  appendAudit(
    actor: string,
    action: string,
    target: string | null,
    details: Record<string, unknown> | null,
  ): void {
    this.db
      .prepare(
        "INSERT INTO audit_events (timestamp, actor, action, target, details_json) VALUES (?,?,?,?,?)",
      )
      .run(nowIso(), actor, action, target, details ? JSON.stringify(details) : null);
  }

  listAudit(limit = 200): Array<{
    id: number;
    timestamp: string;
    actor: string;
    action: string;
    target: string | null;
    details: Record<string, unknown> | null;
  }> {
    return (
      this.db.prepare("SELECT * FROM audit_events ORDER BY id DESC LIMIT ?").all(limit) as Array<{
        id: number;
        timestamp: string;
        actor: string;
        action: string;
        target: string | null;
        details_json: string | null;
      }>
    ).map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      actor: row.actor,
      action: row.action,
      target: row.target,
      details: parseJson<Record<string, unknown> | null>(row.details_json, null),
    }));
  }

  listRuntimeInstallations(): RuntimeInstallation[] {
    const rows = this.db
      .prepare("SELECT payload_json FROM runtime_installations ORDER BY runtime")
      .all() as Array<{ payload_json: string }>;
    return rows
      .map((row) => parseJson<RuntimeInstallation | null>(row.payload_json, null))
      .filter((entry): entry is RuntimeInstallation => entry !== null);
  }

  saveRuntimeInstallation(runtime: RuntimeName, payload: unknown): void {
    this.db
      .prepare(
        `INSERT INTO runtime_installations (runtime, payload_json, discovered_at) VALUES (?, ?, ?)
         ON CONFLICT(runtime) DO UPDATE SET payload_json=excluded.payload_json, discovered_at=excluded.discovered_at`,
      )
      .run(runtime, JSON.stringify(payload), nowIso());
  }

  getRuntimeInstallation<T>(runtime: RuntimeName): T | null {
    const row = this.db
      .prepare("SELECT payload_json FROM runtime_installations WHERE runtime = ?")
      .get(runtime) as { payload_json: string } | undefined;
    return row ? parseJson<T | null>(row.payload_json, null) : null;
  }

  createRuntimeProfile(input: {
    id?: string;
    runtime: RuntimeName;
    label: string;
    nativeConfigRoot: string | null;
    configProfile: string | null;
    displayIdentity: string | null;
    validationStatus: RuntimeValidationStatus;
    isDefault?: boolean;
    openCode?: RuntimeProfile["openCode"];
  }): RuntimeProfile {
    const id = input.id ?? newId("prf");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO runtime_profiles (id, runtime, label, native_config_root, config_profile,
          display_identity, validation_status, is_default, created_at, updated_at, opencode_json)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.runtime,
        input.label,
        input.nativeConfigRoot,
        input.configProfile,
        input.displayIdentity,
        input.validationStatus,
        input.isDefault ? 1 : 0,
        now,
        now,
        input.openCode ? JSON.stringify(input.openCode) : null,
      );
    return this.getRuntimeProfile(id)!;
  }

  getRuntimeProfile(id: string): RuntimeProfile | null {
    const row = this.db.prepare("SELECT * FROM runtime_profiles WHERE id = ?").get(id) as
      | {
          id: string;
          runtime: string;
          label: string;
          native_config_root: string | null;
          config_profile: string | null;
          display_identity: string | null;
          validation_status: string;
          is_default: number;
          max_sessions: number | null;
          opencode_json: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      runtime: row.runtime as RuntimeName,
      label: row.label,
      nativeConfigRoot: row.native_config_root,
      configProfile: row.config_profile,
      displayIdentity: row.display_identity,
      validationStatus: row.validation_status as RuntimeValidationStatus,
      isDefault: row.is_default === 1,
      maxSessions: row.max_sessions,
      ...(row.opencode_json
        ? { openCode: JSON.parse(row.opencode_json) as RuntimeProfile["openCode"] }
        : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listRuntimeProfiles(): RuntimeProfile[] {
    const rows = this.db.prepare("SELECT id FROM runtime_profiles ORDER BY label").all() as Array<{
      id: string;
    }>;
    return rows.map((row) => this.getRuntimeProfile(row.id)!).filter(Boolean);
  }

  updateRuntimeProfile(
    id: string,
    patch: Partial<
      Pick<
        RuntimeProfile,
        | "label"
        | "nativeConfigRoot"
        | "configProfile"
        | "displayIdentity"
        | "validationStatus"
        | "isDefault"
        | "maxSessions"
        | "openCode"
      >
    >,
  ): RuntimeProfile {
    const current = this.getRuntimeProfile(id);
    if (!current) throw new HarnessError("NOT_FOUND", `Runtime profile ${id} not found`);
    const next = { ...current, ...patch, updatedAt: nowIso() };
    this.db
      .prepare(
        `UPDATE runtime_profiles SET label=?, native_config_root=?, config_profile=?, display_identity=?,
          validation_status=?, is_default=?, max_sessions=?, updated_at=?, opencode_json=? WHERE id=?`,
      )
      .run(
        next.label,
        next.nativeConfigRoot,
        next.configProfile,
        next.displayIdentity,
        next.validationStatus,
        next.isDefault ? 1 : 0,
        next.maxSessions,
        next.updatedAt,
        next.openCode ? JSON.stringify(next.openCode) : null,
        id,
      );
    return this.getRuntimeProfile(id)!;
  }

  listLoginHolds(): LoginHold[] {
    const rows = this.db
      .prepare(
        "SELECT account_key, until, reason, created_at FROM login_holds ORDER BY account_key",
      )
      .all() as Array<{
      account_key: string;
      until: string | null;
      reason: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      accountKey: row.account_key,
      until: row.until,
      reason: row.reason,
      createdAt: row.created_at,
    }));
  }

  setLoginHold(hold: LoginHold): void {
    this.db
      .prepare(
        `INSERT INTO login_holds (account_key, until, reason, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(account_key) DO UPDATE SET until=excluded.until, reason=excluded.reason,
           created_at=excluded.created_at`,
      )
      .run(hold.accountKey, hold.until, hold.reason, hold.createdAt);
  }

  clearLoginHold(accountKey: string): void {
    this.db.prepare("DELETE FROM login_holds WHERE account_key = ?").run(accountKey);
  }

  /** Drops holds whose reset time has passed (holds without a reset time stay until cleared). */
  clearExpiredLoginHolds(now: string): void {
    this.db.prepare("DELETE FROM login_holds WHERE until IS NOT NULL AND until <= ?").run(now);
  }

  setDefaultRuntimeProfile(id: string, runtime: RuntimeName): void {
    this.db.prepare("UPDATE runtime_profiles SET is_default = 0 WHERE runtime = ?").run(runtime);
    this.db
      .prepare("UPDATE runtime_profiles SET is_default = 1, updated_at = ? WHERE id = ?")
      .run(nowIso(), id);
  }
}
