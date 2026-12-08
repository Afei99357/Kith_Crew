import {
  type EventEnvelope,
  type HelperQuestion,
  helperAskerText,
  RUNTIME_PROVIDERS,
} from "@kith/contracts";
import { useEffect, useRef, useState } from "react";
import { api, type LeadContext } from "../api.js";
import { useLoadNearEnd } from "../nearEnd.js";
import { duration } from "../readable.js";
import { Modal } from "../ui.js";
import { actionDetail, actionLabel, helperActivity, type WorkerAction } from "../workerActions.js";
import { InstructionText } from "./InstructionText.js";

export { type HelperActivity, helperActivity } from "../workerActions.js";

export function runtimeLabel(runtime: string): string {
  return RUNTIME_PROVIDERS.find((entry) => entry.id === runtime)?.label ?? runtime;
}

function agentLabel(question: HelperQuestion): string {
  const name = runtimeLabel(question.selection.runtime);
  return question.selection.model ? `${name} · ${question.selection.model}` : name;
}

function stepNumbers(lead: LeadContext, ids: string[]): number[] {
  const plan = lead.workflow?.plan ?? [];
  return ids
    .map((id) => plan.findIndex((step) => step.id === id) + 1)
    .filter((number) => number > 0);
}

/** "Asked by lead (planning)" / "Asked by lead (step N)" / "Asked by step N (Provider worker)". */
export function askedByLabel(lead: LeadContext, question: HelperQuestion): string {
  const asker = question.askedBy;
  const runtime =
    asker.role === "worker"
      ? lead.assignments.find((entry) => entry.input.id === asker.workerId)?.selection?.runtime
      : undefined;
  return `Asked by ${helperAskerText(
    asker,
    (id) => stepNumbers(lead, [id])[0],
    runtime ? runtimeLabel(runtime) : undefined,
  )}`;
}

export const HELPER_STATUS: Record<HelperQuestion["status"], { label: string; tone: string }> = {
  waiting: { label: "Waiting", tone: "badge-muted" },
  running: { label: "Running", tone: "badge-info" },
  answered: { label: "Answered", tone: "badge-ok" },
  partial: { label: "Partly answered", tone: "badge-warn" },
  failed: { label: "Failed", tone: "badge-danger" },
};

function statusLabel(question: HelperQuestion): string {
  if (question.status === "waiting" && question.waitingReason)
    return `Waiting: ${question.waitingReason}`;
  return HELPER_STATUS[question.status].label;
}

/** A source as a person would name it: the site for a link, the text otherwise. */
function sourceLabel(source: string): string {
  try {
    return new URL(source).hostname;
  } catch {
    return source;
  }
}

export function hasAnswer(question: HelperQuestion): boolean {
  return question.answer !== null && question.status !== "failed";
}

/** The facts under an answer: confidence, sources, time taken, and which step used it. */
export function answerFacts(lead: LeadContext, question: HelperQuestion): string {
  const answer = question.answer;
  if (!answer) return "";
  const parts = [`Confidence: ${answer.confidence}`];
  if (answer.sources.length)
    parts.push(`Sources: ${[...new Set(answer.sources.map(sourceLabel))].join(", ")}`);
  if (question.startedAt && question.endedAt) {
    const ms = Date.parse(question.endedAt) - Date.parse(question.startedAt);
    if (Number.isFinite(ms)) parts.push(`Took ${duration(ms)}`);
  }
  const used = stepNumbers(lead, question.usedInStepIds);
  if (used.length)
    parts.push(
      `Used by the ${question.askedBy.role === "lead" ? "lead" : "worker"} in step ${used.join(", ")}`,
    );
  return parts.join(" · ");
}

/** Questions asked together: one lead turn, or one worker. */
export interface HelperGroup {
  key: string;
  at: string;
  asker: "lead" | "worker";
  /** "Lead (planning)", "Lead (step N)", "Lead" or "Step N's worker". */
  who: string;
  more: boolean;
  questions: HelperQuestion[];
}

export function helperGroups(
  helper: HelperQuestion[],
  numberOf: (stepId: string) => number | undefined = () => undefined,
): HelperGroup[] {
  const groups = new Map<string, HelperGroup>();
  for (const question of helper) {
    const asker = question.askedBy;
    const key =
      asker.role === "lead" ? `lead:${question.askedInDecisionRound}` : `worker:${asker.workerId}`;
    let group = groups.get(key);
    if (!group) {
      const step = asker.role === "worker" ? numberOf(asker.stepIds[0] ?? "") : undefined;
      group = {
        key,
        at: question.askedAt,
        asker: asker.role,
        who:
          asker.role === "lead"
            ? `Lead${helperAskerText(asker, numberOf).slice("lead".length)}`
            : step
              ? `Step ${step}'s worker`
              : "A worker",
        more: false,
        questions: [],
      };
      groups.set(key, group);
    }
    group.questions.push(question);
    if (Date.parse(question.askedAt) < Date.parse(group.at)) group.at = question.askedAt;
  }
  const sorted = [...groups.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let leadSeen = false;
  for (const group of sorted)
    if (group.asker === "lead") {
      group.more = leadSeen;
      leadSeen = true;
    }
  return sorted;
}

export function helperCount(count: number, more = false): string {
  return `${count}${more ? " more" : ""} helper ${count === 1 ? "question" : "questions"}`;
}

/** "Lead asked 2 helper questions → OpenCode, Claude Code". */
export function groupTitle(group: HelperGroup): string {
  const agents = [
    ...new Set(group.questions.map((question) => runtimeLabel(question.selection.runtime))),
  ];
  return `${group.who} asked ${helperCount(group.questions.length, group.more)} → ${agents.join(", ")}`;
}

/** Chat's one line per group of questions; the detail lives in the Helpers section. */
export function helperChatNotes(
  helper: HelperQuestion[],
): Array<{ key: string; at: string; text: string }> {
  return helperGroups(helper).map((group) => ({
    key: `helper:${group.key}`,
    at: group.at,
    text: `${group.who} asked ${helperCount(group.questions.length, group.more)}`,
  }));
}

export function HelperChatNote({ note, onOpen }: { note: { text: string }; onOpen: () => void }) {
  return (
    <div className="chat-event helper-note small">
      <button type="button" className="link small" aria-controls="helpers" onClick={onOpen}>
        {`${note.text} — see Helpers`}
      </button>
    </div>
  );
}

/** "Ran: pytest -q · failed", full command on hover. */
export function ActionLine({ action }: { action: WorkerAction }) {
  const detail = actionDetail(action);
  return (
    <li className={`worker-action worker-action-${action.status}`}>
      <span className="worker-action-line" title={action.target ?? undefined}>
        <span className="muted">
          {actionLabel(action)}
          {detail ? ":" : ""}
        </span>{" "}
        {detail ? <code>{detail}</code> : null}
        {action.status === "running" ? <span className="muted small"> · running…</span> : null}
        {action.status === "failed" ? (
          <span className="warn-text small">
            {" "}
            · failed{action.exitCode !== null ? ` (exit ${action.exitCode})` : ""}
          </span>
        ) : null}
      </span>
    </li>
  );
}

/** What the agent said between actions: one short quoted line, the rest on expand. */
function SaidLine({ text }: { text: string }) {
  const first = text.split("\n").find((line) => line.trim()) ?? text;
  const short = first.length > 160 ? `${first.slice(0, 159)}…` : first;
  if (short === text)
    return (
      <li className="worker-action helper-said">
        <span className="muted">Said</span> “{text}”
      </li>
    );
  return (
    <li className="worker-action helper-said">
      <details>
        <summary>
          <span className="muted">Said</span> “{short}”
        </summary>
        <p className="small" style={{ whiteSpace: "pre-wrap" }}>
          {text}
        </p>
      </details>
    </li>
  );
}

/** Live output of one helper agent, refreshed while it runs. */
export function HelperWatch({
  taskId,
  question,
  onClose,
}: {
  taskId: string;
  question: HelperQuestion;
  onClose: () => void;
}) {
  const [events, setEvents] = useState<EventEnvelope[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = question.status === "running";
  useEffect(() => {
    let active = true;
    const load = () =>
      api
        .helperEvents(taskId, question.id)
        .then((list) => active && setEvents(list))
        .catch((caught) => active && setError(String(caught)));
    void load();
    const timer = live ? window.setInterval(load, 3000) : undefined;
    return () => {
      active = false;
      if (timer) window.clearInterval(timer);
    };
  }, [taskId, question.id, live]);
  const activity = events ? helperActivity(events) : [];
  return (
    <Modal title={`Helper ${question.number}`} onClose={onClose} wide dismissible>
      <p className="helper-question-text">{question.question}</p>
      <p className="muted small">
        {agentLabel(question)} · {statusLabel(question)}
      </p>
      {error ? <p className="warn-text small">{error}</p> : null}
      {events === null ? (
        <p className="muted small">Loading…</p>
      ) : activity.length ? (
        <ul className="worker-actions">
          {activity.map((item) =>
            item.kind === "message" ? (
              <SaidLine key={item.id} text={item.text} />
            ) : item.kind === "thinking" ? (
              <li key={item.id} className="worker-action muted small">
                Thinking…
              </li>
            ) : (
              <ActionLine key={item.id} action={item.action} />
            ),
          )}
        </ul>
      ) : (
        <p className="muted small">
          {live ? "The helper agent has not done anything yet." : "No recorded actions."}
        </p>
      )}
    </Modal>
  );
}

function HelperRow({
  lead,
  taskId,
  question,
  open,
  onToggle,
}: {
  lead: LeadContext;
  taskId: string;
  question: HelperQuestion;
  open: boolean;
  onToggle: () => void;
}) {
  const [watching, setWatching] = useState(false);
  const status = HELPER_STATUS[question.status];
  return (
    <div className={`helper-row helper-${question.status}`}>
      <span className="helper-mark" aria-hidden="true">
        ?
      </span>
      <span className="helper-main">
        <strong className="helper-question-text">{question.question}</strong>
        <span className="muted small helper-asker">{askedByLabel(lead, question)}</span>
      </span>
      <span className="muted small helper-agent">{agentLabel(question)}</span>
      <span className={`badge ${status.tone} helper-badge`}>{statusLabel(question)}</span>
      {question.status === "running" ? (
        <button type="button" className="link small" onClick={() => setWatching(true)}>
          Watch ›
        </button>
      ) : question.answer ? (
        <button type="button" className="link small" onClick={onToggle}>
          {open ? "Hide answer ▴" : "Answer ›"}
        </button>
      ) : (
        <span />
      )}
      {open && question.answer ? (
        <div className="helper-answer">
          <div className="helper-answer-text">
            <InstructionText text={question.answer.answer} />
          </div>
          <p className="muted small">{answerFacts(lead, question)}</p>
        </div>
      ) : null}
      {watching ? (
        <HelperWatch taskId={taskId} question={question} onClose={() => setWatching(false)} />
      ) : null}
    </div>
  );
}

/** The task's helper questions, below Steps. */
export function HelperList({
  lead,
  taskId,
  initiallyOpen = false,
}: {
  lead: LeadContext;
  taskId: string;
  /** Start with every answer shown. */
  initiallyOpen?: boolean;
}) {
  const helper = lead.helpers ?? [];
  const [open, setOpen] = useState<Set<string>>(() =>
    initiallyOpen ? new Set(helper.map((question) => question.id)) : new Set(),
  );
  const answered = helper.filter((question) => question.answer);
  // Read in pages: answers that arrive with an older page open too while every answer is shown.
  const shownBefore = useRef<string[]>([]);
  useEffect(() => {
    const before = shownBefore.current;
    shownBefore.current = answered.map((question) => question.id);
    if (!before.length || !before.every((id) => open.has(id))) return;
    const added = answered.filter((question) => !before.includes(question.id));
    if (added.length) setOpen(new Set([...open, ...added.map((question) => question.id)]));
  });
  const rows = useLoadNearEnd<HTMLDivElement>(lead.loadOlder?.helpers, "start", helper.length);
  const totals = lead.totals;
  if (!(totals?.helpers ?? helper.length)) return null;
  const count = (status: HelperQuestion["status"]) =>
    totals?.helperStatus[status] ?? helper.filter((question) => question.status === status).length;
  const counts = [
    count("running") ? `${count("running")} running` : null,
    count("waiting") ? `${count("waiting")} waiting` : null,
    count("answered") + count("partial")
      ? `${count("answered") + count("partial")} answered`
      : null,
    count("failed") ? `${count("failed")} failed` : null,
  ].filter(Boolean);
  const allOpen = answered.length > 0 && answered.every((question) => open.has(question.id));
  return (
    <section className="plan-card helper-list" id="helpers">
      <div className="row spread wrap">
        <span>
          <span className="plan-label">Helpers</span>
          <span className="muted small"> · {counts.join(" · ")}</span>
          {lead.run.policy.permissionLevel === "full" ? (
            <span className="muted small"> · read-only by its tools</span>
          ) : null}
        </span>
        {(totals?.helperAnswered ?? answered.length) ? (
          <button
            type="button"
            className="link small"
            onClick={() =>
              setOpen(allOpen ? new Set() : new Set(answered.map((question) => question.id)))
            }
          >
            {allOpen ? "Hide answers" : "Show all answers"}
          </button>
        ) : null}
      </div>
      <div className="helper-rows" ref={rows}>
        {helper.map((question) => (
          <HelperRow
            key={question.id}
            lead={lead}
            taskId={taskId}
            question={question}
            open={open.has(question.id)}
            onToggle={() => {
              const next = new Set(open);
              if (next.has(question.id)) next.delete(question.id);
              else next.add(question.id);
              setOpen(next);
            }}
          />
        ))}
      </div>
    </section>
  );
}
