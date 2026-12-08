/** Text helpers that make long agent prose easier to read. Pure, so they are unit tested. */

const SENTENCE_END = /(?<=[.!?])\s+(?=[A-Z0-9`"“(])/;

/** The first sentence of the first line, cut to a readable length. */
export function firstSentence(text: string, max = 220): string {
  const line = text.trim().split(/\n+/)[0] ?? "";
  const sentence = line.split(SENTENCE_END)[0] ?? line;
  const cleaned = sentence.replace(/^#+\s*|^[-*]\s+|^\*\*|\*\*$/g, "").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}…` : cleaned;
}

/** Whether there is more to read than the first sentence. */
export function hasMore(text: string): boolean {
  return text.trim().replace(/\s+/g, " ") !== firstSentence(text, 100000).replace(/\s+/g, " ");
}

/**
 * Paragraphs to show: the author's own line breaks, and long run-on paragraphs split
 * after every two sentences so no block is a wall of text.
 */
export function paragraphs(text: string, longer = 280): string[] {
  const out: string[] = [];
  for (const block of text.trim().split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+[.)])\s)/)) {
    const value = block.trim();
    if (!value) continue;
    if (value.length <= longer || value.includes("\n")) {
      out.push(value);
      continue;
    }
    const sentences = value.split(SENTENCE_END);
    for (let index = 0; index < sentences.length; index += 2)
      out.push(sentences.slice(index, index + 2).join(" "));
  }
  return out;
}

/** The last lines of command output, where test runners print the failure. */
export function outputTail(stdout: string, stderr: string, lines = 6): string {
  const text = [stdout, stderr]
    .map((part) => part.trimEnd())
    .filter(Boolean)
    .join("\n");
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

/** "1 file", "3 files". */
export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** How long ago, in words: "just now", "5 min ago", "3 h ago", "2 days ago"; "" when unknown. */
export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  const then = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(then)) return "";
  const minutes = Math.floor(Math.max(0, now - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} days ago`;
}

/** A duration such as "2.1 s" or "3 min". */
export function duration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 100) / 10} s`;
  const minutes = Math.round(ms / 60_000);
  return minutes >= 60 ? `${Math.round((minutes / 60) * 10) / 10} h` : `${minutes} min`;
}

/**
 * An agent's thinking as plain lines. Codex sends short bold titles ("**Planning tests**") with
 * nothing between them, so they read as "**A****B**"; each title goes on its own line.
 */
export function thinkingText(text: string): string {
  return text
    .replace(/\*\*([^*\n]+?)\*\*\n?/g, "\n\n$1\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A file or folder path (no spaces, has a slash or an extension), not a sentence. */
export function looksLikePath(entry: string): boolean {
  const value = entry.trim();
  return (
    value.length > 0 &&
    value.length <= 200 &&
    !/\s/.test(value) &&
    (value.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(value))
  );
}
