import type { EventEnvelope, TaskWorkflow, TaskWorkflowItem } from "@kith/contracts";
import { findLoop, HarnessError } from "@kith/contracts";
import type { Database } from "../db/database.js";
import type { EventStore } from "../db/event-store.js";
import { newId, type Repositories } from "../db/repositories.js";

interface WorkflowRow {
  id: string;
  project_id: string;
  name: string;
  state: TaskWorkflow["state"];
  created_at: string;
  updated_at: string;
}

/**
 * Task workflows: a named order for some of a project's tasks. A task starts when every task
 * it comes after is done and its result is available in the starting workspace. Kith enforces only
 * facts here (same project, one workflow per task, no loops, started tasks keep their
 * prerequisites); starting uses the normal task Start, so permissions and limits all apply.
 */
export class TaskWorkflowService {
  private unsubscribe: (() => void) | null = null;
  /** One check at a time, so a task is never started twice by overlapping events. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly database: Database,
    private readonly repos: Repositories,
    private readonly events: EventStore,
    /** Start a task for its workflow (the per-task Start refuses tasks in a workflow). */
    private readonly startTask: (taskId: string, after: string[]) => Promise<unknown>,
    /** A task's lead phase, or null when it has none. */
    private readonly phase: (taskId: string) => string | null,
  ) {}

  private get db() {
    return this.database.raw;
  }

  private row(id: string): WorkflowRow {
    const row = this.db.prepare("SELECT * FROM task_workflows WHERE id = ?").get(id) as
      | WorkflowRow
      | undefined;
    if (!row) throw new HarnessError("NOT_FOUND", "Workflow not found.");
    return row;
  }

  private toWorkflow(row: WorkflowRow): TaskWorkflow {
    const items = this.db
      .prepare(
        "SELECT task_id, start_block FROM task_workflow_items WHERE workflow_id = ? ORDER BY position",
      )
      .all(row.id) as { task_id: string; start_block: string | null }[];
    const edges = this.db
      .prepare("SELECT task_id, after_task_id FROM task_workflow_edges WHERE workflow_id = ?")
      .all(row.id) as { task_id: string; after_task_id: string }[];
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      state: row.state,
      items: items.map((item) => ({
        taskId: item.task_id,
        ...(item.start_block && { startBlock: item.start_block }),
        after: edges
          .filter((edge) => edge.task_id === item.task_id)
          .map((edge) => edge.after_task_id),
      })),
      pausedTaskIds: items
        .map((item) => item.task_id)
        .filter((taskId) => this.phase(taskId) === "paused"),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  list(projectId: string): TaskWorkflow[] {
    return (
      this.db
        .prepare("SELECT * FROM task_workflows WHERE project_id = ? ORDER BY created_at")
        .all(projectId) as unknown as WorkflowRow[]
    ).map((row) => this.toWorkflow(row));
  }

  /** Every project's workflows, for the overview and the sidebar count. */
  listAll(): TaskWorkflow[] {
    return (
      this.db
        .prepare("SELECT * FROM task_workflows ORDER BY updated_at DESC")
        .all() as unknown as WorkflowRow[]
    ).map((row) => this.toWorkflow(row));
  }

  get(id: string): TaskWorkflow {
    return this.toWorkflow(this.row(id));
  }

  create(projectId: string, name: string): TaskWorkflow {
    if (!this.repos.getProject(projectId))
      throw new HarnessError("NOT_FOUND", "Project not found.");
    const id = newId("wfl");
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO task_workflows (id, project_id, name, state, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?)",
      )
      .run(id, projectId, name.trim() || "Workflow", now, now);
    return this.get(id);
  }

  rename(id: string, name: string): TaskWorkflow {
    this.row(id);
    this.db
      .prepare("UPDATE task_workflows SET name = ?, updated_at = ? WHERE id = ?")
      .run(name.trim() || "Workflow", new Date().toISOString(), id);
    return this.get(id);
  }

  /** Deleting a workflow never deletes its tasks. */
  delete(id: string): void {
    this.row(id);
    this.db.prepare("DELETE FROM task_workflows WHERE id = ?").run(id);
  }

  /** Replace the workflow's tasks and their order in one validated change. */
  setItems(id: string, items: TaskWorkflowItem[]): TaskWorkflow {
    const workflow = this.get(id);
    if (workflow.state === "running")
      throw new HarnessError("VALIDATION_ERROR", "Pause the workflow to change it.");
    const ids = items.map((item) => item.taskId);
    if (new Set(ids).size !== ids.length)
      throw new HarnessError("VALIDATION_ERROR", "A task appears twice in the workflow.");
    const previous = new Map(workflow.items.map((item) => [item.taskId, new Set(item.after)]));
    for (const item of items) {
      const task = this.repos.getTask(item.taskId);
      if (!task || task.projectId !== workflow.projectId)
        throw new HarnessError("VALIDATION_ERROR", "Every task must belong to this project.");
      const other = this.db
        .prepare(
          "SELECT w.name FROM task_workflow_items i JOIN task_workflows w ON w.id = i.workflow_id WHERE i.task_id = ? AND i.workflow_id != ?",
        )
        .get(item.taskId, id) as { name: string } | undefined;
      if (other)
        throw new HarnessError(
          "VALIDATION_ERROR",
          `"${task.title}" is already in the workflow "${other.name}".`,
        );
      const unknown = item.after.find((after) => !ids.includes(after));
      if (unknown)
        throw new HarnessError(
          "VALIDATION_ERROR",
          `"${task.title}" can only start after tasks in this workflow.`,
        );
      if (item.after.includes(item.taskId))
        throw new HarnessError("VALIDATION_ERROR", `"${task.title}" cannot start after itself.`);
      // A task that already started cannot be made to wait for something new.
      const before = previous.get(item.taskId) ?? new Set<string>();
      if (task.status !== "draft" && item.after.some((after) => !before.has(after)))
        throw new HarnessError(
          "VALIDATION_ERROR",
          `"${task.title}" has already started, so it cannot wait for more tasks.`,
        );
    }
    const loop = findLoop(items);
    if (loop)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `These tasks wait for each other in a loop: ${loop.map((taskId) => this.repos.getTask(taskId)?.title ?? taskId).join(" → ")}.`,
      );
    this.database.transaction(() => {
      this.db.prepare("DELETE FROM task_workflow_edges WHERE workflow_id = ?").run(id);
      this.db.prepare("DELETE FROM task_workflow_items WHERE workflow_id = ?").run(id);
      items.forEach((item, position) => {
        this.db
          .prepare(
            "INSERT INTO task_workflow_items (workflow_id, task_id, position) VALUES (?, ?, ?)",
          )
          .run(id, item.taskId, position);
        for (const after of new Set(item.after))
          this.db
            .prepare(
              "INSERT INTO task_workflow_edges (workflow_id, task_id, after_task_id) VALUES (?, ?, ?)",
            )
            .run(id, item.taskId, after);
      });
      this.db
        .prepare("UPDATE task_workflows SET updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), id);
    });
    return this.get(id);
  }

  async start(id: string): Promise<TaskWorkflow> {
    const workflow = this.get(id);
    if (!workflow.items.length)
      throw new HarnessError("VALIDATION_ERROR", "Add tasks to the workflow before starting it.");
    const resuming = workflow.state === "paused";
    this.setState(id, "running");
    this.events.append(resuming ? "workflow.resumed" : "workflow.started", {
      projectId: workflow.projectId,
      payload: { workflowId: id },
    });
    await this.check(id);
    return this.get(id);
  }

  /** Start nothing new; tasks already running keep going and finish. */
  pause(id: string): TaskWorkflow {
    const workflow = this.get(id);
    if (workflow.state !== "running") return workflow;
    this.setState(id, "paused");
    this.events.append("workflow.paused", {
      projectId: workflow.projectId,
      payload: { workflowId: id },
    });
    return this.get(id);
  }

  /** Why a not-started task cannot be started on its own (its workflow starts it), or null. */
  startBlockReason(taskId: string): string | null {
    const workflow = this.ofTask(taskId);
    const task = this.repos.getTask(taskId);
    if (!workflow || !task || task.status !== "draft") return null;
    const prefix = `"${task.title}" is part of the workflow "${workflow.name}"`;
    const item = workflow.items.find((entry) => entry.taskId === taskId);
    if (item?.startBlock) return item.startBlock;
    const waiting = (item?.after ?? [])
      .map((after) => this.repos.getTask(after))
      .filter((before) => before && before.status !== "done")
      .map((before) => before!.title);
    if (waiting.length)
      return `${prefix}; it starts when ${waiting.join(" and ")} ${waiting.length > 1 ? "are" : "is"} complete.`;
    return `${prefix}; ${workflow.state === "paused" ? "resume" : "start"} the workflow to run it.`;
  }

  private setState(id: string, state: TaskWorkflow["state"]) {
    this.db
      .prepare("UPDATE task_workflows SET state = ?, updated_at = ? WHERE id = ?")
      .run(state, new Date().toISOString(), id);
  }

  /** Start tasks with available prerequisites and finish the workflow when all are done. */
  check(id: string): Promise<void> {
    const run = this.queue.then(async () => {
      const workflow = this.get(id);
      if (workflow.state !== "running") return;
      const status = (taskId: string) => this.repos.getTask(taskId)?.status;
      const successful = (taskId: string) => status(taskId) === "done";
      if (workflow.items.every((item) => successful(item.taskId))) {
        this.setState(id, "done");
        this.events.append("workflow.done", {
          projectId: workflow.projectId,
          payload: { workflowId: id },
        });
        return;
      }
      for (const { taskId } of workflow.items) {
        // Read again before each start: a Pause or an edit may land while tasks start.
        const now = this.get(id);
        if (now.state !== "running") return;
        const item = now.items.find((entry) => entry.taskId === taskId);
        if (!item || status(item.taskId) !== "draft") continue;
        if (!item.after.every(successful)) continue;
        try {
          await this.startTask(item.taskId, item.after);
          this.setStartBlock(id, taskId, null);
          this.events.append("workflow.task_started", {
            taskId: item.taskId,
            projectId: workflow.projectId,
            payload: { workflowId: id },
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.setStartBlock(id, taskId, reason);
          this.events.append("workflow.task_start_failed", {
            taskId: item.taskId,
            projectId: workflow.projectId,
            payload: {
              workflowId: id,
              message: reason,
            },
          });
        }
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  private setStartBlock(workflowId: string, taskId: string, reason: string | null): void {
    this.db
      .prepare(
        "UPDATE task_workflow_items SET start_block = ? WHERE workflow_id = ? AND task_id = ?",
      )
      .run(reason, workflowId, taskId);
  }

  /** Move workflows forward when a task finishes, and after a restart. */
  startWatching(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.events.subscribe((event: EventEnvelope) => {
      if (
        !["task.merged", "task.completed_no_changes", "task.changes_kept"].includes(event.type) ||
        !event.taskId
      )
        return;
      for (const row of this.workflowsOfTask(event.taskId)) void this.check(row);
    });
    const running = this.db
      .prepare("SELECT id FROM task_workflows WHERE state = 'running'")
      .all() as { id: string }[];
    for (const row of running) void this.check(row.id);
  }

  stopWatching(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private workflowsOfTask(taskId: string): string[] {
    return (
      this.db
        .prepare("SELECT workflow_id FROM task_workflow_items WHERE task_id = ?")
        .all(taskId) as { workflow_id: string }[]
    ).map((row) => row.workflow_id);
  }

  /** The workflow a task belongs to, if any (for "Waiting for …" elsewhere). */
  ofTask(taskId: string): TaskWorkflow | null {
    const [id] = this.workflowsOfTask(taskId);
    return id ? this.get(id) : null;
  }
}
