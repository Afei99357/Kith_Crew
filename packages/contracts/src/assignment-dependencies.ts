/**
 * Which assignments wait for which, derived from the plan. The lead never states this:
 * assignment A waits for assignment B when a step of A depends on an unfinished step that
 * B owns. A completed step imposes no wait, and steps inside one assignment never make it
 * wait for itself.
 */
export interface DependencyStep {
  id: string;
  dependsOn: string[];
  status: string;
}
export interface DependencyAssignment {
  input: { id: string; stepIds?: string[] | undefined };
  dispatchState: string;
  reviewState: string;
}

/** Whether the assignment still owns its steps (not cancelled or replaced). */
export function ownsSteps(assignment: DependencyAssignment): boolean {
  return assignment.dispatchState !== "cancelled" && assignment.reviewState !== "superseded";
}

/** For every assignment id, the ids of the assignments it waits for. */
export function assignmentDependencies(
  plan: DependencyStep[],
  assignments: DependencyAssignment[],
): Map<string, string[]> {
  const steps = new Map(plan.map((step) => [step.id, step]));
  // The current owner of each step: the latest assignment that still owns it.
  const owner = new Map<string, string>();
  for (const assignment of assignments)
    if (ownsSteps(assignment))
      for (const stepId of assignment.input.stepIds ?? []) owner.set(stepId, assignment.input.id);
  const result = new Map<string, string[]>();
  for (const assignment of assignments) {
    const own = new Set(assignment.input.stepIds ?? []);
    const waits = new Set<string>();
    if (ownsSteps(assignment))
      for (const stepId of own)
        for (const dependency of steps.get(stepId)?.dependsOn ?? []) {
          if (own.has(dependency) || steps.get(dependency)?.status === "completed") continue;
          const by = owner.get(dependency);
          if (by && by !== assignment.input.id) waits.add(by);
        }
    result.set(assignment.input.id, [...waits]);
  }
  return result;
}

/** A loop in a dependency graph as a path that returns to its start (a → b → a), or null. */
export function dependencyLoop(graph: Map<string, string[]>): string[] | null {
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "visiting") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "visiting");
    path.push(id);
    for (const next of graph.get(id) ?? []) {
      const loop = visit(next);
      if (loop) return loop;
    }
    path.pop();
    state.set(id, "done");
    return null;
  };
  for (const id of graph.keys()) {
    const loop = visit(id);
    if (loop) return loop;
  }
  return null;
}
