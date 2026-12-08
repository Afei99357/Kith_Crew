import { formatHoldTime, type UsageWait } from "@kith/contracts";

/** The waiting box's heading: who waits, on which login; "Still used up" after a bounced Resume. */
export function usageWaitTitle(waits: UsageWait[]): string {
  if (waits.some((wait) => wait.checkedAt)) return "Still used up";
  const providers = [...new Set(waits.map((wait) => wait.provider))].join(" and ");
  const steps = waits.filter((wait) => wait.who === "worker" && wait.stepNumber !== null);
  const leadWaits = waits.some((wait) => wait.who === "lead");
  const who = !leadWaits && steps.length === 1 ? `Step ${steps[0]!.stepNumber} waiting` : "Waiting";
  if (!leadWaits && steps.length === 1 && waits.length === 1 && steps[0]!.tried)
    return `${who} · no other worker can start`;
  return `${who} · ${providers} login used up`;
}

/** What one waiting part is, in plain words. */
export function usageWaitLine(wait: UsageWait): string {
  const login = `"${wait.login}"`;
  if (wait.who === "lead")
    return `The lead (${wait.agent}) can't run: your ${wait.provider} login ${login} reached its usage limit.`;
  const step =
    wait.stepNumber !== null
      ? `Step ${wait.stepNumber}${wait.stepTitle ? ` · "${wait.stepTitle}"` : ""}`
      : "A step";
  return `${step} is waiting: its worker (${wait.agent}) can't run because login ${login} reached its usage limit. Changes it already made are kept.`;
}

/** The agents Kith tried before the step had to wait, or null when it did not look. */
export function usageWaitTried(wait: UsageWait): string | null {
  if (!wait.tried?.length) return null;
  return `Tried: ${wait.tried.map(({ agent, why }) => `${agent} (${why})`).join(" · ")}.`;
}

/** When it can go on, and what happened on the last Resume now. */
export function usageWaitStatus(wait: UsageWait, now: Date = new Date()): string {
  const reset = wait.until
    ? `It resets at ${formatHoldTime(wait.until, now)}.`
    : `${wait.provider} didn't say when it resets.`;
  const checked = wait.checkedAt
    ? `Checked at ${formatHoldTime(wait.checkedAt, now)}: ${wait.provider} says the login is still at its limit. `
    : "";
  const rest = wait.who === "worker" ? " Other steps keep running." : "";
  return `${checked}${reset}${rest}`;
}

/** The hint beside Resume now. */
export function usageWaitHint(wait: UsageWait, now: Date = new Date()): string {
  return wait.until
    ? `Use this if your ${wait.provider} quota is back before ${formatHoldTime(wait.until, now)}.`
    : `Use this when your ${wait.provider} quota is back. You can also pause or cancel.`;
}

/** Chat's note on a message the lead has not read because its login is used up. */
export function usageWaitNote(waits: UsageWait[]): string | null {
  const lead = waits.find((wait) => wait.who === "lead");
  return lead ? `⏳ Not read yet · waiting for the ${lead.provider} login` : null;
}
