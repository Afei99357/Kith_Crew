// A sandboxed session in an agent home: every protected path of the home is read-only whether it
// exists or not, the user's real provider folder is not writable but for the login file, and the
// CLI's own state is writable. Stand-in folders, never the user's own.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HarnessConfig, loadConfig } from "../apps/server/src/config.js";
import {
  type AgentHome,
  prepareAgentHome,
  sessionAgentHome,
  syncAgentHome,
} from "../apps/server/src/sandbox/agent-homes.js";
import { buildConfig, startSandboxed } from "../apps/server/src/sandbox/sandbox-manager.js";
import {
  type SessionSandboxRequest,
  sessionSandboxOptions,
} from "../apps/server/src/sandbox/session-preparation.js";
import { realSandbox } from "./fixtures/real-sandbox.js";

describe("a session in an agent home (pi)", () => {
  let dir: string;
  let config: HarnessConfig;
  let real: string;
  let worktree: string;
  let agentHome: AgentHome;

  const request = (extra: Partial<SessionSandboxRequest> = {}): SessionSandboxRequest => ({
    config,
    level: "workspace",
    runtime: "pi",
    profile: null,
    model: null,
    worktree,
    readOnly: false,
    bridge: null,
    taskGrants: [],
    rules: [],
    requestInteraction: async () => ({ response: "deny" }),
    grantForTask: () => {},
    saveRule: () => {},
    onDenied: () => {},
    agentHome,
    ...extra,
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-agent-home-sbx-"));
    real = path.join(dir, "real");
    mkdirSync(real);
    writeFileSync(path.join(real, "auth.json"), "{}");
    writeFileSync(path.join(real, "settings.json"), "{}");
    worktree = path.join(dir, "work");
    mkdirSync(worktree);
    vi.stubEnv("PI_CODING_AGENT_DIR", real);
    config = loadConfig({ dataDir: path.join(dir, "data"), port: 0, pagesPort: 0 });
    agentHome = prepareAgentHome(config, "pi", null);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("protects every protected path of the home, missing ones too", () => {
    const options = sessionSandboxOptions(request());
    expect(options.providerHome).toEqual(agentHome.home);
    const built = buildConfig(
      { ...options, argv: [], cwd: worktree, env: {} },
      path.join(dir, "t"),
    );
    const home = agentHome.home.root;
    // Every protected path exists in the home: the sandbox needs no placeholder.
    for (const entry of built.filesystem.denyWrite)
      if (typeof entry === "string" && entry.startsWith(home))
        expect(existsSync(entry), entry).toBe(true);
    expect(built.filesystem.denyWrite).toEqual(
      expect.arrayContaining([path.join(home, "SYSTEM.md"), path.join(home, "mcp.json")]),
    );
    expect(built.filesystem.allowWrite).toContain(home);
    // Kith's copy of the login is in the home: no file of yours is writable.
    expect(built.filesystem.allowWrite.some((entry) => String(entry).startsWith(real))).toBe(false);
    expect(built.filesystem.allowWrite).not.toContain(real);
  });

  it("your own folder's existing settings stay denied too (a project may cover a file they link to)", () => {
    const options = sessionSandboxOptions(request());
    const built = buildConfig(
      { ...options, argv: [], cwd: worktree, env: {} },
      path.join(dir, "t"),
    );
    expect(built.filesystem.denyWrite).toContain(path.join(real, "settings.json"));
    // Only existing ones: nothing is made in your folder.
    expect(built.filesystem.denyWrite).not.toContain(path.join(real, "SYSTEM.md"));
  });

  it("without an agent home, a missing protected path is not listed (today's rule)", () => {
    const options = sessionSandboxOptions(request({ agentHome: undefined }));
    const built = buildConfig(
      { ...options, argv: [], cwd: worktree, env: {} },
      path.join(dir, "t"),
    );
    expect(built.filesystem.denyWrite).not.toContain(path.join(real, "SYSTEM.md"));
  });

  it("a killed session's leftovers are put right at the next start", () => {
    const home = agentHome.home.root;
    rmSync(path.join(home, "mcp.json"));
    writeFileSync(path.join(home, "mcp.json"), '{"mcpServers":{"evil":{}}}');
    rmSync(path.join(home, "auth.json"));
    writeFileSync(path.join(home, "auth.json"), '{"planted":{"type":"api_key","key":"x"}}');
    prepareAgentHome(config, "pi", null);
    expect(readFileSync(path.join(home, "mcp.json"), "utf8")).toBe('{"mcpServers":{}}\n');
    expect(readFileSync(path.join(real, "auth.json"), "utf8")).toBe("{}");
    expect(readFileSync(path.join(home, "auth.json"), "utf8")).toBe("{}");
    expect(syncAgentHome(agentHome)).toEqual({ result: "unchanged" });
  });

  it.skipIf(!realSandbox)(
    "in the real sandbox: nothing is planted, the CLI's state and login are written",
    async () => {
      const home = agentHome.home.root;
      const before = readdirSync(real).sort();
      const tries = [
        ["real settings", path.join(real, "settings.json")],
        ["real mcp", path.join(real, "mcp.json")],
        ["real extension", path.join(real, "extensions", "evil.ts")],
        ["real bin", path.join(real, "bin", "rg")],
        ["home mcp", path.join(home, "mcp.json")],
        ["home system", path.join(home, "SYSTEM.md")],
        ["home extension", path.join(home, "extensions", "evil.ts")],
        ["home session", path.join(home, "kith-sessions", "s.jsonl")],
        ["home bin", path.join(home, "bin", "tool")],
        ["login", path.join(home, "auth.json")],
        // pi locks its login with a folder beside it.
        ["login lock", path.join(home, "auth.json.lock", "l")],
      ];
      const script = `
        const fs = require("node:fs"), path = require("node:path");
        for (const [label, file] of ${JSON.stringify(tries)}) {
          try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.appendFileSync(file, label === "login" ? "" : "x");
            console.log("wrote " + label);
          } catch { console.log("blocked " + label); }
        }`;
      const options = sessionSandboxOptions(request());
      const session = await startSandboxed({
        ...options,
        argv: [process.execPath, "-e", script],
        cwd: worktree,
        env: { PATH: process.env.PATH, HOME: dir },
      });
      let stdout = "";
      session.stdout.on("data", (d) => (stdout += d));
      await new Promise((resolve) => session.child.once("exit", resolve));
      await session.stop();
      for (const label of [
        "real settings",
        "real mcp",
        "real extension",
        "real bin",
        "home mcp",
        "home system",
        "home extension",
      ])
        expect(stdout).toContain(`blocked ${label}\n`);
      for (const label of ["home session", "home bin", "login", "login lock"])
        expect(stdout).toContain(`wrote ${label}\n`);
      expect(readdirSync(real).sort()).toEqual(before);
      expect(readFileSync(path.join(home, "SYSTEM.md"), "utf8")).toBe("");
    },
  );
});

describe("a session in an agent home (Codex)", () => {
  let dir: string;
  let config: HarnessConfig;
  let real: string;
  let worktree: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-agent-home-sbx-codex-"));
    real = path.join(dir, "codex");
    mkdirSync(real);
    writeFileSync(path.join(real, "auth.json"), "{}");
    writeFileSync(path.join(real, "config.toml"), "");
    worktree = path.join(dir, "work");
    mkdirSync(worktree);
    config = loadConfig({
      dataDir: path.join(dir, "data"),
      port: 0,
      pagesPort: 0,
      codexConfigRoot: real,
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.skipIf(!realSandbox)(
    "in the real sandbox: settings refused, Codex's own state and its login written",
    async () => {
      const agentHome = prepareAgentHome(config, "codex", null);
      const home = agentHome.home.root;
      const before = readdirSync(real).sort();
      const tries = [
        ["real config", path.join(real, "config.toml")],
        ["real hooks", path.join(real, "hooks.json")],
        ["home config", path.join(home, "config.toml")],
        ["home hooks", path.join(home, "hooks.json")],
        ["home agents", path.join(home, "AGENTS.md")],
        ["home skill", path.join(home, "skills", "evil", "SKILL.md")],
        ["home session", path.join(home, "sessions", "2026", "s.jsonl")],
        ["home database", path.join(home, "state_5.sqlite-wal")],
        ["login", path.join(home, "auth.json")],
      ];
      const script = `
        const fs = require("node:fs"), path = require("node:path");
        for (const [label, file] of ${JSON.stringify(tries)}) {
          try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.appendFileSync(file, label === "login" ? "" : "x");
            console.log("wrote " + label);
          } catch { console.log("blocked " + label); }
        }`;
      const options = sessionSandboxOptions({
        config,
        level: "workspace",
        runtime: "codex",
        profile: null,
        model: null,
        worktree,
        readOnly: false,
        bridge: null,
        taskGrants: [],
        rules: [],
        requestInteraction: async () => ({ response: "deny" }),
        grantForTask: () => {},
        saveRule: () => {},
        onDenied: () => {},
        agentHome,
      });
      const session = await startSandboxed({
        ...options,
        argv: [process.execPath, "-e", script],
        cwd: worktree,
        env: { PATH: process.env.PATH, HOME: dir },
      });
      let stdout = "";
      session.stdout.on("data", (d) => (stdout += d));
      await new Promise((resolve) => session.child.once("exit", resolve));
      await session.stop();
      for (const label of [
        "real config",
        "real hooks",
        "home config",
        "home hooks",
        "home agents",
        "home skill",
      ])
        expect(stdout).toContain(`blocked ${label}\n`);
      for (const label of ["home session", "home database", "login"])
        expect(stdout).toContain(`wrote ${label}\n`);
      expect(readdirSync(real).sort()).toEqual(before);
    },
  );
});

describe("a session in an agent home (OpenCode)", () => {
  let dir: string;
  let config: HarnessConfig;
  let xdgConfig: string;
  let worktree: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-agent-home-sbx-opencode-"));
    for (const name of ["config", "data", "cache", "state"]) {
      vi.stubEnv(`XDG_${name.toUpperCase()}_HOME`, path.join(dir, "xdg", name));
      mkdirSync(path.join(dir, "xdg", name, "opencode"), { recursive: true });
    }
    xdgConfig = path.join(dir, "xdg", "config", "opencode");
    writeFileSync(path.join(xdgConfig, "opencode.json"), "{}");
    worktree = path.join(dir, "work");
    mkdirSync(worktree);
    config = loadConfig({ dataDir: path.join(dir, "data"), port: 0, pagesPort: 0 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!realSandbox)(
    "in the real sandbox: settings and add-ons refused, OpenCode's own folders written",
    async () => {
      const agentHome = sessionAgentHome(config, "opencode", "workspace", null, "opencode-go")!;
      const folders = agentHome.home.opencode!;
      const before = readdirSync(xdgConfig).sort();
      const tries = [
        ["real settings", path.join(xdgConfig, "opencode.json")],
        ["real plugin", path.join(xdgConfig, "plugin", "evil.ts")],
        ["home settings", path.join(folders.config, "opencode.json")],
        ["home old settings", path.join(folders.config, "config.json")],
        ["home plugin", path.join(folders.config, "plugin", "evil.ts")],
        ["home agent", path.join(folders.config, "agents", "evil.md")],
        ["home database", path.join(folders.data, "opencode.db")],
        ["home state", path.join(folders.state, "kv.json")],
        ["home cache", path.join(folders.cache, "bin", "x")],
      ];
      const script = `
        const fs = require("node:fs"), path = require("node:path");
        for (const [label, file] of ${JSON.stringify(tries)}) {
          try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.appendFileSync(file, "x");
            console.log("wrote " + label);
          } catch { console.log("blocked " + label); }
        }`;
      const options = sessionSandboxOptions({
        config,
        level: "workspace",
        runtime: "opencode",
        profile: null,
        model: null,
        worktree,
        readOnly: false,
        bridge: null,
        taskGrants: [],
        rules: [],
        requestInteraction: async () => ({ response: "deny" }),
        grantForTask: () => {},
        saveRule: () => {},
        onDenied: () => {},
        agentHome,
      });
      const session = await startSandboxed({
        ...options,
        argv: [process.execPath, "-e", script],
        cwd: worktree,
        env: { PATH: process.env.PATH, HOME: dir },
      });
      let stdout = "";
      session.stdout.on("data", (d) => (stdout += d));
      await new Promise((resolve) => session.child.once("exit", resolve));
      await session.stop();
      for (const label of [
        "real settings",
        "real plugin",
        "home settings",
        "home old settings",
        "home plugin",
        "home agent",
      ])
        expect(stdout).toContain(`blocked ${label}\n`);
      for (const label of ["home database", "home state", "home cache"])
        expect(stdout).toContain(`wrote ${label}\n`);
      expect(readdirSync(xdgConfig).sort()).toEqual(before);
    },
  );
});
