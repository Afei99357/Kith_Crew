import type { TaskFact, WorkerFallbackExhaustedFact, WorkerSwitchedFact } from "@kith/contracts";

/**
 * Typed history facts of worker and helper transitions. Shared by the runtime writers (each
 * transition records its fact at its site, see `WorkflowStore.recordWorkerStarted` and the
 * others) and by migration 44 (which reads the saved state once). Inputs are loose: the
 * migration reads old JSON as stored.
 */

export interface LooseWorker {
  input?: { id?: string; stepIds?: string[] };
  attemptId?: string | null;
  dispatchState?: string;
  reviewState?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  report?: { status?: string; outcome?: string } | null;
  attemptFailures?: Array<{ error?: string; at?: string }>;
}
export interface LooseHelper {
  id?: string;
  question?: string;
  agentIndex?: number;
  status?: string;
  askedAt?: string;
  endedAt?: string | null;
  answer?: { answer?: string; confidence?: string } | null;
  askedInDecisionRound?: number;
  askedBy?: { role?: string; workerId?: string; stepIds?: string[] };
}
export interface LooseCompletion {
  id?: string;
  kind?: string;
  status?: string;
}
export interface LooseState {
  workers?: LooseWorker[];
  helpers?: LooseHelper[];
  completion?: LooseCompletion | null;
}

export interface DatedFact {
  fact: TaskFact;
  /** When it happened, when the source recorded it; else the writer uses now. */
  at?: string;
}

/** Dispatch states whose saved report is the attempt's own (a cancelled worker may have filed one). */
const TERMINAL_WORKER = ["completed", "failed", "cancelled"];
const ANSWERED_HELPER = ["answered", "partial", "failed"];

const stepOf = (worker: LooseWorker) => {
  const stepId = worker.input?.stepIds?.[0];
  return stepId ? { stepId } : {};
};

export function workerStarted(
  worker: LooseWorker,
  attemptId: string,
): Extract<TaskFact, { kind: "worker_started" }> | null {
  const workerId = worker.input?.id;
  if (!workerId || !attemptId) return null;
  return { kind: "worker_started", v: 1, workerId, ...stepOf(worker), attemptId };
}

/**
 * A finished attempt's report: once the worker is completed, failed or cancelled with a saved
 * report, or (`filed`) at the moment the worker files it, whatever happens to the worker next.
 * The verdict is the report's own outcome, else its status.
 */
export function workerReported(worker: LooseWorker, filed = false): TaskFact | null {
  const workerId = worker.input?.id;
  const verdict = worker.report?.outcome ?? worker.report?.status;
  if (
    !workerId ||
    !worker.attemptId ||
    !worker.report ||
    (!filed && !TERMINAL_WORKER.includes(worker.dispatchState ?? ""))
  )
    return null;
  return {
    kind: "worker_reported",
    v: 1,
    workerId,
    ...stepOf(worker),
    attemptId: worker.attemptId,
    ...(verdict ? { verdict } : {}),
  };
}

/**
 * An attempt that ended without (or before) a finished report: retried after a failure,
 * interrupted, cancelled. `verdict` is what the writer recorded for it (never inferred).
 */
export function attemptReported(
  worker: LooseWorker,
  attemptId: string | null | undefined,
  verdict: string,
): TaskFact | null {
  const workerId = worker.input?.id;
  if (!workerId || !attemptId) return null;
  return { kind: "worker_reported", v: 1, workerId, ...stepOf(worker), attemptId, verdict };
}

/** A worker that could not start: dispatch failed before its agent session ran. */
export function workerStartFailed(
  worker: LooseWorker,
  failure: { error?: string; at?: string },
  attemptId?: string | null,
): TaskFact | null {
  const workerId = worker.input?.id;
  if (!workerId || !failure.at) return null;
  return {
    kind: "worker_start_failed",
    v: 1,
    workerId,
    ...stepOf(worker),
    ...(attemptId ? { attemptId } : {}),
    assignmentId: workerId,
    reason: failure.error ?? "",
    at: failure.at,
  };
}

/** Kith handed the worker's step to another agent because its login ran out. */
export function workerSwitched(
  worker: LooseWorker,
  change: Omit<WorkerSwitchedFact, "kind" | "v" | "workerId" | "stepId">,
): TaskFact | null {
  const workerId = worker.input?.id;
  if (!workerId) return null;
  return { kind: "worker_switched", v: 1, workerId, ...stepOf(worker), ...change };
}

/** No agent could take a used-up worker's step; the lead is asked once. */
export function workerFallbackExhausted(
  worker: LooseWorker,
  exhausted: Omit<WorkerFallbackExhaustedFact, "kind" | "v" | "workerId" | "stepId">,
): TaskFact | null {
  const workerId = worker.input?.id;
  if (!workerId) return null;
  return {
    kind: "worker_fallback_exhausted",
    v: 1,
    workerId,
    ...stepOf(worker),
    ...exhausted,
  };
}

/** The group a helper question belongs to (one "What happened" row per group). */
export function helperGroupKey(question: LooseHelper): string {
  const by = question.askedBy;
  return by?.role === "worker" && by.workerId
    ? `worker:${by.workerId}`
    : `lead:${question.askedInDecisionRound ?? 0}`;
}

/** `opensGroup`: no earlier question of the task is in its group (its row is anchored here). */
export function helperAsked(question: LooseHelper, opensGroup = false): TaskFact | null {
  if (!question.id || question.agentIndex === undefined) return null;
  const stepId = question.askedBy?.stepIds?.[0];
  return {
    kind: "helper_asked",
    v: 1,
    helperId: String(question.agentIndex),
    questionId: question.id,
    groupKey: helperGroupKey(question),
    ...(stepId ? { stepId } : {}),
    question: question.question ?? "",
    ...(opensGroup ? { opensGroup: true as const } : {}),
  };
}

export function helperAnswered(question: LooseHelper): TaskFact | null {
  if (!question.id || question.agentIndex === undefined) return null;
  if (!ANSWERED_HELPER.includes(question.status ?? "")) return null;
  return {
    kind: "helper_answered",
    v: 1,
    helperId: String(question.agentIndex),
    questionId: question.id,
    status: question.status as "answered" | "partial" | "failed",
    ...(question.answer?.answer !== undefined ? { answer: question.answer.answer } : {}),
    ...(question.answer?.confidence !== undefined
      ? { confidence: question.answer.confidence }
      : {}),
  };
}

/** A result ready for review (the review target). Done outcomes are recorded by `completeTask`. */
export function completionReview(completion: LooseCompletion | null | undefined): TaskFact | null {
  if (!completion?.id || completion.status !== "review") return null;
  if (completion.kind !== "implemented" && completion.kind !== "already_satisfied") return null;
  return {
    kind: "completion_recorded",
    v: 1,
    completionId: completion.id,
    completionKind: completion.kind,
    status: "review",
  };
}
