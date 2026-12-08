import { describe, expect, it } from "vitest";
import { leadStage, readySteps } from "../apps/server/src/orchestration/lead-stage.js";
import {
  AUTO_RESOLVE_LIMIT,
  resolveConflictAutomatically,
} from "../apps/server/src/orchestration/merge-conflicts.js";
import type {
  WorkerRecord,
  WorkflowState,
} from "../apps/server/src/orchestration/workflow-store.js";

/** A worker whose accepted result conflicted when Kith merged it into the task. */
function conflicted(id: string, stepId: string, supersedes?: string): WorkerRecord {
  return {
    input: {
      id,
      objective: "Do it",
      agentId: "agt_a",
      scope: ["."],
      stepIds: [stepId],
      successCriteria: ["done"],
      ...(supersedes ? { supersedesAssignmentId: supersedes } : {}),
    },
    dispatchState: "completed",
    reviewState: "accepted",
    reviewed: true,
    integrationState: "conflicted",
    sourceSha: `sha-${id}`,
    integration: {
      beforeSha: "head",
      sourceSha: `sha-${id}`,
      afterSha: null,
      state: "conflicted",
      verificationIds: [],
      conflictFiles: ["tests/test_storage.py"],
    },
  } as unknown as WorkerRecord;
}

function stateWith(workers: WorkerRecord[], stepIds: string[]): WorkflowState {
  return {
    approved: true,
    plan: stepIds.map((id) => ({ id, title: id, dependsOn: [], status: "running", outcome: null })),
    workers,
  } as unknown as WorkflowState;
}

describe("merge conflicts between parallel results", () => {
  it("hands a conflict back to Kith's schedule without a lead turn", () => {
    const worker = conflicted("a-work", "a");
    const state = stateWith([worker], ["a"]);
    expect(resolveConflictAutomatically(state, worker)).toBe(true);
    expect(worker.repairRequested).toBe(true);
    expect(worker.dispatchState).toBe("cancelled");
    expect(state.plan[0]!.status).toBe("failed");
    expect(state.plan[0]!.outcome).toContain("tests/test_storage.py");
    // Kith schedules the resolution; the lead is not asked to repair.
    expect(readySteps(state)).toEqual(["a"]);
    expect(leadStage(state).kind).not.toBe("repair_worker");
  });

  it("resolves one conflict at a time, each on top of the last", () => {
    const first = conflicted("a-work", "a");
    const second = conflicted("b-work", "b");
    const state = stateWith([first, second], ["a", "b"]);
    resolveConflictAutomatically(state, first);
    resolveConflictAutomatically(state, second);
    expect(readySteps(state)).toEqual(["a", "b"]);
    // a's resolution is under way: b waits for it to land.
    const resolving = {
      ...conflicted("a-repair-2", "a", "a-work"),
      dispatchState: "running",
      reviewState: "pending",
      integrationState: "pending",
      integration: undefined,
    } as unknown as WorkerRecord;
    state.workers.push(resolving);
    expect(readySteps(state)).toEqual([]);
    // Once it landed, b's resolution may start.
    resolving.dispatchState = "completed";
    resolving.integrationState = "verified";
    expect(readySteps(state)).toEqual(["b"]);
  });

  it("asks the lead once the step keeps conflicting", () => {
    const workers = [conflicted("a-work", "a")];
    for (let n = 2; n <= AUTO_RESOLVE_LIMIT + 1; n++)
      workers.push(conflicted(`a-repair-${n}`, "a", workers.at(-1)!.input.id));
    const state = stateWith(workers, ["a"]);
    for (const worker of workers.slice(0, -1)) {
      worker.dispatchState = "cancelled";
      worker.repairRequested = true;
    }
    const last = workers.at(-1)!;
    expect(resolveConflictAutomatically(state, last)).toBe(false);
    expect(last.repairRequested).toBeUndefined();
    expect(leadStage(state)).toEqual({ kind: "repair_worker", workerId: last.input.id });
  });
});
