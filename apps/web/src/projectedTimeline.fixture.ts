import {
  type LeadInboxMessage,
  type ProjectAgent,
  stepRefsOf,
  type TaskMessage,
  type TimelineItem,
  type VerificationRun,
} from "@kith/contracts";
import { type TimelineInput, timelineRows } from "../../server/src/services/timeline-labels.js";
import type { LeadContext } from "./api.js";
import { type TimelineEntry, timelineView } from "./components/TaskTimeline.js";

/**
 * Test support: the "What happened" rows the server would send for `lead` (built by the server's
 * own labels, as rows of a page), rendered by the page's `timelineView`. Rows that only exist
 * while something is happening (a worker working) are not durable: the page computes those.
 */
export function serverItems(input: {
  lead: LeadContext;
  agents: Array<Pick<ProjectAgent, "id" | "name">>;
  runs: VerificationRun[];
  messages: TaskMessage[];
}): TimelineItem[] {
  const { lead } = input;
  const workflow = lead.workflow;
  if (!workflow) return [];
  const completes = lead.decisions.filter((entry) => entry.decision.action === "propose_complete");
  const finalComplete = completes.at(-1)?.decision.id;
  const first = input.messages.find((message) => message.role === "user" && message.text.trim());
  const rows = timelineRows({
    workflow: {
      plan: workflow.plan,
      planRevisions: workflow.planRevisions ?? [],
      criteria: workflow.criteria,
      verification: workflow.verification,
      stepId: workflow.stepId ?? null,
    } as TimelineInput["workflow"],
    decisions: lead.decisions.map((entry) => ({
      decision: entry.decision,
      createdAt: entry.createdAt ?? null,
    })),
    assignments: lead.assignments as TimelineInput["assignments"],
    helpers: lead.helpers ?? [],
    permissionChanges: lead.permissionChanges ?? [],
    messages: input.messages,
    runs: input.runs,
    agents: input.agents,
    startingLevel: lead.permissionChanges?.[0]?.from ?? lead.run.policy.permissionLevel,
    attemptLevel: new Map((lead.turnLevels ?? []).map((turn) => [turn.attemptId, turn.level])),
    ...(finalComplete ? { finalComplete } : {}),
    ...(first ? { firstUserMessageId: first.id } : {}),
    // The server's historical decision summary fact (the page no longer reads this field).
    decisionSummary:
      (workflow as { lastDecision?: TimelineInput["decisionSummary"] }).lastDecision ?? null,
    // The `message_answered` facts the server reads; these fixtures still record them the old
    // way, in the reply's transcript payload (migration 45 moves stored ones into facts).
    replies: input.messages.flatMap(({ id, payload }) => {
      const link = payload as {
        leadDecisionId?: unknown;
        answersMessageIds?: unknown;
        planRevision?: unknown;
      };
      return typeof link.leadDecisionId === "string" &&
        Array.isArray(link.answersMessageIds) &&
        link.answersMessageIds.length
        ? [
            {
              decisionId: link.leadDecisionId,
              messageId: id,
              ...(typeof link.planRevision === "number" ? { revision: link.planRevision } : {}),
            },
          ]
        : [];
    }),
  });
  return rows
    .filter((row) => row.tone !== "live")
    .map((row, index) => {
      const stepRefs = stepRefsOf(row.title);
      return { ...row, journalId: index + 1, ...(stepRefs.length ? { stepRefs } : {}) };
    });
}

/** The page's entries for `lead`, from the server's rows (what `timelineEntries` used to build). */
export function projectedEntries(input: {
  lead: LeadContext;
  agents: Array<Pick<ProjectAgent, "id" | "name">>;
  runs: VerificationRun[];
  messages: TaskMessage[];
  inbox?: LeadInboxMessage[];
  onOpenChat?: (id: string) => void;
}): TimelineEntry[] {
  return timelineView({
    items: serverItems(input),
    lead: input.lead,
    agents: input.agents,
    ...(input.inbox ? { inbox: input.inbox } : {}),
    ...(input.onOpenChat ? { onOpenChat: input.onOpenChat } : {}),
  });
}
