import type { HelperQuestion } from "@kith/contracts";
import { useEffect, useState } from "react";
import { api } from "../api.js";
import { actionDetail, toolName, type WorkerAction } from "../workerActions.js";
import { type HelperGroup, HelperWatch, helperActivity, runtimeLabel } from "./HelperList.js";

const doing: Record<WorkerAction["kind"], string> = {
  run: "Running:",
  edit: "Editing",
  read: "Reading",
  search: "Searching files:",
  web: "Searching the web:",
  fetch: "Fetching",
  list: "Listing",
  other: "Using",
  error: "Error:",
};

/** "▸ Reading texttools/cli.py" from a helper's latest tool call (as Watch reads them). */
export function actionLine(action: WorkerAction): string {
  const detail = actionDetail(action);
  if (action.kind === "other" && action.tool)
    return `▸ ${toolName(action.tool)}${detail ? `: ${detail}` : ""}`;
  return `▸ ${doing[action.kind]}${detail ? ` ${detail}` : ""}`;
}

function shortModel(model: string | null): string {
  if (!model) return "";
  return ` ${model.split("/").pop()}`;
}

function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export const unfinished = (question: HelperQuestion) =>
  question.status === "waiting" || question.status === "running";

/** One helper's line in the block: who runs it and how it stands. */
export function helperLine(
  question: HelperQuestion,
  now: number,
): { title: string; status: string | null; answer: boolean } {
  const head = `Helper ${question.number} · ${runtimeLabel(question.selection.runtime)}${shortModel(question.selection.model)}`;
  if (question.status === "running") {
    const since = question.startedAt ? Date.parse(question.startedAt) : now;
    return { title: `${head} · ${elapsed(now - since)}`, status: null, answer: false };
  }
  if (question.status === "waiting")
    return {
      title: head,
      status: `Waiting${question.waitingReason ? `: ${question.waitingReason}` : " to start"}`,
      answer: false,
    };
  if (question.status === "failed")
    return {
      title: head,
      status: `Failed: ${question.answer?.answer ?? "no answer"}`,
      answer: false,
    };
  const confidence = question.answer ? ` (${question.answer.confidence} confidence)` : "";
  return {
    title: head,
    status:
      question.status === "answered" ? `✓ Answered${confidence}` : `Partly answered${confidence}`,
    answer: true,
  };
}

/** The block's first line: who it waits for, or what came back. */
export function blockSummary(questions: HelperQuestion[]): string {
  const open = questions.filter(unfinished).length;
  if (open) return `⏳ Waiting for ${open} ${open === 1 ? "helper" : "helpers"}`;
  const answered = questions.filter((question) => question.status !== "failed").length;
  const failed = questions.length - answered;
  const parts = [];
  if (answered) parts.push(`${answered} ${answered === 1 ? "helper" : "helpers"} answered`);
  if (failed) parts.push(`${failed} failed`);
  return parts.join(", ");
}

/** Latest action of each running helper, refreshed every few seconds while any runs. */
function useLatestActions(taskId: string, running: HelperQuestion[]): Map<string, string> {
  const [latest, setLatest] = useState<Map<string, string>>(new Map());
  const ids = running.map((question) => question.id).join(",");
  useEffect(() => {
    if (!ids) return;
    let active = true;
    const load = () =>
      Promise.all(
        ids.split(",").map((id) =>
          api
            .helperEvents(taskId, id)
            .then((events) => {
              const actions = helperActivity(events).filter((item) => item.kind === "action");
              const last = actions.at(-1);
              return [id, last?.kind === "action" ? actionLine(last.action) : ""] as const;
            })
            .catch(() => [id, ""] as const),
        ),
      ).then((entries) => active && setLatest(new Map(entries.filter(([, line]) => line))));
    void load();
    const timer = window.setInterval(load, 4000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [taskId, ids]);
  return latest;
}

/**
 * Chat's live view of one group of helper questions: replaces the asker's polling while it
 * waits, then stays as a one-line summary.
 */
export function HelperWaitBlock({
  group,
  taskId,
  onOpenHelpers,
  now = Date.now(),
  latest: given,
}: {
  group: HelperGroup;
  taskId: string;
  onOpenHelpers: () => void;
  now?: number;
  /** Latest action per question id; fetched live when omitted. */
  latest?: Map<string, string>;
}) {
  const [watching, setWatching] = useState<HelperQuestion | null>(null);
  const running = group.questions.filter((question) => question.status === "running");
  const fetched = useLatestActions(given ? "" : taskId, given ? [] : running);
  const latest = given ?? fetched;
  const [, tick] = useState(0);
  const waiting = group.questions.some(unfinished);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => tick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [waiting]);
  return (
    <div className={`chat-event helper-wait small${waiting ? " helper-wait-live" : ""}`}>
      <div className="row spread wrap">
        <span>
          <strong>{blockSummary(group.questions)}</strong>
          <span className="muted"> · asked by {group.who.toLowerCase()}</span>
        </span>
        <button
          type="button"
          className="link small"
          aria-controls="helpers"
          onClick={onOpenHelpers}
        >
          {waiting ? "Watch all ›" : "Answers ›"}
        </button>
      </div>
      {waiting ? (
        <ul className="helper-wait-lines">
          {group.questions.map((question) => {
            const line = helperLine(question, now);
            const action = question.status === "running" ? latest.get(question.id) : undefined;
            return (
              <li key={question.id}>
                <button type="button" className="link small" onClick={() => setWatching(question)}>
                  {line.title}
                </button>
                {line.status ? <span className="muted"> · {line.status}</span> : null}
                {line.answer ? (
                  <>
                    {" · "}
                    <button
                      type="button"
                      className="link small"
                      aria-controls="helpers"
                      onClick={onOpenHelpers}
                    >
                      Answer ›
                    </button>
                  </>
                ) : null}
                {action ? <div className="muted helper-wait-action">{action}</div> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {watching ? (
        <HelperWatch taskId={taskId} question={watching} onClose={() => setWatching(null)} />
      ) : null}
    </div>
  );
}
