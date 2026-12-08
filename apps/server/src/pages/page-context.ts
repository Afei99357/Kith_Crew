import { formatContextTokens, type PageRuntime } from "@kith/contracts";

/** Kith counts four characters to a token when it looks at a prompt before the turn. */
const CHARS_PER_TOKEN = 4;
/** A prompt above this share of the model's context is not sent: the agent needs room to work. */
const PROMPT_SHARE = 0.8;

export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

/** Whether a prompt of `characters` would fill more than 80% of `window` tokens (null: unknown). */
export function promptTooBig(characters: number, window: number | null): boolean {
  if (window === null) return false;
  return Math.ceil(characters / CHARS_PER_TOKEN) > window * PROMPT_SHARE;
}

/** What the Chat says when the model's context is too small; the size when it is known. */
export function contextTooSmallText(window: number | null): string {
  const size = window === null ? "" : ` (${formatContextTokens(window)} tokens)`;
  return `This model's context${size} is too small for page work. Choose another model below.`;
}

/** An error code (or a code written in an error's text) that means the context overflowed. */
const CODE =
  /\b(?:context_length_exceeded|contextWindowExceeded|context_overflow|ContextOverflowError|prompt_too_long)\b/i;
const CODES = new Set([
  "context_length_exceeded",
  "contextwindowexceeded",
  "context_overflow",
  "contextoverflowerror",
  "prompt_too_long",
]);

/**
 * The agents' own wording, in the provider's error (never model prose):
 * - Codex: `codexErrorInfo: "contextWindowExceeded"`; "ran out of room in the model's context window".
 * - Claude Code: the API's "Prompt is too long" / `prompt_too_long`.
 * - OpenCode (ACP) and pi pass the model server's error on: OpenAI-style "maximum context length
 *   is N tokens" and `context_length_exceeded`, llama.cpp's "request exceeds the available
 *   context size", Bedrock's "Input is too long for requested model", OpenCode's ContextOverflowError.
 */
const WORDING = new RegExp(
  [
    "prompt is too long",
    "context[_ ]length[_ ]exceeded",
    "maximum context length",
    "exceeds? the (?:available )?context (?:window|size|length)",
    "context (?:window|size) (?:is )?(?:exceeded|full)",
    "ran out of room in the model's context window",
    "input is too long for requested model",
  ].join("|"),
  "i",
);

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** A provider error object's code fields: matched exactly, never searched as text. */
function errorCode(error: Record<string, unknown> | null): boolean {
  if (!error) return false;
  const data = record(error.data);
  return [error.codexErrorInfo, error.code, error.type, data?.code, data?.type].some(
    (value) => typeof value === "string" && CODES.has(value.toLowerCase()),
  );
}

/**
 * Whether a failed turn means the model's context is too small for what it was given. Only the
 * provider's error counts: its text (`message`) and its error object's code fields. Claude Code's
 * `success` result is the model's own prose, and a payload also carries item text: neither is read.
 */
export function contextOverflowOf(
  runtime: PageRuntime,
  message: string,
  payload?: Record<string, unknown>,
): boolean {
  if (runtime === "claude" && payload?.subtype === "success") return false;
  if (WORDING.test(message) || CODE.test(message)) return true;
  return (
    errorCode(record(payload?.error)) ||
    errorCode(record(record(payload?.turn)?.error)) ||
    errorCode(record(record(payload?.error)?.error))
  );
}

export { formatContextTokens };
