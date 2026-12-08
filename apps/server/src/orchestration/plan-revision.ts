import { dependencyLoop, type LeadStep } from "@kith/contracts";
import { CommandError } from "./command-bridge.js";
import type { WorkerRecord } from "./workflow-store.js";

/**
 * Plan revisions protect the past and leave the future to the lead.
 *
 * Past (locked): steps that are completed, reported, running, or assigned to a live worker.
 * They must stay exactly as they are, with their evidence; only a step waiting for the lead's
 * repair may name another agent for its next attempt (awaitsRepair).
 *
 * Future (open): steps that have not started. The lead may edit, reorder, merge, split or
 * drop them; dropped steps are returned so the revision history can record them.
 */
export function lockedReason(step: LeadStep, workers: WorkerRecord[]): string | null {
  if (["completed", "reported", "running"].includes(step.status)) return step.status;
  const assigned = workers.some(
    (worker) =>
      worker.dispatchState !== "cancelled" &&
      worker.dispatchState !== "failed" &&
      worker.reviewState !== "superseded" &&
      worker.input.stepIds?.includes(step.id),
  );
  return assigned ? "assigned to a worker" : null;
}

/**
 * A running step whose attempts all failed or ended waits for the lead's repair (no worker writes
 * it now): the lead may name another agent for its next attempt, and nothing else about it.
 */
export function awaitsRepair(step: LeadStep, workers: WorkerRecord[]): boolean {
  const attempts = workers.filter((worker) => worker.input.stepIds?.includes(step.id));
  return (
    step.status === "running" &&
    attempts.length > 0 &&
    attempts.every(
      (worker) =>
        worker.dispatchState === "failed" ||
        worker.dispatchState === "cancelled" ||
        worker.reviewState === "superseded",
    )
  );
}

export function stepDefinition(step?: LeadStep): string | undefined {
  if (!step) return undefined;
  const { title, details, scope, dependsOn, agent } = step;
  return JSON.stringify({ title, details, scope, dependsOn, agent });
}

/**
 * Apply the lead's revised plan. Kith keeps the past itself: locked steps stay exactly as
 * stored whatever the lead sends about them (or if it leaves them out), so the lead never has
 * to copy them back. Open steps take the lead's title, dependencies, files and agent, but
 * never its status or outcome. Open steps the lead leaves out are dropped. Only facts reject:
 * an empty plan, an unknown dependency, or a cycle. Steps are ordered by dependency.
 */
export function mergePlanRevision(
  current: LeadStep[],
  next: LeadStep[],
  workers: WorkerRecord[],
): { plan: LeadStep[]; dropped: LeadStep[] } {
  const sent = new Map<string, LeadStep>();
  for (const step of next) sent.set(step.id, step); // A repeated id: the last one wins.
  const kept: LeadStep[] = [];
  const dropped: LeadStep[] = [];
  for (const old of current) {
    const proposed = sent.get(old.id);
    sent.delete(old.id);
    if (lockedReason(old, workers))
      kept.push(
        proposed?.agent !== undefined && awaitsRepair(old, workers)
          ? { ...old, agent: proposed.agent }
          : old,
      );
    else if (!proposed) dropped.push(old);
    else
      kept.push({
        ...old,
        title: proposed.title,
        dependsOn: proposed.dependsOn ?? [],
        ...(proposed.scope !== undefined ? { scope: proposed.scope } : {}),
        ...(proposed.agent !== undefined ? { agent: proposed.agent } : {}),
        ...(proposed.pageSection !== undefined ? { pageSection: proposed.pageSection } : {}),
        ...(proposed.details !== undefined && !old.mergeFrom ? { details: proposed.details } : {}),
      });
  }
  for (const step of sent.values())
    kept.push({
      id: step.id,
      title: step.title,
      dependsOn: step.dependsOn ?? [],
      status: "pending",
      outcome: null,
      ...(step.scope !== undefined ? { scope: step.scope } : {}),
      ...(step.agent !== undefined ? { agent: step.agent } : {}),
      ...(step.pageSection !== undefined ? { pageSection: step.pageSection } : {}),
      ...(step.details !== undefined ? { details: step.details } : {}),
    });
  if (!kept.length) throw new CommandError("NOT_READY", "A plan must have at least one step.");
  const ids = new Set(kept.map((step) => step.id));
  for (const step of kept) {
    // A dependency on a dropped step is meaningless now; anything else unknown is a mistake.
    step.dependsOn = step.dependsOn.filter(
      (id) => ids.has(id) || !dropped.some((gone) => gone.id === id),
    );
    const unknown = step.dependsOn.find((id) => !ids.has(id));
    if (unknown)
      throw new CommandError(
        "NOT_READY",
        `Step ${step.id} depends on "${unknown}", which isn't a step in this plan.`,
      );
  }
  const loop = dependencyLoop(new Map(kept.map((step) => [step.id, step.dependsOn])));
  if (loop)
    throw new CommandError(
      "NOT_READY",
      `These steps depend on each other in a loop: ${loop.join(" → ")}.`,
    );
  // Order by dependency, keeping the lead's order where it can.
  const ordered: LeadStep[] = [];
  const placed = new Set<string>();
  while (ordered.length < kept.length) {
    const next = kept.find(
      (step) => !placed.has(step.id) && step.dependsOn.every((id) => placed.has(id)),
    )!;
    ordered.push(next);
    placed.add(next.id);
  }
  return { plan: ordered, dropped };
}
