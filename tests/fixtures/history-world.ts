import {
  type HelperQuestion,
  type LeadDecision,
  LeadDecisionSchema,
  type LeadStep,
} from "@kith/contracts";
import { workerStartFailed } from "../../apps/server/src/db/history-facts.js";
import { Repositories } from "../../apps/server/src/db/repositories.js";
import { VerificationRepository } from "../../apps/server/src/db/verification-repository.js";
import {
  emptyWorkflow,
  nextPlanRevision,
  type PlanRevisionDraft,
  type WorkerRecord,
  type WorkflowState,
  WorkflowStore,
} from "../../apps/server/src/orchestration/workflow-store.js";
import { TaskHistoryService } from "../../apps/server/src/services/task-history-service.js";
import { inboxFixture } from "./inbox-db.js";

export const step = (id: string, title = id, status = "pending"): LeadStep =>
  ({ id, title, dependsOn: [], status, outcome: null }) as LeadStep;

export const AGENTS = [
  { id: "lead", name: "Lead" },
  { id: "codex", name: "Codex" },
  { id: "oc", name: "OpenCode worker" },
];

/**
 * A lead task whose history is written through the real write paths (inbox posts, decisions,
 * workflow saves, check runs, permission changes), plus the service that reads it back.
 */
export function historyWorld() {
  const f = inboxFixture();
  const { db, taskId } = f;
  const workflows = new WorkflowStore(db);
  const repos = new Repositories(db);
  const verification = new VerificationRepository(db);
  workflows.save(taskId, emptyWorkflow());
  db.raw.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(taskId);
  const service = new TaskHistoryService({
    database: db,
    inbox: workflows.leadInbox,
    verification,
    workflow: (id) => workflows.get(id),
    agents: () => AGENTS,
  });
  let clock = Date.parse("2026-11-01T10:00:00.000Z");
  const tick = () => {
    clock += 60_000;
    return new Date(clock).toISOString();
  };
  const make = (id: string, extra: Partial<LeadDecision> = {}): LeadDecision =>
    LeadDecisionSchema.parse({
      protocolVersion: 1,
      id,
      generation: f.run.generation,
      expectedRevision: f.core.get(taskId)!.revision,
      reason: `Reason for ${id}. More detail follows here.`,
      action: "reply",
      ...extra,
    });
  const decide = (
    decision: LeadDecision,
    // biome-ignore lint/suspicious/noConfusingVoidType: an apply that revises nothing may be a plain () => {}.
    apply: (state: WorkflowState) => PlanRevisionDraft | undefined | void = () => {},
    transcriptId?: string,
  ) => workflows.decision(taskId, decision, apply, () => transcriptId);
  /** Changes the saved workflow in one transaction; facts are recorded explicitly, as at runtime. */
  const mutate = (fn: (state: WorkflowState) => void) => {
    const state = workflows.get(taskId)!;
    db.transaction(() => {
      fn(state);
      workflows.save(taskId, state);
    });
  };
  /**
   * A plan revision recorded without a decision command: the plan, the current-revision marker
   * and its `plan_revised` fact (the revision history's one owner), in one transaction.
   */
  const revise = (
    decisionId: string,
    steps: LeadStep[],
    extra: { messageIds?: string[]; droppedStepIds?: string[]; at?: string } = {},
  ) =>
    mutate((state) => {
      state.plan = steps;
      const revision = nextPlanRevision(state, decisionId);
      workflows.fact(
        taskId,
        {
          kind: "plan_revised",
          v: 1,
          decisionId,
          revision,
          steps: structuredClone(steps),
          droppedStepIds: extra.droppedStepIds ?? [],
          messageIds: extra.messageIds ?? [],
        },
        extra.at ?? tick(),
      );
    });
  const assistant = (text: string, payload: Record<string, unknown> = {}) =>
    f.conversations.createMessage({ taskId, role: "assistant", kind: "message", text, payload }).id;
  /** The `message_answered` facts a lead reply writes (as InboxRepository.answer does). */
  const answered = (transcriptId: string, decisionId: string, ids: string[], revision?: number) => {
    db.transaction(() => {
      for (const messageId of ids)
        workflows.fact(taskId, {
          kind: "message_answered",
          v: 1,
          messageId,
          answer: {
            kind: revision ? "plan" : "reply",
            decisionId,
            ...(revision ? { revision } : {}),
          },
          transcriptId,
        });
    });
  };
  /** The opening prompt as Kith writes it (TranscriptService.ensureInitial): row, then fact. */
  const opening = () => {
    const id = f.conversations.createMessage({
      taskId,
      role: "user",
      kind: "message",
      text: "Build the thing. It must work well.",
      status: "delivered",
      dedupeKey: "task-prompt",
      payload: { initialPrompt: true },
    }).id;
    f.conversations.recordOpeningFact(taskId);
    return id;
  };
  return {
    ...f,
    workflows,
    repos,
    verification,
    service,
    make,
    decide,
    mutate,
    revise,
    assistant,
    answered,
    opening,
    tick,
  };
}

export type HistoryWorld = ReturnType<typeof historyWorld>;

export function worker(id: string, stepId: string, agentId: string): WorkerRecord {
  return {
    input: {
      id,
      objective: `Do ${stepId}\nwith care`,
      stepIds: [stepId],
      agentId,
      scope: ["src"],
      successCriteria: ["works"],
    },
    selection: { runtime: "codex", provider: "fake", model: "m" },
    dispatchState: "queued",
    reviewState: "pending",
    integrationState: "pending",
    inputSha: null,
    sourceSha: null,
    snapshot: null,
    integration: null,
    attemptId: null,
    attemptedAgentIds: [],
    attemptFailures: [],
    worktreePath: null,
    branch: null,
    report: null,
    startedAt: null,
    finishedAt: null,
    reviewed: false,
  } as unknown as WorkerRecord;
}

export function helper(
  id: string,
  extra: Partial<HelperQuestion> & Pick<HelperQuestion, "askedAt" | "askedBy">,
): HelperQuestion {
  return {
    id,
    number: 1,
    question: `What about ${id}? Explain.`,
    agentIndex: 0,
    selection: { runtime: "opencode", provider: "fake", model: "m" },
    status: "waiting",
    waitingReason: null,
    startedAt: null,
    endedAt: null,
    answer: null,
    askedInDecisionRound: 1,
    usedInStepIds: [],
    attemptId: null,
    ...extra,
  } as HelperQuestion;
}

/** Every durable "What happened" kind, written through the real paths. */
export function richHistory(w: HistoryWorld) {
  const { taskId } = w;
  w.opening();
  w.core.changePermission(taskId, "workspace");
  const m1 = w.post("Please add docs.");
  const plan = [step("s1", "Write code"), step("s2", "Write docs")];
  w.decide(w.make("d1", { action: "propose_work", plan, helperIds: ["q1"] }), (state) => {
    state.plan = plan;
    nextPlanRevision(state, "d1");
    return { steps: plan, createdAt: w.tick() };
  });
  const r1 = w.assistant("Sure, docs come later.\nSecond line");
  w.decide(w.make("d2", { action: "reply" }), () => {}, r1);
  w.answered(r1, "d2", [m1]);
  const m2 = w.post("Also add tests please.");
  const revised = [
    step("s1", "Write code", "running"),
    step("s2", "Write docs"),
    step("s3", "Tests"),
  ];
  const r2 = w.assistant("Added a test step.");
  w.decide(
    w.make("d3", { action: "update_plan", plan: revised }),
    (state) => {
      state.plan = revised;
      nextPlanRevision(state, "d3");
      return { steps: revised, createdAt: w.tick() };
    },
    r2,
  );
  w.answered(r2, "d3", [m2], 2);
  w.decide(w.make("d4", { action: "implement_step", stepId: "s1" }));
  w.decide(w.make("d5", { action: "review_result", stepId: "s2", verdict: "reject" }));
  w.decide(w.make("d6", { action: "assess_step", stepId: "s1", verdict: "accept" }));
  w.decide(w.make("d7", { action: "repair", stepId: "s3" }));
  w.decide(
    w.make("d8", {
      action: "request_assignments",
      assignments: [
        {
          id: "w1",
          objective: "Do s2",
          stepIds: ["s2"],
          agentId: "codex",
          scope: ["src"],
          successCriteria: ["works"],
        },
      ],
    }),
  );
  w.decide(w.make("d9", { action: "request_integration", assignmentId: "w1" }));
  w.decide(w.make("d10", { action: "request_verification" }));
  w.decide(w.make("d11", { action: "request_human" }));
  // An earlier completion the lead withdrew, then the final one (it carries the criteria).
  w.decide(w.make("d11b", { action: "propose_complete" }));
  w.decide(w.make("d12", { action: "propose_complete" }));
  w.decide(w.make("d13", { action: "confirm_no_changes" }));
  // Workers: w1 failed to start once, then ran and finished; w2 is a second attempt at s2.
  const attempt = w.repos.createAttempt({
    taskId,
    subtaskId: "w1",
    runtime: "codex",
    profileId: null,
    model: "m",
    state: "running",
    permissionLevel: "full",
  } as Parameters<typeof w.repos.createAttempt>[0]);
  w.mutate((state) => {
    const one = worker("w1", "s2", "codex");
    one.attemptFailures = [{ agentId: "oc", error: "No login. Sign in first.", at: w.tick() }];
    state.workers = [one, worker("w2", "s2", "oc")];
    // Recorded where dispatch fails (coordinator), in the same transaction.
    w.workflows.fact(
      taskId,
      workerStartFailed(one, one.attemptFailures[0]!)!,
      one.attemptFailures[0]!.at,
    );
  });
  w.mutate((state) => {
    const one = state.workers[0]!;
    one.attemptId = attempt.id;
    one.startedAt = w.tick();
    one.dispatchState = "running";
    w.workflows.recordWorkerStarted(taskId, one);
  });
  w.mutate((state) => {
    const one = state.workers[0]!;
    one.dispatchState = "completed";
    one.reviewState = "accepted";
    one.finishedAt = w.tick();
    one.snapshot = { patch: "", paths: ["src/a.ts", "src/b.ts"], truncated: false };
    one.report = {
      status: "completed",
      summary: "Wrote the docs. All good.",
      headSha: null,
      dirty: false,
    } as WorkerRecord["report"];
    w.workflows.recordWorkerReported(taskId, one);
  });
  w.mutate((state) => {
    const two = state.workers[1]!;
    two.attemptId = "att-w2";
    two.startedAt = w.tick();
    two.dispatchState = "running";
    w.workflows.recordWorkerStarted(taskId, two);
  });
  w.mutate((state) => {
    const two = state.workers[1]!;
    two.dispatchState = "failed";
    two.finishedAt = w.tick();
    two.report = {
      status: "failed",
      summary: "Tried.",
      failure: "Tests broke. Badly.",
      headSha: null,
      dirty: false,
    } as WorkerRecord["report"];
    w.workflows.recordWorkerReported(taskId, two);
  });
  // Helpers: two lead questions in one round (one answered, one failed), one worker question.
  w.mutate((state) => {
    state.helpers = [
      helper("q1", { askedAt: w.tick(), askedBy: { role: "lead", planning: true } }),
      helper("q2", { askedAt: w.tick(), askedBy: { role: "lead", planning: true } }),
      helper("q3", {
        askedAt: w.tick(),
        askedBy: { role: "worker", workerId: "w1", stepIds: ["s2"] },
        askedInDecisionRound: 2,
      }),
    ];
    for (const question of state.helpers) w.workflows.recordHelperAsked(taskId, state, question);
  });
  w.mutate((state) => {
    state.helpers[0]!.status = "answered";
    state.helpers[0]!.endedAt = w.tick();
    state.helpers[0]!.answer = {
      status: "answered",
      answer: "Use the cache. It is fast.",
      sources: [],
      confidence: "high",
    };
    state.helpers[1]!.status = "failed";
    state.helpers[1]!.endedAt = w.tick();
    w.workflows.recordHelperAnswered(taskId, state.helpers[0]!);
    w.workflows.recordHelperAnswered(taskId, state.helpers[1]!);
  });
  // Checks: one after merging w1 (failed), one final (passed).
  const run = (assignmentId: string | null, result: "passed" | "failed") =>
    w.verification.recordVerification({
      assignmentId,
      parentTaskId: taskId,
      subtaskId: null,
      commandRef: "c",
      commandDisplay: "/bin/bash -lc pnpm test",
      exitCode: result === "passed" ? 0 : 1,
      result,
      startedAt: w.tick(),
      endedAt: w.tick(),
      stdoutDigest: null,
      stdoutExcerpt: "line1\nline2\nFAIL x",
      stderrDigest: null,
      stderrExcerpt: "",
      artifactPath: null,
    });
  run("w1", "failed");
  const final = run(null, "passed");
  w.mutate((state) => {
    state.verification = { status: "passed", runIds: [final.id], fingerprint: null };
    state.criteria = [
      { criterion: "Docs exist", outcome: "met", reason: "Yes.", evidence: [] },
      { criterion: "Tests pass", outcome: "unverified", reason: "Lead says so.", evidence: [] },
    ] as WorkflowState["criteria"];
  });
  w.post("Thanks! One more thing.\n\nA second paragraph.");
  return { m1, m2, r1, r2 };
}
