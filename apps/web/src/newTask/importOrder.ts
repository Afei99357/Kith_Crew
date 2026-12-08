import type { LinearIssue, TaskAttachment, TaskWorkflowItem } from "@kith/contracts";

/** The row id of the task typed before importing, kept as an unlinked row. */
export const TYPED_TASK_ID = "typed";

export type ImportedTask = {
  /** The issue id, or TYPED_TASK_ID. */
  id: string;
  issue: LinearIssue | null;
  title: string;
  prompt: string;
  acceptance: string;
  attachments?: TaskAttachment[] | undefined;
};

/** For each imported issue id, the imported issue ids it runs after. */
export type RunsAfter = Record<string, string[]>;

/**
 * Keeps only relations whose blocker is imported (each blocker once, never the issue itself);
 * notes name the ones left out.
 */
export function runsAfterFromIssues(issues: LinearIssue[]): {
  runsAfter: RunsAfter;
  notes: string[];
} {
  const selected = new Set(issues.map((issue) => issue.id));
  const runsAfter: RunsAfter = {};
  const notes: string[] = [];
  for (const issue of issues) {
    const blockers = [
      ...new Map(
        issue.blockedBy.filter((b) => b.id !== issue.id).map((b) => [b.id, b] as const),
      ).values(),
    ];
    runsAfter[issue.id] = blockers.filter((b) => selected.has(b.id)).map((b) => b.id);
    for (const blocker of blockers.filter((b) => !selected.has(b.id))) {
      notes.push(
        `${issue.identifier} is also blocked by ${blocker.identifier}, which isn't imported`,
      );
    }
  }
  return { runsAfter, notes };
}

export function recommendWorkflow(runsAfter: RunsAfter): boolean {
  return Object.values(runsAfter).some((ids) => ids.length > 0);
}

export function defaultWorkflowName(
  tasks: ImportedTask[],
  shared: { project: string | null; cycle: string | null },
): string {
  if (shared.project) return shared.project;
  if (shared.cycle) return shared.cycle;
  const [first] = tasks;
  if (!first) return "";
  return tasks.length === 1 ? first.title : `${first.title} and ${tasks.length - 1} more`;
}

export function toWorkflowItems(order: string[], runsAfter: RunsAfter): TaskWorkflowItem[] {
  return order.map((taskId) => ({ taskId, after: runsAfter[taskId] ?? [] }));
}

/** After importing more issues: rows that were already there keep their (maybe edited) order. */
export function mergeRunsAfter(previous: RunsAfter, computed: RunsAfter): RunsAfter {
  const merged: RunsAfter = {};
  for (const [id, after] of Object.entries(computed)) merged[id] = previous[id] ?? after;
  for (const [id, after] of Object.entries(previous)) merged[id] ??= after;
  return merged;
}

/** The order without a removed row: it neither has a Runs after nor appears in one. */
export function withoutRow(runsAfter: RunsAfter, rowId: string): RunsAfter {
  return Object.fromEntries(
    Object.entries(runsAfter)
      .filter(([id]) => id !== rowId)
      .map(([id, after]) => [id, after.filter((other) => other !== rowId)]),
  );
}

/** The Linear project and cycle every issue shares, if any. */
export function sharedOf(issues: LinearIssue[]): { project: string | null; cycle: string | null } {
  const shared = (pick: (issue: LinearIssue) => { id: string; name: string } | null) => {
    const [first, ...rest] = issues.map(pick);
    return first && rest.every((other) => other?.id === first.id) ? first.name : null;
  };
  return { project: shared((issue) => issue.project), cycle: shared((issue) => issue.cycle) };
}

/** How a row is named in lists: its issue key, or its place for the typed task. */
export function rowKey(task: ImportedTask, index: number): string {
  return task.issue?.identifier ?? `Task ${index + 1}`;
}
