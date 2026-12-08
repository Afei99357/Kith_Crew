import type { NeedItem, Task, TaskStatus } from "@kith/contracts";

export type TaskBucket = "active" | "attention" | "review" | "completed";
export type TaskFilter = TaskBucket | TaskStatus;

export const TASK_STATUSES: TaskStatus[] = [
  "draft",
  "queued",
  "preparing",
  "running",
  "needs_attention",
  "stopped",
  "awaiting_review",
  "interrupted",
  "failed",
  "cancelled",
  "done",
  "merge_conflict",
];

export const TASK_BUCKETS: Array<{ id: TaskBucket; label: string; statuses: TaskStatus[] }> = [
  { id: "active", label: "In progress", statuses: ["queued", "preparing", "running"] },
  {
    id: "attention",
    label: "Needs attention",
    statuses: ["needs_attention", "interrupted", "failed", "merge_conflict"],
  },
  { id: "review", label: "Awaiting review", statuses: ["awaiting_review"] },
  { id: "completed", label: "Completed", statuses: ["done"] },
];

export const TASK_STATUS_GROUPS: Array<{
  id: string;
  label: string;
  statuses: TaskStatus[];
}> = [
  {
    id: "progress",
    label: "In progress",
    statuses: ["queued", "preparing", "running"],
  },
  {
    id: "attention",
    label: "Needs attention",
    statuses: ["needs_attention", "interrupted", "failed", "merge_conflict"],
  },
  { id: "review", label: "Awaiting review", statuses: ["awaiting_review"] },
  { id: "completed", label: "Completed", statuses: ["done"] },
  { id: "other", label: "Other", statuses: ["draft", "stopped", "cancelled"] },
];

export function expandTaskFilters(filters: TaskFilter[]): TaskStatus[] {
  const result = new Set<TaskStatus>();
  for (const filter of filters) {
    const bucket = TASK_BUCKETS.find((entry) => entry.id === filter);
    if (bucket) {
      for (const status of bucket.statuses) result.add(status);
    } else {
      result.add(filter as TaskStatus);
    }
  }
  return [...result];
}

export function taskVisible(task: Task, showArchived: boolean): boolean {
  return showArchived || !task.archivedAt;
}

/**
 * Whether a task belongs to a bucket. "Needs attention" is the server's list: anything waiting on
 * the user except review (its own bucket), plus a task that failed or was interrupted. A stop the
 * user already answered is not attention, whatever the status says.
 */
export function taskMatchesBucket(
  task: Task,
  bucket: TaskBucket,
  needs: Record<string, NeedItem[]>,
): boolean {
  if (bucket === "attention")
    return (
      (needs[task.id] ?? []).some((item) => item.kind !== "review") ||
      task.status === "interrupted" ||
      task.status === "failed"
    );
  const definition = TASK_BUCKETS.find((entry) => entry.id === bucket);
  return definition?.statuses.includes(task.status) ?? false;
}
