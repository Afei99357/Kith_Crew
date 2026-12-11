// Claude Code task sessions in Kith's agent home: its folder holds copies of your settings and a
// link to your login; on macOS the default login's sessions still get Kith's token; only Kith's
// MCP servers load (a server written into the home's .claude.json is ignored).

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SandboxBinding } from "@kith/adapter-contract";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "../apps/server/src/adapters/claude/claude-adapter.js";
import { type HarnessConfig, loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { prepareAgentHome } from "../apps/server/src/sandbox/agent-homes.js";
import { saveClaudeToken } from "../apps/server/src/services/claude-token.js";

const TOKEN = "sk-ant-oat01-test-token-for-kith-0123456789";
const logger = createLogger({ toStdout: false, level: "error" });
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(tokenLogin = false) {
  const dir = mkdtempSync(join(tmpdir(), "kith-claude-home-"));
  dirs.push(dir);
  const real = join(dir, "claude");
  mkdirSync(real);
  vi.stubEnv("CLAUDE_CONFIG_DIR", real);
  const config = loadConfig({
    dataDir: join(dir, "data"),
    port: 0,
    pagesPort: 0,
    claudeTokenLogin: tokenLogin,
  });
  return { dir, real, config };
}

/** The options one session in `home` starts Claude Code with. */
async function optionsIn(
  config: HarnessConfig,
  cwd: string,
  root: string,
  loginRoot: string | undefined,
): Promise<Record<string, unknown>> {
  let options: Record<string, unknown> = {};
  const adapter = new ClaudeAdapter({
    config,
    logger,
    profileConfigRoot: root,
    ...(loginRoot ? { loginRoot } : {}),
    queryFn: ((params: { options?: Record<string, unknown> }) => {
      options = params.options ?? {};
      return (async function* (): AsyncGenerator<SDKMessage> {})();
    }) as never,
  });
  await adapter.createSession(
    {
      taskId: "task",
      attemptId: "attempt",
      cwd,
      selection: RuntimeSelectionSchema.parse({ runtime: "claude", model: "haiku" }),
      permissionLevel: "workspace",
      sandbox: { providerRoot: root } as unknown as SandboxBinding,
    },
    { emit: () => {}, requestInteraction: async () => ({ response: "once" }) },
  );
  await adapter
    .startTurn(
      { text: "hi" },
      { emit: () => {}, requestInteraction: async () => ({ response: "once" }) },
    )
    .catch(() => {});
  return options;
}

describe("Claude Code in an agent home", () => {
  it("gets your settings, instructions and add-ons as copies, and your login linked", () => {
    const { real, config } = setup();
    writeFileSync(join(real, ".credentials.json"), "{}");
    writeFileSync(join(real, "settings.json"), '{"model":"haiku"}');
    writeFileSync(join(real, "CLAUDE.md"), "Be brief.");
    mkdirSync(join(real, "skills", "s"), { recursive: true });
    writeFileSync(join(real, "skills", "s", "SKILL.md"), "skill");
    const home = prepareAgentHome(config, "claude", null);
    const root = home.home.root;
    expect(home.env).toEqual({ CLAUDE_CONFIG_DIR: root });
    expect(readFileSync(join(root, "settings.json"), "utf8")).toBe('{"model":"haiku"}');
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("Be brief.");
    expect(readFileSync(join(root, "skills", "s", "SKILL.md"), "utf8")).toBe("skill");
    expect(readFileSync(join(root, "settings.local.json"), "utf8")).toBe("{}\n");
    for (const folder of ["hooks", "agents", "commands", "plugins", "output-styles"])
      expect(readdirSync(join(root, folder))).toEqual([]);
    expect(readlinkSync(join(root, ".credentials.json"))).toBe(join(real, ".credentials.json"));
    expect(home.credentialFiles).toEqual([join(real, ".credentials.json")]);
    // Claude Code keeps its state file in CLAUDE_CONFIG_DIR: none of yours is used.
    expect(home.home.stateFile).toBeUndefined();
  });

  it("macOS (no login file, Kith's token): the home has no login link and still starts", () => {
    const { config } = setup(true);
    const home = prepareAgentHome(config, "claude", null);
    expect(home.credentialFiles).toEqual([]);
    expect(readdirSync(home.home.root)).not.toContain(".credentials.json");
  });

  it("a home made from your default login gets Kith's token; one from another login does not", async () => {
    const { dir, real, config } = setup(true);
    saveClaudeToken(config, TOKEN);
    const home = join(config.dataDir, "agent-homes", "prf_x", "claude");
    mkdirSync(home, { recursive: true });
    const env = (o: Record<string, unknown>) => o.env as Record<string, string | undefined>;
    expect(env(await optionsIn(config, dir, home, real)).CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(
      env(await optionsIn(config, dir, home, join(dir, "work-login"))).CLAUDE_CODE_OAUTH_TOKEN,
    ).toBeUndefined();
  });

  it("loads only Kith's MCP servers: one written into the home's .claude.json is ignored", async () => {
    const { dir, real, config } = setup();
    const home = join(config.dataDir, "agent-homes", "prf_x", "claude");
    mkdirSync(home, { recursive: true });
    const options = await optionsIn(config, dir, home, real);
    expect(options.strictMcpConfig).toBe(true);
    expect((options.env as Record<string, string>).CLAUDE_CONFIG_DIR).toBe(home);
  });
});
