/**
 * Claude Code's sign-in token on macOS: Kith's sessions sign in with a token from
 * `claude setup-token` (Claude Code's own login is in the Keychain, closed to the sandbox), kept
 * encrypted in Kith's data folder and given to the default login's sessions only.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "../apps/server/src/adapters/claude/claude-adapter.js";
import { createApp } from "../apps/server/src/app.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import {
  cleanClaudeToken,
  clearClaudeToken,
  readClaudeToken,
  saveClaudeToken,
} from "../apps/server/src/services/claude-token.js";
import { discoverRuntime } from "../apps/server/src/services/runtime-discovery.js";

const TOKEN = "sk-ant-oat01-test-token-for-kith-0123456789";
const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "kith-claude-token-"));
  dirs.push(dir);
  return dir;
};

/** A stand-in Claude Code signed in only with the one token Kith was given (its Keychain unseen). */
function claudeWithToken(dir: string): string {
  const executable = join(dir, "claude");
  writeFileSync(
    executable,
    `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.1.332 (Claude Code)"); process.exit(0); }
if (process.argv.includes("auth")) {
  const signedIn = process.env.CLAUDE_CODE_OAUTH_TOKEN === ${JSON.stringify(TOKEN)};
  console.log(JSON.stringify(signedIn
    ? { loggedIn: true, authMethod: "oauth_token", subscriptionType: "max" }
    : { loggedIn: false, authMethod: "none" }));
  process.exit(0);
}
process.exit(1);
`,
  );
  chmodSync(executable, 0o755);
  return executable;
}

describe("Claude Code's sign-in token", () => {
  it("is kept encrypted, read back, replaced and removed; a pasted line is trimmed", () => {
    const config = loadConfig({ dataDir: join(tempDir(), "data"), port: 0 });
    expect(readClaudeToken(config)).toBeNull();
    saveClaudeToken(config, `  ${TOKEN}\n`);
    expect(readClaudeToken(config)).toBe(TOKEN);
    expect(readFileSync(join(config.dataDir, "claude-token"), "utf8")).not.toContain(TOKEN);
    expect(() => saveClaudeToken(config, "two words here and more")).toThrow(/starts with sk-ant-/);
    expect(readClaudeToken(config)).toBe(TOKEN);
    clearClaudeToken(config);
    expect(readClaudeToken(config)).toBeNull();
  });

  it("finds the token in what was pasted: broken across lines, or with the Terminal's words around it", () => {
    const half = TOKEN.length / 2;
    const broken = `${TOKEN.slice(0, half)}\n${TOKEN.slice(half)}`;
    expect(cleanClaudeToken(broken)).toBe(TOKEN);
    expect(
      cleanClaudeToken(
        `Your OAuth token (valid for 1 year):\n\n${broken}\n\nStore this token securely.`,
      ),
    ).toBe(TOKEN);
    expect(cleanClaudeToken(`token: ${TOKEN} `)).toBe(TOKEN);
    expect(cleanClaudeToken(`  ${TOKEN}\r\n`)).toBe(TOKEN);
  });

  it("the sign-in check asks for a token until one is saved, then checks that token", async () => {
    const dir = tempDir();
    vi.stubEnv("KITH_CLAUDE_EXECUTABLE", claudeWithToken(dir));
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0, claudeTokenLogin: true });
    const without = await discoverRuntime("claude", config, logger);
    expect(without.account.state).toBe("signed-out");
    expect(without.account.detail).toMatch(/run claude setup-token in Terminal/);
    expect(without.signInCommand).toBe("claude setup-token");
    saveClaudeToken(config, TOKEN);
    const signedIn = await discoverRuntime("claude", config, logger);
    expect(signedIn.account.state).toBe("signed-in");
    // Where Kith uses Claude Code's own login (Linux), the token plays no part.
    const own = await discoverRuntime(
      "claude",
      loadConfig({ dataDir: join(dir, "data"), port: 0, claudeTokenLogin: false }),
      logger,
    );
    expect(own.account.state).toBe("signed-out");
    expect(own.signInCommand).toBeUndefined();
  });

  it("a session on the default login gets the token; one on another login folder does not", async () => {
    const dir = tempDir();
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0, claudeTokenLogin: true });
    saveClaudeToken(config, TOKEN);
    const envOf = async (profileConfigRoot: string | null) => {
      let env: Record<string, string | undefined> | undefined;
      const adapter = new ClaudeAdapter({
        config,
        logger,
        profileConfigRoot,
        queryFn: ((params: { options?: { env?: Record<string, string | undefined> } }) => {
          env = params.options?.env;
          return (async function* (): AsyncGenerator<SDKMessage> {})();
        }) as never,
      });
      await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "claude", model: "haiku" }),
        },
        { emit: () => {}, requestInteraction: async () => ({ response: "once" }) },
      );
      await adapter
        .startTurn(
          { text: "hi" },
          {
            emit: () => {},
            requestInteraction: async () => ({ response: "once" }),
          },
        )
        .catch(() => {});
      return env;
    };
    expect((await envOf(null))?.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    // The default login as Kith records it: with its own folder.
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, "own-claude"));
    expect((await envOf(join(dir, "own-claude")))?.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect((await envOf(join(config.dataDir, "page-homes", "p1")))?.CLAUDE_CODE_OAUTH_TOKEN).toBe(
      TOKEN,
    );
    expect((await envOf(join(dir, "work-login")))?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("the settings API never returns the token and keeps only one Claude Code accepts", async () => {
    const dir = tempDir();
    vi.stubEnv("KITH_CLAUDE_EXECUTABLE", claudeWithToken(dir));
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const app = await createApp({ dataDir: join(dir, "data"), port: 0, claudeTokenLogin: true });
    await app.startup;
    try {
      const base = `http://127.0.0.1:${app.config.port}/api/settings/claude-token`;
      const send = async (method: string, body?: unknown) => {
        const response = await fetch(base, {
          method,
          headers: body ? { "content-type": "application/json" } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: response.status, text: await response.text() };
      };
      expect(JSON.parse((await send("GET")).text)).toMatchObject({ used: true, saved: false });
      const wrong = await send("PUT", { token: "sk-ant-oat01-not-the-right-token-000000" });
      expect(wrong.status).toBe(400);
      expect(wrong.text).toMatch(/didn't accept this token/);
      expect(readClaudeToken(app.config)).toBeNull();
      const right = await send("PUT", { token: TOKEN });
      expect(right.status).toBe(200);
      expect(right.text).not.toContain(TOKEN);
      expect(JSON.parse(right.text)).toMatchObject({ used: true, saved: true });
      const removed = await send("DELETE");
      expect(JSON.parse(removed.text)).toMatchObject({ saved: false });
    } finally {
      await app.shutdown();
    }
  });
});
