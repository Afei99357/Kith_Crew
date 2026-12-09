import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { discoverRuntime } from "../apps/server/src/services/runtime-discovery.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A stand-in for Claude Code on macOS: its login is in the Keychain under a name that changes
 * whenever CLAUDE_CONFIG_DIR is set, so with the variable set (even to ~/.claude) it is signed out.
 */
function claudeLikeMacOS(dir: string): string {
  const executable = join(dir, "claude");
  writeFileSync(
    executable,
    `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.1.332 (Claude Code)"); process.exit(0); }
if (process.argv.includes("auth")) {
  const signedIn = !process.env.CLAUDE_CONFIG_DIR;
  console.log(JSON.stringify(signedIn
    ? { loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" }
    : { loggedIn: false, authMethod: "none" }));
  process.exit(0);
}
process.exit(1);
`,
  );
  chmodSync(executable, 0o755);
  return executable;
}

describe("Claude Code's sign-in check", () => {
  it("leaves CLAUDE_CONFIG_DIR unset when you did not set it (macOS keeps the login by that name)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-claude-signin-"));
    dirs.push(dir);
    vi.stubEnv("KITH_CLAUDE_EXECUTABLE", claudeLikeMacOS(dir));
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const claude = await discoverRuntime(
      "claude",
      loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      createLogger({ toStdout: false, level: "error" }),
    );
    expect(claude.available).toBe(true);
    expect(claude.account?.state).toBe("signed-in");
  });
});
