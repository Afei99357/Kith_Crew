import type { TaskWorkflowItem } from "./index.js";

/** A loop in "starts after", as the task ids around it, or null. */
export function findLoop(items: TaskWorkflowItem[]): string[] | null {
  const after = new Map(items.map((item) => [item.taskId, item.after]));
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "visiting") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "visiting");
    path.push(id);
    for (const next of after.get(id) ?? []) {
      const loop = visit(next);
      if (loop) return loop;
    }
    path.pop();
    state.set(id, "done");
    return null;
  };
  for (const item of items) {
    const loop = visit(item.taskId);
    if (loop) return loop;
  }
  return null;
}

/** Whether making `taskId` start after `afterId` would close a loop. */
export function wouldCreateLoop(
  items: TaskWorkflowItem[],
  taskId: string,
  afterId: string,
): boolean {
  return (
    findLoop(
      items.some((item) => item.taskId === taskId)
        ? items.map((item) =>
            item.taskId === taskId ? { ...item, after: [...item.after, afterId] } : item,
          )
        : [...items, { taskId, after: [afterId] }],
    ) !== null
  );
}

/**
 * Tasks grouped into stages: stage n holds the tasks whose longest "starts after"
 * chain is n-1, so everything in one stage can run side by side. Input order is
 * kept inside a stage. Callers pass loop-free items.
 */
export function workflowStages(items: TaskWorkflowItem[]): string[][] {
  const after = new Map(items.map((item) => [item.taskId, item.after]));
  const depths = new Map<string, number>();
  const depth = (id: string): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    const value = 1 + Math.max(0, ...(after.get(id) ?? []).map(depth));
    depths.set(id, value);
    return value;
  };
  const stages: string[][] = [];
  for (const item of items) {
    const index = depth(item.taskId) - 1;
    const stage = stages[index] ?? [];
    stage.push(item.taskId);
    stages[index] = stage;
  }
  return stages;
}
