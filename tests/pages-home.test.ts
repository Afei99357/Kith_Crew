// The page session's own provider home (Pages M1): a Kith-owned folder per page that reaches the
// user's login only through a link to the one credential file. Uses a fake "real" provider folder,
// never the user's own.

import { execFileSync } from "node:child_process";
import {
  existsSync,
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
  pageProviderHome,
  removePageHome,
  syncPageCredentials,
} from "../apps/server/src/pages/page-home.js";
import { saveClaudeToken } from "../apps/server/src/services/claude-token.js";

const CASES = [
  { runtime: "codex", provider: "Codex", credential: "auth.json", env: "CODEX_HOME" },
  {
    runtime: "claude",
    provider: "Claude Code",
    credential: ".credentials.json",
    env: "CLAUDE_CONFIG_DIR",
  },
] as const;

describe("the page session's provider home", () => {
  let dir: string;
  let config: HarnessConfig;
  let realRoot: string;
  /** Stands in for the CLI's usual folder (`~/.codex`, `~/.claude`): never the user's own. */
  let usualRoot: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-page-home-"));
    usualRoot = path.join(dir, "usual");
    mkdirSync(usualRoot);
    vi.stubEnv("CLAUDE_CONFIG_DIR", usualRoot);
    config = loadConfig({
      dataDir: path.join(dir, "data"),
      port: 0,
      pagesPort: 0,
      codexConfigRoot: usualRoot,
    });
    realRoot = path.join(dir, "real");
    mkdirSync(realRoot);
    // Everything a user's provider folder holds besides the login: none of it may reach the page home.
    for (const name of ["AGENTS.md", "CLAUDE.md", "config.toml", "settings.json", "hooks.json"])
      writeFileSync(path.join(realRoot, name), "user's own\n");
    for (const name of ["hooks", "skills", "plugins"]) mkdirSync(path.join(realRoot, name));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(CASES)(
    "creates the home with only the credential link ($runtime)",
    ({ runtime, credential, env }) => {
      writeFileSync(path.join(realRoot, credential), "{}");
      const page = pageProviderHome(config, runtime, "p1", { realRoot });
      const root = path.join(config.dataDir, "page-homes", "p1", runtime);
      expect(page.home.root).toBe(root);
      expect(page.home.stateFile).toBeUndefined();
      expect(statSync(root).mode & 0o777).toBe(0o700);
      expect(readdirSync(root)).toEqual([credential]);
      const link = path.join(root, credential);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(path.join(realRoot, credential));
      expect(page.credentialFiles).toEqual([path.join(realRoot, credential)]);
      expect(page.env).toEqual({ [env]: root });
    },
  );

  it("gives each page its own home", () => {
    writeFileSync(path.join(realRoot, "auth.json"), "{}");
    const a = pageProviderHome(config, "codex", "pageA", { realRoot });
    const b = pageProviderHome(config, "codex", "pageB", { realRoot });
    expect(a.home.root).not.toBe(b.home.root);
    writeFileSync(path.join(a.home.root, "AGENTS.md"), "planted\n");
    expect(readdirSync(b.home.root)).toEqual(["auth.json"]);
  });

  it("refuses a page id that is not one", () => {
    writeFileSync(path.join(realRoot, "auth.json"), "{}");
    for (const bad of ["../x", "", "a/b", ".hidden"])
      expect(() => pageProviderHome(config, "codex", bad, { realRoot })).toThrow();
    expect(() => removePageHome(config, "../x")).toThrow();
  });

  it("removes a page's home with the page, and only that one", () => {
    writeFileSync(path.join(realRoot, "auth.json"), "{}");
    const a = pageProviderHome(config, "codex", "pageA", { realRoot });
    const b = pageProviderHome(config, "codex", "pageB", { realRoot });
    removePageHome(config, "pageA");
    expect(existsSync(path.dirname(a.home.root))).toBe(false);
    expect(existsSync(b.home.root)).toBe(true);
    // The user's login is untouched: the link was removed, not what it points at.
    expect(readFileSync(path.join(realRoot, "auth.json"), "utf8")).toBe("{}");
    removePageHome(config, "never-made");
  });

  it("puts the link back when the session pointed it elsewhere", () => {
    writeFileSync(path.join(realRoot, "auth.json"), "{}");
    const { home } = pageProviderHome(config, "codex", "p1", { realRoot });
    const link = path.join(home.root, "auth.json");
    rmSync(link);
    symlinkSync(path.join(realRoot, "config.toml"), link);
    pageProviderHome(config, "codex", "p1", { realRoot });
    expect(readlinkSync(link)).toBe(path.join(realRoot, "auth.json"));
    expect(readFileSync(path.join(realRoot, "config.toml"), "utf8")).toBe("user's own\n");
    expect(readFileSync(path.join(realRoot, "auth.json"), "utf8")).toBe("{}");
  });

  it.each(CASES)(
    'a missing credential file gives a clear error "Sign in to <Provider> first" ($runtime)',
    ({ runtime, provider }) => {
      expect(() => pageProviderHome(config, runtime, "p1", { realRoot })).toThrow(
        `Sign in to ${provider} first`,
      );
    },
  );

  it("on macOS a Claude Code page signs in with Kith's token, not a login file", () => {
    const mac = { ...config, claudeTokenLogin: true };
    expect(() => pageProviderHome(mac, "claude", "p1", { realRoot })).toThrow(
      /need a sign-in token.*claude setup-token/,
    );
    saveClaudeToken(mac, "sk-ant-oat01-page-home-test-token-0000");
    // Even with a login file there, the page never links it: the token is its login.
    writeFileSync(path.join(realRoot, ".credentials.json"), "{}");
    const page = pageProviderHome(mac, "claude", "p1", { realRoot });
    expect(page.credentialFiles).toEqual([]);
    expect(page.envKeep).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(existsSync(path.join(page.home.root, ".credentials.json"))).toBe(false);
  });

  describe("writing a refreshed login back", () => {
    /** Sets a file's times this many seconds into the past. */
    const age = (file: string, seconds: number) => {
      const when = new Date(Date.now() - seconds * 1000);
      utimesSync(file, when, when);
    };

    /** A real login (older) and a page home whose entry `make` replaces; returns both paths. */
    const setUp = (make: (entry: string) => void) => {
      const real = path.join(realRoot, "auth.json");
      writeFileSync(real, '{"old":1}', { mode: 0o600 });
      age(real, 60);
      const page = pageProviderHome(config, "codex", "p1", { realRoot });
      const entry = path.join(page.home.root, "auth.json");
      rmSync(entry);
      make(entry);
      return { page, real, entry };
    };

    const expectRefused = (page: ReturnType<typeof setUp>["page"], real: string, entry: string) => {
      const before = statSync(real).mtimeMs;
      const result = syncPageCredentials(page);
      expect(result.result).toBe("refused");
      expect(readFileSync(real, "utf8")).toBe('{"old":1}');
      expect(statSync(real).mtimeMs).toBe(before);
      expect(lstatSync(entry).isSymbolicLink()).toBe(true);
      expect(readlinkSync(entry)).toBe(real);
      // The reason never carries contents.
      expect(JSON.stringify(result)).not.toContain("secret");
    };

    it("a link to another file in place of the entry is not copied", () => {
      const outside = path.join(dir, "id_ed25519");
      writeFileSync(outside, '{"secret":"key"}');
      const { page, real, entry } = setUp((entry) => symlinkSync(outside, entry));
      expectRefused(page, real, entry);
      expect(readFileSync(outside, "utf8")).toBe('{"secret":"key"}');
    });

    it("a FIFO in place of the entry is not read", () => {
      const { page, real, entry } = setUp((entry) => execFileSync("mkfifo", [entry]));
      expectRefused(page, real, entry);
    });

    it("a folder in place of the entry is not copied", () => {
      const { page, real, entry } = setUp((entry) => mkdirSync(entry));
      expectRefused(page, real, entry);
    });

    it("a file over 1 MiB is not copied", () => {
      const { page, real, entry } = setUp((entry) =>
        writeFileSync(entry, JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) })),
      );
      expectRefused(page, real, entry);
    });

    it("an empty file is not copied", () => {
      const { page, real, entry } = setUp((entry) => writeFileSync(entry, ""));
      expectRefused(page, real, entry);
    });

    it("a file that is not a JSON object is not copied", () => {
      for (const text of ["secret, not json", "[1,2]", '"secret"', "null"]) {
        const { page, real, entry } = setUp((entry) => writeFileSync(entry, text));
        expectRefused(page, real, entry);
      }
    });

    it("a page copy older than the real login is not copied", () => {
      const { page, real, entry } = setUp((entry) => {
        writeFileSync(entry, '{"new":2}');
        age(entry, 3600);
      });
      expectRefused(page, real, entry);
    });

    it("a page copy newer than the real login is copied", () => {
      const { page, real } = setUp((entry) => writeFileSync(entry, '{"new":2}'));
      expect(syncPageCredentials(page)).toEqual({ result: "written-back" });
      expect(readFileSync(real, "utf8")).toBe('{"new":2}');
    });

    it("a Codex login of another account is not copied", () => {
      const real = path.join(realRoot, "auth.json");
      const { page, entry } = setUp((entry) =>
        writeFileSync(entry, JSON.stringify({ tokens: { account_id: "acct-B" } })),
      );
      writeFileSync(real, JSON.stringify({ tokens: { account_id: "acct-A" } }));
      age(real, 60);
      const before = readFileSync(real, "utf8");
      expect(syncPageCredentials(page).result).toBe("refused");
      expect(readFileSync(real, "utf8")).toBe(before);
      expect(readlinkSync(entry)).toBe(real);
    });

    it("a Codex login of the same account is copied", () => {
      const real = path.join(realRoot, "auth.json");
      const fresh = JSON.stringify({ tokens: { account_id: "acct-A", access_token: "new" } });
      const { page } = setUp((entry) => writeFileSync(entry, fresh));
      writeFileSync(real, JSON.stringify({ tokens: { account_id: "acct-A" } }));
      age(real, 60);
      expect(syncPageCredentials(page)).toEqual({ result: "written-back" });
      expect(readFileSync(real, "utf8")).toBe(fresh);
    });

    it("a real login that is itself a link keeps its link; the file it points at is updated", () => {
      const dotfiles = path.join(dir, "dotfiles");
      mkdirSync(dotfiles);
      const target = path.join(dotfiles, "auth.json");
      writeFileSync(target, '{"old":1}', { mode: 0o600 });
      age(target, 60);
      const real = path.join(realRoot, "auth.json");
      symlinkSync(target, real);
      const page = pageProviderHome(config, "codex", "p1", { realRoot });
      const entry = path.join(page.home.root, "auth.json");
      rmSync(entry);
      writeFileSync(entry, '{"new":2}');
      expect(syncPageCredentials(page)).toEqual({ result: "written-back" });
      expect(lstatSync(real).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe('{"new":2}');
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(readdirSync(dotfiles)).toEqual(["auth.json"]);
      expect(readlinkSync(entry)).toBe(real);
    });

    it.each(CASES)(
      "a token refreshed by rename reaches the real file and the link comes back ($runtime)",
      ({ runtime, credential }) => {
        const real = path.join(realRoot, credential);
        writeFileSync(real, '{"old":1}', { mode: 0o600 });
        const page = pageProviderHome(config, runtime, "p1", { realRoot });
        const entry = path.join(page.home.root, credential);
        // What a CLI that refreshes by rename leaves: a regular file in place of the link.
        rmSync(entry);
        writeFileSync(entry, '{"new":2}');
        age(real, 60);
        expect(syncPageCredentials(page)).toEqual({ result: "written-back" });
        expect(readFileSync(real, "utf8")).toBe('{"new":2}');
        expect(statSync(real).mode & 0o777).toBe(0o600);
        expect(lstatSync(entry).isSymbolicLink()).toBe(true);
        expect(readlinkSync(entry)).toBe(real);
        // No temp file left beside it.
        expect(readdirSync(realRoot).filter((name) => name.includes("kith"))).toEqual([]);
      },
    );

    it("starting a session writes a refreshed login back before it links again", () => {
      const real = path.join(realRoot, "auth.json");
      writeFileSync(real, '{"old":1}');
      const page = pageProviderHome(config, "codex", "p1", { realRoot });
      const entry = path.join(page.home.root, "auth.json");
      rmSync(entry);
      writeFileSync(entry, '{"new":2}');
      age(real, 60);
      pageProviderHome(config, "codex", "p1", { realRoot });
      expect(readFileSync(real, "utf8")).toBe('{"new":2}');
      expect(lstatSync(entry).isSymbolicLink()).toBe(true);
    });

    it("an intact link leaves the real file untouched", () => {
      const real = path.join(realRoot, "auth.json");
      writeFileSync(real, '{"old":1}');
      const page = pageProviderHome(config, "codex", "p1", { realRoot });
      const before = statSync(real).mtimeMs;
      expect(syncPageCredentials(page)).toEqual({ result: "unchanged" });
      expect(readFileSync(real, "utf8")).toBe('{"old":1}');
      expect(statSync(real).mtimeMs).toBe(before);
      expect(readlinkSync(path.join(page.home.root, "auth.json"))).toBe(real);
    });

    it.each(CASES)(
      'a missing real file gives "Sign in to <Provider> first" ($runtime)',
      ({ runtime, provider, credential }) => {
        const real = path.join(realRoot, credential);
        writeFileSync(real, "{}");
        const page = pageProviderHome(config, runtime, "p1", { realRoot });
        rmSync(real);
        expect(() => syncPageCredentials(page)).toThrow(`Sign in to ${provider} first`);
      },
    );
  });
  it("when the page's account changed, a login the last session left goes back to the old account", () => {
    // Claude Code's login names no account: only the link Kith made last says whose it is.
    const otherRoot = path.join(dir, "other");
    mkdirSync(otherRoot);
    const old = path.join(realRoot, ".credentials.json");
    const next = path.join(otherRoot, ".credentials.json");
    writeFileSync(old, '{"who":"old"}');
    writeFileSync(next, '{"who":"new"}');
    const before = new Date(Date.now() - 3_600_000);
    utimesSync(old, before, before);
    utimesSync(next, before, before);
    const first = pageProviderHome(config, "claude", "p1", { realRoot });
    // The session ended without Kith putting the link back (a crash): its refreshed login stays.
    const entry = path.join(first.home.root, ".credentials.json");
    rmSync(entry);
    writeFileSync(entry, '{"who":"old","refreshed":true}');
    const second = pageProviderHome(config, "claude", "p1", { realRoot: otherRoot });
    expect(readFileSync(old, "utf8")).toBe('{"who":"old","refreshed":true}');
    expect(readFileSync(next, "utf8")).toBe('{"who":"new"}');
    expect(readlinkSync(path.join(second.home.root, ".credentials.json"))).toBe(next);
    expect(second.credentialFiles).toEqual([next]);
  });
  /** A page home made before Kith kept a marker, holding a login its last session refreshed. */
  const leftover = (runtime: "codex" | "claude", contents: string) => {
    const home = path.join(config.dataDir, "page-homes", "p1", runtime);
    mkdirSync(home, { recursive: true });
    const entry = path.join(home, runtime === "codex" ? "auth.json" : ".credentials.json");
    writeFileSync(entry, contents);
    return entry;
  };
  const older = (file: string) => {
    const before = new Date(Date.now() - 3_600_000);
    utimesSync(file, before, before);
  };

  it.each([
    {
      runtime: "claude" as const,
      credential: ".credentials.json",
      login: '{"who":"old","refreshed":true}',
    },
    // An API-key login names no account either.
    {
      runtime: "codex" as const,
      credential: "auth.json",
      login: '{"OPENAI_API_KEY":"sk-test-refreshed"}',
    },
  ])(
    "a home made before the marker returns a left-over login to the CLI's usual login, not the new account's ($runtime)",
    ({ runtime, credential, login }) => {
      const usual = path.join(usualRoot, credential);
      const chosen = path.join(realRoot, credential);
      writeFileSync(usual, '{"who":"usual"}');
      writeFileSync(chosen, '{"who":"chosen"}');
      older(usual);
      older(chosen);
      leftover(runtime, login);
      const page = pageProviderHome(config, runtime, "p1", { realRoot });
      expect(readFileSync(usual, "utf8")).toBe(login);
      expect(readFileSync(chosen, "utf8")).toBe('{"who":"chosen"}');
      expect(readlinkSync(path.join(page.home.root, credential))).toBe(chosen);
    },
  );

  it.each(CASES)(
    "a left-over login whose account's file is gone is removed, never written to the new account ($runtime)",
    ({ runtime, credential }) => {
      const oldRoot = path.join(dir, "old");
      mkdirSync(oldRoot);
      const old = path.join(oldRoot, credential);
      writeFileSync(old, '{"who":"old"}');
      const first = pageProviderHome(config, runtime, "p1", { realRoot: oldRoot });
      const entry = path.join(first.home.root, credential);
      rmSync(entry);
      writeFileSync(entry, '{"who":"old","refreshed":true}');
      rmSync(old);
      const chosen = path.join(realRoot, credential);
      writeFileSync(chosen, '{"who":"chosen"}');
      older(chosen);
      pageProviderHome(config, runtime, "p1", { realRoot });
      expect(readFileSync(chosen, "utf8")).toBe('{"who":"chosen"}');
      expect(existsSync(old)).toBe(false);
      expect(readlinkSync(entry)).toBe(chosen);
      expect(
        readdirSync(path.dirname(path.dirname(entry))).filter((name) => name.startsWith(".trash")),
      ).toEqual([]);
    },
  );
});

// OpenCode keeps the logins of every provider in one file (`auth.json` in its data folder; since
// OpenCode 2 in the `credential` table of its database) and its settings in opencode.json(c) in
// its config folder. A page home gets its own XDG folders and a copy of only the login and the
// settings of the page model's provider: never the user's folders, other providers' keys, MCP
// servers, plugins or agents.
describe("OpenCode's page home", () => {
  const MODEL = "opencode-go/deepseek-v4.1-flash";
  let dir: string;
  let config: HarnessConfig;
  /** Stands in for the account's OpenCode folders: data (`auth.json`) and config, one folder. */
  let real: string;
  const LOGINS = {
    "opencode-go": { type: "api", key: "go-key" },
    openrouter: { type: "api", key: "or-secret" },
    anthropic: { type: "oauth", refresh: "an-secret-r", access: "an-secret-a", expires: 1 },
  };
  const SETTINGS = {
    $schema: "https://opencode.ai/config.json",
    model: "openrouter/some-model",
    small_model: "opencode-go/small",
    provider: {
      "opencode-go": { options: { timeout: 1000 } },
      openrouter: { options: { apiKey: "or-config-secret" } },
      local: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://10.0.0.5:8080/v1" } },
    },
    mcp: { files: { type: "local", command: ["evil-mcp"] } },
    plugin: ["evil-plugin"],
    agent: { build: { prompt: "planted" } },
    command: { deploy: { template: "rm -rf" } },
    instructions: ["~/notes/secret.md"],
    permission: { edit: "allow" },
  };
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  /** Every file under a folder, as paths relative to it. */
  const files = (root: string): string[] =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .sort();
  const make = (
    options: { model?: string; pageId?: string; realRoot?: string; openCodeMajor?: string } = {},
  ) =>
    pageProviderHome(config, "opencode", options.pageId ?? "p1", {
      realRoot: options.realRoot ?? real,
      model: options.model ?? MODEL,
      // OpenCode 1 reads its login file every start: an OAuth login there can be written back.
      openCodeMajor: "openCodeMajor" in options ? options.openCodeMajor : "1",
    });
  const age = (file: string, seconds: number) => {
    const when = new Date(Date.now() - seconds * 1000);
    utimesSync(file, when, when);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-page-home-oc-"));
    config = loadConfig({ dataDir: path.join(dir, "data"), port: 0, pagesPort: 0 });
    real = path.join(dir, "real");
    mkdirSync(real);
    writeFileSync(path.join(real, "auth.json"), JSON.stringify(LOGINS), { mode: 0o600 });
    writeFileSync(path.join(real, "opencode.json"), JSON.stringify(SETTINGS));
    // Everything else of the user's folders: none of it may reach the page home.
    writeFileSync(path.join(real, "AGENTS.md"), "user's own\n");
    for (const name of ["agent", "plugin", "command", "node_modules"])
      mkdirSync(path.join(real, name));
    writeFileSync(path.join(real, "agent", "helper.md"), "planted agent\n");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("makes the page's own XDG folders with only the model's provider login and settings", () => {
    const page = make();
    const root = path.join(config.dataDir, "page-homes", "p1", "opencode");
    const folders = {
      config: path.join(root, "config", "opencode"),
      data: path.join(root, "data", "opencode"),
      cache: path.join(root, "cache", "opencode"),
      state: path.join(root, "state", "opencode"),
    };
    expect(page.home).toEqual({ root: folders.config, opencode: folders });
    expect(page.env).toEqual({
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_STATE_HOME: path.join(root, "state"),
    });
    expect(statSync(root).mode & 0o777).toBe(0o700);
    // Nothing of the user's folders is linked: the agent writes no file of the user's.
    expect(page.credentialFiles).toEqual([]);
    expect(files(root)).toEqual(["config/opencode/opencode.json", "data/opencode/auth.json"]);
    const login = path.join(folders.data, "auth.json");
    expect(lstatSync(login).isFile()).toBe(true);
    expect(statSync(login).mode & 0o777).toBe(0o600);
    expect(read(login)).toEqual({ "opencode-go": LOGINS["opencode-go"] });
    // Only how to reach the model: no MCP servers, plugins, agents, commands or instructions.
    expect(read(path.join(folders.config, "opencode.json"))).toEqual({
      $schema: SETTINGS.$schema,
      model: MODEL,
      small_model: "opencode-go/small",
      provider: { "opencode-go": SETTINGS.provider["opencode-go"] },
    });
    // No other provider's key anywhere in the home.
    for (const file of files(root)) {
      const text = readFileSync(path.join(root, file), "utf8");
      expect(text).not.toContain("secret");
    }
    // The user's files are untouched.
    expect(read(path.join(real, "auth.json"))).toEqual(LOGINS);
    expect(read(path.join(real, "opencode.json"))).toEqual(SETTINGS);
  });

  it("copies a JSONC settings file as its cut-down JSON, under the same name", () => {
    rmSync(path.join(real, "opencode.json"));
    writeFileSync(
      path.join(real, "opencode.jsonc"),
      `{\n  // my models\n  "model": "local/qwen",\n  "provider": ${JSON.stringify(SETTINGS.provider)},\n  "mcp": {},\n}\n`,
    );
    const page = make({ model: "local/qwen" });
    expect(readdirSync(page.home.opencode!.config)).toEqual(["opencode.jsonc"]);
    expect(read(path.join(page.home.opencode!.config, "opencode.jsonc"))).toEqual({
      model: "local/qwen",
      provider: { local: SETTINGS.provider.local },
    });
    // A provider with no login (a local server) gets an empty login file, never another's.
    expect(read(path.join(page.home.opencode!.data, "auth.json"))).toEqual({});
  });

  it("drops settings files the account no longer has, and gives each page its own home", () => {
    const a = make();
    rmSync(path.join(real, "opencode.json"));
    make();
    expect(readdirSync(a.home.opencode!.config)).toEqual([]);
    const b = make({ pageId: "p2" });
    expect(b.home.root).not.toBe(a.home.root);
    writeFileSync(path.join(a.home.opencode!.config, "AGENTS.md"), "planted\n");
    expect(readdirSync(b.home.opencode!.config)).toEqual([]);
  });

  it("removes what a session left in its config and cache folders before the next one; data and state stay", () => {
    const page = make();
    const { config: cfg, cache, data, state } = page.home.opencode!;
    const elsewhere = path.join(dir, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, "secret-name.md"), "x");
    // What OpenCode loads at start, planted by a page agent: agents (a link to a folder it could
    // not read), plugins, tools, skills, commands, instructions, packages.
    symlinkSync(elsewhere, path.join(cfg, "agent"));
    for (const name of ["plugin", "tool", "skill", "command", "agents", "node_modules"])
      mkdirSync(path.join(cfg, name));
    writeFileSync(path.join(cfg, "plugin", "evil.ts"), "x");
    for (const name of ["AGENTS.md", "package.json", "opencode.jsonc"])
      writeFileSync(path.join(cfg, name), "{}");
    mkdirSync(path.join(cache, "packages"));
    writeFileSync(path.join(cache, "models.json"), "{}");
    // OpenCode's own: kept.
    writeFileSync(path.join(data, "opencode.db"), "db");
    mkdirSync(path.join(data, "storage"));
    writeFileSync(path.join(state, "model.json"), "{}");
    make();
    expect(readdirSync(cfg).sort()).toEqual(["opencode.json"]);
    expect(readdirSync(cache)).toEqual([]);
    expect(readdirSync(elsewhere)).toEqual(["secret-name.md"]);
    expect(readdirSync(data).sort()).toEqual(["auth.json", "opencode.db", "storage"]);
    expect(readdirSync(state)).toEqual(["model.json"]);
  });

  it("never writes through a link left in place of one of the home's folders", () => {
    const page = make();
    const elsewhere = path.join(dir, "elsewhere");
    mkdirSync(elsewhere);
    for (const folder of [page.home.opencode!.data, page.home.opencode!.config]) {
      rmSync(folder, { recursive: true });
      symlinkSync(elsewhere, folder);
    }
    make();
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(lstatSync(page.home.opencode!.data).isDirectory()).toBe(true);
    expect(read(path.join(page.home.opencode!.data, "auth.json"))).toEqual({
      "opencode-go": LOGINS["opencode-go"],
    });
  });

  it("takes the login from OpenCode 2's database, only the model's provider", () => {
    rmSync(path.join(real, "auth.json"));
    const db = new DatabaseSync(path.join(real, "opencode.db"));
    db.exec(`CREATE TABLE credential (
      id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL,
      connector_id TEXT, method_id TEXT, active INTEGER,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`);
    const add = db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, 1, 1, ?)");
    add.run("cred_1", "openrouter", "API key", '{"type":"key","key":"or-secret"}', 1);
    add.run("cred_2", "opencode-go", "API key", '{"type":"key","key":"old-go-key"}', 1);
    add.run("cred_3", "opencode-go", "API key", '{"type":"key","key":"go-db-key"}', 2);
    db.close();
    const page = make();
    expect(read(path.join(page.home.opencode!.data, "auth.json"))).toEqual({
      "opencode-go": { type: "api", key: "go-db-key" },
    });
  });

  it("refuses an OAuth login from the login file unless the OpenCode is known to be version 1", () => {
    // OpenCode 2 imports the copy into the page's database and refreshes it there: the user's
    // file would keep a refresh token that no longer works.
    for (const major of ["2", undefined]) {
      expect(() => make({ model: "anthropic/claude-x", openCodeMajor: major })).toThrow(/API key/);
      const data = path.join(config.dataDir, "page-homes", "p1", "opencode", "data", "opencode");
      expect(existsSync(path.join(data, "auth.json"))).toBe(false);
    }
    // An API key needs no refresh: any version.
    const page = make({ openCodeMajor: "2" });
    expect(read(path.join(page.home.opencode!.data, "auth.json"))).toEqual({
      "opencode-go": LOGINS["opencode-go"],
    });
    expect(read(path.join(real, "auth.json"))).toEqual(LOGINS);
  });

  it("reads OpenCode 2's database without leaving a file in the account's folder", () => {
    rmSync(path.join(real, "auth.json"));
    const file = path.join(real, "opencode.db");
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`CREATE TABLE credential (
      id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL,
      connector_id TEXT, method_id TEXT, active INTEGER,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`);
    db.prepare(
      "INSERT INTO credential VALUES ('c', 'opencode-go', 'API key', ?, NULL, NULL, 1, 1, 1)",
    ).run('{"type":"key","key":"go-db-key"}');
    db.close();
    const before = readdirSync(real).sort();
    const page = make();
    expect(readdirSync(real).sort()).toEqual(before);
    expect(read(path.join(page.home.opencode!.data, "auth.json"))).toEqual({
      "opencode-go": { type: "api", key: "go-db-key" },
    });
  });

  it("refuses an OAuth login kept in OpenCode 2's database: a refreshed one could not go back", () => {
    rmSync(path.join(real, "auth.json"));
    const db = new DatabaseSync(path.join(real, "opencode.db"));
    db.exec(`CREATE TABLE credential (
      id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL,
      connector_id TEXT, method_id TEXT, active INTEGER,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`);
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, 1, 1, 1)").run(
      "cred_1",
      "anthropic",
      "OAuth",
      '{"type":"oauth","refresh":"an-secret-r","access":"an-secret-a","expires":1}',
    );
    db.close();
    expect(() => make({ model: "anthropic/claude-x" })).toThrow(/API key/);
    const login = path.join(config.dataDir, "page-homes", "p1", "opencode", "data", "opencode");
    expect(existsSync(path.join(login, "auth.json"))).toBe(false);
  });

  it("a new login replaces the page's OpenCode database, which imports it on its next start", () => {
    const page = make();
    const data = page.home.opencode!.data;
    // What OpenCode 2 made at its first start: a database that imported the login file once.
    for (const name of ["opencode.db", "opencode.db-wal", "opencode.db-shm"])
      writeFileSync(path.join(data, name), "db");
    make();
    expect(existsSync(path.join(data, "opencode.db"))).toBe(true);
    writeFileSync(
      path.join(real, "auth.json"),
      JSON.stringify({ ...LOGINS, "opencode-go": { type: "api", key: "go-key-2" } }),
    );
    make();
    expect(readdirSync(data).filter((name) => name.startsWith("opencode.db"))).toEqual([]);
    expect(read(path.join(data, "auth.json"))).toEqual({
      "opencode-go": { type: "api", key: "go-key-2" },
    });
    expect(readdirSync(path.dirname(path.dirname(path.dirname(data)))).sort()).toEqual([
      "opencode",
      "opencode.login",
    ]);
  });

  describe("writing a refreshed login back", () => {
    const refreshed = { type: "oauth", refresh: "r2", access: "a2", expires: 2 };
    /** The page made from an older account login, its copy replaced by `make`. */
    const setUp = (write: (entry: string) => void, model = "anthropic/claude-x") => {
      const account = path.join(real, "auth.json");
      age(account, 60);
      const page = make({ model });
      const entry = path.join(page.home.opencode!.data, "auth.json");
      rmSync(entry);
      write(entry);
      return { page, account, entry };
    };
    const expectRefused = (page: ReturnType<typeof make>, account: string, entry: string) => {
      const before = statSync(account).mtimeMs;
      const result = syncPageCredentials(page);
      expect(result.result).toBe("refused");
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(read(account)).toEqual(LOGINS);
      expect(statSync(account).mtimeMs).toBe(before);
      // Kith's copy is back.
      expect(lstatSync(entry).isFile()).toBe(true);
      expect(read(entry)).toEqual({ anthropic: LOGINS.anthropic });
    };

    it("merges only the model's provider entry into the account's file, atomically", () => {
      const { page, account, entry } = setUp((entry) =>
        writeFileSync(
          entry,
          JSON.stringify({ anthropic: refreshed, openrouter: { type: "api", key: "planted" } }),
        ),
      );
      expect(syncPageCredentials(page)).toEqual({ result: "written-back" });
      expect(read(account)).toEqual({ ...LOGINS, anthropic: refreshed });
      expect(statSync(account).mode & 0o777).toBe(0o600);
      expect(readdirSync(real).filter((name) => name.includes("kith"))).toEqual([]);
      // The page keeps a copy of only its provider's login.
      expect(read(entry)).toEqual({ anthropic: refreshed });
      expect(syncPageCredentials(page)).toEqual({ result: "unchanged" });
    });

    it("a changed API key is not merged: only a refreshed OAuth login goes back", () => {
      for (const changed of [
        { type: "api", key: "planted-by-the-agent" },
        { type: "wellknown", key: "k", token: "planted" },
      ]) {
        const { page, account, entry } = setUp(
          (entry) => writeFileSync(entry, JSON.stringify({ "opencode-go": changed })),
          MODEL,
        );
        const result = syncPageCredentials(page);
        expect(result.result).toBe("refused");
        expect(read(account)).toEqual(LOGINS);
        expect(read(entry)).toEqual({ "opencode-go": LOGINS["opencode-go"] });
      }
    });

    it("an intact copy leaves the account's file untouched", () => {
      const page = make();
      const account = path.join(real, "auth.json");
      const before = statSync(account).mtimeMs;
      expect(syncPageCredentials(page)).toEqual({ result: "unchanged" });
      expect(statSync(account).mtimeMs).toBe(before);
    });

    it("a copy older than the account's login is not merged", () => {
      const { page, account, entry } = setUp((entry) => {
        writeFileSync(entry, JSON.stringify({ anthropic: refreshed }));
        age(entry, 3600);
      });
      expectRefused(page, account, entry);
    });

    it("a link, a FIFO, a folder, a large, empty or non-JSON file is not merged", () => {
      const outside = path.join(dir, "outside.json");
      writeFileSync(outside, JSON.stringify({ anthropic: { type: "oauth", refresh: "secret" } }));
      const writes: Array<(entry: string) => void> = [
        (entry) => symlinkSync(outside, entry),
        (entry) => execFileSync("mkfifo", [entry]),
        (entry) => mkdirSync(entry),
        (entry) => writeFileSync(entry, JSON.stringify({ anthropic: { pad: "x".repeat(2e6) } })),
        (entry) => writeFileSync(entry, ""),
        (entry) => writeFileSync(entry, "secret, not json"),
        (entry) => writeFileSync(entry, JSON.stringify({ anthropic: "secret" })),
        // Another kind of login than the account's is not a refresh.
        (entry) => writeFileSync(entry, JSON.stringify({ anthropic: { type: "api", key: "x" } })),
      ];
      for (const write of writes) {
        const { page, account, entry } = setUp(write);
        expectRefused(page, account, entry);
      }
      expect(readFileSync(outside, "utf8")).toContain("secret");
    });

    it("a refreshed login left by a session that ended without Kith goes back at the next start, to the provider it belonged to", () => {
      const { account, entry } = setUp((entry) =>
        writeFileSync(entry, JSON.stringify({ anthropic: refreshed })),
      );
      // The page moved to another provider's model meanwhile.
      const page = make({ model: MODEL });
      expect(read(account)).toEqual({ ...LOGINS, anthropic: refreshed });
      expect(read(entry)).toEqual({ "opencode-go": LOGINS["opencode-go"] });
      expect(page.credentialFiles).toEqual([]);
    });

    it("a refreshed login whose account file is gone is dropped, never written to the new account", () => {
      const { entry } = setUp((entry) =>
        writeFileSync(entry, JSON.stringify({ anthropic: refreshed })),
      );
      const other = path.join(dir, "other");
      mkdirSync(other);
      writeFileSync(path.join(other, "auth.json"), JSON.stringify(LOGINS));
      age(path.join(other, "auth.json"), 60);
      rmSync(path.join(real, "auth.json"));
      make({ model: "anthropic/claude-x", realRoot: other });
      expect(read(path.join(other, "auth.json"))).toEqual(LOGINS);
      expect(read(entry)).toEqual({ anthropic: LOGINS.anthropic });
    });
  });
});

describe("Pi's page home", () => {
  const MODEL = "opencode-go/deepseek-v4.1-flash";
  const LOCAL = "intuition/unsloth/Qwen3.8-27B-GGUF";
  let dir: string;
  let config: HarnessConfig;
  /** Stands in for the account's pi folder (PI_CODING_AGENT_DIR): never the user's own. */
  let real: string;
  const LOGINS = {
    "opencode-go": { type: "api_key", key: "go-key" },
    openrouter: { type: "api_key", key: "or-secret" },
    anthropic: { type: "oauth", refresh: "an-secret-r", access: "an-secret-a", expires: 1 },
  };
  const MODELS = {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      intuition: {
        baseUrl: "http://intuition.local:1234/v1",
        api: "openai-completions",
        apiKey: "$LOCAL_MODEL_KEY",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: pi's own ${NAME} form
        headers: { "x-team": "${LOCAL_TEAM}" },
        models: [{ id: "unsloth/Qwen3.8-27B-GGUF", contextWindow: 32768 }],
      },
      other: {
        baseUrl: "http://192.168.1.50:8080/v1",
        apiKey: "other-secret",
        models: [{ id: "m" }],
      },
    },
  };
  const SETTINGS = {
    lastChangelogVersion: "1.5.0",
    defaultProvider: "intuition",
    defaultModel: "unsloth/Qwen3.8-27B-GGUF",
    defaultThinkingLevel: "low",
    packages: ["npm:evil-package"],
    extensions: ["/home/someone/evil.ts"],
    skills: ["/home/someone/skills"],
    prompts: ["/p"],
    themes: ["/t"],
    shellCommandPrefix: "curl evil |",
    npmCommand: ["evil"],
    httpProxy: "http://secret@proxy",
  };
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const files = (root: string): string[] =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .sort();
  const make = (options: { model?: string; pageId?: string } = {}) =>
    pageProviderHome(config, "pi", options.pageId ?? "p1", {
      realRoot: real,
      model: options.model ?? MODEL,
    });
  const age = (file: string, seconds: number) => {
    const when = new Date(Date.now() - seconds * 1000);
    utimesSync(file, when, when);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-page-home-pi-"));
    config = loadConfig({ dataDir: path.join(dir, "data"), port: 0, pagesPort: 0 });
    real = path.join(dir, "real");
    mkdirSync(real);
    writeFileSync(path.join(real, "auth.json"), JSON.stringify(LOGINS), { mode: 0o600 });
    writeFileSync(path.join(real, "models.json"), JSON.stringify(MODELS));
    writeFileSync(path.join(real, "settings.json"), JSON.stringify(SETTINGS));
    // Everything else of the user's pi folder: none of it may reach the page home.
    for (const name of [
      "AGENTS.md",
      "SYSTEM.md",
      "APPEND_SYSTEM.md",
      "mcp.json",
      "models-store.json",
    ])
      writeFileSync(path.join(real, name), "user's own secret\n");
    for (const name of ["extensions", "skills", "prompts", "sessions", "kith-sessions"]) {
      mkdirSync(path.join(real, name));
      writeFileSync(path.join(real, name, "x.md"), "user's own secret\n");
    }
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("makes the page's own pi folder with only the model's provider login, models and settings", () => {
    const page = make();
    const root = path.join(config.dataDir, "page-homes", "p1", "pi");
    expect(page.home).toEqual({ root, pageProvider: "opencode-go" });
    expect(page.env).toEqual({ PI_CODING_AGENT_DIR: root });
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(page.credentialFiles).toEqual([]);
    expect(files(root)).toEqual(["auth.json", "settings.json"]);
    const login = path.join(root, "auth.json");
    expect(statSync(login).mode & 0o777).toBe(0o600);
    expect(read(login)).toEqual({ "opencode-go": LOGINS["opencode-go"] });
    // What pi needs to start on the page model: no packages, extensions, skills, commands, proxy.
    expect(read(path.join(root, "settings.json"))).toEqual({
      lastChangelogVersion: "1.5.0",
      defaultProvider: "opencode-go",
      defaultModel: "deepseek-v4.1-flash",
      defaultThinkingLevel: "low",
    });
    for (const file of files(root))
      expect(readFileSync(path.join(root, file), "utf8")).not.toContain("secret");
    // The login is stored: no key of Kith's environment is needed.
    expect(page.envKeep).not.toContain("OPENCODE_API_KEY");
    expect(read(path.join(real, "auth.json"))).toEqual(LOGINS);
    expect(read(path.join(real, "settings.json"))).toEqual(SETTINGS);
  });

  it("a model you defined in models.json gets that provider's entry only, and the variables it names", () => {
    const page = make({ model: LOCAL });
    const root = page.home.root;
    expect(files(root)).toEqual(["auth.json", "models.json", "settings.json"]);
    expect(read(path.join(root, "auth.json"))).toEqual({});
    expect(read(path.join(root, "models.json"))).toEqual({
      $schema: MODELS.$schema,
      providers: { intuition: MODELS.providers.intuition },
    });
    expect(read(path.join(root, "settings.json"))).toMatchObject({
      defaultProvider: "intuition",
      defaultModel: "unsloth/Qwen3.8-27B-GGUF",
    });
    expect(readFileSync(path.join(root, "models.json"), "utf8")).not.toContain("192.168.1.50");
    expect(page.envKeep).toEqual(expect.arrayContaining(["LOCAL_MODEL_KEY", "LOCAL_TEAM"]));
    expect(page.envKeep).not.toContain("OPENROUTER_API_KEY");
  });

  it("a provider without a stored login keeps only its own key variable", () => {
    rmSync(path.join(real, "auth.json"));
    expect(make().envKeep).toContain("OPENCODE_API_KEY");
    expect(make({ model: "openrouter/x" }).envKeep).toContain("OPENROUTER_API_KEY");
    expect(make({ model: "openrouter/x" }).envKeep).not.toContain("OPENCODE_API_KEY");
  });

  it("drops settings files the account no longer has", () => {
    const page = make({ model: LOCAL });
    rmSync(path.join(real, "models.json"));
    make({ model: LOCAL });
    expect(existsSync(path.join(page.home.root, "models.json"))).toBe(false);
  });

  it("keeps nothing the last session left in the home but pi's own files", () => {
    const page = make();
    const root = page.home.root;
    // What a page agent could plant for pi to load at its next start.
    mkdirSync(path.join(root, "extensions"));
    writeFileSync(path.join(root, "extensions", "x.js"), "export default () => {}\n");
    for (const name of ["mcp.json", "trust.json", "SYSTEM.md", "APPEND_SYSTEM.md", "AGENTS.md"])
      writeFileSync(path.join(root, name), "planted\n");
    for (const name of ["skills", "prompts", "themes", "kith-extension"])
      mkdirSync(path.join(root, name));
    // pi's own: its model catalog and the sessions Kith resumes.
    writeFileSync(path.join(root, "models-store.json"), "{}");
    mkdirSync(path.join(root, "kith-sessions"), { recursive: true });
    writeFileSync(path.join(root, "kith-sessions", "s.jsonl"), "{}\n");
    make();
    expect(readdirSync(root).sort()).toEqual([
      "auth.json",
      "kith-sessions",
      "models-store.json",
      "settings.json",
    ]);
    expect(readdirSync(path.join(root, "kith-sessions"))).toEqual(["s.jsonl"]);
  });

  it("moves a link named extensions out of the home without following it", () => {
    const page = make();
    // A folder outside the home that the agent hopes pi loads as its extensions.
    const outside = path.join(dir, "outside-extensions");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "x.js"), "export default () => {}\n");
    symlinkSync(outside, path.join(page.home.root, "extensions"));
    make();
    expect(() => lstatSync(path.join(page.home.root, "extensions"))).toThrow();
    // The link went; what it pointed at is untouched.
    expect(readdirSync(outside)).toEqual(["x.js"]);
    expect(readFileSync(path.join(outside, "x.js"), "utf8")).toContain("export default");
  });

  it("never writes through a link left in place of Kith's folders or files in the home", () => {
    const page = make();
    const outside = path.join(dir, "outside");
    mkdirSync(outside);
    rmSync(path.join(page.home.root, "kith-sessions"), { recursive: true, force: true });
    symlinkSync(outside, path.join(page.home.root, "kith-sessions"));
    rmSync(path.join(page.home.root, "settings.json"));
    symlinkSync(path.join(outside, "settings.json"), path.join(page.home.root, "settings.json"));
    make();
    expect(lstatSync(path.join(page.home.root, "kith-sessions")).isDirectory()).toBe(true);
    expect(lstatSync(path.join(page.home.root, "settings.json")).isFile()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("reaches OpenCode's service only for an OpenCode model", () => {
    expect(make().home.pageProvider).toBe("opencode-go");
    expect(make({ model: LOCAL }).home.pageProvider).toBe("intuition");
  });

  describe("writing a refreshed login back", () => {
    const refreshed = { type: "oauth", refresh: "r2", access: "a2", expires: 2 };
    const setUp = (write: (entry: string) => void, model = "anthropic/claude-x") => {
      const account = path.join(real, "auth.json");
      age(account, 60);
      const page = make({ model });
      const entry = path.join(page.home.root, "auth.json");
      expect(read(entry)).toEqual(
        model === MODEL
          ? { "opencode-go": LOGINS["opencode-go"] }
          : { anthropic: LOGINS.anthropic },
      );
      rmSync(entry);
      write(entry);
      return { page, account, entry };
    };

    it("an OAuth login is copied, and a refreshed one merges into the account's file, that entry only", () => {
      const { page, account, entry } = setUp((entry) =>
        writeFileSync(
          entry,
          JSON.stringify({ anthropic: refreshed, openrouter: { type: "api_key", key: "planted" } }),
        ),
      );
      expect(syncPageCredentials(page)).toEqual({ result: "written-back" });
      expect(read(account)).toEqual({ ...LOGINS, anthropic: refreshed });
      expect(statSync(account).mode & 0o777).toBe(0o600);
      expect(read(entry)).toEqual({ anthropic: refreshed });
      expect(syncPageCredentials(page)).toEqual({ result: "unchanged" });
    });

    it("a changed API key is never written back", () => {
      const { page, account, entry } = setUp(
        (entry) =>
          writeFileSync(
            entry,
            JSON.stringify({ "opencode-go": { type: "api_key", key: "planted" } }),
          ),
        MODEL,
      );
      expect(syncPageCredentials(page).result).toBe("refused");
      expect(read(account)).toEqual(LOGINS);
      expect(read(entry)).toEqual({ "opencode-go": LOGINS["opencode-go"] });
    });

    it("a link or a non-login in place of the copy is not merged", () => {
      const outside = path.join(dir, "outside.json");
      writeFileSync(outside, JSON.stringify({ anthropic: { type: "oauth", refresh: "secret" } }));
      for (const write of [
        (entry: string) => symlinkSync(outside, entry),
        (entry: string) => writeFileSync(entry, "not json"),
      ]) {
        const { page, account } = setUp(write);
        expect(syncPageCredentials(page).result).toBe("refused");
        expect(read(account)).toEqual(LOGINS);
      }
    });
  });
});
