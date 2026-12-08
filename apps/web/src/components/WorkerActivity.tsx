import { useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { thinkingText } from "../readable.js";
import { ErrorText, Modal } from "../ui.js";
import { actionDetail, actionLabel, workerActions } from "../workerActions.js";
import { InstructionText } from "./InstructionText.js";

/** A worker attempt's message and events, read again every second while it runs. */
export function useWorkerActivity(taskId: string, attemptId: string | null, live: boolean) {
  const [activity, setActivity] = useState<Awaited<ReturnType<typeof api.workerActivity>>>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!attemptId) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const next = await api.workerActivity(taskId, attemptId!);
        if (!closed) {
          setActivity(next);
          setError("");
        }
      } catch (caught) {
        if (!closed) setError(errorMessage(caught));
      } finally {
        if (live && !closed) timer = setTimeout(load, 1000);
      }
    }
    void load();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [taskId, attemptId, live]);
  return { activity, error };
}

export function WorkerActivity({
  taskId,
  attemptId,
  live,
  onClose,
}: {
  taskId: string;
  attemptId: string;
  live: boolean;
  onClose: () => void;
}) {
  const { activity, error } = useWorkerActivity(taskId, attemptId, live);
  const message = activity?.message;
  const actions = activity ? workerActions(activity.events, attemptId) : [];
  return (
    <Modal title="Worker activity" wide dismissible onClose={onClose}>
      <div className="stack worker-activity-content">
        {message?.agentName ? <p className="muted small">{message.agentName}</p> : null}
        {error ? <ErrorText error={error} /> : null}
        {!activity && !error ? <p role="status">Loading activity…</p> : null}
        {actions.length ? (
          <ol className="chat-activity-list small">
            {actions.map((action) => (
              <li key={action.id}>
                <details>
                  <summary>
                    {actionLabel(action)} {actionDetail(action)}
                    {action.status === "running" && live ? " · running" : ""}
                    {action.status === "failed" ? " · failed" : ""}
                  </summary>
                  {action.target ? <code>{action.target}</code> : null}
                  {action.output ? <pre className="console compact">{action.output}</pre> : null}
                </details>
              </li>
            ))}
          </ol>
        ) : null}
        {message?.reasoning ? (
          <details className="chat-thinking">
            <summary>Thinking</summary>
            <pre className="chat-thinking-text">{thinkingText(message.reasoning)}</pre>
          </details>
        ) : null}
        {message?.text ? (
          <div className="chat-text">
            <InstructionText text={message.text} />
          </div>
        ) : null}
        {activity && !message?.text && !message?.reasoning && actions.length === 0 ? (
          <p className="muted small">
            {live ? "Waiting for activity…" : "No activity was recorded."}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
