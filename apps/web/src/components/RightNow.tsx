import type { RightNow as RightNowData } from "@kith/contracts";
import { useEffect, useState } from "react";
import { duration } from "../readable.js";
import { liveRightNow } from "../taskPage.js";

/**
 * Milliseconds since `value` arrived, ticking each second while `ticking`: Right now's clocks
 * and silence warnings move without another read of the task.
 */
function useElapsed(value: unknown, ticking: boolean): number {
  const [since, setSince] = useState(() => ({ value, at: Date.now() }));
  const [now, setNow] = useState(() => Date.now());
  if (since.value !== value) setSince({ value, at: Date.now() });
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return since.value === value ? Math.max(0, now - since.at) : 0;
}

function Silence({ ms }: { ms?: number }) {
  return ms ? (
    <span className="warn-text"> · No reply from the agent for {duration(ms)}</span>
  ) : null;
}

/** What the task is doing this moment; shown only while the task is active. */
export function RightNow({ rightNow: read }: { rightNow: RightNowData | null | undefined }) {
  const elapsed = useElapsed(read, Boolean(read?.active.length));
  if (!read) return null;
  const rightNow = liveRightNow(read, elapsed);
  const lead = rightNow.lead;
  const items = rightNow.active.filter(({ kind }) => kind !== "lead" || !lead);
  const leadSilence = rightNow.active.find(({ kind }) => kind === "lead")?.silentMs;
  const labels = {
    free: "free",
    reading: "reading your message",
    deciding: "deciding what to do next",
    working_step: `working on step ${lead?.step ?? "?"} (reads new messages when it ends)`,
    waiting_job: `waiting for its job${lead?.job ? ` "${lead.job}"` : ""} on step ${lead?.step ?? "?"}`,
  };
  return (
    <section className="plan-card right-now" aria-label="Right now">
      <div className="right-now-main">
        <span className="plan-label right-now-label">
          <span className="right-now-dot" /> Right now
        </span>
        <p className="right-now-sentence">{rightNow.sentence}</p>
        {lead || items.length ? (
          <ul className="right-now-active">
            {lead ? (
              <li className={lead.state === "reading" ? "chat-status-reading" : undefined}>
                <strong>Lead</strong> — {labels[lead.state]}
                {lead.who ? ` · ${lead.who}` : ""}
                <Silence ms={leadSilence} />
              </li>
            ) : null}
            {items.map((entry) => (
              <li key={`${entry.kind}:${entry.label}`}>
                {entry.label} — {entry.who}, {duration(entry.sinceMs)}
                <Silence ms={entry.silentMs} />
              </li>
            ))}
          </ul>
        ) : null}
        {rightNow.waitingMessages > 0 ? (
          <span className="right-now-badge">
            ✉ {rightNow.waitingMessages} more message{rightNow.waitingMessages === 1 ? "" : "s"}{" "}
            waiting for the lead
          </span>
        ) : null}
      </div>
      {rightNow.limits.length ? (
        <dl className="right-now-limits">
          {rightNow.limits.map((limit) => (
            <div key={limit.label} className={limit.full ? "right-now-full" : undefined}>
              <dt>{limit.label}</dt>
              <dd>{limit.value}</dd>
            </div>
          ))}
          {rightNow.waitingOn ? (
            <div className="right-now-full">
              <dt>Waiting on</dt>
              <dd>{rightNow.waitingOn}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </section>
  );
}
