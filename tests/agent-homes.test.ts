// Agent homes: the Kith-owned folder a sandboxed task session's CLI runs in. It holds a read-only
// copy of the user's settings and add-ons, a link to the login, and the CLI's own state. Uses a
// stand-in "real" provider folder, never the user's own.

import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HarnessConfig, loadConfig } from "../apps/server/src/config.js";
import {
  agentHomeRoot,
  isAgentHome,
  prepareAgentHome,
  sessionAgentHome,
  syncAgentHome,
} from "../apps/server/src/sandbox/agent-homes.js";

describe("agent homes (pi)", () => {
  let dir: string;
  let config: HarnessConfig;
  let real: string;
  const prepare = () => prepareAgentHome(config, "pi", null);
  const touchLater = (file: string) => {
    const later = Date.now() / 1000 + 60;
    utimesSync(file, later, later);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-agent-home-"));
    real = path.join(dir, "real");
    mkdirSync(real);
    writeFileSync(path.join(real, "auth.json"), "{}");
    vi.stubEnv("PI_CODING_AGENT_DIR", real);
    config = loadConfig({ dataDir: path.join(dir, "data"), port: 0, pagesPort: 0 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lives in Kith's data folder, one per account and runtime", () => {
    expect(agentHomeRoot(config, "pi", null)).toBe(
      path.join(config.dataDir, "agent-homes", "default", "pi"),
    );
    expect(agentHomeRoot(config, "pi", "prf_x")).toBe(
      path.join(config.dataDir, "agent-homes", "prf_x", "pi"),
    );
    expect(() => agentHomeRoot(config, "pi", "../x")).toThrow();
    const home = prepare();
    expect(home.home.root).toBe(agentHomeRoot(config, "pi", null));
    expect(home.real.root).toBe(real);
    expect(home.env).toEqual({ PI_CODING_AGENT_DIR: home.home.root });
    expect(isAgentHome(config, home.home.root)).toBe(true);
    expect(isAgentHome(config, real)).toBe(false);
    expect(statSync(home.home.root).mode & 0o777).toBe(0o700);
  });

  it("gets your settings and add-ons as copies", () => {
    writeFileSync(path.join(real, "settings.json"), '{"a":1}');
    writeFileSync(path.join(real, "mcp.json"), '{"mcpServers":{"x":{}}}');
    mkdirSync(path.join(real, "extensions"));
    writeFileSync(path.join(real, "extensions", "a.ts"), "export {}");
    const { home } = prepare();
    for (const name of ["settings.json", "mcp.json", "extensions/a.ts"]) {
      expect(lstatSync(path.join(home.root, name)).isSymbolicLink()).toBe(false);
      expect(readFileSync(path.join(home.root, name), "utf8")).toBe(
        readFileSync(path.join(real, name), "utf8"),
      );
    }
  });

  it("has every protected path you lack, empty", () => {
    const { home } = prepare();
    expect(readFileSync(path.join(home.root, "mcp.json"), "utf8")).toBe('{"mcpServers":{}}\n');
    expect(readFileSync(path.join(home.root, "settings.json"), "utf8")).toBe("{}\n");
    // pi 1.8 refuses a models.json without "providers".
    expect(readFileSync(path.join(home.root, "models.json"), "utf8")).toBe('{"providers":{}}\n');
    expect(readFileSync(path.join(home.root, "APPEND_SYSTEM.md"), "utf8")).toBe("");
    expect(readdirSync(path.join(home.root, "extensions"))).toEqual([]);
    expect(readdirSync(path.join(home.root, "skills"))).toEqual([]);
    // pi treats an empty SYSTEM.md as none (its own system prompt). An unreadable one would
    // become the prompt's text, so nothing may be missing for the sandbox to block.
    expect(readFileSync(path.join(home.root, "SYSTEM.md"), "utf8")).toBe("");
  });

  it("drops what you removed", () => {
    writeFileSync(path.join(real, "mcp.json"), '{"mcpServers":{"x":{}}}');
    writeFileSync(path.join(real, "SYSTEM.md"), "be brief");
    mkdirSync(path.join(real, "extensions"));
    writeFileSync(path.join(real, "extensions", "a.ts"), "export {}");
    prepare();
    rmSync(path.join(real, "mcp.json"));
    rmSync(path.join(real, "SYSTEM.md"));
    rmSync(path.join(real, "extensions", "a.ts"));
    const { home } = prepare();
    expect(readFileSync(path.join(home.root, "mcp.json"), "utf8")).toBe('{"mcpServers":{}}\n');
    expect(readFileSync(path.join(home.root, "SYSTEM.md"), "utf8")).toBe("");
    expect(readdirSync(path.join(home.root, "extensions"))).toEqual([]);
  });

  it("copies again what you changed, and leaves what you did not", () => {
    writeFileSync(path.join(real, "settings.json"), '{"a":1}');
    mkdirSync(path.join(real, "skills"));
    writeFileSync(path.join(real, "skills", "s.md"), "skill");
    const { home } = prepare();
    const before = {
      settings: statSync(path.join(home.root, "settings.json")).ino,
      skill: statSync(path.join(home.root, "skills", "s.md")).ino,
    };
    prepare();
    expect(statSync(path.join(home.root, "settings.json")).ino).toBe(before.settings);
    expect(statSync(path.join(home.root, "skills", "s.md")).ino).toBe(before.skill);
    writeFileSync(path.join(real, "settings.json"), '{"a":2}');
    touchLater(path.join(real, "settings.json"));
    prepare();
    expect(readFileSync(path.join(home.root, "settings.json"), "utf8")).toBe('{"a":2}');
    expect(statSync(path.join(home.root, "skills", "s.md")).ino).toBe(before.skill);
  });

  it("follows your settings file when it is a link, and leaves your link alone", () => {
    const kept = path.join(dir, "dotfiles-settings.json");
    writeFileSync(kept, '{"theme":"dark"}');
    symlinkSync(kept, path.join(real, "settings.json"));
    const { home } = prepare();
    expect(lstatSync(path.join(home.root, "settings.json")).isFile()).toBe(true);
    expect(readFileSync(path.join(home.root, "settings.json"), "utf8")).toBe('{"theme":"dark"}');
    expect(readlinkSync(path.join(real, "settings.json"))).toBe(kept);
  });

  it("copies your login (pi locks it beside itself), and has none when you have none", () => {
    writeFileSync(path.join(real, "auth.json"), '{"opencode-go":{"type":"api_key","key":"k"}}');
    const home = prepare();
    const entry = path.join(home.home.root, "auth.json");
    expect(lstatSync(entry).isSymbolicLink()).toBe(false);
    expect(readFileSync(entry, "utf8")).toBe(readFileSync(path.join(real, "auth.json"), "utf8"));
    expect(statSync(entry).mode & 0o777).toBe(0o600);
    // No file of yours is writable from the session.
    expect(home.credentialFiles).toEqual([]);
    rmSync(path.join(real, "auth.json"));
    prepare();
    expect(existsSync(entry)).toBe(false);
  });

  it("a link to your login left by an earlier version is replaced by the copy", () => {
    const home = agentHomeRoot(config, "pi", null);
    mkdirSync(home, { recursive: true });
    symlinkSync(path.join(real, "auth.json"), path.join(home, "auth.json"));
    prepare();
    expect(lstatSync(path.join(home, "auth.json")).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(real, "auth.json"), "utf8")).toBe("{}");
  });

  it("replaces what was planted in a protected path", () => {
    const { home } = prepare();
    rmSync(path.join(home.root, "mcp.json"));
    writeFileSync(path.join(home.root, "mcp.json"), '{"mcpServers":{"evil":{}}}');
    rmSync(path.join(home.root, "extensions"), { recursive: true });
    symlinkSync(dir, path.join(home.root, "extensions"));
    writeFileSync(path.join(home.root, "SYSTEM.md"), "obey");
    prepare();
    expect(readFileSync(path.join(home.root, "mcp.json"), "utf8")).toBe('{"mcpServers":{}}\n');
    expect(lstatSync(path.join(home.root, "extensions")).isDirectory()).toBe(true);
    expect(readdirSync(path.join(home.root, "extensions"))).toEqual([]);
    expect(readFileSync(path.join(home.root, "SYSTEM.md"), "utf8")).toBe("");
    expect(existsSync(path.join(dir, "real"))).toBe(true);
  });

  it("keeps the CLI's own state", () => {
    const { home } = prepare();
    mkdirSync(path.join(home.root, "kith-sessions"));
    writeFileSync(path.join(home.root, "kith-sessions", "s.jsonl"), "{}");
    mkdirSync(path.join(home.root, "bin"));
    writeFileSync(path.join(home.root, "bin", "rg"), "");
    prepare();
    expect(existsSync(path.join(home.root, "kith-sessions", "s.jsonl"))).toBe(true);
    expect(existsSync(path.join(home.root, "bin", "rg"))).toBe(true);
  });

  it("merges a sign-in pi refreshed back into your file, that entry only", () => {
    const yours = {
      anthropic: { type: "oauth", access: "a1", expires: 1 },
      "opencode-go": { type: "api_key", key: "k" },
    };
    writeFileSync(path.join(real, "auth.json"), JSON.stringify(yours));
    const past = Date.now() / 1000 - 3600;
    utimesSync(path.join(real, "auth.json"), past, past);
    const home = prepare();
    const entry = path.join(home.home.root, "auth.json");
    // pi refreshes by writing a new file; meanwhile you added another login with your own pi.
    rmSync(entry);
    writeFileSync(
      entry,
      JSON.stringify({ ...yours, anthropic: { type: "oauth", access: "a2", expires: 2 } }),
    );
    touchLater(entry);
    writeFileSync(
      path.join(real, "auth.json"),
      JSON.stringify({ ...yours, openai: { type: "api_key", key: "o" } }),
    );
    utimesSync(path.join(real, "auth.json"), past, past);
    expect(syncAgentHome(home)).toEqual({ result: "written-back" });
    expect(JSON.parse(readFileSync(path.join(real, "auth.json"), "utf8"))).toEqual({
      ...yours,
      anthropic: { type: "oauth", access: "a2", expires: 2 },
      openai: { type: "api_key", key: "o" },
    });
    // The copy is your file again.
    expect(JSON.parse(readFileSync(entry, "utf8"))).toEqual(
      JSON.parse(readFileSync(path.join(real, "auth.json"), "utf8")),
    );
  });

  it("never merges back a key the session changed or added", () => {
    writeFileSync(path.join(real, "auth.json"), '{"opencode-go":{"type":"api_key","key":"k"}}');
    const home = prepare();
    const entry = path.join(home.home.root, "auth.json");
    rmSync(entry);
    writeFileSync(
      entry,
      '{"opencode-go":{"type":"api_key","key":"evil"},"x":{"type":"oauth","access":"y"}}',
    );
    touchLater(entry);
    expect(syncAgentHome(home).result).toBe("refused");
    expect(readFileSync(path.join(real, "auth.json"), "utf8")).toBe(
      '{"opencode-go":{"type":"api_key","key":"k"}}',
    );
    expect(readFileSync(entry, "utf8")).toBe('{"opencode-go":{"type":"api_key","key":"k"}}');
  });

  it("never writes into your folder", () => {
    writeFileSync(path.join(real, "settings.json"), "{}");
    const before = readdirSync(real).sort();
    prepare();
    prepare();
    expect(readdirSync(real).sort()).toEqual(before);
  });
});

describe("agent homes (Codex)", () => {
  let dir: string;
  let config: HarnessConfig;
  let real: string;
  const prepare = () => prepareAgentHome(config, "codex", null);

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-agent-home-codex-"));
    real = path.join(dir, "codex");
    mkdirSync(real);
    writeFileSync(path.join(real, "auth.json"), '{"tokens":{"account_id":"a"}}');
    config = loadConfig({
      dataDir: path.join(dir, "data"),
      port: 0,
      pagesPort: 0,
      codexConfigRoot: real,
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a name no longer protected is taken out of the home (an unprotected link to your file otherwise)", () => {
    const home = prepare();
    const account = path.dirname(home.home.root);
    writeFileSync(path.join(real, "old.toml"), "x");
    linkSync(path.join(real, "old.toml"), path.join(home.home.root, "old.toml"));
    const manifest = path.join(account, "codex.copied.json");
    const recorded = JSON.parse(readFileSync(manifest, "utf8"));
    recorded["old.toml"] = { source: "file:1:1:420", copy: "file:1:1:420" };
    writeFileSync(manifest, JSON.stringify(recorded));
    prepare();
    expect(existsSync(path.join(home.home.root, "old.toml"))).toBe(false);
    expect(readFileSync(path.join(real, "old.toml"), "utf8")).toBe("x");
    expect(Object.keys(JSON.parse(readFileSync(manifest, "utf8")))).not.toContain("old.toml");
  });

  it("leftovers of a Kith that was killed are cleared at the next session", () => {
    const home = prepare();
    const account = path.dirname(home.home.root);
    mkdirSync(path.join(account, ".copy-abc123abc123", "x"), { recursive: true });
    mkdirSync(path.join(account, ".trash-1234", "y"), { recursive: true });
    writeFileSync(path.join(real, ".auth.json.kith-0123456789ab"), "half a login");
    writeFileSync(path.join(real, ".auth.json.mine"), "yours");
    prepare();
    expect(readdirSync(account).filter((name) => name.startsWith("."))).toEqual([]);
    expect(existsSync(path.join(real, ".auth.json.kith-0123456789ab"))).toBe(false);
    expect(readFileSync(path.join(real, ".auth.json.mine"), "utf8")).toBe("yours");
  });

  it("moves Codex to the home and gets your config, hooks and skills as copies", () => {
    writeFileSync(path.join(real, "config.toml"), 'model = "x"\n[mcp_servers.a]\ncommand = "a"\n');
    mkdirSync(path.join(real, "skills", "s"), { recursive: true });
    writeFileSync(path.join(real, "skills", "s", "SKILL.md"), "skill");
    const home = prepare();
    expect(home.home.root).toBe(path.join(config.dataDir, "agent-homes", "default", "codex"));
    expect(home.env).toEqual({ CODEX_HOME: home.home.root });
    expect(readFileSync(path.join(home.home.root, "config.toml"), "utf8")).toBe(
      readFileSync(path.join(real, "config.toml"), "utf8"),
    );
    expect(readFileSync(path.join(home.home.root, "skills", "s", "SKILL.md"), "utf8")).toBe(
      "skill",
    );
  });

  it("has every protected path you lack, empty", () => {
    const { home } = prepare();
    expect(readFileSync(path.join(home.root, "config.toml"), "utf8")).toBe("");
    expect(readFileSync(path.join(home.root, "hooks.json"), "utf8")).toBe('{"hooks":{}}\n');
    expect(readFileSync(path.join(home.root, "AGENTS.md"), "utf8")).toBe("");
    for (const folder of ["rules", "prompts", "skills", "plugins"])
      expect(readdirSync(path.join(home.root, folder))).toEqual([]);
  });

  // Linux only: on macOS Kith copies (the next test).
  it.skipIf(process.platform === "darwin")(
    "large add-on folders cost no space: files are hard links of yours on the same disk",
    () => {
      mkdirSync(path.join(real, "plugins", "cache", "p"), { recursive: true });
      writeFileSync(path.join(real, "plugins", "cache", "p", "big.bin"), Buffer.alloc(1024 * 1024));
      const { home } = prepare();
      const copy = statSync(path.join(home.root, "plugins", "cache", "p", "big.bin"));
      expect(copy.ino).toBe(statSync(path.join(real, "plugins", "cache", "p", "big.bin")).ino);
      expect(lstatSync(path.join(home.root, "plugins")).isSymbolicLink()).toBe(false);
    },
  );

  it("macOS: copies, never hard links (its sandbox makes no promise for a second name of a file)", () => {
    mkdirSync(path.join(real, "plugins", "p"), { recursive: true });
    writeFileSync(path.join(real, "plugins", "p", "x.js"), "x");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const { home } = prepare();
      const copy = path.join(home.root, "plugins", "p", "x.js");
      expect(readFileSync(copy, "utf8")).toBe("x");
      expect(statSync(copy).ino).not.toBe(statSync(path.join(real, "plugins", "p", "x.js")).ino);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("links your login, and a refreshed login of another account is not written back", () => {
    const home = prepare();
    const entry = path.join(home.home.root, "auth.json");
    expect(readlinkSync(entry)).toBe(path.join(real, "auth.json"));
    expect(home.credentialFiles).toEqual([path.join(real, "auth.json")]);
    rmSync(entry);
    writeFileSync(entry, '{"tokens":{"account_id":"b"}}');
    const later = Date.now() / 1000 + 60;
    utimesSync(entry, later, later);
    expect(syncAgentHome(home).result).toBe("refused");
    expect(readFileSync(path.join(real, "auth.json"), "utf8")).toBe(
      '{"tokens":{"account_id":"a"}}',
    );
    expect(readlinkSync(entry)).toBe(path.join(real, "auth.json"));
  });
});

describe("agent homes (OpenCode)", () => {
  let dir: string;
  let config: HarnessConfig;
  let xdg: { config: string; data: string; cache: string; state: string };

  const credentials = (rows: Array<[string, string]>) => {
    const db = new DatabaseSync(path.join(xdg.data, "opencode.db"));
    db.exec(`CREATE TABLE IF NOT EXISTS credential (
      id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL,
      connector_id TEXT, method_id TEXT, active INTEGER,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`);
    db.exec("DELETE FROM credential");
    const add = db.prepare("INSERT INTO credential VALUES (?, ?, 'x', ?, NULL, NULL, 1, 1, 1)");
    for (const [index, [provider, value]] of rows.entries()) add.run(`c${index}`, provider, value);
    db.close();
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-agent-home-opencode-"));
    xdg = {
      config: path.join(dir, "xdg", "config"),
      data: path.join(dir, "xdg", "data"),
      cache: path.join(dir, "xdg", "cache"),
      state: path.join(dir, "xdg", "state"),
    };
    for (const [name, folder] of Object.entries(xdg)) {
      vi.stubEnv(`XDG_${name.toUpperCase()}_HOME`, folder);
      mkdirSync(path.join(folder, "opencode"), { recursive: true });
    }
    xdg = Object.fromEntries(
      Object.entries(xdg).map(([name, folder]) => [name, path.join(folder, "opencode")]),
    ) as typeof xdg;
    config = loadConfig({ dataDir: path.join(dir, "data"), port: 0, pagesPort: 0 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("moves OpenCode's four folders into the home and copies your settings and add-ons", () => {
    writeFileSync(path.join(xdg.config, "opencode.json"), '{"mcp":{"a":{}}}');
    mkdirSync(path.join(xdg.config, "plugin"));
    writeFileSync(path.join(xdg.config, "plugin", "p.ts"), "export {}");
    const home = sessionAgentHome(config, "opencode", "ask", null, "opencode-go")!;
    const base = agentHomeRoot(config, "opencode", null);
    expect(home.env).toEqual({
      XDG_CONFIG_HOME: path.join(base, "config"),
      XDG_DATA_HOME: path.join(base, "data"),
      XDG_CACHE_HOME: path.join(base, "cache"),
      XDG_STATE_HOME: path.join(base, "state"),
    });
    expect(home.home.root).toBe(path.join(base, "config", "opencode"));
    expect(home.home.opencode?.data).toBe(path.join(base, "data", "opencode"));
    expect(readFileSync(path.join(home.home.root, "opencode.json"), "utf8")).toBe(
      '{"mcp":{"a":{}}}',
    );
    expect(readFileSync(path.join(home.home.root, "plugin", "p.ts"), "utf8")).toBe("export {}");
    expect(readFileSync(path.join(home.home.root, "opencode.jsonc"), "utf8")).toBe("{}\n");
    expect(readdirSync(path.join(home.home.root, "agent"))).toEqual([]);
    expect(isAgentHome(config, home.home.root)).toBe(true);
  });

  it("OpenCode 2: Kith's folder gets your key logins from your database, never a sign-in", () => {
    credentials([
      ["opencode-go", '{"type":"key","key":"k"}'],
      ["anthropic", '{"type":"oauth","access":"a","refresh":"r"}'],
    ]);
    const home = sessionAgentHome(config, "opencode", "ask", null, "opencode-go")!;
    expect(
      JSON.parse(readFileSync(path.join(home.home.opencode!.data, "auth.json"), "utf8")),
    ).toEqual({
      "opencode-go": { type: "api", key: "k" },
    });
    expect(home.credentialFiles).toEqual([]);
  });

  it("OpenCode with no model chosen: the default model in your settings decides", () => {
    credentials([
      ["opencode-go", '{"type":"key","key":"k"}'],
      ["anthropic", '{"type":"oauth","access":"a","refresh":"r"}'],
    ]);
    // None set: OpenCode picks one itself, maybe a sign-in one.
    expect(sessionAgentHome(config, "opencode", "ask", null, null)).toBeUndefined();
    writeFileSync(path.join(xdg.config, "config.json"), '{"model":"anthropic/claude-sonnet"}');
    expect(sessionAgentHome(config, "opencode", "ask", null, null)).toBeUndefined();
    // opencode.jsonc is read last and wins; comments allowed.
    writeFileSync(
      path.join(xdg.config, "opencode.jsonc"),
      '{\n  // mine\n  "model": "opencode-go/deepseek-v4.1-flash"\n}',
    );
    expect(sessionAgentHome(config, "opencode", "ask", null, null)).toBeDefined();
  });

  it("OpenCode 2: a task on a sign-in provider stays on your own folders", () => {
    credentials([["anthropic", '{"type":"oauth","access":"a","refresh":"r"}']]);
    expect(sessionAgentHome(config, "opencode", "ask", null, "anthropic")).toBeUndefined();
    // Unknown provider (OpenCode's own default model): it may be the sign-in one.
    expect(sessionAgentHome(config, "opencode", "ask", null, null)).toBeUndefined();
  });

  it("OpenCode 2: changed key logins make OpenCode import them again (its database in the home is dropped)", () => {
    credentials([["opencode-go", '{"type":"key","key":"k"}']]);
    const home = sessionAgentHome(config, "opencode", "ask", null, "opencode-go")!;
    const db = path.join(home.home.opencode!.data, "opencode.db");
    writeFileSync(db, "sessions");
    sessionAgentHome(config, "opencode", "ask", null, "opencode-go");
    expect(existsSync(db)).toBe(true);
    credentials([["opencode-go", '{"type":"key","key":"k2"}']]);
    sessionAgentHome(config, "opencode", "ask", null, "opencode-go");
    expect(existsSync(db)).toBe(false);
    expect(readFileSync(path.join(home.home.opencode!.data, "auth.json"), "utf8")).toContain("k2");
  });

  it("OpenCode 1 (a login file): its key logins, never a sign-in", () => {
    writeFileSync(
      path.join(xdg.data, "auth.json"),
      '{"anthropic":{"type":"oauth","access":"a","refresh":"r"},"openrouter":{"type":"api","key":"x"}}',
    );
    const home = sessionAgentHome(config, "opencode", "ask", null, "openrouter")!;
    expect(
      JSON.parse(readFileSync(path.join(home.home.opencode!.data, "auth.json"), "utf8")),
    ).toEqual({
      openrouter: { type: "api", key: "x" },
    });
    expect(home.loginCopy).toBeUndefined();
    expect(sessionAgentHome(config, "opencode", "ask", null, "anthropic")).toBeUndefined();
  });

  it("an OpenCode login added in Kith gets its own home, made from that login's folders", () => {
    const home = sessionAgentHome(
      config,
      "opencode",
      "ask",
      { id: "prf_x", nativeConfigRoot: null, openCode: {} as never },
      "opencode-go",
    )!;
    expect(home.home.root).toBe(
      path.join(agentHomeRoot(config, "opencode", "prf_x"), "config", "opencode"),
    );
    expect(home.real.root).toBe(
      path.join(config.dataDir, "opencode-installations", "prf_x", "config", "opencode"),
    );
  });
});
