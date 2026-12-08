import type { EnginePolicy, LeadPhase } from "@kith/contracts";
import { leadStage, readySteps, workerCanStart } from "./lead-stage.js";
import type { WorkerRecord, WorkflowState } from "./workflow-store.js";

/**
 * What Kith can start for a task, decided from current facts only. The coordinator gathers the
 * facts, runs the jobs in order with its own claims and admission checks, and asks again once a
 * job changed the facts.
 */
export type Job =
  /** An already-satisfied result whose checks passed goes to the user's review. */
  | { kind: "review" }
  /** The task's worktree (or project folder) must be prepared first. */
  | { kind: "prepare_workspace" }
  /** The lead's turn: queued messages, a permission restart, or the workflow's question. */
  | { kind: "lead_turn" }
  /** The planner needs to know whether the last checks still match the workspace. */
  | { kind: "check_freshness" }
  /** Merge one accepted worker result into the task workspace and run its checks. */
  | { kind: "integrate"; workerId: string }
  /** Make assignments for ready plan steps (delegation on). */
  | { kind: "assign_steps"; stepIds: string[] }
  | { kind: "start_worker"; workerId: string }
  /** The lead implements a step itself. `begin`: a new choice (a failed step counts a retry). */
  | { kind: "implement"; stepId: string; begin: boolean }
  /** Kith's completion checks. `stale`: earlier checks no longer match the workspace. */
  | { kind: "verify"; stale: boolean };

export interface JobFacts {
  phase: LeadPhase;
  state: WorkflowState;
  policy: Pick<EnginePolicy, "allowMultipleAgents">;
  queuedMessages: number;
  /** The lead's session must restart for a permission change in this generation. */
  leadRestart: boolean;
  /** The task's running executions (helpers excluded). */
  active: ReadonlyArray<{ role: string; workerId: string | null }>;
  /** The lead's turn was tried and could not start (its login is on hold or its slot is
   * taken): Kith's own work in the task folder goes on meanwhile, as before. */
  leadUnavailable?: boolean;
  /** Whether the last checks still match the workspace; unknown until `check_freshness` ran. */
  checksFresh?: boolean;
}

/**
 * `run`: start the jobs in order. `wait`: something is running or will settle (keep the task in
 * line). `idle`: nothing to do until the user acts (leave the line). `stuck`: nothing can ever
 * start as things stand.
 */
export type JobPlan =
  | { outcome: "run"; jobs: Job[] }
  | { outcome: "wait" | "idle"; jobs: [] }
  | { outcome: "stuck"; jobs: []; reason: string };

const CLOSED: LeadPhase[] = ["cancelled", "paused", "needs_attention", "failed", "done"];

const live = (worker: WorkerRecord) =>
  worker.dispatchState !== "cancelled" && worker.reviewState !== "superseded";

/** An accepted worker result still to merge, or merged with its checks still to run. */
export function integrable(state: WorkflowState): WorkerRecord | undefined {
  return state.workers.find(
    (worker) =>
      worker.dispatchState === "completed" &&
      worker.reviewed &&
      ["pending", "integrated"].includes(worker.integrationState),
  );
}

/** Worker work still to run or to integrate: the task waits on its workers. */
export function workersUnsettled(state: WorkflowState): boolean {
  return state.workers.some(
    (worker) =>
      live(worker) &&
      (["proposed", "queued", "running", "blocked"].includes(worker.dispatchState) ||
        (worker.dispatchState === "completed" &&
          worker.reviewed &&
          ["pending", "integrated"].includes(worker.integrationState))),
  );
}

/**
 * The step the lead was implementing, to resume after a pause, restart or stop: `stepId` while
 * that step is unfinished and no worker owns it (a pause puts it back to pending), or a running
 * step no worker owns.
 */
export function selectedLeadStep(state: WorkflowState): string | null {
  if (state.completion) return null;
  // A step a worker took (even one that failed, which the lead repairs) is never the lead's.
  const owned = new Set(state.workers.filter(live).flatMap((worker) => worker.input.stepIds ?? []));
  const chosen = state.plan.find((step) => step.id === state.stepId);
  if (chosen && ["pending", "running"].includes(chosen.status) && !owned.has(chosen.id))
    return chosen.id;
  return state.plan.find((step) => step.status === "running" && !owned.has(step.id))?.id ?? null;
}

/** Completion checks are requested and have not produced a current result. */
export function checksPending(state: WorkflowState): boolean {
  if (state.verification.status !== "not_run") return false;
  if (state.completion?.kind === "already_satisfied")
    return state.completion.status === "verifying";
  return leadStage(state).kind === "assess_completion";
}

/** What the task page says Kith does next (the saved routing field it replaces). */
export function displayNext(
  state: WorkflowState,
  active: ReadonlyArray<{ role: string }>,
): "supervisor" | "implementation" | "workers" | "verification" {
  if (active.some(({ role }) => role === "verification") || checksPending(state))
    return "verification";
  if (selectedLeadStep(state)) return "implementation";
  if (workersUnsettled(state)) return "workers";
  return "supervisor";
}

export function nextJobs(facts: JobFacts): JobPlan {
  const { state, phase } = facts;
  const leadAsked = facts.queuedMessages > 0 || facts.leadRestart;
  // The lead lane: a lead turn, the lead's own step, integration and checks never overlap.
  const laneFree = !facts.active.some(({ role }) => role !== "worker");
  const run = (jobs: Job[]): JobPlan => ({ outcome: "run", jobs });
  const wait: JobPlan = { outcome: "wait", jobs: [] };
  const idle: JobPlan = { outcome: "idle", jobs: [] };

  // While the user decides, only Chat (or a permission restart) wakes the lead.
  if (phase === "awaiting_approval" || phase === "awaiting_review")
    return !leadAsked
      ? idle
      : laneFree && !facts.leadUnavailable
        ? run([{ kind: "lead_turn" }])
        : wait;
  if (CLOSED.includes(phase)) return idle;
  if (state.completion?.kind === "already_satisfied" && state.completion.status === "review")
    return run([{ kind: "review" }]);
  if (!state.workspace) return run([{ kind: "prepare_workspace" }]);

  const stage = leadStage(state);
  const selected = selectedLeadStep(state);
  const checks = checksPending(state);
  const jobs: Job[] = [];

  // 1. Messages and a restart take the lead lane first; then the workflow's own question.
  if (laneFree && !facts.leadUnavailable) {
    if (leadAsked) jobs.push({ kind: "lead_turn" });
    else if (
      !selected &&
      !checks &&
      state.completion?.status !== "review" &&
      stage.kind !== "busy" &&
      stage.kind !== "choose_step" &&
      // The user answers in Chat: a message wakes the lead.
      stage.kind !== "waiting_answers"
    ) {
      if (stage.kind !== "assess_completion") jobs.push({ kind: "lead_turn" });
      else if (facts.checksFresh === undefined) return run([{ kind: "check_freshness" }]);
      else if (facts.checksFresh) jobs.push({ kind: "lead_turn" });
    }
  }

  // 2. Workers: integrate one accepted result when nothing else runs, else dispatch ready work.
  const workerActive = facts.active.some(({ role }) => role === "worker");
  const workerWork = workerActive || workersUnsettled(state);
  const merge = integrable(state);
  if (merge && !facts.active.length && !jobs.length)
    return run([{ kind: "integrate", workerId: merge.input.id }]);
  if (workerWork || (!facts.active.length && !jobs.length)) {
    const ready = readySteps(state);
    if (
      state.approved &&
      facts.policy.allowMultipleAgents &&
      (stage.kind === "busy" || stage.kind === "choose_step") &&
      ready.length
    )
      jobs.push({ kind: "assign_steps", stepIds: ready });
    for (const worker of state.workers)
      if (
        workerCanStart(state, worker) &&
        !facts.active.some(({ workerId }) => workerId === worker.input.id)
      )
        jobs.push({ kind: "start_worker", workerId: worker.input.id });
  }
  if (jobs.length) return run(jobs);
  if (facts.active.length) return wait;

  // 3. Nothing runs: Kith's own work in the task workspace.
  // The lead's own step waits for its job: Kith wakes it when the job ends.
  if (selected && state.leadWaitingJob) return wait;
  if (selected) return run([{ kind: "implement", stepId: selected, begin: false }]);
  if (checks) return run([{ kind: "verify", stale: false }]);
  if (stage.kind === "assess_completion" && facts.checksFresh === false)
    return run([{ kind: "verify", stale: true }]);
  if (stage.kind === "choose_step" && !facts.policy.allowMultipleAgents) {
    // One step at a time: a fresh step before a retry of a failed one.
    const pending = stage.stepIds.find(
      (id) => state.plan.find((step) => step.id === id)?.status === "pending",
    );
    return run([{ kind: "implement", stepId: pending ?? stage.stepIds[0]!, begin: true }]);
  }
  if (
    stage.kind === "busy" &&
    !state.workers.some((worker) => workerCanStart(state, worker)) &&
    // A worker waiting for its job is not stuck: Kith wakes it when the job ends.
    !state.workers.some((worker) => worker.waitingJob) &&
    !state.leadWaitingJob
  )
    return {
      outcome: "stuck",
      jobs: [],
      reason: `Kith expected worker assignments to run, but none can start (${stage.reason}). Resume to retry, or send a message to the lead.`,
    };
  // Nothing runs until the user answers the lead's questions. An answer already queued (or a
  // restart) keeps the task in line while the lead can't start: its turn runs once it can.
  if (stage.kind === "waiting_answers") return leadAsked ? wait : idle;
  return state.completion?.status === "review" ? idle : wait;
}
