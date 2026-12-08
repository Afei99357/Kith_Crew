import { USAGE_LIMIT_ERROR_PREFIXES } from "@anthropic-ai/claude-agent-sdk";

/** A provider login ran out of usage; `resetsAt` (ISO) is when it can work again, if known. */
export type UsageLimit = { resetsAt: string | null };

/** Which provider's own wording to look for. Without one, only structured signals count. */
export type UsageLimitProvider = "claude" | "codex" | "opencode" | "pi" | "acp";

/**
 * Whether a failed turn means the provider login reached its usage limit. Structured signals
 * first, then (only with `provider`) that provider's own confirmed error wording. `message` must
 * be the provider's error itself, never model prose or a tool's output. Each signal names where
 * it was found; tests/fixtures/usage-limits.json has one example per provider.
 */
export function usageLimitOf(
  message: string,
  payload?: Record<string, unknown>,
  provider?: UsageLimitProvider,
): UsageLimit | null {
  const normalized = record(payload?.usageLimit);
  if (normalized) return { resetsAt: isoOrNull(normalized.resetsAt) };
  return (
    claudeLimit(payload) ??
    codexLimit(payload) ??
    (provider ? textLimit(provider, message, payload) : null)
  );
}

/**
 * Claude Agent SDK (sdk.d.ts): `SDKRateLimitEvent { type: "rate_limit_event", rate_limit_info:
 * SDKRateLimitInfo }` with `status: "allowed" | "allowed_warning" | "rejected"` and `resetsAt`
 * in epoch seconds. The adapter keeps the last rejected info and attaches it to the failed turn
 * as `payload.rateLimitInfo`.
 */
function claudeLimit(payload?: Record<string, unknown>): UsageLimit | null {
  const info = record(payload?.rateLimitInfo);
  if (info?.status !== "rejected") return null;
  return { resetsAt: epochToIso(info.resetsAt) };
}

/**
 * Codex app-server protocol (`codex app-server generate-ts`, v2 types): a failed turn's
 * `TurnError.codexErrorInfo === "usageLimitExceeded"` (also on the `error` notification). The
 * reset time comes from `account/rateLimits/updated` → `RateLimitSnapshot.primary/secondary`
 * `RateLimitWindow.resetsAt` (epoch seconds), attached by the adapter as `payload.rateLimits`
 * (on a usage-limit error the adapter first reads `account/rateLimits/read`, since the bucket
 * that came with the error may have no windows). Only a used-up (100%) window gives the time.
 */
function codexLimit(payload?: Record<string, unknown>, now = new Date()): UsageLimit | null {
  if (!isCodexUsageLimit(payload)) return null;
  const resets = fullWindows(payload?.rateLimits)
    .map((window) => epochToIso(window.resetsAt))
    .filter((value): value is string => value !== null)
    .sort();
  if (resets.length) return { resetsAt: resets.at(-1)! };
  // The limits Codex sent may be another bucket's ("premium", no windows): its message still
  // names the time, e.g. "… or try again at 10:59 PM." (local time).
  const errors = [record(payload?.error), record(record(payload?.turn)?.error)];
  const text = errors.map((error) => String(error?.message ?? "")).join(" ");
  return { resetsAt: tryAgainAt(text, now) };
}

/** A Codex notification or failed-turn payload that says the login's usage limit was reached. */
export function isCodexUsageLimit(payload: unknown): boolean {
  const value = record(payload);
  const errors = [record(value?.error), record(record(value?.turn)?.error)];
  return errors.some((error) => error?.codexErrorInfo === "usageLimitExceeded");
}

/**
 * From an `account/rateLimits/read` result (`GetAccountRateLimitsResponse`), the bucket with a
 * used-up window (`rateLimitsByLimitId`, e.g. `codex`), else the single-bucket view; null when
 * the result has neither.
 */
export function codexExhaustedSnapshot(result: unknown): Record<string, unknown> | null {
  const value = record(result);
  const buckets = Object.values(record(value?.rateLimitsByLimitId) ?? {}).map(record);
  const single = record(value?.rateLimits);
  return buckets.find((bucket) => fullWindows(bucket).length > 0) ?? single ?? null;
}

function fullWindows(snapshot: unknown): Array<Record<string, unknown>> {
  const limits = record(snapshot);
  return [record(limits?.primary), record(limits?.secondary)].filter(
    (window): window is Record<string, unknown> =>
      typeof window?.usedPercent === "number" && window.usedPercent >= 100,
  );
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Codex's "try again at …" time, in local time, as ISO: "10:59 PM" (the next time that clock
 * time comes) or "Nov 23rd, 2026 9:35 PM" (a weekly limit names the day).
 */
export function tryAgainAt(message: string, now = new Date()): string | null {
  const match = message.match(
    /try again at (?:([A-Za-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?(\d{1,2}):(\d{2})\s*([AP]M)/i,
  );
  if (!match) return null;
  const [, monthName, day, year, hours, minutes, half] = match;
  const hour = (Number(hours) % 12) + (half!.toUpperCase() === "PM" ? 12 : 0);
  const at = new Date(now);
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase());
    if (month < 0) return null;
    at.setFullYear(Number(year), month, Number(day));
  }
  at.setHours(hour, Number(minutes), 0, 0);
  if (!monthName && at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at.toISOString();
}

/**
 * Each provider's own confirmed wording (no generic patterns, so a tool's "rate limit reached"
 * cannot pause a login):
 * - Claude: the SDK's `USAGE_LIMIT_ERROR_PREFIXES` (sdk.d.ts: "a usage limit was genuinely
 *   reached"), at the start of the error or of one of the `; `-joined errors.
 * - Codex: structured only (`codexErrorInfo`), no text.
 * - OpenCode (installed binary): "… usage limit reached. It will reset in 2 hours 5 minutes. …",
 *   "Quota exceeded. Check your plan and billing details." (OpenAI insufficient_quota), and the
 *   API's 429 body types FreeUsageLimitError / GoUsageLimitError in `error.data.responseBody`.
 * - pi (pi-ai utils/retry.js, api/openai-responses.js): "Monthly usage limit reached",
 *   "subscription_sharing[_workplace_individual]_usage_limit_exceeded", "insufficient_quota".
 * - ACP agents: no documented signal. PATTERN, not a confirmed string: the agent's error must
 *   itself say "usage limit reached/exceeded" (optionally after a short "Kind: " prefix).
 */
const PROVIDER_TEXT: Record<UsageLimitProvider, RegExp | null> = {
  claude: null,
  codex: null,
  opencode:
    /usage limit reached\. It will reset in |^Quota exceeded\. Check your plan and billing details\./i,
  pi: /Monthly usage limit reached|subscription_sharing(?:_workplace_individual)?_usage_limit_exceeded|insufficient_quota/,
  acp: /^(?:[\w ]{1,40}: )?usage limit (?:reached|exceeded)\b/i,
};

function textLimit(
  provider: UsageLimitProvider,
  message: string,
  payload?: Record<string, unknown>,
): UsageLimit | null {
  if (provider === "claude") {
    const parts = message.split(/\n|; /).map((part) => part.trim());
    const hit = parts.some((part) =>
      USAGE_LIMIT_ERROR_PREFIXES.some((prefix) => part.startsWith(prefix)),
    );
    return hit ? { resetsAt: null } : null;
  }
  if (provider === "opencode") {
    const body = record(record(payload?.error)?.data)?.responseBody;
    if (typeof body === "string" && /"(?:Free|Go)UsageLimitError"/.test(body))
      return { resetsAt: PROVIDER_TEXT.opencode!.test(message) ? resetIn(message) : null };
  }
  const pattern = PROVIDER_TEXT[provider];
  if (!pattern?.test(message)) return null;
  return { resetsAt: provider === "opencode" ? resetIn(message) : null };
}

/** OpenCode's "It will reset in 1 day 2 hours" / "… in 5 minutes" / "… in less than a minute". */
function resetIn(message: string): string | null {
  const match = message.match(/reset in ([^.]+)/i);
  if (!match) return null;
  const text = match[1]!;
  if (/less than a minute/i.test(text)) return new Date(Date.now() + 60_000).toISOString();
  const units: Record<string, number> = { day: 86_400_000, hour: 3_600_000, minute: 60_000 };
  let total = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+)\s*(day|hour|minute)s?/gi))
    total += Number(amount) * units[unit!.toLowerCase()]!;
  return total ? new Date(Date.now() + total).toISOString() : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Epoch seconds (or milliseconds, if already that large) to ISO. */
function epochToIso(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value < 1e12 ? value * 1000 : value).toISOString();
}

/** Always a canonical ISO string (so stored holds compare correctly), or null. */
function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** A failed turn's payload, with `usageLimit` added when the failure is a usage limit. */
export function failurePayload(
  provider: UsageLimitProvider,
  message: string,
  payload?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const usageLimit = usageLimitOf(message, payload, provider);
  return usageLimit ? { ...payload, usageLimit } : payload;
}
