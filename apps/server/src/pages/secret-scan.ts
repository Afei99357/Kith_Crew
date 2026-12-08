import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { hiddenSecretFiles } from "../sandbox/sandbox-manager.js";
import { parsePage, type SectionRange, sectionRanges } from "./page-html.js";

export interface SecretFinding {
  kind: string;
  section: string | null;
}

const PATTERNS: { kind: string; pattern: RegExp }[] = [
  { kind: "openai", pattern: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g },
  { kind: "aws", pattern: /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}/g },
  { kind: "github", pattern: /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{36,}/g },
  { kind: "github", pattern: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{22,}/g },
  { kind: "slack", pattern: /(?<![A-Za-z0-9_-])xox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];

/** Controller side only: what else a scan accepts, and where the matched text goes. */
export interface SecretScanOptions {
  /** sha256 (hex) of each text the user said is not a secret. */
  allowedHashes?: readonly string[];
  /**
   * Called once per finding with the text that matched. Kith's own code only: the text never
   * goes into a finding, a problem, a message to the agent or the database.
   */
  onMatch?: (match: SecretFinding & { text: string }) => void;
}

/** The sha256 (hex) a text the user allowed is kept as. */
export function secretHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const MIN_KNOWN_LENGTH = 8;
const MAX_SECRET_FILE_BYTES = 1024 * 1024;

function sectionAt(sections: SectionRange[], index: number): string | null {
  return sections.find((s) => index >= s.start && index < s.end)?.id ?? null;
}

/**
 * Looks through the whole file text (scripts and comments included) for values that look like
 * keys, and for the exact values of secrets from the project's secret files. Reports the kind and
 * the section it sits in, never the value. `sections` locates sections; when left out and
 * something is found, the page is read to find them.
 */
export function scanSecrets(
  html: string,
  knownValues: string[],
  allowed: string[],
  sections?: SectionRange[],
  options: SecretScanOptions = {},
): SecretFinding[] {
  const values = new Set(allowed);
  const hashes = new Set(options.allowedHashes ?? []);
  const skip = (text: string) =>
    values.has(text) || (hashes.size > 0 && hashes.has(secretHash(text)));
  const hits: { kind: string; index: number; text: string }[] = [];
  for (const value of new Set(knownValues)) {
    if (value.length < MIN_KNOWN_LENGTH || skip(value)) continue;
    const index = html.indexOf(value);
    if (index >= 0) hits.push({ kind: "known", index, text: value });
  }
  for (const { kind, pattern } of PATTERNS) {
    for (const match of html.matchAll(pattern)) {
      if (!skip(match[0])) hits.push({ kind, index: match.index, text: match[0] });
    }
  }
  if (hits.length === 0) return [];
  const ranges = sections ?? sectionRanges(parsePage(html));
  const seen = new Set<string>();
  const found: SecretFinding[] = [];
  for (const hit of hits.sort((a, b) => a.index - b.index)) {
    const finding = { kind: hit.kind, section: sectionAt(ranges, hit.index) };
    const key = `${finding.kind}\0${finding.section}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(finding);
    options.onMatch?.({ ...finding, text: hit.text });
  }
  return found;
}

function stripQuotes(value: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(value);
  return quoted ? (quoted[2] ?? "") : value;
}

function jsonStrings(value: unknown, into: string[]): void {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) jsonStrings(item, into);
  else if (value !== null && typeof value === "object")
    for (const item of Object.values(value)) jsonStrings(item, into);
}

/** The secret values in the project's secret files (`.env` style lines and JSON strings). */
export function knownSecretValues(folders: string[]): string[] {
  const first = folders[0];
  if (first === undefined) return [];
  // Each folder is looked at on its own, so none is missed.
  const found = [
    ...new Set(
      folders.flatMap(
        (folder) => hiddenSecretFiles({ worktree: folder, readablePaths: folders }).found,
      ),
    ),
  ];
  const values = new Set<string>();
  for (const file of found) {
    let text: string;
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_SECRET_FILE_BYTES) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const candidates: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*(.*?)\s*$/.exec(line);
      if (match?.[1] !== undefined) candidates.push(stripQuotes(match[1]));
    }
    try {
      jsonStrings(JSON.parse(text), candidates);
    } catch {
      // Not JSON.
    }
    for (const value of candidates) if (value.length >= MIN_KNOWN_LENGTH) values.add(value);
  }
  return [...values];
}
