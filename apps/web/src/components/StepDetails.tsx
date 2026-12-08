import type { ProjectAgent } from "@kith/contracts";
import { type ReactNode, useState } from "react";
import type { LeadContext } from "../api.js";
import { looksLikePath } from "../readable.js";
import { ErrorText, Modal } from "../ui.js";
import { actionDetail, actionLabel, workerActions } from "../workerActions.js";
import { ActionRow, duration } from "./ActionRow.js";
import { InstructionText } from "./InstructionText.js";
import { useWorkerActivity } from "./WorkerActivity.js";

type Step = NonNullable<LeadContext["workflow"]>["plan"][number];
type Assignment = LeadContext["assignments"][number];

/** Kith writes each note on a step with one of these prefixes; they split the text reliably. */
const NOTE_KINDS: Array<{ prefix: string; label: string; lead: boolean }> = [
  { prefix: "Repair instructions:", label: "Lead's instructions for a new attempt", lead: true },
  { prefix: "Rework requested:", label: "Lead asked for changes", lead: true },
  { prefix: "Assessment:", label: "Lead's assessment", lead: true },
  { prefix: "Blocked:", label: "Blocked", lead: false },
];

export type StepNote = { label: string; lead: boolean; text: string };

/** The step's stored outcome, split into the separate notes Kith appended over time. */
export function splitOutcome(outcome: string, workerIds: string[]): StepNote[] {
  const notes: StepNote[] = [];
  for (const line of outcome.split("\n")) {
    const kind = NOTE_KINDS.find((entry) => line.startsWith(entry.prefix));
    const worker = workerIds.find((id) => line.startsWith(`${id}: `));
    if (kind)
      notes.push({
        label: kind.label,
        lead: kind.lead,
        text: line.slice(kind.prefix.length).trim(),
      });
    else if (worker)
      notes.push({ label: "Worker result", lead: false, text: line.slice(worker.length + 2) });
    else if (notes.length) notes.at(-1)!.text += `\n${line}`;
    else if (line.trim()) notes.push({ label: "Result", lead: false, text: line });
  }
  return notes.filter((note) => note.text.trim());
}

/** Paragraphs, with `code` and file paths shown as code. */
export function FormattedText({ text }: { text: string }) {
  return (
    <InstructionText
      text={text}
      prose={(paragraph) =>
        paragraph
          .trim()
          .split(/\n+/)
          .map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static text split
            <p key={index}>{withCode(line)}</p>
          ))
      }
    />
  );
}

export function withCode(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  // Markdown links show only their label; `code`, file paths and --flags show as code.
  const pattern =
    /\[([^\]]+)\]\([^)\s]+\)|`([^`]+)`|((?:[\w.-]+\/)+[\w.-]+\.\w+|\b[\w-]+\.(?:gd|py|ts|tsx|js|json|md|cfg|toml|yaml|yml|txt)\b|(?<![\w-])--[a-z][\w-]*)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index! > last) parts.push(text.slice(last, match.index));
    parts.push(
      match[1] !== undefined ? match[1] : <code key={match.index}>{match[2] ?? match[3]}</code>,
    );
    last = match.index! + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Long text shows its start; the rest is one click away. */
function Clamp({ text }: { text: string }) {
  const [full, setFull] = useState(false);
  const long = text.length > 700;
  return (
    <div className="step-note-box">
      <FormattedText text={long && !full ? `${text.slice(0, 600).trimEnd()}…` : text} />
      {long ? (
        <button type="button" className="link small" onClick={() => setFull(!full)}>
          {full ? "Show less" : "Show full text"}
        </button>
      ) : null}
    </div>
  );
}

function attemptStatus(assignment: Assignment): { label: string; tone: string } {
  if (assignment.reviewState === "superseded") return { label: "Replaced", tone: "badge-muted" };
  if (assignment.dispatchState === "failed") return { label: "Failed", tone: "badge-danger" };
  if (assignment.dispatchState === "cancelled") return { label: "Cancelled", tone: "badge-muted" };
  if (assignment.integrationState === "verified") return { label: "Merged", tone: "badge-ok" };
  if (assignment.integrationState === "checks_failed")
    return { label: "Checks failed", tone: "badge-danger" };
  if (assignment.dispatchState === "running") return { label: "Working", tone: "badge-info" };
  if (assignment.dispatchState === "completed") return { label: "Finished", tone: "badge-warn" };
  if (["queued", "proposed"].includes(assignment.dispatchState))
    return { label: "Didn't start yet", tone: "badge-muted" };
  return { label: assignment.dispatchState, tone: "badge-muted" };
}

const time = (value: string | null) =>
  value ? new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;

/** One attempt: who ran it and how it ended, its summary, checks, and what went wrong. */
function AttemptSummary({ attempt, name }: { attempt: Assignment; name: string }) {
  const state = attemptStatus(attempt);
  const report = attempt.report;
  return (
    <div className="step-attempt">
      <div className="row wrap small">
        <span className={`badge ${state.tone}`}>{state.label}</span>
        <span className="muted">
          {name} · {attempt.selection?.model ?? "default model"}
          {time(attempt.startedAt) ? ` · ${time(attempt.startedAt)}` : ""}
        </span>
      </div>
      {report?.summary ? <Clamp text={report.summary} /> : null}
      {report?.checks?.length ? (
        <div className="reported-checks">
          <span className="muted small">Checks the worker reported (its own words)</span>
          <ul className="small">
            {report.checks.map((check) => (
              <li key={check.command}>
                <span
                  className={`reported-check-mark ${check.result}`}
                  title={check.result}
                  role="img"
                  aria-label={check.result}
                >
                  {check.result === "passed" ? "✓" : check.result === "failed" ? "✗" : "–"}
                </span>
                <code>{check.command}</code>
                <button
                  type="button"
                  className="link small"
                  onClick={() => void navigator.clipboard.writeText(check.command)}
                >
                  Copy
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {report?.blockers?.map((blocker) => (
        <p key={`${blocker.kind}:${blocker.detail}`} className="warn-text small">
          Blocked ({blocker.kind.replace("_", " ")}): {blocker.detail}
        </p>
      ))}
      {report?.failure ? <p className="warn-text small">{report.failure}</p> : null}
      {attempt.attemptFailures.map((failure) => (
        <p key={failure.at} className="warn-text small">
          Earlier try failed at {time(failure.at)}: {failure.error}
        </p>
      ))}
    </div>
  );
}

/**
 * What a worker did: the latest attempt by default (and what it is doing now), or an earlier one
 * picked from the attempts dropdown. `attempts` are oldest first, numbered as in Attempts below.
 */
function StepActivity({
  taskId,
  attempts,
  latest,
  name,
}: {
  taskId: string;
  attempts: Assignment[];
  latest: Assignment;
  name: (agentId: string) => string;
}) {
  const runs = attempts.filter((entry) => entry.attemptId);
  const [picked, setPicked] = useState<string | null>(null);
  const attempt = runs.find((entry) => entry.input.id === picked) ?? latest;
  const isLatest = attempt.input.id === latest.input.id;
  const live = isLatest && attempt.dispatchState === "running";
  const { activity, error } = useWorkerActivity(taskId, attempt.attemptId, live);
  const actions = activity ? workerActions(activity.events, attempt.attemptId).reverse() : [];
  const current = live ? actions.find((action) => action.status === "running") : undefined;
  const said = live ? activity?.message?.text?.trim() : undefined;
  const label = (entry: Assignment) => {
    const number = attempts.indexOf(entry) + 1;
    const model = entry.selection?.model ?? "default model";
    const state = attemptStatus(entry).label.toLowerCase();
    return `Attempt ${number} · ${name(entry.input.agentId)} · ${model} · ${state}${entry.input.id === latest.input.id ? " (current)" : ""}`;
  };
  return (
    <>
      {live && (current || said) ? (
        <section>
          <span className="plan-label">Right now</span>
          <div className="step-now">
            {current ? (
              <div className="row small info-text">
                <span className="step-now-dot" />
                {actionLabel(current)} <code>{actionDetail(current)}</code> ·{" "}
                {duration(current.at, null)}
              </div>
            ) : null}
            {said ? <p className="small">{said.split("\n").filter(Boolean).at(-1)}</p> : null}
          </div>
        </section>
      ) : null}
      <section>
        <div className="row spread step-activity-head">
          <span className="plan-label">
            What the worker did
            {actions.length ? ` · ${actions.length} actions, newest first` : ""}
          </span>
          {runs.length > 1 ? (
            <select
              aria-label="Attempt to show"
              value={attempt.input.id}
              onChange={(event) =>
                setPicked(event.target.value === latest.input.id ? null : event.target.value)
              }
            >
              {[...runs].reverse().map((entry) => (
                <option key={entry.input.id} value={entry.input.id}>
                  {label(entry)}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        <AttemptSummary attempt={attempt} name={name(attempt.input.agentId)} />
        {error ? <ErrorText error={error} /> : null}
        {attempt.attemptId && !activity && !error ? (
          <p className="muted small">Loading activity…</p>
        ) : null}
        {attempt.attemptId && activity && !actions.length ? (
          <p className="muted small">
            {live ? "Waiting for activity…" : "No activity was recorded."}
          </p>
        ) : null}
        {actions.length ? (
          <div className="step-actions">
            {actions.map((action) => (
              <ActionRow key={action.id} action={action} />
            ))}
          </div>
        ) : null}
      </section>
    </>
  );
}

/** Everything about one plan step, readable at full width: each attempt and each lead note. */
export function StepDetails({
  step,
  number,
  stage,
  after = [],
  total,
  lead,
  agents,
  status,
  onClose,
}: {
  step: Step;
  number: number;
  stage: number;
  /** Every step this one depends on, finished or not. */
  after?: number[];
  total: number;
  lead: LeadContext;
  agents: ProjectAgent[];
  status: { label: string; tone: string };
  onClose: () => void;
}) {
  const [raw, setRaw] = useState(false);
  const [allNotes, setAllNotes] = useState(false);
  const attempts = lead.assignments.filter((entry) => entry.input.stepIds?.includes(step.id));
  // A worker's result is shown with its attempt above; the notes keep the rest.
  const summaries = new Set(
    attempts.map((entry) => entry.report?.summary?.trim()).filter(Boolean) as string[],
  );
  const notes = splitOutcome(
    step.outcome ?? "",
    lead.assignments.map((entry) => entry.input.id),
  ).filter((note) => !(note.label === "Worker result" && summaries.has(note.text.trim())));
  const name = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id;
  const scope = (step.scope ?? []).filter(looksLikePath);
  // The newest attempt still in play holds the step's current goal and activity.
  const latest =
    attempts.filter((entry) => entry.reviewState !== "superseded").at(-1) ?? attempts.at(-1);
  return (
    <Modal title={step.title} wide dismissible onClose={onClose}>
      <div className="step-details">
        <div className="row wrap small">
          <span className="muted">
            Step {number} of {total} · Stage {stage}
            {after.length ? ` · after step${after.length > 1 ? "s" : ""} ${after.join(", ")}` : ""}
          </span>
          <span className={`badge ${status.tone}`}>
            {status.label}
            {attempts.length > 1 ? ` · ${attempts.length} attempts` : ""}
          </span>
        </div>

        {step.details ? (
          <section>
            <span className="plan-label">Plan</span>
            <Clamp text={step.details} />
          </section>
        ) : null}
        {latest && latest.dispatchState !== "cancelled" ? (
          <section>
            <span className="plan-label">Goal</span>
            <Clamp text={latest.input.objective} />
          </section>
        ) : null}
        {latest?.input.successCriteria.length ? (
          <section>
            <span className="plan-label">Done when</span>
            <ul className="small step-criteria">
              {latest.input.successCriteria.map((criterion) => (
                <li key={criterion}>{withCode(criterion)}</li>
              ))}
            </ul>
          </section>
        ) : null}
        {latest ? (
          <StepActivity taskId={lead.run.taskId} attempts={attempts} latest={latest} name={name} />
        ) : null}
        {scope.length ? (
          <details className="step-files">
            <summary className="small">
              <strong>Files in scope · {scope.length}</strong>{" "}
              <span className="muted">
                {scope.slice(0, 2).join(", ")}
                {scope.length > 2 ? `, +${scope.length - 2}` : ""}
              </span>
            </summary>
            <div className="row wrap">
              {scope.map((path) => (
                <code key={path}>{path}</code>
              ))}
            </div>
          </details>
        ) : null}

        {notes.length ? (
          <section>
            <span className="plan-label">Notes, oldest first</span>
            {notes.length > 3 && !allNotes ? (
              <button type="button" className="link small" onClick={() => setAllNotes(true)}>
                Show {notes.length - 3} earlier notes
              </button>
            ) : null}
            {(allNotes ? notes : notes.slice(-3)).map((note, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: notes only grow at the end
              <div className="step-note" key={index}>
                <span className={`step-note-dot ${note.lead ? "badge-info" : "badge-muted"}`} />
                <strong className="small">{note.label}</strong>
                <Clamp text={note.text} />
              </div>
            ))}
          </section>
        ) : null}

        {!attempts.length && !notes.length ? (
          <p className="muted">Nothing has happened on this step yet.</p>
        ) : null}

        <div className="row spread small step-details-foot">
          <span className="muted">Click outside or press Esc to close</span>
          {step.outcome ? (
            <button type="button" className="link small" onClick={() => setRaw(!raw)}>
              {raw ? "Hide raw text" : "Raw text"}
            </button>
          ) : null}
        </div>
        {raw ? <pre className="console">{step.outcome}</pre> : null}
      </div>
    </Modal>
  );
}
