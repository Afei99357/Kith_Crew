/**
 * Pure rules for whether a new agent session may start.
 * Holds no state and reads nothing from the database or coordinator.
 */

/**
 * The one key for a provider login: "runtime:profileId", or "runtime:default" only when the runtime
 * has no profile at all. Selections arrive with their profile resolved, so one login has one key.
 * Every session count, login cap and usage hold uses it.
 */
export function accountKeyOf(selection: { runtime: string; profileId?: string | null }): string {
  return `${selection.runtime}:${selection.profileId ?? "default"}`;
}

/** A lead or worker session ("agent"), or a read-only helper session ("helper"). */
export type SessionKind = "agent" | "helper" | "lead";

export interface RunningSession {
  taskId: string;
  accountKey: string;
  kind: SessionKind;
  /** The execution holding the slot, when known (sessions read back from the database). */
  executionId?: string;
}

export interface SlotLimits {
  /** Global lead and worker agent sessions at once, across all tasks and providers. */
  maxLeadWorkerAgents: number;
  /** Per-login cap, or null for no cap on that login. */
  loginCap: (accountKey: string) => number | null;
  /** Usage-limit hold on a login. `until` null means no known reset time. */
  hold: (accountKey: string) => { until: string | null } | null;
  /** Helper sessions one task may run at once (its Max helper agents). */
  helperCap: (taskId: string) => number;
}

export type SlotDecision =
  | { ok: true }
  | { ok: false; reason: "usage-hold"; until: string | null }
  | {
      ok: false;
      reason: "global" | "login" | "task-helper";
      limit: number;
      running: number;
      holders: string[];
    };

export function decideSlot(
  request: { taskId: string; accountKey: string; kind: SessionKind },
  running: RunningSession[],
  limits: SlotLimits,
  now: Date,
): SlotDecision {
  const hold = limits.hold(request.accountKey);
  // A hold whose time cannot be read stays in force (fail closed): never start on a guess.
  const holdEnds = hold?.until ? Date.parse(hold.until) : Number.NaN;
  if (hold && (hold.until === null || Number.isNaN(holdEnds) || holdEnds > now.getTime())) {
    return { ok: false, reason: "usage-hold", until: hold.until };
  }

  if (request.kind === "agent") {
    // Only implementation sessions use the global work slots.
    const globalBlock = blockedBy(running, limits.maxLeadWorkerAgents, (s) => s.kind === "agent");
    if (globalBlock) {
      return { ok: false, reason: "global", ...globalBlock };
    }
  } else if (request.kind === "helper") {
    const helperBlock = blockedBy(
      running,
      limits.helperCap(request.taskId),
      (s) => s.kind === "helper" && s.taskId === request.taskId,
    );
    if (helperBlock) {
      return { ok: false, reason: "task-helper", ...helperBlock };
    }
  }

  // Every kind counts toward the account cap.

  const loginCap = limits.loginCap(request.accountKey);
  if (loginCap !== null) {
    const loginBlock = blockedBy(running, loginCap, (s) => s.accountKey === request.accountKey);
    if (loginBlock) {
      return { ok: false, reason: "login", ...loginBlock };
    }
  }

  return { ok: true };
}

/** Returns the counted sessions when they fill the limit, otherwise null. */
function blockedBy(
  running: RunningSession[],
  limit: number,
  counts: (session: RunningSession) => boolean,
): { limit: number; running: number; holders: string[] } | null {
  const counted = running.filter(counts);
  if (counted.length < limit) {
    return null;
  }
  return {
    limit,
    running: counted.length,
    holders: [...new Set(counted.map((s) => s.taskId))],
  };
}

/** Short label for a waiting badge. */
export function slotBadge(reason: Exclude<SlotDecision, { ok: true }>["reason"]): string {
  switch (reason) {
    case "usage-hold":
      return "usage limit";
    case "login":
      return "account full";
    case "task-helper":
      return "helper limit";
    case "global":
      return "work session limit";
  }
}
