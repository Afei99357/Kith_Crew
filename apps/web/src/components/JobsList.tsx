import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, errorMessage, type LeadContext, type TaskJob } from "../api.js";
import { terminalTail } from "../workerActions.js";

const minutes = (from: string, to?: string) => {
  const ms = (to ? Date.parse(to) : Date.now()) - Date.parse(from);
  const total = Math.max(0, Math.round(ms / 60_000));
  return total < 60 ? `${total} min` : `${Math.floor(total / 60)} h ${total % 60} min`;
};

function stateLabel(job: Omit<TaskJob, "output">): { text: string; tone: string } {
  if (job.state === "running") return { text: `Running · ${minutes(job.startedAt)}`, tone: "info" };
  if (job.state === "stopped") return { text: "Stopped", tone: "muted" };
  if (job.state === "lost") return { text: "Ended unexpectedly", tone: "danger" };
  return job.exitCode === 0
    ? { text: `Finished · ${minutes(job.startedAt, job.endedAt)}`, tone: "ok" }
    : { text: `Failed · exit ${job.exitCode ?? "?"}`, tone: "danger" };
}

/** Held in the page at once; a job can print for hours. Earlier lines load again on scroll-up. */
const KEEP_CHARS = 300_000;
const MOST_CHARS = 2_000_000;

/**
 * Add new output, dropping the oldest lines once the box holds too much: at KEEP_CHARS while
 * you follow the end, at MOST_CHARS at the latest (you may be reading further up).
 */
export function keepRecent(
  current: { text: string; start: number; end: number },
  part: { text: string; end: number },
  following: boolean,
) {
  let text = current.text + part.text;
  let start = current.start;
  if (text.length > (following ? KEEP_CHARS : MOST_CHARS)) {
    const from = text.indexOf("\n", text.length - KEEP_CHARS / 2) + 1;
    // The byte offset of what is kept: offsets in the log are bytes, not characters.
    start = part.end - new TextEncoder().encode(text.slice(from)).length;
    text = text.slice(from);
  }
  return { text, start, end: part.end };
}

/**
 * A job's whole log in the scrollable box: the end first, new lines while it runs (the box stays
 * at the bottom if you are there), and earlier lines loaded when you scroll to the top.
 */
function JobLog({
  taskId,
  job,
  onLastLine,
}: {
  taskId: string;
  job: Omit<TaskJob, "output">;
  /** The log's last line, for the folded row. */
  onLastLine?: (line: string) => void;
}) {
  const [log, setLog] = useState<{ text: string; start: number; end: number } | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const loadingEarlier = useRef(false);
  const atBottom = useRef(true);
  const keepFromBottom = useRef<number | null>(null);
  const running = job.state === "running";
  useEffect(() => {
    let live = true;
    let at: number | null = null;
    const follow = async () => {
      try {
        if (at === null) {
          const part = await api.jobLog(taskId, job.id);
          if (!live) return;
          at = part.end;
          setLog({ text: part.text, start: part.start, end: part.end });
          return;
        }
        const part = await api.jobLog(taskId, job.id, { after: at });
        if (!live || !part.text) return;
        at = part.end;
        setLog((current) => (current ? keepRecent(current, part, atBottom.current) : current));
      } catch {
        // The next poll tries again.
      }
    };
    void follow();
    const timer = running ? window.setInterval(() => void follow(), 3000) : undefined;
    // One more read when it ends, for its last lines.
    return () => {
      live = false;
      if (timer) window.clearInterval(timer);
    };
  }, [taskId, job.id, running]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reports when the log changes.
  useEffect(() => {
    if (log) onLastLine?.(terminalTail(log.text, 1));
  }, [log]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scrolls whenever the log changes.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    if (keepFromBottom.current !== null) {
      element.scrollTop = element.scrollHeight - keepFromBottom.current;
      keepFromBottom.current = null;
    } else if (atBottom.current) element.scrollTop = element.scrollHeight;
  }, [log]);
  const earlier = async () => {
    if (!log || log.start === 0 || loadingEarlier.current) return;
    loadingEarlier.current = true;
    try {
      const part = await api.jobLog(taskId, job.id, { before: log.start });
      const element = box.current;
      keepFromBottom.current = element ? element.scrollHeight - element.scrollTop : null;
      setLog((current) =>
        current ? { ...current, text: part.text + current.text, start: part.start } : current,
      );
    } finally {
      loadingEarlier.current = false;
    }
  };
  if (!log) return <span className="muted small">Loading output…</span>;
  if (!log.text.trim()) return <span className="muted small">No output yet.</span>;
  return (
    <pre
      ref={box}
      className="worker-live-output job-row-output"
      onScroll={(event) => {
        const element = event.currentTarget;
        atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
        if (element.scrollTop < 40) void earlier();
      }}
    >
      {log.start > 0 ? "… scroll up for earlier output\n" : ""}
      {terminalTail(log.text, Number.POSITIVE_INFINITY)}
    </pre>
  );
}

/** One job: name, step, state, its full log and Stop. The same in the Jobs list and in Chat. */
export function JobRow({
  taskId,
  job,
  step,
  busy,
  onStop,
  paused = false,
}: {
  taskId: string;
  job: Omit<TaskJob, "output">;
  step: number | null;
  busy: boolean;
  onStop: () => void;
  /** The task is paused: nothing wakes its agents until you resume it. */
  paused?: boolean;
}) {
  const label = stateLabel(job);
  // Open while it runs, folded once it ended (like a worker's activity). The row keeps its own
  // state, so it stays as you leave it while the page updates around it.
  const [open, setOpen] = useState(job.state === "running");
  const [lastLine, setLastLine] = useState("");
  return (
    <details
      id={`job-${job.id}`}
      className="worker-sec job-row"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="row wrap job-row-head">
          <strong>{job.name}</strong>
          <span className="muted small">
            {step ? `Step ${step}` : "Step"} · {job.id}
          </span>
          <span className={`badge badge-${label.tone}`}>{label.text}</span>
          {lastLine ? <code className="muted small job-row-last">{lastLine}</code> : null}
        </span>
        {/* Says the row opens, and what you'll see. */}
        <button
          type="button"
          className="ghost small job-row-toggle"
          aria-expanded={open}
          onClick={(event) => {
            event.preventDefault();
            setOpen(!open);
          }}
        >
          {open ? "Hide log ▴" : "Show log ▾"}
        </button>
        {job.state === "running" ? (
          <button
            type="button"
            className="danger ghost small"
            disabled={busy}
            onClick={(event) => {
              // Stopping doesn't fold or unfold the row.
              event.preventDefault();
              onStop();
            }}
          >
            Stop
          </button>
        ) : null}
      </summary>
      <code className="job-row-command" title={job.command}>
        {job.command}
      </code>
      <JobLog taskId={taskId} job={job} onLastLine={setLastLine} />
      {job.state === "running" ? (
        <p className="muted small job-row-note">
          {paused
            ? "Runs on its own. The task is paused: resume it to use the result."
            : `Runs on its own; Kith wakes ${job.workerId.startsWith("lead-step:") ? "the lead" : "its worker"} with its result when it ends.`}
        </p>
      ) : null}
    </details>
  );
}

/**
 * Long jobs workers started through Kith: what runs, for which step, its live output, and Stop.
 * Polled while any job runs; hidden until a job exists.
 */
export function JobsList({ lead }: { lead: LeadContext }) {
  const taskId = lead.run.taskId;
  const [jobs, setJobs] = useState<TaskJob[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = jobs.some((job) => job.state === "running");
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetched when the task changes.
  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .jobs(taskId)
        .then((next) => {
          if (live) setJobs(next);
        })
        .catch(() => undefined);
    void load();
    const timer = running ? window.setInterval(load, 3000) : undefined;
    return () => {
      live = false;
      if (timer) window.clearInterval(timer);
    };
  }, [taskId, lead, running]);
  if (!jobs.length) return null;
  const stepNumber = (stepId: string | null) => {
    const index = lead.workflow?.plan.findIndex((step) => step.id === stepId) ?? -1;
    return index < 0 ? null : index + 1;
  };
  const stop = async (job: TaskJob) => {
    setBusy(job.id);
    setError(null);
    try {
      await api.stopJob(taskId, job.id);
      setJobs(await api.jobs(taskId));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="plan-card jobs-list" id="jobs">
      <span className="plan-label">Jobs · {jobs.length}</span>
      {error ? <p className="error-text small">{error}</p> : null}
      {jobs.map((job) => {
        return (
          <JobRow
            key={job.id}
            taskId={taskId}
            job={job}
            step={stepNumber(job.stepId)}
            busy={busy === job.id}
            onStop={() => void stop(job)}
            paused={lead.run.phase === "paused"}
          />
        );
      })}
    </section>
  );
}
