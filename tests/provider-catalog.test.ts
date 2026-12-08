import {
  isOfferedRuntime,
  OFFERED_PROVIDERS,
  RUNTIME_PROVIDERS,
  RuntimeNameSchema,
  runtimeProviderInfo,
  usableHelperRows,
} from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { runtimeConfigRoot } from "../apps/server/src/services/runtime-discovery.js";

describe("runtime provider catalog", () => {
  it("lists the Cezar-compatible provider set and capabilities", () => {
    expect(RUNTIME_PROVIDERS.map((provider) => provider.id)).toEqual([
      "codex",
      "opencode",
      "claude",
      "cursor",
      "pi",
      "copilot",
      "antigravity",
    ]);
    expect(
      RUNTIME_PROVIDERS.filter((provider) => provider.executionReady).map((p) => p.id),
    ).toEqual(["codex", "opencode", "claude", "cursor", "pi", "copilot", "antigravity"]);
    expect(
      RUNTIME_PROVIDERS.filter((provider) => provider.profileCapable).map((p) => p.id),
    ).toEqual(["codex", "claude"]);
    expect(runtimeProviderInfo("claude").label).toBe("Claude Code");
    // Google replaced Gemini CLI with Antigravity CLI (agy); old "gemini" records read as it.
    expect(RuntimeNameSchema.parse("gemini")).toBe("antigravity");
    expect(runtimeProviderInfo("antigravity")).toMatchObject({
      label: "Antigravity CLI",
      executable: "agy",
      preview: false,
    });
  });

  it("resolves provider config roots from environment overrides", () => {
    const config = loadConfig();
    const previous = {
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      CURSOR_CONFIG_DIR: process.env.CURSOR_CONFIG_DIR,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      COPILOT_HOME: process.env.COPILOT_HOME,
    };
    process.env.CLAUDE_CONFIG_DIR = "/tmp/claude-account";
    process.env.CURSOR_CONFIG_DIR = "/tmp/cursor-account";
    process.env.PI_CODING_AGENT_DIR = "/tmp/pi-account";
    process.env.COPILOT_HOME = "/tmp/copilot-account";
    expect(runtimeConfigRoot("claude", config)).toBe("/tmp/claude-account");
    expect(runtimeConfigRoot("cursor", config)).toBe("/tmp/cursor-account");
    expect(runtimeConfigRoot("pi", config)).toBe("/tmp/pi-account");
    expect(runtimeConfigRoot("copilot", config)).toBe("/tmp/copilot-account");
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
});

describe("hidden providers", () => {
  it("does not offer Antigravity (it cannot run in Kith's sandbox) but keeps the others", () => {
    expect(OFFERED_PROVIDERS.map((provider) => provider.id)).toEqual([
      "codex",
      "opencode",
      "claude",
      "cursor",
      "pi",
      "copilot",
    ]);
    expect(isOfferedRuntime("antigravity")).toBe(false);
    expect(isOfferedRuntime("opencode")).toBe(true);
  });
});

describe("usable helper rows", () => {
  const row = (runtime: "codex" | "claude" | "opencode") => ({
    runtime,
    profileId: "p",
    provider: null,
    model: "m",
    reasoningEffort: null,
  });
  it("keeps rows whose provider is on, else uses the first provider on, else none", () => {
    expect(usableHelperRows([row("codex"), row("claude")], ["claude"])).toEqual([row("claude")]);
    expect(usableHelperRows([row("codex")], ["opencode", "claude"])).toEqual([
      { runtime: "opencode", profileId: null, provider: null, model: null, reasoningEffort: null },
    ]);
    expect(usableHelperRows([row("codex")], [])).toEqual([]);
  });
});
