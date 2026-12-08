/**
 * When a usage-limit hold ends, in plain words: "3:14 PM" when it is today,
 * "Nov 16, 3:14 PM" on another day. Shared by the server's waiting reason and the Settings screen.
 */
export function formatHoldTime(until: string, now: Date = new Date()): string {
  const date = new Date(until);
  if (Number.isNaN(date.getTime())) return until;
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return time;
  const day = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${day}, ${time}`;
}

/**
 * The short part of a waiting reason, for a badge or a "Waiting on" line: the text before the
 * first " — ", "; " or " (" that is not inside double quotes, so a login named "Codex (default)"
 * stays whole. Shared by the server's Right now and the web's badges.
 */
export function reasonHead(reason: string): string {
  let quoted = false;
  for (let i = 0; i < reason.length; i++) {
    if (reason[i] === '"') quoted = !quoted;
    else if (!quoted && [" — ", "; ", " ("].some((separator) => reason.startsWith(separator, i)))
      return reason.slice(0, i).trim();
  }
  return reason.trim();
}

/**
 * One part of a task (its lead, or one step's worker) that cannot run because its login reached
 * its usage limit. `checkedAt` is set when you clicked Resume now and the login was still used
 * up: the time the provider said so again.
 */
export type UsageWait = {
  who: "lead" | "worker";
  workerId: string | null;
  stepNumber: number | null;
  stepTitle: string | null;
  /** The agent as shown elsewhere, e.g. "Codex gpt-6-luna". */
  agent: string;
  accountKey: string;
  /** The provider, e.g. "Codex". */
  provider: string;
  /** The login's name in Settings, e.g. "Codex (default)". */
  login: string;
  until: string | null;
  checkedAt: string | null;
  alternatives?: Array<{
    agentId: string;
    label: string;
    available: boolean;
    until: string | null;
  }>;
  /** Set when no other worker could take the step: each agent Kith tried and why it could not. */
  tried?: Array<{ agent: string; why: string }>;
};
