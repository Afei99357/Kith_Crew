import type { VerificationRun } from "@kith/contracts";
import type { LeadContext } from "./api.js";

/**
 * Why Kith ran a check: the final check before the lead may finish (the runs its last
 * completion check used), a check after a worker's result was merged, or another task check.
 */
export function checkRunPurpose(
  run: Pick<VerificationRun, "id" | "assignmentId">,
  lead: LeadContext | null | undefined,
): { final: boolean; label: string } {
  const workflow = lead?.workflow;
  if (workflow?.verification.runIds?.includes(run.id))
    return { final: true, label: "final check before finishing" };
  if (run.assignmentId) {
    const stepId = lead?.assignments.find((entry) => entry.input.id === run.assignmentId)?.input
      .stepIds?.[0];
    const index = stepId ? (workflow?.plan.findIndex((step) => step.id === stepId) ?? -1) : -1;
    return {
      final: false,
      label: index >= 0 ? `after merging step ${index + 1}` : "after merging a worker's result",
    };
  }
  return { final: false, label: "on the task" };
}
