import { type EnginePolicy, heldStepIds, type LeadDecision, questionHolds } from "@kith/contracts";
import { conflictedPredecessor, resolvingConflict, waitsToResolve } from "./merge-conflicts.js";
import { nextAttemptText } from "./rework.js";
import type { WorkerRecord, WorkflowState } from "./workflow-store.js";

/**
 * Derive the control question and permitted actions from workflow state. The lead
 * captures them at the start of its turn so concurrent jobs can keep reporting.
 */
export type LeadStage =
  | { kind: "plan" }
  | { kind: "revise" }
  | { kind: "review_worker"; workerId: string }
  | { kind: "assess_step"; stepIds: string[] }
  | { kind: "repair_worker"; workerId: string }
  | { kind: "worker_out_of_quota"; workerId: string }
  | { kind: "choose_step"; stepIds: string[] }
  /** Open questions hold these steps (none once the rest of the plan is done). */
  | { kind: "waiting_answers"; stepIds: string[] }
  | { kind: "assess_completion" }
  | { kind: "assess_baseline"; resultId: string; failed: boolean }
  | { kind: "busy"; reason: string }
  | { kind: "stuck"; reason: string };

export type LeadAction = LeadDecision["action"];

const live = (worker: WorkerRecord) =>
  worker.dispatchState !== "cancelled" && worker.reviewState !== "superseded";

/**
 * A queued worker whose steps can start: every step they depend on outside the worker's own
 * steps is completed. This is the same rule `assignmentDependencies` describes: the worker
 * waits for the assignments owning those unfinished steps (and for the lead's own steps).
 */
export function workerCanStart(state: WorkflowState, worker: WorkerRecord): boolean {
  if (!["queued", "blocked"].includes(worker.dispatchState)) return false;
  // Waiting for its job: Kith wakes it when the job ends.
  if (worker.waitingJob) return false;
  const own = new Set(worker.input.stepIds ?? []);
  // A step an open question holds waits for the user's answer.
  const held = heldStepIds(state.questions, state.plan);
  if ([...own].some((stepId) => held.has(stepId))) return false;
  return [...own].every((stepId) =>
    (state.plan.find((step) => step.id === stepId)?.dependsOn ?? []).every(
      (id) =>
        own.has(id) || state.plan.some((step) => step.id === id && step.status === "completed"),
    ),
  );
}

/** Steps whose dependencies are all completed and that still need doing. */
export function readySteps(state: WorkflowState): string[] {
  const done = new Set(state.plan.filter((step) => step.status === "completed").map((s) => s.id));
  const claimed = new Set(
    state.workers
      .filter((worker) => live(worker) && worker.dispatchState !== "failed")
      .flatMap((worker) => worker.input.stepIds ?? []),
  );
  // Conflicts are resolved one at a time, each on top of the last (merge-conflicts.ts).
  const resolving = resolvingConflict(state);
  const held = heldStepIds(state.questions, state.plan);
  return state.plan
    .filter(
      (step) =>
        ["pending", "failed", "blocked"].includes(step.status) &&
        step.dependsOn.every((id) => done.has(id)) &&
        !claimed.has(step.id) &&
        !held.has(step.id) &&
        !(resolving && waitsToResolve(state, step.id)),
    )
    .map((step) => step.id);
}

/** Unfinished steps an open question holds, and those depending on them (transitively). */
function waitingOnAnswers(state: WorkflowState): Set<string> {
  const waiting = heldStepIds(state.questions, state.plan);
  for (let grew = true; grew; ) {
    grew = false;
    for (const step of state.plan)
      if (
        step.status !== "completed" &&
        !waiting.has(step.id) &&
        step.dependsOn.some((id) => waiting.has(id))
      ) {
        waiting.add(step.id);
        grew = true;
      }
  }
  for (const step of state.plan) if (step.status === "completed") waiting.delete(step.id);
  return waiting;
}

export function leadStage(state: WorkflowState): LeadStage {
  if (state.completion?.kind === "already_satisfied" && state.completion.status === "verifying")
    return {
      kind: "assess_baseline",
      resultId: state.completion.id,
      failed: state.verification.status === "failed",
    };
  if (!state.plan.length) return { kind: "plan" };
  // A plan exists but is not approved: the user asked for a revision.
  if (!state.approved) return { kind: "revise" };
  const review = state.workers.find(
    (worker) => worker.dispatchState === "completed" && !worker.reviewed && live(worker),
  );
  if (review) return { kind: "review_worker", workerId: review.input.id };
  const reported = state.plan.filter((step) => step.status === "reported").map((s) => s.id);
  if (reported.length) return { kind: "assess_step", stepIds: reported };
  const broken = state.workers.find(
    (worker) =>
      live(worker) &&
      // Once the lead has given repair instructions, the failure is answered: the step is
      // ready again and Kith starts the new attempt instead of asking the lead once more.
      !worker.repairRequested &&
      (worker.dispatchState === "failed" ||
        ["checks_failed", "conflicted", "failed"].includes(worker.integrationState)),
  );
  if (broken) return { kind: "repair_worker", workerId: broken.input.id };
  // No agent could take a used-up step: the lead is asked once per run-out episode.
  const exhausted = state.workers.find(
    (worker) =>
      live(worker) &&
      worker.dispatchState === "queued" &&
      !!worker.fallbackExhausted &&
      !worker.fallbackExhausted.answered,
  );
  if (exhausted) return { kind: "worker_out_of_quota", workerId: exhausted.input.id };
  if (state.plan.some((step) => step.status === "running"))
    return { kind: "busy", reason: "A plan step is being implemented." };
  if (state.workers.some((worker) => live(worker) && worker.dispatchState === "running"))
    return { kind: "busy", reason: "Worker assignments are running." };
  if (state.workers.some((worker) => live(worker) && worker.waitingJob))
    return { kind: "busy", reason: "A worker waits for its job to finish." };
  if (state.workers.some((worker) => live(worker) && workerCanStart(state, worker)))
    return { kind: "busy", reason: "Worker assignments are ready to start." };
  if (
    state.workers.some(
      (worker) =>
        live(worker) &&
        worker.dispatchState === "completed" &&
        worker.integrationState !== "verified",
    )
  )
    return { kind: "busy", reason: "Accepted worker results are being integrated." };
  const ready = readySteps(state);
  if (ready.length) return { kind: "choose_step", stepIds: ready };
  // A task doesn't finish while the lead waits for an answer, even one that holds no step.
  if (state.plan.every((step) => step.status === "completed"))
    return state.questions?.some(questionHolds)
      ? { kind: "waiting_answers", stepIds: [] }
      : { kind: "assess_completion" };
  // Waiting for answers only when every unfinished step waits, directly or through what it
  // depends on, for a held step; anything else blocked is a real stuck.
  const waiting = waitingOnAnswers(state);
  if (
    waiting.size &&
    state.plan.every((step) => step.status === "completed" || waiting.has(step.id))
  )
    return {
      kind: "waiting_answers",
      stepIds: state.plan.filter((step) => waiting.has(step.id)).map((step) => step.id),
    };
  const open = state.plan
    .filter((step) => step.status !== "completed")
    .map((step) => `${step.id} (${step.status})`);
  return {
    kind: "stuck",
    reason: `No plan step can start: ${open.join(", ")} wait on steps that are not completed.`,
  };
}

/**
 * The answer the current question needs, plus the two escape hatches (change the plan, ask the
 * user). Kith does everything mechanical itself, including starting ready steps.
 */
export function validActions(
  stage: LeadStage,
  _policy: EnginePolicy,
  options = { messages: false },
): LeadAction[] {
  if (options.messages)
    return [
      ["plan", "assess_baseline"].includes(stage.kind) ? "propose_work" : "update_plan",
      "request_human",
      "reply",
    ];
  return controlActions(stage);
}

function controlActions(stage: LeadStage): LeadAction[] {
  const hatches: LeadAction[] = ["update_plan", "request_human"];
  switch (stage.kind) {
    case "plan":
      return ["propose_work", "propose_already_satisfied", "request_human"];
    case "revise":
      return hatches;
    case "review_worker":
      return ["review_result", ...hatches];
    case "assess_step":
      return ["assess_step", ...hatches];
    case "repair_worker":
      return ["repair", ...hatches];
    case "worker_out_of_quota":
      return ["keep_waiting", "update_plan", "request_assignments", "request_human"];
    case "assess_completion":
      return ["propose_complete", ...hatches];
    case "assess_baseline":
      return [
        ...(stage.failed ? [] : ["propose_complete" as const]),
        "propose_work",
        "request_human",
      ];
    case "choose_step":
    case "stuck":
      return hatches;
    case "busy":
    case "waiting_answers":
      return ["request_human"];
  }
}

/** One plain question per stage, naming the exact ids involved. */
export function stageQuestion(
  stage: LeadStage,
  state: WorkflowState,
  policy?: EnginePolicy,
): string {
  switch (stage.kind) {
    case "plan":
      return `Inspect the repository first. If the entire request already exists in the baseline, use propose_already_satisfied with concrete repository evidence for each acceptance criterion so Kith can run its checks. If something only the user can decide changes what you build, ask it in your plan's questions. Otherwise propose the work for everything the request asks (propose_work), following the planning rules below.${policy?.allowMultipleAgents ? " You may name an agent for a step (its id, from the allowed agents); Kith gives the step to that agent." : ""}`;
    case "revise":
      return "The user asked for a revision of the proposed plan (see the recent conversation). Answer update_plan with the revised plan.";
    case "review_worker": {
      const worker = state.workers.find((entry) => entry.input.id === stage.workerId);
      const steps = worker?.input.stepIds?.join(", ") ?? "";
      const outside = worker?.snapshot?.outsideScope ?? [];
      const merged = worker ? conflictedPredecessor(state, worker) : undefined;
      const resolved = merged
        ? ` It merges the result of assignment "${merged.input.id}", which conflicted with work merged since${merged.integration?.conflictFiles?.length ? ` in ${merged.integration.conflictFiles.join(", ")}` : ""}, into the current task code: check the conflict was resolved keeping both.`
        : "";
      return `The work for step ${steps} is finished.${resolved} Examine its saved diff and the worker's report${worker?.worktreePath ? `. Files it made in folders Git ignores (a trained model, output/) are not in the diff: they are in its folder ${worker.worktreePath} and come with the result when you accept it` : ""}, then answer review_result with verdict "accept", or "reject" with what must change in the reason (${worker ? nextAttemptText(worker) : "Kith redoes the step with your notes"}).${outside.length ? ` It also changed files beyond the step's planned files: ${outside.slice(0, 20).join(", ")}. Check they belong to this step.` : ""}${worker?.left?.paths.length ? ` It made files it did not commit, so they are not part of its result: ${worker.left.paths.slice(0, 30).join(", ")}${worker.left.paths.length > 30 || worker.left.truncated ? " and more" : ""}. If any belong to the work, accept with include: [those paths] (Kith commits them); caches and generated files stay out.` : ""}${worker?.report?.summary ? ` The worker's report: ${worker.report.summary.slice(0, 2000)}` : ""}`;
    }
    case "assess_step":
      return `Step ${stage.stepIds.map((id) => `"${id}"`).join(", ")} reported finished work. Check it and answer assess_step with verdict "accept", or "reject" with what must change in the reason (Kith redoes the step with your notes).`;
    case "repair_worker": {
      const worker = state.workers.find((entry) => entry.input.id === stage.workerId);
      const files = worker?.integration?.conflictFiles ?? [];
      const problem =
        worker?.integration?.state === "conflicted"
          ? `Merging assignment "${stage.workerId}" into the task conflicted${files.length ? ` in ${files.join(", ")}` : ""}. The merge was cancelled; the task code is unchanged and the assignment's work is kept.`
          : `Assignment "${stage.workerId}" failed or its checks failed.`;
      return `${problem} Answer repair with instructions in the reason${worker && worker.integration?.state !== "conflicted" ? `. ${nextAttemptText(worker)}` : ": Kith starts a fresh attempt at the step from the current task code, giving it the original changes, the problem and your instructions."} Or change the plan with update_plan, or request_human if the user must decide (follow any instruction the user gave in the recent conversation).`;
    }
    case "worker_out_of_quota": {
      const worker = state.workers.find((entry) => entry.input.id === stage.workerId);
      const stepId = worker?.input.stepIds?.[0];
      const n = stepId ? state.plan.findIndex((step) => step.id === stepId) + 1 : 0;
      const agent = worker?.fallbackExhausted?.agent ?? worker?.input.agentId ?? "";
      const list = (worker?.fallbackExhausted?.tried ?? [])
        .map((entry) => `${entry.label ?? entry.agentId} (${entry.why})`)
        .join(", ");
      return `Step ${n || stepId || ""}'s worker (${agent}) reached its usage limit and no other worker can start (tried: ${list}). Its changes so far are kept. Answer keep_waiting to let the step wait for the login, update_plan to change the plan, request_assignments replacing assignment "${stage.workerId}" to give the step to another agent, or request_human.`;
    }
    case "choose_step":
      return "Kith is starting the ready steps. Nothing is needed from you now.";
    case "assess_completion":
      return "All plan steps are done and Kith has run the completion checks (see the verification evidence). Summarise the result with propose_complete: one entry per acceptance criterion, by its id (AC1, AC2, ...), with outcome met, unmet or unverified, the evidence you relied on (a verification run id or a changed file path) and a short reason. Your summary goes to the user's review. If work is missing, add a step with update_plan instead.";
    case "assess_baseline": {
      if (stage.failed)
        return "The existing result failed verification. Propose work to address the failure if needed, or ask for input.";
      const evidence =
        state.verification.status === "skipped"
          ? "Kith skipped checks because no command is configured. Use the existing source and tests as evidence of what is implemented and covered. If that evidence supports the request, mark the criterion met from inspection. Kith will display it as unverified by checks and ask the user whether to close. Ask for a check result only if the request explicitly requires one."
          : "Kith's checks passed. Cite baseline paths and relevant Kith check IDs.";
      return `Assess the existing result using propose_complete with one entry per criterion. ${evidence} If work is missing, use propose_work. If you need a specific fact from the user to assess the request, ask for input.`;
    }
    case "stuck":
      return `${stage.reason} Revise the plan with update_plan, or request_human.`;
    case "busy":
      return `${stage.reason} Nothing is needed from you now.`;
    case "waiting_answers":
      return `${stepsWait(stage.stepIds)} for the user's answers to your questions. Nothing is needed from you now.`;
  }
}

/** "Step a waits", "Steps a, b and c wait", or "The task waits". */
function stepsWait(ids: string[]): string {
  if (!ids.length) return "The task waits";
  if (ids.length === 1) return `Step ${ids[0]} waits`;
  return `Steps ${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]} wait`;
}

export function stageLabel(stage: LeadStage): string {
  return {
    plan: "planning",
    revise: "revising the plan",
    review_worker: "reviewing a worker result",
    assess_step: "checking a finished step",
    repair_worker: "repairing a failed assignment",
    worker_out_of_quota: "deciding about a used-up worker",
    choose_step: "starting ready steps",
    assess_completion: "assessing completion",
    assess_baseline: "assessing existing work",
    busy: "waiting",
    waiting_answers: "waiting for the user's answers",
    stuck: "replanning",
  }[stage.kind];
}
