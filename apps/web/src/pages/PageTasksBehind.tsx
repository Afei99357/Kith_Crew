import { useEffect, useState } from "react";
import { api, errorMessage, type PageTaskBehind } from "../api.js";

/**
 * One strip per running task that started from an older version of the page: what changed, and
 * the two choices. Nothing reaches the task unless the user sends it.
 */
export function TasksBehindStrip({
  tasks,
  newest,
  sent,
  busy,
  error,
  send,
  leave,
  openTask,
}: {
  tasks: PageTaskBehind[];
  newest: number;
  /** Tasks the changes were sent to (task id → the version they now use). */
  sent: Record<string, number>;
  /** The task a request is running for. */
  busy: string | null;
  error: string | null;
  send(task: PageTaskBehind): void;
  leave(task: PageTaskBehind): void;
  openTask(taskId: string): void;
}) {
  if (tasks.length === 0) return null;
  return (
    <div className="page-tasks-behind">
      {tasks.map((task) =>
        sent[task.taskId] !== undefined ? (
          <div key={task.taskId} className="page-task-behind">
            <span>Sent to {task.title}</span>
            <button type="button" className="link" onClick={() => openTask(task.taskId)}>
              Open task ↗
            </button>
          </div>
        ) : (
          <div key={task.taskId} className="page-task-behind">
            <div>
              <b>
                A running task uses v{task.version}: {task.title}
              </b>
              <div className="muted">
                v{task.version} → v{newest} · changed: {task.changedSections.join(", ")}
              </div>
              {task.waitingFor === "approval" ? (
                <div className="muted small">
                  Approve or change the plan first; then send the changes.
                </div>
              ) : null}
            </div>
            <div className="row">
              <button
                type="button"
                className="primary"
                disabled={busy === task.taskId || task.waitingFor !== null}
                onClick={() => send(task)}
              >
                Send the changes to the task
              </button>
              <button type="button" disabled={busy === task.taskId} onClick={() => leave(task)}>
                Leave the task as it is
              </button>
            </div>
          </div>
        ),
      )}
      {error ? <div className="page-error-notice">{error}</div> : null}
    </div>
  );
}

/** Reads the tasks that are behind the page's newest version, and sends or leaves them. */
export function TasksBehind({
  pageId,
  newest,
  openTask,
}: {
  pageId: string;
  newest: number;
  openTask(taskId: string): void;
}) {
  const [tasks, setTasks] = useState<PageTaskBehind[]>([]);
  const [sent, setSent] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when the page or its newest version changes
  useEffect(() => {
    let current = true;
    setSent({});
    setError(null);
    api.pageTasksBehind(pageId).then(
      (result) => current && setTasks(result.tasksBehind),
      () => current && setTasks([]),
    );
    return () => {
      current = false;
    };
  }, [pageId, newest]);
  // While a task's plan waits for approval, look again now and then: Send turns on once it is
  // approved.
  const waiting = tasks.some((task) => task.waitingFor !== null);
  useEffect(() => {
    if (!waiting) return;
    let current = true;
    const timer = setInterval(() => {
      api.pageTasksBehind(pageId).then(
        (result) =>
          current &&
          setTasks((before) => {
            // A task the changes were just sent to is no longer behind: keep its "Sent" note.
            const listed = new Set(result.tasksBehind.map((task) => task.taskId));
            const kept = before.filter((task) => sent[task.taskId] && !listed.has(task.taskId));
            return [...result.tasksBehind, ...kept];
          }),
        () => {},
      );
    }, 10_000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [pageId, waiting, sent]);
  const act = async (task: PageTaskBehind, run: () => Promise<unknown>, done: () => void) => {
    setBusy(task.taskId);
    setError(null);
    try {
      await run();
      done();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };
  return (
    <TasksBehindStrip
      tasks={tasks}
      newest={newest}
      sent={sent}
      busy={busy}
      error={error}
      openTask={openTask}
      send={(task) =>
        act(
          task,
          () => api.sendPageChangesToTask(pageId, task.taskId, newest),
          () => setSent((current) => ({ ...current, [task.taskId]: newest })),
        )
      }
      leave={(task) =>
        act(
          task,
          () => api.leavePageTask(pageId, task.taskId, newest),
          () => setTasks((current) => current.filter((row) => row.taskId !== task.taskId)),
        )
      }
    />
  );
}
