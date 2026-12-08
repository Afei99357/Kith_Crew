/**
 * Your request beside how the plan covers it (scope by evidence): each part the lead read in it,
 * with the steps that deliver it, or blocked (a step failed, with why), or not done because you
 * said so. Follow-ups the lead declined stay listed. Kith checks the grounds; whether a step really
 * delivers its part is yours to judge here.
 */
import { useState } from "react";
import type { LeadContext } from "../api";

type Workflow = NonNullable<LeadContext["workflow"]>;
type State = "planned" | "running" | "done" | "blocked" | "not_done";

const TAG: Record<State, string> = {
  planned: "planned",
  running: "in progress",
  done: "done",
  blocked: "blocked",
  not_done: "not done · you asked",
};

function stateOf(part: NonNullable<Workflow["request"]>[number], plan: Workflow["plan"]): State {
  if (part.notDoneMessageId) return "not_done";
  const steps = plan.filter((step) => part.steps.includes(step.id));
  if (steps.some((step) => step.status === "failed" || step.status === "blocked")) return "blocked";
  if (steps.length && steps.every((step) => step.status === "completed")) return "done";
  if (steps.some((step) => step.status !== "pending")) return "running";
  return "planned";
}

/** What the page has of a worker's attempt: its step and its report's blockers. */
type Attempt = {
  input: { id: string; stepIds?: string[] };
  dispatchState?: string;
  report?: { summary?: string; blockers?: Array<{ kind: string; detail: string }> };
};

export function RequestCoverage({
  workflow,
  prompt,
}: {
  workflow: Pick<Workflow, "plan" | "request" | "declined"> & { workers?: Attempt[] };
  /** The user's own words (the task's request). */
  prompt?: string;
}) {
  const [showPrompt, setShowPrompt] = useState(false);
  const parts = workflow.request ?? [];
  const declined = workflow.declined ?? [];
  if (!parts.length && !declined.length) return null;
  const number = new Map(workflow.plan.map((step, index) => [step.id, index + 1]));
  const title = new Map(workflow.plan.map((step) => [step.id, step.title]));
  return (
    <section className="plan-card request-coverage" aria-label="Your request">
      <div className="row spread wrap">
        <span className="plan-label">Your request · as the lead read it</span>
        {prompt ? (
          <button type="button" className="link small" onClick={() => setShowPrompt(!showPrompt)}>
            {showPrompt ? "Hide your words" : "Compare with your words"}
          </button>
        ) : null}
      </div>
      {showPrompt && prompt ? <blockquote className="request-prompt">{prompt}</blockquote> : null}
      <ul className="request-parts">
        {parts.map((part) => {
          const state = stateOf(part, workflow.plan);
          const failed = workflow.plan.find(
            (step) =>
              part.steps.includes(step.id) &&
              (step.status === "failed" || step.status === "blocked"),
          );
          return (
            <li key={part.id} className={`request-part ${state}`}>
              <span className="request-part-text">{part.part}</span>
              <span className={`request-tag ${state}`}>{TAG[state]}</span>
              <span className="request-steps muted small">
                {part.steps.length
                  ? part.steps
                      .map((id) => `Step ${number.get(id) ?? "?"}: ${title.get(id) ?? id}`)
                      .join(" · ")
                  : null}
                {failed ? <Why step={failed} attempts={workflow.workers ?? []} /> : null}
              </span>
            </li>
          );
        })}
        {declined.map((entry) => (
          <li key={entry.messageId} className="request-part declined">
            <span className="request-part-text">{entry.text}</span>
            <span className="request-tag declined">declined by the lead</span>
            <span className="request-steps muted small">{entry.note}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Why a part is blocked: the failed attempt of its step and what it reported. */
function Why({ step, attempts }: { step: Workflow["plan"][number]; attempts: Attempt[] }) {
  const attempt = [...attempts]
    .reverse()
    .find(
      (entry) =>
        entry.input.stepIds?.includes(step.id) &&
        ["failed", "blocked"].includes(entry.dispatchState ?? ""),
    );
  const reason =
    attempt?.report?.blockers?.[0]?.detail ??
    attempt?.report?.summary ??
    step.outcome?.split("\n").at(-1);
  if (!reason) return null;
  return (
    <span className="request-why">
      {" "}
      — {attempt ? `attempt ${attempt.input.id}: ` : ""}
      {reason}
    </span>
  );
}
