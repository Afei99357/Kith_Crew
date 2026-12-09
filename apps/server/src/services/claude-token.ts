/**
 * Claude Code's sign-in token for Kith's sessions (`claude setup-token`), where Claude Code keeps
 * its own login somewhere Kith's sandbox stays closed to: on macOS, the Keychain. Kith never reads
 * or copies that login (a session refreshing a copy would sign your own Claude Code out); it gives
 * its sessions this token instead, as CLAUDE_CODE_OAUTH_TOKEN. Kept encrypted in Kith's data
 * folder, like other secrets Kith stores. Elsewhere (Linux) sessions use Claude Code's login file.
 */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HarnessError } from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import { SecretBox } from "./secret-box.js";

const FILE = "claude-token";

const path = (config: Pick<HarnessConfig, "dataDir">) => join(config.dataDir, FILE);

/** Whether Kith's Claude Code sessions sign in with the token (on macOS). */
export const claudeTokenLogin = (config: Pick<HarnessConfig, "claudeTokenLogin">): boolean =>
  config.claudeTokenLogin;

/** The saved token, or null (none saved, or it can't be read). */
export function readClaudeToken(config: Pick<HarnessConfig, "dataDir">): string | null {
  try {
    if (!existsSync(path(config))) return null;
    return new SecretBox(config.dataDir).decrypt(readFileSync(path(config), "utf8").trim());
  } catch {
    return null;
  }
}

/** When the token was saved, or null. */
export function claudeTokenSavedAt(config: Pick<HarnessConfig, "dataDir">): string | null {
  try {
    return statSync(path(config)).mtime.toISOString();
  } catch {
    return null;
  }
}

/**
 * The token from what was pasted: the `sk-ant-…` token found in it, rejoined when the Terminal
 * broke it across lines (a line of it has no spaces), and the words around it left out. Without
 * that prefix, one word with no spaces.
 */
export function cleanClaudeToken(raw: string): string {
  const at = raw.indexOf("sk-ant-");
  const found = at >= 0 ? /^[\w-]+(?:\r?\n[\w-]+(?=\r?\n|\s*$))*/.exec(raw.slice(at)) : null;
  const token = found ? found[0].replace(/\s+/g, "") : raw.trim();
  if (!/^[\w-]{20,4000}$/.test(token))
    throw new HarnessError(
      "VALIDATION_ERROR",
      "Paste the token claude setup-token printed (it starts with sk-ant-).",
    );
  return token;
}

export function saveClaudeToken(config: Pick<HarnessConfig, "dataDir">, token: string): void {
  writeFileSync(path(config), new SecretBox(config.dataDir).encrypt(cleanClaudeToken(token)), {
    mode: 0o600,
  });
}

export function clearClaudeToken(config: Pick<HarnessConfig, "dataDir">): void {
  rmSync(path(config), { force: true });
}
