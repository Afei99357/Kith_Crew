import { readFileSync } from "node:fs";

/**
 * A settings file in JSON with comments (line and block) and trailing commas, as OpenCode's
 * and pi's settings allow. Null when the file is missing, unreadable or not a JSON object.
 */
export function readJsonc(path: string): Record<string, unknown> | null {
  try {
    const text = readFileSync(path, "utf8")
      .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_match, string) => string ?? "")
      .replace(/,(\s*[}\]])/g, "$1");
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
