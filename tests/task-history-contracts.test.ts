import {
  FACT_PERMISSION_LEVELS,
  factSourceId,
  type LeadStep,
  PERMISSION_LEVELS,
  TASK_FACT_VERSION,
  type TaskFact,
  TaskFactSchema,
} from "@kith/contracts";
import { describe, expect, it } from "vitest";

const v = TASK_FACT_VERSION;
const step: LeadStep = {
  id: "s1",
  title: "Do it",
  dependsOn: [],
  status: "pending",
  outcome: null,
};

const samples: TaskFact[] = [
  { kind: "message_posted", v, messageId: "m1", transcriptId: "t1", requestId: "r1" },
  { kind: "turn_claimed", v, attemptId: "a1", generation: 1, messageIds: ["m1"], stage: "decide" },
  { kind: "claim_released", v, attemptId: "a1", messageIds: ["m1"], reason: "pause" },
  {
    kind: "claim_handed_off",
    v,
    fromAttemptId: "a1",
    toAttemptId: "a2",
    messageIds: ["m1"],
    reason: "permission",
  },
  {
    kind: "message_outcome",
    v,
    messageId: "m1",
    outcome: { kind: "scheduled", stepIds: ["s1"] },
    decisionId: "d1",
    revision: 2,
    stepIds: ["s1"],
  },
  {
    kind: "message_answered",
    v,
    messageId: "m1",
    answer: { kind: "plan", decisionId: "d1", revision: 2 },
    transcriptId: "t2",
  },
  { kind: "message_dropped", v, messageId: "m1", reason: "cancelled" },
  {
    kind: "decision_accepted",
    v,
    decisionId: "d1",
    action: "update_plan",
    reason: "because",
    approval: "approved",
    revision: 2,
  },
  {
    kind: "plan_revised",
    v,
    decisionId: "d1",
    revision: 2,
    steps: [step],
    droppedStepIds: [],
    messageIds: ["m1"],
  },
  {
    kind: "decision_summary",
    v,
    action: "propose_work",
    reason: "x",
    at: "2026-01-01",
    historical: true,
  },
  { kind: "approval_recorded", v, decisionId: "d1" },
  {
    kind: "permission_changed",
    v,
    changeId: "c1",
    from: "ask",
    to: "workspace",
    allowed: 1,
  },
  { kind: "worker_started", v, workerId: "w1", stepId: "s1", attemptId: "a1" },
  {
    kind: "worker_start_failed",
    v,
    workerId: "w1",
    stepId: "s1",
    assignmentId: "as1",
    reason: "no agent",
    at: "2026-01-01T00:00:00Z",
  },
  {
    kind: "helper_asked",
    v,
    helperId: "0",
    questionId: "q1",
    groupKey: "lead:1",
    stepId: "s1",
    question: "why?",
  },
  { kind: "helper_answered", v, helperId: "0", questionId: "q1", status: "answered", answer: "x" },
  { kind: "worker_reported", v, workerId: "w1", stepId: "s1", attemptId: "a1", verdict: "accept" },
  { kind: "check_run", v, runId: "run1", status: "passed" },
  { kind: "task_lifecycle", v, transitionId: "l1", transition: "paused" },
  {
    kind: "completion_recorded",
    v,
    completionId: "c1",
    completionKind: "merged",
    status: "accepted",
  },
  { kind: "history_snapshot", v, fields: { a: 1, b: { c: [1, 2] } } },
];

describe("task fact contracts", () => {
  it("every fact kind round-trips through TaskFactSchema", () => {
    const kinds = new Set(samples.map((fact) => fact.kind));
    expect(kinds.size).toBe(21);
    for (const fact of samples) {
      const parsed = TaskFactSchema.parse(JSON.parse(JSON.stringify(fact)));
      expect(parsed).toEqual(fact);
    }
  });

  it("a cancel release and a scoped history snapshot parse, and the scope keeps snapshots apart", () => {
    const cancelled: TaskFact = {
      kind: "claim_released",
      v,
      attemptId: "a1",
      messageIds: ["m1"],
      reason: "cancelled",
    };
    expect(TaskFactSchema.parse(cancelled)).toEqual(cancelled);
    const scoped: TaskFact = { kind: "history_snapshot", v, scope: "inbox-backfill", fields: {} };
    expect(TaskFactSchema.parse(scoped)).toEqual(scoped);
    const general = samples.find((fact) => fact.kind === "history_snapshot")!;
    expect(factSourceId(general)).toBe("snapshot");
    expect(factSourceId(scoped)).toBe("inbox-backfill");
  });

  it("rejects unknown kind and missing v", () => {
    expect(TaskFactSchema.safeParse({ kind: "nope", v, messageId: "m" }).success).toBe(false);
    const { v: _v, ...noVersion } = samples[0]!;
    expect(TaskFactSchema.safeParse(noVersion).success).toBe(false);
    expect(TaskFactSchema.safeParse({ ...samples[0], v: 2 }).success).toBe(false);
  });

  it("factSourceId is stable and distinct for two decisions with identical reason text", () => {
    const make = (decisionId: string): TaskFact => ({
      kind: "decision_accepted",
      v,
      decisionId,
      action: "reply",
      reason: "same reason",
      approval: "approved",
      revision: 1,
    });
    expect(factSourceId(make("d1"))).toBe(factSourceId(make("d1")));
    expect(factSourceId(make("d1"))).not.toBe(factSourceId(make("d2")));
  });

  it("one decision command yields distinct source ids for decision_accepted, plan_revised, message_outcome x2", () => {
    const outcome = (messageId: string): TaskFact => ({
      kind: "message_outcome",
      v,
      messageId,
      outcome: { kind: "scheduled", stepIds: ["s1"] },
      decisionId: "d1",
      revision: 2,
    });
    const ids = [
      factSourceId(samples.find((fact) => fact.kind === "decision_accepted")!),
      factSourceId(samples.find((fact) => fact.kind === "plan_revised")!),
      factSourceId(outcome("m1")),
      factSourceId(outcome("m2")),
    ];
    expect(new Set(ids).size).toBe(4);
  });

  it("decision_accepted marks migration-observed approval; nothing else is accepted", () => {
    const base = samples.find((fact) => fact.kind === "decision_accepted")!;
    const migrated = { ...base, approvalObservedAt: "migration" };
    expect(TaskFactSchema.parse(migrated)).toEqual(migrated);
    expect(factSourceId(TaskFactSchema.parse(migrated))).toBe(factSourceId(base));
    expect(TaskFactSchema.safeParse({ ...base, approvalObservedAt: "runtime" }).success).toBe(
      false,
    );
  });

  it("large payload (>256KiB) parses unchanged", () => {
    const reason = "x".repeat(300 * 1024);
    const fact: TaskFact = {
      kind: "decision_accepted",
      v,
      decisionId: "big",
      action: "reply",
      reason,
      approval: "approved",
      revision: 1,
    };
    const parsed = TaskFactSchema.parse(JSON.parse(JSON.stringify(fact)));
    expect(parsed).toEqual(fact);
    expect((parsed as { reason: string }).reason.length).toBe(300 * 1024);
  });

  it("start failures never collide with worker reports, and permission levels match", () => {
    const failed = samples.find((fact) => fact.kind === "worker_start_failed")!;
    expect(factSourceId(failed)).toBe("start-failure:as1:2026-01-01T00:00:00Z");
    expect(factSourceId(failed)).not.toBe(
      factSourceId(samples.find((fact) => fact.kind === "worker_reported")!),
    );
    expect([...FACT_PERMISSION_LEVELS]).toEqual([...PERMISSION_LEVELS]);
  });
});
