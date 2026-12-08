/**
 * Pure builders for a task's "Right now" and "Needs you" panels. Every sentence is built only from
 * Kith's own state (phases, counts, step numbers, Kith's waiting reasons), never from agent text.
 * The coordinator supplies the inputs; nothing here reads the database.
 */
import {
  helperAskerText,
  type Interaction,
  type LeadInboxMessage,
  MAX_WORK_SESSIONS_LABEL,
  type NeedItem,
  type NeedsYou,
  type RightNow,
  type RuntimeSelection,
  reasonHead,
  type WorkerWait,
} from "@kith/contracts";
import type { Execution } from "./coordinator.js";
import { queuedMessages } from "./lead-inbox.js";
import { type LeadStage, leadStage, readySteps } from "./lead-stage.js";
import { accountKeyOf, type RunningSession, type SlotLimits, slotBadge } from "./session-slots.js";
import type { LeadRun } from "./store.js";
import type { WorkflowState } from "./workflow-store.js";

export type { RightNow };

type PermissionNeed = Extract<NeedsYou, { kind: "permission" }>;

export interface RightNowExecution {
  role: Execution["role"];
  workerId: string | null;
  helperId: string | null;
  selection: RuntimeSelection;
  started: number;
  leadStage?: LeadStage["kind"];
  handlingMessages?: boolean;
  waitingForUser?: boolean;
  leadDecisionAccepted?: boolean;
  currentActivity?: string;
  workerAttemptId?: string | undefined;
  workerActivity?: string | undefined;
  narration?: string;
  thinking?: string;
  /** Since when nothing came from the provider while the session waited on it. */
  silentSince?: number;
  /** A tool or a question holds the silence clock (Kith restarts it when either ends). */
  silenceHeld?: boolean;
}

export interface RightNowInput {
  state: WorkflowState;
  /** The lead's inbox (statuses only); none when omitted. */
  messages?: Array<Pick<LeadInboxMessage, "status">>;
  run: LeadRun;
  executions: RightNowExecution[];
  running: RunningSession[];
  limits: SlotLimits;
  /** The provider name for an account key, e.g. "Claude Code". */
  accountLabels: (key: string) => string;
  now: Date;
  /** Kith's reason the task (or part of it) waits for a session, if any. */
  waitingReason?: string | null;
  /** Each queued worker's own waiting reason (and its login, and whether a usage limit holds it). */
  workerHolds?: Array<{
    workerId: string;
    reason: string;
    accountKey: string | null;
    usage: boolean;
  }>;
  /** Everything waiting on the user (the server's list); when given, it alone decides
   * "Waiting for you". */
  needs?: NeedItem[];
  /** How long an agent turn may stay silent before Kith resumes it. */
  silenceLimitMs: number;
}

/** Phases in which nothing of the task is running or about to run. */
const INACTIVE = new Set<LeadRun["phase"]>([
  "awaiting_review",
  "done",
  "cancelled",
  "failed",
  "paused",
]);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** "account full" from "Waiting: account full — Claude Code …"; Kith's own waiting texts only. */
export function shortReason(reason: string): string {
  return reasonHead(reason.replace(/^Waiting:\s*/, ""));
}

function stepNumber(state: WorkflowState, stepId: string | null | undefined): number | null {
  const index = state.plan.findIndex((step) => step.id === stepId);
  return index === -1 ? null : index + 1;
}

function workerStep(state: WorkflowState, workerId: string | null): number | null {
  const worker = state.workers.find((entry) => entry.input.id === workerId);
  return stepNumber(state, worker?.input.stepIds?.[0]);
}

const unanswered = (status: string) => status === "waiting" || status === "running";

export function buildRightNow(input: RightNowInput): RightNow | null {
  const { state, run, executions, running, limits, now } = input;
  const leadExecution = executions.find(
    (entry) => entry.role === "supervisor" || entry.role === "implementation",
  );
  if (
    state.completion?.kind === "already_satisfied" &&
    (state.completion.status === "accepted" ||
      (run.phase === "awaiting_review" && !executions.length))
  )
    return {
      sentence:
        state.completion.status === "accepted"
          ? "Closed with no changes."
          : "Waiting for your review.",
      lead: null,
      active: [],
      limits: [],
      waitingMessages: 0,
      waitingOn: null,
    };
  if (INACTIVE.has(run.phase) && (run.phase !== "awaiting_review" || !leadExecution)) return null;
  const who = (selection: RuntimeSelection) => {
    const provider = input.accountLabels(accountKeyOf(selection));
    return selection.model ? `${provider} · ${selection.model}` : provider;
  };

  const reading = (input.messages ?? []).some(({ status }) => status === "reading");
  // The lead's own step waits for its job: no session runs, Kith wakes the lead when it ends.
  const leadJob = leadExecution ? undefined : waitedJob(state, state.leadWaitingJob);
  const step =
    leadExecution?.role === "implementation" || leadJob ? stepNumber(state, state.stepId) : null;
  const lead: RightNow["lead"] = {
    state:
      leadExecution?.role === "implementation"
        ? "working_step"
        : leadExecution?.role === "supervisor" || reading
          ? reading
            ? "reading"
            : "deciding"
          : leadJob
            ? "waiting_job"
            : "free",
    step,
    ...(leadJob ? { job: leadJob.name } : {}),
    who: leadExecution ? who(leadExecution.selection) : null,
    ...(leadExecution &&
    (!leadExecution.handlingMessages || reading) &&
    !leadExecution.waitingForUser &&
    !leadExecution.leadDecisionAccepted &&
    run.phase !== "needs_attention"
      ? {
          chatActivity: leadChatActivity(leadExecution, reading, step),
          ...(leadExecution.currentActivity
            ? { currentActivity: leadExecution.currentActivity }
            : {}),
          ...(leadExecution.narration ? { narration: leadExecution.narration } : {}),
          ...(leadExecution.thinking ? { thinking: leadExecution.thinking } : {}),
        }
      : {}),
  };
  const active: RightNow["active"] = [];
  const workers: NonNullable<RightNow["workers"]> = [];
  for (const execution of executions) {
    const sinceMs = Math.max(0, now.getTime() - execution.started);
    // Silence is shown once it reaches half the limit: Kith resumes the turn at the limit.
    const silence =
      execution.silentSince && !execution.silenceHeld ? now.getTime() - execution.silentSince : 0;
    // The page moves both clocks itself between reads: `silenceMs` is the silence so far.
    const silent = {
      ...(silence >= input.silenceLimitMs / 2 ? { silentMs: silence } : {}),
      ...(execution.silentSince && !execution.silenceHeld
        ? { silenceMs: Math.max(0, silence) }
        : {}),
    };
    if (execution.role === "supervisor" || execution.role === "implementation")
      active.push({
        kind: "lead",
        label: "Lead",
        who: who(execution.selection),
        sinceMs,
        ...silent,
      });
    else if (execution.role === "worker") {
      const step = workerStep(state, execution.workerId);
      if (execution.workerAttemptId)
        workers.push({
          attemptId: execution.workerAttemptId,
          step,
          who: input.accountLabels(accountKeyOf(execution.selection)),
          currentActivity: execution.workerActivity ?? null,
          waitingForUser: execution.waitingForUser ?? false,
        });
      active.push({
        kind: "worker",
        label: step ? `Step ${step}` : "Worker",
        who: who(execution.selection),
        sinceMs,
        ...silent,
      });
    }
  }
  for (const question of state.helpers) {
    if (question.status !== "running") continue;
    const started = question.startedAt ? Date.parse(question.startedAt) : now.getTime();
    active.push({
      kind: "helper",
      label: `Helper ${question.number} (asked by ${helperAskerText(question.askedBy, (id) => stepNumber(state, id) ?? undefined)}): ${question.question}`,
      who: who(question.selection),
      sinceMs: Math.max(0, now.getTime() - started),
    });
  }

  const rows: RightNow["limits"] = [];
  const sessionsUsed = running.filter((s) => s.kind === "agent").length;
  // How many more lead or worker sessions can start now (Kith's limit across all tasks).
  rows.push({
    label: "Work sessions available",
    value: `${Math.max(0, limits.maxLeadWorkerAgents - sessionsUsed)} of ${limits.maxLeadWorkerAgents}`,
    full: sessionsUsed >= limits.maxLeadWorkerAgents,
  });
  if (leadExecution?.role === "supervisor")
    rows.push({ label: "Lead (replying)", value: "not counted", full: false });
  const helperRunning = running.filter(
    (s) => s.kind === "helper" && s.taskId === run.taskId,
  ).length;
  const helperWaiting = state.helpers.filter((q) => q.status === "waiting").length;
  const helperMax = limits.helperCap(run.taskId);
  rows.push({
    label: "Helper agents (this task)",
    value: run.policy.helpersEnabled
      ? `${helperRunning} running · ${helperWaiting} waiting · max ${helperMax}`
      : "off",
    full: run.policy.helpersEnabled && helperRunning >= helperMax,
  });
  const accounts = new Set<string>([
    ...executions.map((e) => accountKeyOf(e.selection)),
    ...state.helpers.filter((q) => unanswered(q.status)).map((q) => accountKeyOf(q.selection)),
    ...running.filter((s) => s.taskId === run.taskId).map((s) => s.accountKey),
  ]);
  for (const key of accounts) {
    const used = running.filter((s) => s.accountKey === key).length;
    const cap = limits.loginCap(key);
    const full = cap !== null && used >= cap;
    const value = cap === null ? `${used} · no limit` : `${used} of ${cap}`;
    rows.push({
      label: `${input.accountLabels(key)} account`,
      value: full ? `${value} · full` : value,
      full,
    });
  }
  // Two clocks: how long the task has been going (jobs included), and the agents' working time,
  // which is what the task's limit counts (a long job doesn't use it up).
  if (state.startedAt)
    rows.push({
      label: "Running for",
      value: duration(input.now.getTime() - Date.parse(state.startedAt)),
      full: false,
    });
  const usedMin = Math.floor(state.consumedMs / 60_000);
  const maxMin = Math.round(run.policy.maxWallClockMs / 60_000);
  rows.push({
    label: "Agent work",
    value: `${usedMin} of ${maxMin} min`,
    full: state.consumedMs >= run.policy.maxWallClockMs,
  });
  // One limit shared by all steps: each retry of any step counts here.
  rows.push({
    label: "Retries used",
    value: `${state.repairs} of ${run.policy.maxRepairs}`,
    full: state.repairs >= run.policy.maxRepairs,
  });

  const helperReason = state.helpers.find(
    (q) => q.status === "waiting" && q.waitingReason,
  )?.waitingReason;
  const reason = input.waitingReason ?? helperReason ?? null;
  const waitingOn = reason?.endsWith(`(${MAX_WORK_SESSIONS_LABEL})`)
    ? slotBadge("global")
    : reason
      ? shortReason(reason)
      : null;

  const workerWaits: Record<string, WorkerWait> = {};
  // A worker waiting for its long job: not running, woken when the job ends.
  for (const worker of state.workers)
    if (worker.waitingJob) {
      const job = state.jobs?.find((entry) => entry.id === worker.waitingJob);
      workerWaits[worker.input.id] = {
        kind: "job",
        label: "Waiting for its job",
        // With its last check-in: the job is being looked at, not only waited for.
        detail: job
          ? job.checkedAt
            ? `${job.name} · checked after ${Math.max(1, Math.round((Date.parse(job.checkedAt) - Date.parse(job.startedAt)) / 60_000))} min`
            : job.name
          : null,
      };
    }
  for (const hold of input.workerHolds ?? []) {
    const accountUsed = (key: string) => running.filter((s) => s.accountKey === key).length;
    const accountCap = hold.accountKey ? limits.loginCap(hold.accountKey) : null;
    workerWaits[hold.workerId] = hold.usage
      ? { kind: "login", label: "Waiting · login used up", detail: null }
      : hold.reason.endsWith(`(${MAX_WORK_SESSIONS_LABEL})`)
        ? {
            kind: "work_slot",
            label: "Waiting for a work slot",
            detail: `${sessionsUsed} of ${limits.maxLeadWorkerAgents} in use`,
          }
        : shortReason(hold.reason) === "account full"
          ? {
              kind: "account",
              label: "Waiting for an account slot",
              detail:
                hold.accountKey && accountCap !== null
                  ? `${accountUsed(hold.accountKey)} of ${accountCap} in use`
                  : null,
            }
          : { kind: "other", label: "Waiting to start", detail: shortReason(hold.reason) };
  }

  return {
    sentence: sentenceFor(input),
    ...(Object.keys(workerWaits).length ? { workerWaits } : {}),
    active,
    ...(workers.length ? { workers } : {}),
    limits: rows,
    waitingOn,
    lead,
    waitingMessages: queuedMessages(input.messages ?? []).length,
    silenceLimitMs: input.silenceLimitMs,
  };
}

function leadChatActivity(execution: RightNowExecution, reading: boolean, step: number | null) {
  if (execution.role === "implementation")
    return step === null ? "Lead is working…" : `Lead is working on step ${step}…`;
  if (reading) return "Lead is reading your message…";
  switch (execution.leadStage) {
    case "assess_baseline":
    case "assess_completion":
    case "assess_step":
    case "review_worker":
      return "Lead is checking the result…";
    case "plan":
    case "revise":
      return "Lead is planning…";
    default:
      return "Lead is working…";
  }
}

/** "plan approval", "a stopped step", "internet access": one item, in a few words. */
function needPhrase(item: NeedItem): string {
  if (item.kind === "plan") return "plan approval";
  if (item.kind === "stop") return "a stopped step";
  if (item.kind === "review") return "your review";
  if (item.kind === "question") return "an answer to a question";
  switch (item.topic) {
    case "internet":
      return "internet access";
    case "folder":
      return "access to a folder";
    case "file":
      return "access to a secret file";
    case "command":
      return "a command to approve";
    default:
      return "a permission question";
  }
}

function sentenceFor(input: RightNowInput): string {
  const { state, run, executions } = input;
  if (input.needs) {
    const [first] = input.needs;
    if (input.needs.length > 1)
      return `Waiting for you: ${input.needs.length} things (see Needs you).`;
    if (first) return `Waiting for you: ${needPhrase(first)}.`;
  }
  if (!input.needs && run.phase === "awaiting_approval") return "Waiting for you: plan approval.";
  if (!input.needs && run.phase === "needs_attention") return "Waiting for you: a stopped step.";

  const leadRunning = executions.some(
    (e) => e.role === "supervisor" || e.role === "implementation",
  );
  const leadAsked = state.helpers.filter(
    (q) => q.askedBy.role === "lead" && unanswered(q.status),
  ).length;
  if (leadAsked && !leadRunning) {
    const s = leadAsked === 1 ? "" : "s";
    return `The lead is waiting for ${leadAsked} helper answer${s} before ${nextLeadWork(state)}.`;
  }
  if (executions.some((e) => e.role === "verification"))
    return "Kith is running the project's checks.";

  const workerSteps = executions
    .filter((e) => e.role === "worker")
    .map((e) => workerStep(state, e.workerId))
    .filter((k): k is number => k !== null);
  const waitingWorkers = new Map<string, number>();
  for (const q of state.helpers)
    if (q.askedBy.role === "worker" && unanswered(q.status))
      waitingWorkers.set(q.askedBy.workerId, (waitingWorkers.get(q.askedBy.workerId) ?? 0) + 1);
  const [waitingWorker] = [...waitingWorkers];
  if (waitingWorker) {
    const step = workerStep(state, waitingWorker[0]);
    if (step !== null) {
      const n = waitingWorker[1];
      return `Step ${step}'s worker is waiting for ${n} helper answer${n === 1 ? "" : "s"}.`;
    }
  }
  if (workerSteps.length) {
    const n = workerSteps.length;
    const steps = joinList([...new Set(workerSteps)].sort((a, b) => a - b).map(String));
    if (
      executions.some((entry) => entry.role === "supervisor") &&
      (input.messages ?? []).some(({ status }) => status === "reading")
    )
      return `${n === 1 ? "A worker is on step" : "Workers are on steps"} ${steps}; the lead is replying to you.`;
    return `${plural(n, "worker")} ${n === 1 ? "is" : "are"} working on step ${steps}.`;
  }
  if (leadRunning) return leadSentence(state, executions);
  if (input.waitingReason) return `Waiting: ${shortReason(input.waitingReason)}.`;
  // Nothing runs, and a step waits for its long job: Kith wakes its owner when the job ends.
  const leadJob = waitedJob(state, state.leadWaitingJob);
  if (leadJob) {
    const step = stepNumber(state, state.stepId);
    return `The lead's step${step ? ` ${step}` : ""} waits for its job "${leadJob.name}"; Kith wakes the lead when it ends.`;
  }
  const waiter = state.workers.find((worker) => waitedJob(state, worker.waitingJob));
  if (waiter) {
    const step = workerStep(state, waiter.input.id);
    return `${step ? `Step ${step}'s worker` : "A worker"} waits for its job "${waitedJob(state, waiter.waitingJob)!.name}"; Kith wakes it when the job ends.`;
  }
  return "The lead is working.";
}

/** A running job a step waits for. */
function waitedJob(state: WorkflowState, jobId: string | null | undefined) {
  return jobId ? state.jobs?.find((job) => job.id === jobId && job.state === "running") : undefined;
}

/** What the running lead session does, from Kith's own stage of the task. */
function leadSentence(state: WorkflowState, executions: RightNowExecution[]): string {
  if (executions.some((e) => e.role === "implementation")) {
    const step = stepNumber(state, state.stepId);
    return step ? `The lead is working on step ${step}.` : "The lead is working.";
  }
  const stage = leadStage(state);
  if (stage.kind === "plan" || stage.kind === "revise") return "The lead is planning.";
  if (stage.kind === "assess_completion") return "The lead is checking the finished work.";
  const step =
    stage.kind === "review_worker" || stage.kind === "repair_worker"
      ? workerStep(state, stage.workerId)
      : stage.kind === "assess_step"
        ? stepNumber(state, stage.stepIds[0])
        : null;
  return step ? `The lead is reviewing step ${step}.` : "The lead is working.";
}

/** "planning step k" for the next step to start, or "planning" while there is no plan yet. */
function nextLeadWork(state: WorkflowState): string {
  const stage = leadStage(state);
  if (stage.kind === "plan" || stage.kind === "revise") return "planning";
  const next = stepNumber(state, readySteps(state)[0]);
  return next === null ? "planning" : `planning step ${next}`;
}

const PERMISSION_ACTIONS: PermissionNeed["actions"] = [
  { response: "once", label: "Allow once" },
  { response: "task", label: "For this task" },
  { response: "always", label: "Always for this project" },
  { response: "deny", label: "Deny" },
  { response: "always_deny", label: "Always deny" },
];
const PROVIDER_ACTIONS: PermissionNeed["actions"] = [
  { response: "once", label: "Allow once" },
  { response: "always", label: "Allow for this task" },
  { response: "reject", label: "Deny" },
];

/** The answers a permission request offers, in order: the same buttons on the screen and in chat. */
export function permissionChoices(
  interaction: Pick<Interaction, "details" | "allowedResponses">,
): PermissionNeed["actions"] {
  const sandbox = typeof interaction.details.sandboxQuestion === "string";
  const choices = sandbox ? PERMISSION_ACTIONS : PROVIDER_ACTIONS;
  return choices.filter((choice) => interaction.allowedResponses.includes(choice.response));
}

export function stopActions(
  action: WorkflowState["blockerAction"] | null,
): Extract<NeedsYou, { kind: "stop" }>["actions"] {
  // Secret files in the task: the hidden-file question's answers.
  if (
    action?.kind === "permission" &&
    action.access?.length &&
    action.access.every((e) => e.kind === "file")
  )
    return [
      { response: "allow_once", label: "Allow once" },
      { response: "allow_task", label: "For this task" },
      { response: "allow_always", label: "Always for this project" },
      { response: "continue_without", label: "Continue without it" },
      ...(action?.permissionCommand
        ? [{ response: "check_again", label: "Check again" } as const]
        : []),
    ];
  if (action?.kind === "permission" && action.access?.length)
    return [
      { response: "allow_task", label: "Allow for this task" },
      { response: "allow_always", label: "Always for this project" },
      { response: "continue_without", label: "Continue without it" },
      ...(action?.permissionCommand
        ? [{ response: "check_again", label: "Check again" } as const]
        : []),
    ];
  if (action?.kind === "missing_tool" || action?.permissionCommand)
    return [{ response: "check_again", label: "Check again" }];
  if (action?.kind === "protected_files_changed")
    return [
      { response: "approve_protected_files", label: "Approve" },
      { response: "discard_protected_files", label: "Discard" },
    ];
  // Choosing the files needs the stop panel on the task page: no buttons here or in chat.
  if (action?.kind === "workspace_changed") return [];
  return [];
}

/** "45 min", "3 h 12 min". */
function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${minutes / 60} h`;
}
