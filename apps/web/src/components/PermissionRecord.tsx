import type { PermissionRecordEntry } from "@kith/contracts";
import { useEffect, useState } from "react";
import { api } from "../api.js";

const time = (iso: string) =>
  new Date(iso).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const TOPIC: Record<NonNullable<PermissionRecordEntry["topic"]>, string> = {
  command: "Command",
  internet: "Internet",
  site: "Site",
  folder: "Folder",
  file: "Secret file",
  other: "Request",
};

/** "deny", "allow" or "other": the answer's colour. */
const tone = (answer: string) =>
  /denied|deny/i.test(answer) ? "deny" : /allow|approved/i.test(answer) ? "allow" : "other";

/** What the user allowed or denied in this task, oldest first; hidden until something was asked. */
export function PermissionRecord({ taskId, refreshKey }: { taskId: string; refreshKey: unknown }) {
  const [entries, setEntries] = useState<PermissionRecordEntry[]>([]);
  const [open, setOpen] = useState<Set<number>>(new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetched whenever the task changes.
  useEffect(() => {
    let live = true;
    api
      .permissionRecord(taskId)
      .then((next) => {
        if (live) setEntries(next);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [taskId, refreshKey]);
  if (!entries.length) return null;
  const toggle = (index: number) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  return (
    <section className="plan-card permission-record" id="permissions-given">
      <span className="plan-label">Permissions given · {entries.length}</span>
      <ul className="permission-record-list">
        {entries.map((entry, index) => {
          const expanded = open.has(index);
          const subject = entry.subject ?? entry.what;
          return (
            <li key={`${entry.at}|${entry.what}|${entry.answer}`}>
              <button
                type="button"
                className={`permission-record-row${expanded ? " expanded" : ""}`}
                aria-expanded={expanded}
                title={expanded ? undefined : subject}
                onClick={() => toggle(index)}
              >
                <span className="muted small permission-record-time">{time(entry.at)}</span>
                <span className={`permission-record-answer ${tone(entry.answer)}`}>
                  {entry.answer}
                </span>
                <span className="muted small permission-record-topic">
                  {entry.topic ? TOPIC[entry.topic] : ""}
                  {entry.by === "remembered" ? " · reused" : ""}
                </span>
                <code className="permission-record-subject">{subject}</code>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
