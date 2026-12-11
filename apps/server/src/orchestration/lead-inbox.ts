import type { InboxRow, LeadDecision, LeadInboxMessage, LeadStep } from "@kith/contracts";
import { CommandError } from "./command-bridge.js";
import {
  type LeadAction,
  type LeadStage,
  leadStage,
  stageLabel,
  validActions,
} from "./lead-stage.js";
import { stepDefinition } from "./plan-revision.js";
import type { LeadRun } from "./store.js";
import type { WorkflowState } from "./workflow-store.js";

type Outcome = NonNullable<LeadInboxMessage["outcome"]>;

export interface LeadTurn {
  stage: LeadStage;
  actions: LeadAction[];
  messageIds: string[];
  proposalId: string | null;
  approved: boolean;
}

export function leadTurnLabel(turn: LeadTurn): string {
  return turn.messageIds.length && !["plan", "revise"].includes(turn.stage.kind)
    ? "handling user messages"
    : stageLabel(turn.stage);
}

export function queuedMessages<T extends Pick<InboxRow, "status">>(inbox: T[]): T[] {
  return inbox.filter(({ status }) => status === "queued");
}

function decisionStage(state: WorkflowState): LeadStage {
  const current = leadStage(state);
  return current.kind === "assess_completion" && state.verification.status === "not_run"
    ? { kind: "busy", reason: "Kith’s completion checks are pending." }
    : current;
}

/**
 * Whether a `reply` now answers the task itself: the lead is planning, nothing is planned or
 * delivered yet, and the user set no acceptance criteria (criteria ask for a checked result).
 * Such a reply ends the task as "Answered in Chat." (`supervisor-protocol.ts`).
 */
export function canAnswerInChat(
  stage: LeadStage,
  state: Pick<WorkflowState, "plan" | "completion">,
  hasCriteria: boolean,
): boolean {
  return stage.kind === "plan" && !hasCriteria && !state.plan.length && !state.completion;
}

/** The turn the lead takes next; the inbox repository marks its messages as being read. */
export function takeForTurn(
  state: WorkflowState,
  inbox: InboxRow[],
  policy: LeadRun["policy"],
  hasCriteria = true,
): LeadTurn {
  const queued = queuedMessages(inbox);
  const stage = decisionStage(state);
  const actions = validActions(stage, policy, { messages: queued.length > 0 });
  return {
    stage,
    actions: [
      ...actions,
      // A request that only asks is answered in Chat, on the first turn like on any later one.
      ...(canAnswerInChat(stage, state, hasCriteria) && !actions.includes("reply")
        ? ["reply" as const]
        : []),
      ...(state.completion?.kind === "already_satisfied" &&
      state.completion.status === "review" &&
      queued.some((message) => message.reviewResultId === state.completion?.id)
        ? ["confirm_no_changes" as const]
        : []),
    ],
    messageIds: queued.map(({ id }) => id),
    proposalId: state.latestRevision?.decisionId ?? null,
    approved: state.approved,
  };
}

/**
 * Requests still to deliver: a clarification, or work scheduled in a step that is in the plan and
 * not completed. A request whose steps all left the plan is not open: the lead may change the
 * plan freely (the request's parts in `request` keep it covered), and the Chat shows it.
 */
export function openRequests<T extends Pick<InboxRow, "outcome">>(
  state: Pick<WorkflowState, "plan">,
  inbox: T[],
): T[] {
  const unfinished = new Set(
    state.plan.filter(({ status }) => status !== "completed").map(({ id }) => id),
  );
  return inbox.filter(
    ({ outcome }) =>
      outcome?.kind === "clarification" ||
      (outcome?.kind === "scheduled" && outcome.stepIds?.some((id) => unfinished.has(id))),
  );
}

/**
 * Validate outcomes against the applied plan. Returns the answered ids and the outcomes to record;
 * the caller writes them to the inbox in the transaction that commits the plan.
 */
export function resolveMessages(
  state: WorkflowState,
  inbox: InboxRow[],
  turn: LeadTurn,
  decision: LeadDecision,
  previousPlan: LeadStep[],
  revision?: number,
): { ids: string[]; outcomes: Map<string, Outcome> } {
  const outcomes = decision.messageOutcomes ?? [];
  const byId = new Map(outcomes.map((outcome) => [outcome.messageId, outcome]));
  const previous = new Map(previousPlan.map((step) => [step.id, step]));
  const plan = new Map(state.plan.map((step) => [step.id, step]));
  const messages = new Map(inbox.map((message) => [message.id, message]));
  const invalid = (message: string): never => {
    throw new CommandError("INVALID_COMMAND", message);
  };
  if (!turn.messageIds.length && decision.messageOutcomes !== undefined)
    invalid(
      "This turn is for workflow decisions. Give the workflow answer without Chat message outcomes.",
    );
  if (byId.size !== outcomes.length) invalid("Give each user message one outcome.");
  if (outcomes.length && !decision.message) invalid("Send a Chat message with its outcomes.");
  if (decision.message && turn.messageIds.some((id) => !byId.has(id)))
    invalid(
      "Give each user message in this turn an outcome. A Chat reply alone does not resolve it.",
    );

  for (const { messageId, ...outcome } of outcomes) {
    const message = messages.get(messageId);
    if (!message) throw new CommandError("INVALID_COMMAND", "Unknown user message.");
    const held = message.status === "reading" && turn.messageIds.includes(messageId);
    const clarification = message.outcome?.kind === "clarification";
    const rescheduling =
      message.outcome?.kind === "scheduled" &&
      outcome.kind === "scheduled" &&
      message.outcome.stepIds?.some((id) => previous.get(id)?.status !== "completed");
    if (!held && !clarification && !rescheduling)
      invalid("Only messages in this turn and open requests may receive an outcome.");
    if (clarification && outcome.kind === "answered")
      invalid(
        "Resolve an open change request by scheduling it, showing evidence it is satisfied, or explaining why it is declined.",
      );
    if (
      outcome.kind === "clarification" &&
      !(
        decision.questions?.length &&
        (decision.action === "update_plan" || decision.action === "propose_work")
      )
    )
      invalid(
        "Ask the clarification as a question in update_plan (questions), not with request_human.",
      );
    if (outcome.kind === "scheduled") {
      if (
        !revision ||
        !outcome.stepIds?.every((id) => {
          const proposed = plan.get(id);
          return (
            proposed?.status === "pending" &&
            stepDefinition(proposed) !== stepDefinition(previous.get(id))
          );
        })
      )
        invalid(
          "Schedule requested work with a plan revision that adds or changes the named steps. Add a follow-up for a step that is already assigned.",
        );
    }
  }
  return {
    ids: outcomes.map(({ messageId }) => messageId),
    outcomes: new Map(outcomes.map(({ messageId, ...outcome }) => [messageId, outcome])),
  };
}

export function targetStillCurrent(
  turn: LeadTurn,
  state: WorkflowState,
  action: LeadAction,
): boolean {
  const { stage } = turn;
  if (
    turn.messageIds.length ||
    action === "update_plan" ||
    stage.kind === "plan" ||
    stage.kind === "revise"
  )
    return (
      state.approved === turn.approved &&
      (state.latestRevision?.decisionId ?? null) === turn.proposalId
    );
  if (stage.kind === "review_worker") {
    const worker = state.workers.find(({ input }) => input.id === stage.workerId);
    return (
      worker?.dispatchState === "completed" &&
      !worker.reviewed &&
      worker.reviewState !== "superseded"
    );
  }
  if (stage.kind === "repair_worker") {
    const worker = state.workers.find(({ input }) => input.id === stage.workerId);
    return (
      !!worker &&
      !worker.repairRequested &&
      worker.reviewState !== "superseded" &&
      (worker.dispatchState === "failed" ||
        ["checks_failed", "conflicted", "failed"].includes(worker.integrationState))
    );
  }
  if (stage.kind === "worker_out_of_quota") {
    const worker = state.workers.find(({ input }) => input.id === stage.workerId);
    return (
      !!worker?.fallbackExhausted &&
      !worker.fallbackExhausted.answered &&
      worker.dispatchState === "queued" &&
      worker.reviewState !== "superseded"
    );
  }
  if (stage.kind === "assess_step")
    return state.plan.some(({ id, status }) => id === stage.stepIds[0] && status === "reported");
  const current = decisionStage(state);
  if (stage.kind === "assess_baseline")
    return current.kind === "assess_baseline" && current.resultId === stage.resultId;
  return stage.kind === current.kind;
}
