import type { Task, TaskStatus, TaskWorkflow, TaskWorkflowItem } from "@kith/contracts";
import { reasonHead } from "@kith/contracts";

export type Tone = "muted" | "info" | "warn" | "ok" | "danger";

/**
 * How a task stands in its workflow, in plain words. `waiting` holds the tasks with a
 * permission or question pending: such a task is still running, but it is waiting for you.
 */
export function workflowTaskStatus(
  workflow: TaskWorkflow,
  item: TaskWorkflowItem,
  tasks: Map<string, Task>,
  waiting: ReadonlySet<string> = new Set(),
  /** Tasks Kith is holding back (e.g. no free provider session), with why. */
  held: Readonly<Record<string, string>> = {},
): { label: string; tone: Tone; detail?: string } {
  const task = tasks.get(item.taskId);
  if (!task) return { label: "Removed", tone: "muted" };
  if (task.status === "draft") {
    const blocker = workflowBlocker(workflow, item, tasks);
    if (blocker) return { label: blocker.label, tone: blocker.tone, detail: blocker.text };
    const waiting = item.after
      .map((id) => tasks.get(id))
      .filter((before): before is Task => Boolean(before) && before!.status !== "done");
    if (waiting.length && workflow.state !== "draft")
      return { label: `Waiting for ${waiting.map(shortTitle).join(", ")}`, tone: "muted" };
    return { label: workflow.state === "running" ? "Starting…" : "Not started", tone: "muted" };
  }
  if (waiting.has(task.id) && task.status !== "done") return { label: "Needs you", tone: "warn" };
  const reason = held[task.id];
  if (reason) return { label: reasonHead(reason), tone: "muted" };
  switch (task.status) {
    case "done":
      return { label: "Done", tone: "ok" };
    case "awaiting_review":
      return { label: "Ready for review", tone: "ok" };
    case "needs_attention":
    case "interrupted":
    case "merge_conflict":
      return { label: "Needs you", tone: "warn" };
    case "failed":
    case "cancelled":
      return { label: task.status === "failed" ? "Failed" : "Cancelled", tone: "danger" };
    default:
      return { label: "Running", tone: "info" };
  }
}

/**
 * How a prerequisite holds the tasks after it up: stopped (with why), waiting for you to merge
 * (with what to do), or not at all (still running or merged). Exhaustive, so a new task status
 * must be placed here.
 */
function holdUp(
  status: TaskStatus,
): { kind: "stopped"; why: string } | { kind: "merge"; what: string } | null {
  switch (status) {
    case "failed":
      return { kind: "stopped", why: "it failed" };
    case "cancelled":
      return { kind: "stopped", why: "it was cancelled" };
    case "interrupted":
    case "stopped":
      return { kind: "stopped", why: "it stopped" };
    case "needs_attention":
      return { kind: "stopped", why: "it needs your attention" };
    case "awaiting_review":
      return { kind: "merge", what: "review and merge" };
    case "merge_conflict":
      return { kind: "merge", what: "resolve the merge conflict in" };
    case "draft":
    case "queued":
    case "preparing":
    case "running":
    case "done":
      return null;
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

export interface WorkflowBlocker {
  /** The task holding the workflow up; open it to fix it. */
  taskId: string;
  /** The full sentence, for the workflow page and the waiting task's page. */
  text: string;
  /** A short fixed form for status badges ("Blocked", "Waiting for merge"). */
  label: string;
  tone: Tone;
}

/**
 * What holds a not-started task up in a running or paused workflow: a task it waits for that
 * stopped, or one that waits for your review. Null when nothing needs doing.
 */
export function workflowBlocker(
  workflow: TaskWorkflow,
  item: TaskWorkflowItem,
  tasks: Map<string, Task>,
): WorkflowBlocker | null {
  if (workflow.state !== "running" && workflow.state !== "paused") return null;
  if (tasks.get(item.taskId)?.status !== "draft") return null;
  if (item.startBlock)
    return { taskId: item.taskId, text: item.startBlock, label: "Blocked", tone: "warn" };
  const before = item.after
    .map((id) => tasks.get(id))
    .filter((task): task is Task => Boolean(task));
  const paused = before.find((task) => workflow.pausedTaskIds.includes(task.id));
  if (paused)
    return {
      taskId: paused.id,
      text: `Waiting on "${paused.title}": it's paused. Resume it to continue.`,
      label: "Blocked",
      tone: "warn",
    };
  for (const task of before) {
    const hold = holdUp(task.status);
    if (hold?.kind === "stopped")
      return {
        taskId: task.id,
        text: `Waiting on "${task.title}": ${hold.why}. Open it to fix it, or pause the workflow and remove it.`,
        label: "Blocked",
        tone: "danger",
      };
  }
  for (const task of before) {
    const hold = holdUp(task.status);
    if (hold?.kind === "merge")
      return {
        taskId: task.id,
        text: `Waiting for you to ${hold.what} "${task.title}".`,
        label: "Waiting for merge",
        tone: "warn",
      };
  }
  return null;
}

/** Everything holding a workflow up, once per blocking task. */
export function workflowBlockers(
  workflow: TaskWorkflow,
  tasks: Map<string, Task>,
): WorkflowBlocker[] {
  const found = new Map<string, WorkflowBlocker>();
  for (const item of workflow.items) {
    const blocker = workflowBlocker(workflow, item, tasks);
    if (blocker && !found.has(blocker.taskId)) found.set(blocker.taskId, blocker);
  }
  return [...found.values()];
}

/** A short name for a task: its Linear key if it has one, else its title. */
export function shortTitle(task: Task): string {
  return /^[A-Z]+-\d+/.exec(task.title)?.[0] ?? task.title;
}
