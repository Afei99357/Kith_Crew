import { useState } from "react";
import type { WorkerAction } from "../workerActions.js";
import { actionDetail, actionLabel } from "../workerActions.js";

const time = (value: string | null) =>
  value ? new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;

/** "41 s", "1m 12s". */
export function duration(from: string, to: string | null | undefined, now = Date.now()): string {
  const ms = Math.max(0, (to ? Date.parse(to) : now) - Date.parse(from));
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const TAIL_LINES = 15;

/** "running · 41 s", "failed · 1m 12s". */
export function actionResult(action: WorkerAction): string {
  return action.status === "running"
    ? `running · ${duration(action.at, null)}`
    : `${action.status === "failed" ? "failed" : "done"} · ${
        action.endedAt ? duration(action.at, action.endedAt) : time(action.at)
      }`;
}

/** The full command (with Copy), its exit code and its output's last lines (all on request). */
export function ActionBody({ action }: { action: WorkerAction }) {
  const [all, setAll] = useState(false);
  const lines = action.output?.trimEnd().split("\n") ?? [];
  const shown = all ? lines : lines.slice(-TAIL_LINES);
  return (
    <div className="step-action-body">
      {action.target ? (
        <div className="step-action-command">
          <pre className="console compact">{action.target}</pre>
          <button
            type="button"
            className="link small"
            onClick={() => void navigator.clipboard?.writeText(action.target ?? "")}
          >
            Copy
          </button>
        </div>
      ) : null}
      {action.exitCode !== null || lines.length ? (
        <div className="row wrap small muted">
          {action.exitCode !== null ? (
            <span className={action.exitCode ? "danger-text" : ""}>exit {action.exitCode}</span>
          ) : null}
          {lines.length > TAIL_LINES ? (
            <>
              <span>
                {all ? `all ${lines.length} lines` : `last ${TAIL_LINES} of ${lines.length} lines`}
              </span>
              <button type="button" className="link small" onClick={() => setAll(!all)}>
                {all ? "Show last lines" : "Show all output"}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {shown.length ? <pre className="console compact">{shown.join("\n")}</pre> : null}
    </div>
  );
}

/** One action: a line that opens to the full command, its result and its output. */
export function ActionRow({ action }: { action: WorkerAction }) {
  return (
    <details className="step-action">
      <summary>
        <span className="step-action-kind muted">{actionLabel(action)}</span>
        <code className="step-action-target">{actionDetail(action) ?? ""}</code>
        <span
          className={`step-action-result small ${action.status === "failed" ? "danger-text" : action.status === "ok" ? "ok-text" : "info-text"}`}
        >
          {actionResult(action)}
        </span>
      </summary>
      <ActionBody action={action} />
    </details>
  );
}
