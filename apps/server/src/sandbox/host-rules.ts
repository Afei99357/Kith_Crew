// Host patterns with sandbox-runtime's own semantics: exact names (case-insensitive), `*.x.com` for
// strict subdomains, `*` for everything, optional `:port`. Loaded by the sandbox host at runtime, so
// it must not import local files.
import {
  matchesDomainPattern,
  matchesDomainPatternWithPort,
} from "@anthropic-ai/sandbox-runtime/dist/sandbox/domain-pattern.js";

/** The first pattern that matches `host` (and `port`, when the pattern names one). */
export function matchingRule(host: string, port: number | null, patterns: Iterable<string>) {
  for (const pattern of patterns) {
    const hit =
      port === null
        ? !/:\d+$/.test(pattern) && matchesDomainPattern(host, pattern)
        : matchesDomainPatternWithPort(host, port, pattern);
    if (hit) return pattern;
  }
  return undefined;
}

/**
 * A job's network permissions: the task's as they are now (Kith rewrites them while the job
 * runs), plus what the user answered about this job alone.
 */
export interface JobNetwork {
  /** The task may use the whole internet. */
  internet: boolean;
  /** Sites the task, the project or (for this job) the user allowed; the project's deny rules. */
  allowed: string[];
  denied: string[];
  /** Local services ask first (the project's switch). */
  noLocalServices: boolean;
  /** Sites the user denied for this job. */
  refused?: string[];
}

/**
 * Whether a job may reach a site under these permissions: yes, no (with why), or "ask" when
 * nothing decides it yet. One rule for the job's host and for Kith (closing a question the task
 * answered another way). `site` names it in answers: host, or host:port for a local service.
 */
export function jobSiteDecision(
  network: JobNetwork,
  target: { host: string; port: number | null; local: boolean; site: string },
): "allow" | "ask" | { refuse: string } {
  const lower = (entries: string[]) => entries.map((entry) => entry.toLowerCase());
  const rule = matchingRule(target.host, target.port, lower(network.denied));
  if (rule !== undefined) return { refuse: `blocked by project rule ${rule}` };
  if (target.local && !network.noLocalServices) return "allow";
  // "The internet for this task" covers sites, not this computer's own services.
  if (network.internet && !target.local) return "allow";
  if (matchingRule(target.host, target.port, lower(network.allowed)) !== undefined) return "allow";
  if ((network.refused ?? []).includes(target.site))
    return { refuse: `the user denied ${target.site} for this job` };
  return "ask";
}

export function hostMatches(
  host: string,
  port: number | null,
  patterns: Iterable<string>,
): boolean {
  return matchingRule(host, port, patterns) !== undefined;
}

/**
 * What the user answered about sites in one agent session: a site allowed for the session or
 * denied is not asked about again until the session ends.
 */
export class SessionSites {
  private readonly allowed = new Set<string>();
  private readonly denied = new Set<string>();

  /** The remembered answer for this site, if any. */
  known(host: string, port: number | null): "allow" | "deny" | undefined {
    if (this.denied.has(host)) return "deny";
    if (matchingRule(host, port, this.allowed) !== undefined) return "allow";
    return undefined;
  }

  /** Remember the user's answer: a denial always, an allow only when it is for the session. */
  remember(host: string, answer: { allow: boolean; scope?: "once" | "session" }): void {
    if (!answer.allow) this.denied.add(host);
    else if (answer.scope === "session") this.allowed.add(host);
  }

  /** Allow a site for the rest of the session (granted from outside the question). */
  allow(host: string): void {
    this.allowed.add(host);
  }
}
