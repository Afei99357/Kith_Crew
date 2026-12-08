import { z } from "zod";
import { type LeadInboxMessage, LeadStepSchema } from "./orchestration.js";

/** Version stamped on every typed fact (`v`) and stored as `orchestration_journal.schema_version`. */
export const TASK_FACT_VERSION = 1;

const id = z.string().min(1);
const ids = z.array(id);
const v = z.literal(TASK_FACT_VERSION);
/**
 * Same values as `PermissionLevelSchema` in index.ts, which cannot be imported here without an
 * import cycle (index re-exports this module); tests assert the two stay equal.
 */
export const FACT_PERMISSION_LEVELS = ["ask", "workspace", "full"] as const;
const permissionLevel = z.enum(FACT_PERMISSION_LEVELS);

/** A message's outcome as recorded with the decision that resolved it (no message id). */
const MessageOutcomeBodySchema = z.strictObject({
  kind: z.enum(["answered", "satisfied", "scheduled", "clarification", "declined"]),
  stepIds: ids.optional(),
  note: z.string().optional(),
});

const MessagePostedSchema = z.strictObject({
  kind: z.literal("message_posted"),
  v,
  messageId: id,
  transcriptId: id,
  reviewResultId: id.optional(),
  requestId: id.optional(),
});
const TurnClaimedSchema = z.strictObject({
  kind: z.literal("turn_claimed"),
  v,
  attemptId: id,
  generation: z.number().int().nonnegative(),
  messageIds: ids,
  stage: z.string(),
});
const ClaimReleasedSchema = z.strictObject({
  kind: z.literal("claim_released"),
  v,
  attemptId: id,
  messageIds: ids,
  reason: z.enum(["pause", "restart_recovery", "turn_ended_uncommitted", "cancelled"]),
});
const ClaimHandedOffSchema = z.strictObject({
  kind: z.literal("claim_handed_off"),
  v,
  fromAttemptId: id,
  toAttemptId: id,
  messageIds: ids,
  reason: z.enum(["permission", "stall"]),
});
const ClaimCommittedSchema = z.strictObject({
  kind: z.literal("claim_committed"),
  v,
  attemptId: id,
});
const MessageOutcomeSchema = z.strictObject({
  kind: z.literal("message_outcome"),
  v,
  messageId: id,
  outcome: MessageOutcomeBodySchema,
  previous: MessageOutcomeBodySchema.optional(),
  decisionId: id,
  revision: z.number().int().nonnegative().optional(),
  stepIds: ids.optional(),
});
const MessageAnsweredSchema = z.strictObject({
  kind: z.literal("message_answered"),
  v,
  messageId: id,
  answer: z.strictObject({
    // "other" = answered by a decision that is neither a reply nor a plan revision.
    kind: z.enum(["reply", "plan", "other"]),
    decisionId: id,
    revision: z.number().int().nonnegative().optional(),
  }),
  transcriptId: id,
});
const MessageDroppedSchema = z.strictObject({
  kind: z.literal("message_dropped"),
  v,
  messageId: id,
  reason: z.literal("cancelled"),
});
const DecisionAcceptedSchema = z.strictObject({
  kind: z.literal("decision_accepted"),
  v,
  decisionId: id,
  action: z.string().min(1),
  reason: z.string(),
  approval: z.enum(["pending", "approved", "invalidated"]),
  revision: z.number().int().nonnegative(),
  transcriptId: id.optional(),
  /**
   * Set only by the migration backfill: `approval` is the command row's state when migrated,
   * not necessarily its state at acceptance. Absent on facts written at runtime.
   */
  approvalObservedAt: z.literal("migration").optional(),
  /**
   * The accepted decision as the lead sent it (a `LeadDecision`, stored verbatim, never
   * truncated): its one owner. `orchestration_decisions` keeps only its identity, approval and
   * `payload_hash`. Present on every fact from migration 47 on (written at runtime, and
   * backfilled from the old command row for earlier facts); optional only so migration 43 can
   * still write its body-less facts before 47 fills them in.
   */
  decision: z.record(z.string(), z.unknown()).optional(),
});
const PlanRevisedSchema = z.strictObject({
  kind: z.literal("plan_revised"),
  v,
  decisionId: id,
  revision: z.number().int().nonnegative(),
  steps: z.array(LeadStepSchema),
  droppedStepIds: ids,
  messageIds: ids,
  /**
   * The dropped steps with the titles they had when dropped (a step can enter the plan outside a
   * revision, e.g. a base-update conflict step, so no earlier revision need show it). Written at
   * runtime and backfilled by migration 47; optional only so migration 43 can still write.
   */
  dropped: z.array(z.strictObject({ id, title: z.string() })).optional(),
});
/**
 * Migration only: a `lastDecision` that was identified but has no command record.
 * At most one per task (source id is the constant "last").
 */
const DecisionSummarySchema = z.strictObject({
  kind: z.literal("decision_summary"),
  v,
  action: z.string().min(1),
  reason: z.string(),
  at: z.string(),
  historical: z.literal(true),
});
const ApprovalRecordedSchema = z.strictObject({
  kind: z.literal("approval_recorded"),
  v,
  decisionId: id,
});
const PermissionChangedSchema = z.strictObject({
  kind: z.literal("permission_changed"),
  v,
  /** The permission change's existing journal row id, as a string (`PermissionChange.id`). */
  changeId: id,
  from: permissionLevel,
  to: permissionLevel,
  allowed: z.number().int().nonnegative(),
});
const WorkerFallbackChangedSchema = z.strictObject({
  kind: z.literal("worker_fallback_changed"),
  v,
  /** The change's place among the task's worker-fallback changes ("change-1", ...). */
  changeId: id,
  enabled: z.boolean(),
  order: z.array(id),
});
const WorkerStartedSchema = z.strictObject({
  kind: z.literal("worker_started"),
  v,
  workerId: id,
  /** The assignment's first step when it was recorded; absent for an assignment without steps. */
  stepId: id.optional(),
  attemptId: id,
  /** The worker's first attempt (attempt numbers count workers at a step by it). */
  firstAttempt: z.literal(true).optional(),
});
/** Dispatch failed before the worker's agent session ran (an attempt that ran and failed is a
 * `worker_reported` instead). `attemptId` only when the failed start had created one. */
const WorkerStartFailedSchema = z.strictObject({
  kind: z.literal("worker_start_failed"),
  v,
  workerId: id,
  stepId: id.optional(),
  attemptId: id.optional(),
  assignmentId: id,
  reason: z.string(),
  /** When the start failed; part of the source id because an assignment can fail repeatedly. */
  at: z.string().min(1),
});
/** A worker's login ran out and Kith handed its step to another agent (same worktree). */
const LeadAgentChangedSchema = z.strictObject({
  kind: z.literal("lead_agent_changed"),
  v,
  changeId: id,
  from: id,
  to: id,
  fromLabel: z.string(),
  toLabel: z.string(),
  at: z.string().min(1),
  /** Who switched: you (an agent button) or agent fallback. Absent on older facts. */
  by: z.enum(["user", "fallback"]).optional(),
});
const WorkerSwitchedSchema = z.strictObject({
  kind: z.literal("worker_switched"),
  v,
  workerId: id,
  stepId: id.optional(),
  from: id,
  to: id,
  fromLabel: z.string().optional(),
  toLabel: z.string().optional(),
  /** When the switch happened; part of the source id because a step can switch repeatedly. */
  at: z.string().min(1),
  resetsAt: z.string().nullable(),
  /** False when the first agent never started (its login was already used up). */
  started: z.boolean().optional(),
  /** Who switched: you (an agent button) or agent fallback. Absent on older facts. */
  by: z.enum(["user", "fallback"]).optional(),
});
/** No agent could take a used-up worker's step; the lead is asked once. */
const WorkerFallbackExhaustedSchema = z.strictObject({
  kind: z.literal("worker_fallback_exhausted"),
  v,
  workerId: id,
  stepId: id.optional(),
  at: z.string().min(1),
  /** Absent in older facts, which did not record the original agent. */
  agentId: id.optional(),
  agentLabel: z.string().optional(),
  started: z.boolean().optional(),
  tried: z.array(z.object({ agentId: id, why: z.string(), label: z.string().optional() })),
});
const HelperAskedSchema = z.strictObject({
  kind: z.literal("helper_asked"),
  v,
  /** The helper agent asked (its index among the task's helper agents, as a string). */
  helperId: id,
  questionId: id,
  /** Row grouping key: `lead:<decision round>` or `worker:<workerId>`; many questions share one. */
  groupKey: id,
  stepId: id.optional(),
  question: z.string(),
  /** The first question of its group: the fact the group's "What happened" row is anchored at. */
  opensGroup: z.literal(true).optional(),
});
const HelperAnsweredSchema = z.strictObject({
  kind: z.literal("helper_answered"),
  v,
  helperId: id,
  questionId: id,
  status: z.enum(["answered", "partial", "failed"]),
  answer: z.string().optional(),
  confidence: z.string().optional(),
});
const WorkerReportedSchema = z.strictObject({
  kind: z.literal("worker_reported"),
  v,
  workerId: id,
  stepId: id.optional(),
  attemptId: id,
  /** What the worker's report said (its outcome, else its status); never inferred. */
  verdict: z.string().optional(),
});
/** A report was already filed while this attempt ran; it can now appear in history. */
const WorkerAttemptEndedSchema = z.strictObject({
  kind: z.literal("worker_attempt_ended"),
  v,
  workerId: id,
  attemptId: id,
});
const CheckRunSchema = z.strictObject({
  kind: z.literal("check_run"),
  v,
  runId: id,
  status: z.string().min(1),
});
const TaskLifecycleSchema = z.strictObject({
  kind: z.literal("task_lifecycle"),
  v,
  /**
   * Identifies this occurrence; a task can pause and resume many times. Conventions: paused /
   * interrupted / cancelled use the id (as a string) of the journal row that recorded the
   * transition (`recovery_fenced`, `user_cancelled`; migration 44: `workflow_paused`,
   * `user_cancelled`); resumed uses `resumed:<generation>:<revision>` of the run after resuming.
   */
  transitionId: id,
  transition: z.enum(["paused", "interrupted", "cancelled", "resumed"]),
});
const CompletionRecordedSchema = z.strictObject({
  kind: z.literal("completion_recorded"),
  v,
  /**
   * A result ready for review: the result's id (status "review"). A Done outcome:
   * `done:<task revision after completing>` (status "done").
   */
  completionId: id,
  completionKind: z.enum(["merged", "kept", "already_satisfied", "implemented"]),
  status: z.string().min(1),
});
/**
 * Migration only: saved current state that predates typed facts and has no event to stand for.
 * At most one per task and scope: the source id is the scope ("inbox-backfill" from migration 42,
 * "history-backfill" from migration 44), or "snapshot" without one. Only migrations write it.
 */
const HistorySnapshotSchema = z.strictObject({
  kind: z.literal("history_snapshot"),
  v,
  /** Which migration wrote it; absent = the general history snapshot. Part of the source id. */
  scope: z.enum(["inbox-backfill", "history-backfill"]).optional(),
  fields: z.record(z.string(), z.unknown()),
});

export const TaskFactSchema = z.discriminatedUnion("kind", [
  MessagePostedSchema,
  TurnClaimedSchema,
  ClaimReleasedSchema,
  ClaimHandedOffSchema,
  ClaimCommittedSchema,
  MessageOutcomeSchema,
  MessageAnsweredSchema,
  MessageDroppedSchema,
  DecisionAcceptedSchema,
  PlanRevisedSchema,
  DecisionSummarySchema,
  ApprovalRecordedSchema,
  PermissionChangedSchema,
  WorkerFallbackChangedSchema,
  WorkerStartedSchema,
  WorkerStartFailedSchema,
  WorkerSwitchedSchema,
  LeadAgentChangedSchema,
  WorkerFallbackExhaustedSchema,
  HelperAskedSchema,
  HelperAnsweredSchema,
  WorkerReportedSchema,
  WorkerAttemptEndedSchema,
  CheckRunSchema,
  TaskLifecycleSchema,
  CompletionRecordedSchema,
  HistorySnapshotSchema,
]);

export type LeadAgentChangedFact = z.infer<typeof LeadAgentChangedSchema>;
export type MessagePostedFact = z.infer<typeof MessagePostedSchema>;
export type TurnClaimedFact = z.infer<typeof TurnClaimedSchema>;
export type ClaimReleasedFact = z.infer<typeof ClaimReleasedSchema>;
export type ClaimHandedOffFact = z.infer<typeof ClaimHandedOffSchema>;
export type MessageOutcomeFact = z.infer<typeof MessageOutcomeSchema>;
export type MessageAnsweredFact = z.infer<typeof MessageAnsweredSchema>;
export type MessageDroppedFact = z.infer<typeof MessageDroppedSchema>;
export type DecisionAcceptedFact = z.infer<typeof DecisionAcceptedSchema>;
export type PlanRevisedFact = z.infer<typeof PlanRevisedSchema>;
export type DecisionSummaryFact = z.infer<typeof DecisionSummarySchema>;
export type ApprovalRecordedFact = z.infer<typeof ApprovalRecordedSchema>;
export type WorkerFallbackChangedFact = z.infer<typeof WorkerFallbackChangedSchema>;
export type PermissionChangedFact = z.infer<typeof PermissionChangedSchema>;
export type WorkerStartedFact = z.infer<typeof WorkerStartedSchema>;
export type WorkerStartFailedFact = z.infer<typeof WorkerStartFailedSchema>;
export type WorkerSwitchedFact = z.infer<typeof WorkerSwitchedSchema>;
export type WorkerFallbackExhaustedFact = z.infer<typeof WorkerFallbackExhaustedSchema>;
export type HelperAskedFact = z.infer<typeof HelperAskedSchema>;
export type HelperAnsweredFact = z.infer<typeof HelperAnsweredSchema>;
export type WorkerReportedFact = z.infer<typeof WorkerReportedSchema>;
export type CheckRunFact = z.infer<typeof CheckRunSchema>;
export type TaskLifecycleFact = z.infer<typeof TaskLifecycleSchema>;
export type CompletionRecordedFact = z.infer<typeof CompletionRecordedSchema>;
export type HistorySnapshotFact = z.infer<typeof HistorySnapshotSchema>;
export type TaskFact = z.infer<typeof TaskFactSchema>;

/**
 * The one definition of a fact's identity within its task: (task, kind, sourceId) is unique in
 * `orchestration_journal`. Derived from ids, never from text, so two decisions with the same
 * reason stay distinct and a replayed write lands on the same row. Composite ids join with ":"
 * and assume the parts contain none.
 */
export function factSourceId(fact: TaskFact): string {
  switch (fact.kind) {
    case "message_posted":
    case "message_dropped":
      return fact.messageId;
    case "turn_claimed":
    case "claim_released":
    case "claim_committed":
      return fact.attemptId;
    case "claim_handed_off":
      return `${fact.fromAttemptId}:${fact.toAttemptId}`;
    case "message_outcome":
      return `${fact.messageId}:${fact.decisionId}`;
    case "message_answered":
      return `${fact.messageId}:${fact.answer.decisionId}`;
    case "decision_accepted":
    case "approval_recorded":
      return fact.decisionId;
    case "plan_revised":
      return `${fact.decisionId}:${fact.revision}`;
    case "decision_summary":
      return "last";
    case "permission_changed":
    case "worker_fallback_changed":
    case "lead_agent_changed":
      return fact.changeId;
    case "worker_started":
    case "worker_reported":
    case "worker_attempt_ended":
      return fact.attemptId;
    case "worker_start_failed":
      return `start-failure:${fact.assignmentId}:${fact.at}`;
    case "worker_switched":
      return `switch:${fact.workerId}:${fact.at}`;
    case "worker_fallback_exhausted":
      return `exhausted:${fact.workerId}:${fact.at}`;
    case "helper_asked":
    case "helper_answered":
      return fact.questionId;
    case "check_run":
      return fact.runId;
    case "task_lifecycle":
      return fact.transitionId;
    case "completion_recorded":
      return fact.completionId;
    case "history_snapshot":
      return fact.scope ?? "snapshot";
  }
}

/** One page of a bounded history read. `watermark` is opaque and read in the same txn as the page. */
export interface HistoryPage<T> {
  items: T[];
  olderCursor: string | null;
  watermark: string;
  complete: boolean;
  /**
   * An `around` page only: how many of this task's rows are newer than the page. Orders (message
   * seq, journal id) are shared by every task, so their distance says nothing about the rows between.
   */
  newerCount?: number;
}

/** A task page list read in pages (`GET /api/tasks/:id/lists/:name`). */
export const TASK_LISTS = ["decisions", "checks", "helpers", "plan-revisions"] as const;
export type TaskListName = (typeof TASK_LISTS)[number];

/** One entry of a paged task list: its position in the list's order (`n`) and the entry. */
export interface ListEntry<T> {
  n: number;
  value: T;
}

/** Structured stand-in for the rich `extra` content a timeline row renders today. */
export type TimelineExtra =
  | { kind: "helper_count"; count: number }
  | { kind: "criteria" }
  | {
      kind: "check_output";
      command: string;
      exitCode: number | null;
      durationMs: number | null;
      outputTail: string;
    };

/**
 * One "What happened" row. Mirrors what `TimelineEntry` renders in TaskTimeline.tsx: the
 * title/who/short/full/fullLabel/tags text, tags appended to the title, the extra block, and the
 * Open in Chat link (`chatMessageId`). `id` is the row's React key.
 */
export type TimelineItem = {
  id: string;
  /** Null for live and upcoming rows (lead-step, reading, upcoming) computed client-side. */
  journalId: number | null;
  at: string | null;
  kind: string;
  tone?: "plan" | "ok" | "fail" | "warn" | "live" | "wait" | "you";
  /**
   * May name plan steps by token (`{{step:<id>}}`…), never by number: render it with
   * `renderTimelineTitle(title, currentPlan)` (timeline-render.ts) before showing it.
   */
  title: string;
  /** The step ids `title`'s tokens name. */
  stepRefs?: string[];
  /** Tags rendered inside the title ("Revision 2", a permission level, "not checked by Kith"). */
  titleTags?: string[];
  who?: string;
  short?: string;
  full?: string;
  fullLabel?: string;
  tags?: string[];
  extra?: TimelineExtra;
  chatMessageId?: string;
  stepId?: string;
};

// Ordered for equal timestamps. Keep a worker's start before its result and a helper
// question before its answer. Journal IDs resolve ties within one kind.
const TIMELINE_LIFECYCLE = [
  "permission_changed",
  "decision_accepted",
  "decision_summary",
  "worker_start_failed",
  "worker_switched",
  "lead_agent_changed",
  "worker_fallback_exhausted",
  "worker_started",
  "worker_reported",
  "helper_asked",
  "helper_answered",
  "check_run",
  "message_posted",
  "task_lifecycle",
  "completion_recorded",
  "history_snapshot",
];

export function timelineLifecycleRank(kind: string): number {
  const rank = TIMELINE_LIFECYCLE.indexOf(kind);
  return rank < 0 ? TIMELINE_LIFECYCLE.length : rank;
}

type TimelinePosition = Pick<TimelineItem, "at" | "kind" | "journalId">;

/** Oldest first in What happened. SQLite uses the same tuple for older-page cursors. */
export function compareTimelinePosition(a: TimelinePosition, b: TimelinePosition): number {
  const aTime = a.at ?? "";
  const bTime = b.at ?? "";
  return (
    (aTime < bTime ? -1 : aTime > bTime ? 1 : 0) ||
    timelineLifecycleRank(a.kind) - timelineLifecycleRank(b.kind) ||
    (a.journalId ?? 0) - (b.journalId ?? 0)
  );
}

/**
 * The "Updated plan" box under a lead reply in Chat: the plan revision the reply's answer made
 * (from its `message_answered` facts) and the steps that revision added, numbered in it.
 */
export interface ChatPlanReply {
  revision: number;
  added: Array<{ id: string; number: number; title: string }>;
}

/** A row of the per-message inbox table. */
export interface InboxRow extends LeadInboxMessage {
  seq: number;
  claimAttemptId: string | null;
  /** A queued message's place among all the task's queued messages (Chat projection only). */
  queue?: { position: number; total: number };
  outcomeHistory?: never;
}
