import type { InboxRow, LeadInboxMessage } from "@kith/contracts";
import type { LeadContext } from "./api.js";

/**
 * The inbox rows of the Chat messages loaded, in the order the lead reads them: each user message
 * carries its own row (status, outcome, answer) from the server's per-message inbox.
 */
export function chatInbox(items: ReadonlyArray<{ id: string; inbox?: InboxRow }>): InboxRow[] {
  return items.flatMap((item) => (item.inbox ? [item.inbox] : [])).sort((a, b) => a.seq - b.seq);
}

export function messageStatus(
  inbox: Array<LeadInboxMessage & Pick<InboxRow, "queue">>,
  messageId: string,
  step: number | null,
  plan?: NonNullable<LeadContext["workflow"]>["plan"],
  /** Set while the lead waits on a used-up login: why a queued message is not read yet. */
  waitNote?: string | null,
): string | null {
  const message = inbox.find(({ id }) => id === messageId);
  if (message?.status === "reading") return "✓ Lead is reading this now";
  if (message?.status === "dropped") return "Not read · the task was cancelled";
  if (message?.outcome?.kind === "scheduled" && message.answer?.revision) {
    const revision = `Revision ${message.answer.revision}`;
    const linked = message.outcome.stepIds ?? [];
    const steps = plan?.filter((step) => linked.includes(step.id)) ?? [];
    // The lead may change its plan freely; a request whose steps all left it is said plainly.
    if (plan && linked.length && !steps.length)
      return "⚠ Plan changed · this request is no longer in a step";
    const done = steps.length > 0 && steps.every((step) => step.status === "completed");
    return done ? `Completed · ${revision}` : `Scheduled in ${revision}`;
  }
  if (message?.outcome?.kind === "clarification") return "Waiting for your clarification";
  if (message?.outcome?.kind === "declined") return `Declined · ${message.outcome.note}`;
  if (message?.status !== "queued") return null;
  if (waitNote) return waitNote;
  // The server says where the message is in the whole queue (loaded or not).
  const place = message.queue;
  const queued = inbox.filter(({ status }) => status === "queued");
  const total = place?.total ?? queued.length;
  if (total === 1 && step !== null)
    return `⏳ Queued · the lead reads this when it finishes step ${step}`;
  return `⏳ Queued · ${place?.position ?? queued.indexOf(message) + 1} of ${total}`;
}

export function composerHint(step: number | null): string {
  return step === null
    ? "Workers keep going; the lead replies as soon as it's free"
    : `The lead is working on step ${step}; it reads new messages when that step ends`;
}

export function addedSteps(workflow: LeadContext["workflow"], revision: number) {
  const before = new Set(workflow?.planRevisions[revision - 2]?.steps.map(({ id }) => id));
  return (workflow?.planRevisions[revision - 1]?.steps ?? []).flatMap((step, index) =>
    before.has(step.id) ? [] : [{ ...step, number: index + 1 }],
  );
}
