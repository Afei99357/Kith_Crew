import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { HarnessError, type PageRuntime, runtimeProviderInfo } from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import { OPENCODE_PROVIDERS, type ProviderHome } from "../sandbox/provider-access.js";
import { providerHome } from "../sandbox/provider-homes.js";
import { claudeTokenLogin, readClaudeToken } from "../services/claude-token.js";
import { runtimeConfigRoot } from "../services/runtime-discovery.js";
import { readJsonc } from "../util/jsonc.js";
import { removeFile } from "../util/remove-file.js";
import { PAGE_ID } from "./page-store.js";
import { removeFromWork } from "./work-files.js";

export type { PageRuntime };

/**
 * How a page home reaches one CLI's login and settings: one entry per runtime that makes pages.
 * - "link": the CLI's folder holds one login file of one account (Codex, Claude Code). The home
 *   links that file; a login the CLI refreshes by rename is written back (syncPageCredentials).
 * - "copy": the login file holds the logins of several providers (OpenCode's and pi's auth.json). The home
 *   gets Kith's copy of only the entry of the page model's provider; a refreshed entry is merged
 *   back into the account's file, that entry only.
 */
interface PageRuntimeSpec {
  login: "link" | "copy";
  /** The login file, in the account's login folder. */
  loginFile: string;
  /**
   * Settings files of the account's config folder copied into the home, cut down to what reaches
   * the page model (`settingsFor`): never MCP servers, plugins, agents, commands or instructions.
   */
  configFiles: readonly string[];
  /** The CLI's folders inside the page's folder for this runtime (`root`). */
  folders(root: string): ProviderHome;
  /** Where the home keeps the login (link or copy). */
  homeLogin(home: ProviderHome): string;
  /** The account's folder holding its login, and the one holding its settings. */
  account(real: ProviderHome): { login: string; config: string };
  /** The variables that move the CLI to the page home. */
  env(root: string, home: ProviderHome): Record<string, string>;
  /** The account a login names, when it names one: a login of another is not written back. */
  accountOf?(login: Record<string, unknown>): string | null;
  /**
   * The environment variables a "link" login needs (pageSessionEnv drops every other key): a
   * Codex API-key login reads OPENAI_API_KEY.
   */
  loginEnv?(login: Record<string, unknown> | null): string[];
  /**
   * A login held in the environment instead of the login file (Claude Code's API key or token):
   * used, and kept in the session's environment, only when the account has no login file.
   */
  envLogin?: readonly string[];
  /**
   * Provider settings of Kith's environment that hold no secret and that this CLI reads (a
   * gateway's base URL, the model, Bedrock or Vertex and their region or project), for the page
   * model's provider: kept in the session's environment, every other provider variable is not.
   */
  settingsEnv(provider: string | null): string[];
  /**
   * The CLI takes Kith's tools from a command channel Kith opens for the session (OpenCode's MCP
   * server, pi's extension), not natively.
   */
  toolServer?: true;
  /** "copy": a settings file as the page gets it (null: none), cut down to the page model. */
  copySettings?(
    name: string,
    settings: Record<string, unknown>,
    provider: string | null,
    model: string | undefined,
  ): Record<string, unknown> | null;
  /** "copy": the environment variables the CLI reads a provider's key from. */
  keyVariables?(provider: string): string[];
  /**
   * "copy": variables of Kith's environment the page's settings name (pi's `$NAME` in a model
   * server's key or headers), from the account's settings folder.
   */
  settingsVariables?(config: string, provider: string | null): string[];
  /** "copy": OpenCode 2's database, which holds its logins (read only) and imports the copy. */
  database?: string;
  /** "copy": an OAuth login from the login file needs a CLI that reads that file at every start. */
  oauthNeedsMajorOne?: true;
  /** Folders in the home the adapter writes into (pi's sessions): never links. */
  adapterFolders?: readonly string[];
  /**
   * The only entries the home keeps from one session to the next: everything else the last
   * session left there (an extension, MCP servers, instructions, a project trust list) is removed
   * before the next one, so the CLI never loads it.
   */
  keepOnly?: readonly string[];
  /**
   * Folders of the home emptied before every session (OpenCode's cache: packages and plugins it
   * would load), entries moved away without following links.
   */
  clearFolders?(home: ProviderHome): string[];
  /** The page home names the page model's provider (pi: only its hosts are reached). */
  providerScoped?: true;
  /**
   * The variables this CLI's adapter sets for a session itself (`*`: a prefix): kept in the
   * page session's environment, never another runtime's.
   */
  adapterEnv: readonly string[];
}

/** OpenCode's own folder under each of the page's XDG folders. */
const XDG = {
  config: "XDG_CONFIG_HOME",
  data: "XDG_DATA_HOME",
  cache: "XDG_CACHE_HOME",
  state: "XDG_STATE_HOME",
} as const;

const PAGE_RUNTIME_SPECS: Record<PageRuntime, PageRuntimeSpec> = {
  codex: {
    login: "link",
    loginFile: "auth.json",
    configFiles: [],
    folders: (root) => ({ root }),
    homeLogin: (home) => home.root,
    account: (real) => ({ login: real.root, config: real.root }),
    env: (root) => ({ CODEX_HOME: root }),
    adapterEnv: [],
    accountOf: codexAccount,
    settingsEnv: () => ["OPENAI_BASE_URL"],
    loginEnv: (login) =>
      login?.auth_mode === "apikey" || typeof login?.OPENAI_API_KEY === "string"
        ? ["OPENAI_API_KEY"]
        : [],
  },
  claude: {
    login: "link",
    // Claude Code's `.credentials.json` names no account or organisation (only tokens, expiry,
    // scopes and plan), so there is nothing to compare.
    loginFile: ".credentials.json",
    configFiles: [],
    folders: (root) => ({ root }),
    homeLogin: (home) => home.root,
    account: (real) => ({ login: real.root, config: real.root }),
    env: (root) => ({ CLAUDE_CONFIG_DIR: root }),
    // Claude Code's adapter and its SDK.
    adapterEnv: [
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      "ENABLE_CLAUDEAI_MCP_SERVERS",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
      "CLAUDE_CODE_SDK_READS_SESSION_STATE",
      "CLAUDE_CODE_SDK_READS_STARTUP_MARKS",
      "CLAUDE_AGENT_SDK_*",
    ],
    envLogin: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    settingsEnv: () => [
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "ANTHROPIC_VERTEX_BASE_URL",
      "AWS_REGION",
      "AWS_DEFAULT_REGION",
      "ANTHROPIC_VERTEX_PROJECT_ID",
      "CLOUD_ML_REGION",
    ],
  },
  opencode: {
    login: "copy",
    toolServer: true,
    // The base URL of the page model's provider, when OpenCode reads one from the environment.
    settingsEnv: (provider) =>
      provider ? [`${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BASE_URL`] : [],
    loginFile: "auth.json",
    configFiles: ["opencode.json", "opencode.jsonc", "config.json"],
    folders: (root) => {
      const opencode = {
        config: path.join(root, "config", "opencode"),
        data: path.join(root, "data", "opencode"),
        cache: path.join(root, "cache", "opencode"),
        state: path.join(root, "state", "opencode"),
      };
      return { root: opencode.config, opencode };
    },
    homeLogin: (home) => home.opencode!.data,
    // A stand-in folder (tests) holds both.
    account: (real) => ({
      login: real.opencode?.data ?? real.root,
      config: real.opencode?.config ?? real.root,
    }),
    env: (root) =>
      Object.fromEntries(
        Object.entries(XDG).map(([folder, name]) => [name, path.join(root, folder)]),
      ),
    // OpenCode's permission settings, and no Claude Code settings of the user's (acp-adapter).
    adapterEnv: [
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_DISABLE_PROJECT_CONFIG",
      "OPENCODE_DISABLE_CLAUDE_CODE",
    ],
    // The config folder holds only Kith's cut-down settings: an agent, plugin, tool, skill,
    // command, instructions file or package a session left there is removed before the next one
    // (OpenCode loads them at start), and so is everything in its cache. Data (its database and
    // the login copy) and state stay.
    keepOnly: ["opencode.json", "opencode.jsonc", "config.json"],
    clearFolders: (home) => [home.opencode!.cache],
    copySettings: (_name, settings, provider, model) => settingsFor(settings, provider, model),
    keyVariables: openCodeKeyVariables,
    database: "opencode.db",
    oauthNeedsMajorOne: true,
  },
  pi: {
    // pi's auth.json holds the logins of several providers, and pi reads it at every start (a
    // refreshed OAuth login is written there, under a lock).
    login: "copy",
    toolServer: true,
    loginFile: "auth.json",
    configFiles: ["models.json", "settings.json"],
    folders: (root) => ({ root }),
    homeLogin: (home) => home.root,
    account: (real) => ({ login: real.root, config: real.root }),
    env: (root) => ({ PI_CODING_AGENT_DIR: root }),
    // pi's own settings that hold no secret.
    settingsEnv: () => [
      "PI_OFFLINE",
      "PI_SKIP_VERSION_CHECK",
      "PI_TELEMETRY",
      "PI_CACHE_RETENTION",
    ],
    copySettings: piSettingsFor,
    keyVariables: piKeyVariables,
    settingsVariables: piSettingsVariables,
    // pi's sessions (pi-adapter), made by Kith before pi starts.
    adapterFolders: ["kith-sessions"],
    keepOnly: ["auth.json", "models.json", "settings.json", "models-store.json", "kith-sessions"],
    providerScoped: true,
    // The variables that give pi Kith's tools (pi-adapter).
    adapterEnv: [
      "KITH_COMMAND_CLIENT",
      "KITH_COMMAND_TOOLS",
      "KITH_TOOL_DESCRIPTION",
      "KITH_BRIDGE_TOKEN",
    ],
  },
};

/**
 * pi's settings as a page session gets them: models.json with the page model's provider's entry
 * only (other providers' entries may hold their keys); settings.json with only what pi needs to
 * start on the page model (no packages, extensions, skills, prompts, themes, shell prefix, npm
 * command or proxy).
 */
function piSettingsFor(
  name: string,
  settings: Record<string, unknown>,
  provider: string | null,
  model: string | undefined,
): Record<string, unknown> | null {
  if (name === "models.json") {
    const providers = settings.providers;
    const entry =
      provider && providers && typeof providers === "object" && !Array.isArray(providers)
        ? (providers as Record<string, unknown>)[provider]
        : undefined;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    return {
      ...(typeof settings.$schema === "string" ? { $schema: settings.$schema } : {}),
      providers: { [provider!]: entry },
    };
  }
  const out: Record<string, unknown> = {};
  if (typeof settings.lastChangelogVersion === "string")
    out.lastChangelogVersion = settings.lastChangelogVersion;
  if (provider && model) {
    out.defaultProvider = provider;
    out.defaultModel = model.slice(provider.length + 1);
  }
  if (typeof settings.defaultThinkingLevel === "string")
    out.defaultThinkingLevel = settings.defaultThinkingLevel;
  return out;
}

/** The environment variables pi reads a provider's key from (pi-ai's env-api-keys). */
function piKeyVariables(provider: string): string[] {
  const known: Record<string, string[]> = {
    anthropic: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
    "github-copilot": ["COPILOT_GITHUB_TOKEN"],
    openai: ["OPENAI_API_KEY"],
    azure: ["AZURE_OPENAI_API_KEY"],
    google: ["GEMINI_API_KEY"],
    "google-vertex": ["GOOGLE_CLOUD_API_KEY"],
    "vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
    moonshotai: ["MOONSHOT_API_KEY"],
    "moonshotai-cn": ["MOONSHOT_API_KEY"],
    huggingface: ["HF_TOKEN"],
    opencode: ["OPENCODE_API_KEY"],
    "opencode-go": ["OPENCODE_API_KEY"],
    "kimi-coding": ["KIMI_API_KEY"],
    "cloudflare-workers-ai": ["CLOUDFLARE_API_KEY"],
    "cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY"],
  };
  return known[provider] ?? [`${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`];
}

/**
 * The variables the page model's provider's entry in pi's models.json names (`$NAME` or
 * `${NAME}` in its key or headers): that provider's own, kept in the session's environment.
 */
function piSettingsVariables(config: string, provider: string | null): string[] {
  if (!provider) return [];
  const models = readJsonc(path.join(config, "models.json")) as {
    providers?: Record<string, { apiKey?: unknown; headers?: unknown }>;
  } | null;
  const entry = models?.providers?.[provider];
  if (!entry || typeof entry !== "object") return [];
  const values = [
    entry.apiKey,
    ...(entry.headers && typeof entry.headers === "object" ? Object.values(entry.headers) : []),
  ];
  const names = new Set<string>();
  for (const value of values)
    if (typeof value === "string")
      for (const match of value.replaceAll("$$", "").matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g))
        names.add(match[1]!);
  return [...names];
}

/** A refreshed login larger than this is not a login: it is not written back. */
const MAX_CREDENTIAL_BYTES = 1024 * 1024;

export interface PageProviderHome {
  runtime: PageRuntime;
  /**
   * The CLI's folders for this page's sessions, under `<dataDir>/page-homes/<pageId>/<runtime>/`:
   * that folder itself (Codex, Claude Code), or OpenCode's four XDG folders in it.
   */
  home: ProviderHome;
  /**
   * The user's real credential file(s) the home links to: the only paths of the user's folder a
   * page session reaches. None when the home holds Kith's copy of the login (OpenCode, pi).
   */
  credentialFiles: string[];
  /** CODEX_HOME / CLAUDE_CONFIG_DIR / PI_CODING_AGENT_DIR / OpenCode's XDG folders: the page home. */
  env: Record<string, string>;
  /**
   * Kith's environment variables the login needs (a key the login is): every other key and
   * provider variable is left out of the session's environment (pageSessionEnv).
   */
  envKeep: string[];
  /** A home with Kith's copy of the login: where it comes from, for writing a refreshed one back. */
  copy?: LoginCopy;
}

interface LoginCopy {
  /** Outside the home (the session cannot write it): what the copy held when Kith made it. */
  marker: string;
  /** The page model's provider (`opencode-go` of `opencode-go/deepseek-v4.1-flash`). */
  provider: string | null;
  /** The account's folders of its login and of its settings. */
  account: { login: string; config: string };
  /**
   * The major version of the OpenCode the session runs, when Kith knows it. Only OpenCode 1 reads
   * its login file at every start; OpenCode 2 imports it into its database and refreshes it there.
   */
  openCodeMajor: string | undefined;
}

function pageHomesOf(config: HarnessConfig, pageId: string): string {
  if (!PAGE_ID.test(pageId)) throw new Error("Invalid page id.");
  return path.join(config.dataDir, "page-homes", pageId);
}

/** Whether a provider folder is a page session's own (under `<dataDir>/page-homes/`). */
export function isPageHome(config: HarnessConfig, root: string): boolean {
  const rel = path.relative(path.join(config.dataDir, "page-homes"), path.resolve(root));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function signInError(runtime: PageRuntime, credential: string): HarnessError {
  const label = runtimeProviderInfo(runtime).label;
  return new HarnessError(
    "PROFILE_NOT_AUTHENTICATED",
    `Sign in to ${label} first: Kith found no ${label} login on this computer (${credential}).`,
    false,
    { runtime, credentialFile: credential },
  );
}

/**
 * The provider folder of one page's sessions: Kith's own, not the user's `~/.codex`, `~/.claude`
 * or `~/.claude.json`, and not shared with other pages, so a page agent cannot leave instructions,
 * hooks, skills, settings or MCP servers that the user's own CLI, or another page's session,
 * later loads. It reaches the user's login through a link to the one credential file of the
 * folder of the account the page uses (`realRoot`: the account's config folder, see
 * page-providers; the CLI's usual folder when not given; tests pass a stand-in);
 * nothing else of that folder is linked or copied. Every call first writes back a login the last
 * session refreshed and puts the link back (syncPageCredentials).
 */
export function pageProviderHome(
  config: HarnessConfig,
  runtime: PageRuntime,
  pageId: string,
  options: {
    /** A stand-in for the account's folder (tests): it holds the login and the settings. */
    realRoot?: string;
    /** The account's folders (page-providers). */
    realHome?: ProviderHome;
    /** The page's model: OpenCode's and pi's homes get only its provider's login and settings. */
    model?: string;
    /** The OpenCode's major version, when known (an OAuth login from its file needs "1"). */
    openCodeMajor?: string;
    /** Kith's environment: a login held there (Claude Code without a login file). */
    env?: NodeJS.ProcessEnv;
  } = {},
): PageProviderHome {
  const spec = PAGE_RUNTIME_SPECS[runtime];
  if (spec.login === "copy") return copyHome(config, runtime, pageId, options);
  const homes = pageHomesOf(config, pageId);
  const realRoot = path.resolve(
    options.realRoot ?? options.realHome?.root ?? runtimeConfigRoot(runtime, config)!,
  );
  const credential = path.join(realRoot, spec.loginFile);
  const root = path.join(homes, runtime);
  const settings = spec.settingsEnv(null);
  // On macOS Claude Code's login is in the Keychain: its sessions sign in with the token you gave
  // Kith, which its adapter passes as CLAUDE_CODE_OAUTH_TOKEN (services/claude-token.ts).
  const tokenLogin = runtime === "claude" && claudeTokenLogin(config);
  if (tokenLogin || !existsSync(credential)) {
    // No login file: a login in the environment (an API key), Kith's token, or none.
    const fromEnv = (spec.envLogin ?? []).filter((name) => options.env?.[name]);
    if (tokenLogin && readClaudeToken(config)) fromEnv.push("CLAUDE_CODE_OAUTH_TOKEN");
    if (fromEnv.length === 0)
      throw tokenLogin
        ? new HarnessError(
            "PROFILE_NOT_AUTHENTICATED",
            "Sign in to Claude Code first: on macOS, Kith's agents need a sign-in token. Run claude setup-token in Terminal and paste the token in Settings → Providers → Claude Code.",
            false,
            { runtime },
          )
        : signInError(runtime, credential);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    // A link or a login left from when the account had a file is not the login now.
    removeFromWork(path.join(root, spec.loginFile), homes);
    const home = spec.folders(root);
    return {
      runtime,
      home,
      credentialFiles: [],
      env: spec.env(root, home),
      envKeep: [...settings, ...fromEnv],
    };
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const home = spec.folders(root);
  const page: PageProviderHome = {
    runtime,
    home,
    credentialFiles: [credential],
    env: spec.env(root, home),
    envKeep: [...settings, ...(spec.loginEnv?.(readAccountLogins(credential)) ?? [])],
  };
  // The login the home linked last, from a marker outside the home (which the session cannot
  // write); a home made before the marker linked the CLI's usual login. When the account changed
  // since, a login the last session refreshed goes back to that account's file, never to the new
  // account's; when that file is gone, it is removed, not written anywhere.
  const marker = path.join(homes, `${runtime}.login`);
  const previous =
    linkedLogin(marker) ??
    path.join(path.resolve(runtimeConfigRoot(runtime, config)!), spec.loginFile);
  if (previous !== credential && leftLogin(path.join(root, spec.loginFile))) {
    if (existsSync(previous)) syncPageCredentials({ ...page, credentialFiles: [previous] });
    else removeFromWork(path.join(root, spec.loginFile), homes);
  }
  if (linkedLogin(marker) !== credential) writeFileSync(marker, credential, { mode: 0o600 });
  syncPageCredentials(page);
  return page;
}

/** Whether the home holds something other than a link where its login link goes. */
function leftLogin(entry: string): boolean {
  try {
    return !lstatSync(entry).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The credential file a page home linked last, from its marker (null: none or unreadable). */
function linkedLogin(marker: string): string | null {
  try {
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.size > 4096) return null;
    const value = readFileSync(marker, "utf8");
    return path.isAbsolute(value) ? value : null;
  } catch {
    return null;
  }
}

/** What syncPageCredentials did. A refusal names why, never the file's contents. */
export type CredentialSync =
  | { result: "unchanged" }
  | { result: "relinked" }
  | { result: "written-back" }
  | { result: "refused"; reason: string };

/** The account a Codex login belongs to (`tokens.account_id`). */
function codexAccount(login: Record<string, unknown>): string | null {
  const tokens = login.tokens;
  if (!tokens || typeof tokens !== "object") return null;
  const id = (tokens as Record<string, unknown>).account_id;
  return typeof id === "string" && id ? id : null;
}

function parseLogin(bytes: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * A refreshed login the page home holds, read without following a link and without reading more
 * than a login can be, or why it is not one.
 */
function readPageLogin(
  entry: string,
): { bytes: Buffer; login: Record<string, unknown>; mtimeMs: number } | { refused: string } {
  let fd: number;
  try {
    fd = openSync(entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { refused: "the login in the page home is not a file" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { refused: "the login in the page home is not a file" };
    if (stat.size < 1 || stat.size > MAX_CREDENTIAL_BYTES)
      return { refused: "the login in the page home is empty or too large" };
    const buffer = Buffer.alloc(MAX_CREDENTIAL_BYTES + 1);
    let length = 0;
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
      if (length > MAX_CREDENTIAL_BYTES)
        return { refused: "the login in the page home is empty or too large" };
    }
    const bytes = buffer.subarray(0, length);
    const login = parseLogin(bytes);
    if (!login) return { refused: "the login in the page home is not a login file" };
    return { bytes, login, mtimeMs: stat.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/**
 * Host side, before a page session starts and after it ends. A CLI that refreshes its token by
 * rename leaves a regular file in the page home where the link was. That file is written back over
 * the user's real login only when it is a login (a regular file, read without following a link,
 * 1 byte to 1 MiB, a JSON object), newer than the real login, and of the same account (Codex);
 * the write is atomic (a temp file beside the real file, after links, with its mode, then a
 * rename), so a login kept as a link by a dotfile manager stays one. Whatever is there, the link
 * is put back. An intact link is left alone. Contents are never logged or returned. Throws only
 * when the user has no login.
 */
export function syncPageCredentials(page: PageProviderHome): CredentialSync {
  if (page.copy) return syncLoginCopy(page, page.copy);
  // A login held in the environment: no file to write back.
  if (page.credentialFiles.length === 0) return { result: "unchanged" };
  const credential = page.credentialFiles[0]!;
  if (!existsSync(credential)) throw signInError(page.runtime, credential);
  const entry = path.join(page.home.root, path.basename(credential));
  let stat: ReturnType<typeof lstatSync> | null = null;
  try {
    stat = lstatSync(entry);
  } catch {
    // no entry yet
  }
  if (stat?.isSymbolicLink() && readlinkSync(entry) === credential) return { result: "unchanged" };
  let outcome: CredentialSync = { result: "relinked" };
  if (stat && !stat.isSymbolicLink()) {
    const read = readPageLogin(entry);
    if ("refused" in read) outcome = { result: "refused", reason: read.refused };
    else outcome = writeBack(page, credential, read);
  } else if (stat)
    outcome = { result: "refused", reason: "the login in the page home is not a file" };
  // Whatever the session left there is moved out of its reach before it is removed.
  removeFromWork(entry, path.dirname(page.home.root));
  symlinkSync(credential, entry);
  return outcome;
}

function writeBack(
  page: PageProviderHome,
  credential: string,
  fresh: { bytes: Buffer; login: Record<string, unknown>; mtimeMs: number },
): CredentialSync {
  const target = realpathSync(credential);
  const current = statSync(target);
  if (fresh.mtimeMs <= current.mtimeMs)
    return { result: "refused", reason: "the login in the page home is older than yours" };
  const accountOf = PAGE_RUNTIME_SPECS[page.runtime].accountOf ?? (() => null);
  const freshAccount = accountOf(fresh.login);
  if (freshAccount !== null) {
    let currentLogin: Record<string, unknown> | null = null;
    try {
      // The real file is writable from the session (through the link): never read more than a login.
      if (current.isFile() && current.size <= MAX_CREDENTIAL_BYTES)
        currentLogin = parseLogin(readFileSync(target));
    } catch {
      // unreadable: no account to compare
    }
    const currentAccount = currentLogin ? accountOf(currentLogin) : null;
    if (currentAccount !== null && currentAccount !== freshAccount)
      return { result: "refused", reason: "the login in the page home is another account" };
  }
  replaceFile(target, fresh.bytes, current.mode & 0o777);
  return { result: "written-back" };
}

/**
 * Replaces a file at once: a temp file beside it (created new, with `mode`), then a rename, so a
 * reader never sees half of it and a login kept as a link by a dotfile manager stays one (callers
 * pass the file the link points at).
 */
function replaceFile(target: string, bytes: Buffer | string, mode: number): void {
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.kith-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(temp, bytes, { mode, flag: "wx" });
    chmodSync(temp, mode);
    renameSync(temp, target);
  } finally {
    removeFile(temp);
  }
}

/**
 * The variables of a page session's environment its runtime keeps (pageSessionEnv): the page
 * home's own, the provider settings and login key it allows, and its adapter's own (`*`: a prefix).
 */
export function pageEnvKeep(page: PageProviderHome): string[] {
  return [
    ...Object.keys(page.env),
    ...page.envKeep,
    ...PAGE_RUNTIME_SPECS[page.runtime].adapterEnv,
  ];
}

/**
 * Whether a page session on this runtime can reach the model servers of a provider (a page
 * reaches no site but its model's): pi reaches OpenCode's service and the servers you defined in
 * the account's models.json (`providers.<provider>.baseUrl`), no other provider's.
 */
export function pageReachesProvider(
  runtime: PageRuntime,
  provider: string | null,
  account: ProviderHome,
): boolean {
  if (runtime !== "pi") return true;
  if (!provider) return false;
  if (OPENCODE_PROVIDERS.has(provider)) return true;
  const models = readJsonc(path.join(account.root, "models.json")) as {
    providers?: Record<string, { baseUrl?: unknown }>;
  } | null;
  const baseUrl = models?.providers?.[provider]?.baseUrl;
  try {
    return typeof baseUrl === "string" && Boolean(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * How a pi page names its model: provider and the provider's own id, as pi takes it
 * (`opencode-go/deepseek-v4.1-flash`, `intuition/unsloth/Qwen3.8-27B-GGUF`).
 */
export function piPageModel(provider: string | null | undefined, id: string): string {
  return provider ? `${provider}/${id}` : id;
}

/** Why a page can't use a provider's models (pageReachesProvider). */
export function unreachableProviderText(runtime: PageRuntime, provider: string): string {
  const label = runtimeProviderInfo(runtime).label;
  return `A page made by ${label} reaches only OpenCode's service and the model servers in ${label}'s models.json, not ${provider}. Pick another model.`;
}

/** Whether a page session on this runtime gets Kith's tools from a command channel's tool server. */
export function pageTakesToolServer(runtime: PageRuntime): boolean {
  return PAGE_RUNTIME_SPECS[runtime].toolServer === true;
}

/** Removes a page's provider homes (when the page is deleted); the user's login stays. */
export function removePageHome(config: HarnessConfig, pageId: string): void {
  removeFromWork(pageHomesOf(config, pageId), path.join(config.dataDir, "page-homes"));
}

// ---- A home with Kith's copy of the login (OpenCode, pi) ----

/** What a login copy's marker says: where the copy came from and what it held. */
interface CopyMarker {
  /** The account's login file the entry came from; null when it came from elsewhere or none. */
  file: string | null;
  provider: string | null;
  /** sha256 of the entry the copy held (of `null` when it held none). */
  digest: string;
  /** The entry's `type` (api, oauth, wellknown). */
  type: string | null;
}

/** `opencode-go` of `opencode-go/deepseek-v4.1-flash`. */
function providerOf(model: string | undefined): string | null {
  const at = model?.indexOf("/") ?? -1;
  return at > 0 ? model!.slice(0, at) : null;
}

const digestOf = (entry: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(entry ?? null))
    .digest("hex");

const typeOf = (entry: unknown) =>
  entry && typeof entry === "object" && typeof (entry as { type?: unknown }).type === "string"
    ? (entry as { type: string }).type
    : null;

/**
 * The page home of a CLI whose login file holds several providers' logins (OpenCode, pi). Its own
 * folders (OpenCode's four XDG folders, pi's one folder) with Kith's copy of the login of the page model's
 * provider only, and Kith's cut-down copy of the account's settings (settingsFor): no link to any
 * file of the user's, so the session changes none. A login the last session refreshed goes back
 * first (syncLoginCopy), to the account and provider it came from.
 */
function copyHome(
  config: HarnessConfig,
  runtime: PageRuntime,
  pageId: string,
  options: { realRoot?: string; realHome?: ProviderHome; model?: string; openCodeMajor?: string },
): PageProviderHome {
  const spec = PAGE_RUNTIME_SPECS[runtime];
  const homes = pageHomesOf(config, pageId);
  const real: ProviderHome = options.realRoot
    ? { root: path.resolve(options.realRoot) }
    : (options.realHome ?? providerHome(config, runtime, null));
  const root = path.join(homes, runtime);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const provider = providerOf(options.model);
  const home: ProviderHome = {
    ...spec.folders(root),
    ...(spec.providerScoped ? { pageProvider: provider } : {}),
  };
  // Kith writes into these folders: each must be a folder, never a link to one elsewhere.
  const adapterFolders = (spec.adapterFolders ?? []).map((name) => path.join(home.root, name));
  for (const folder of [home.root, ...Object.values(home.opencode ?? {}), ...adapterFolders]) {
    for (const step of [path.dirname(folder), folder]) {
      try {
        if (!lstatSync(step).isDirectory()) removeFromWork(step, homes);
      } catch {
        // not there yet
      }
      mkdirSync(step, { recursive: true, mode: 0o700 });
    }
  }
  // What the last session left that is not the CLI's own is removed first (after the folders are
  // known to be folders: nothing is moved through a link).
  if (spec.keepOnly)
    for (const name of readdirSync(home.root))
      if (!spec.keepOnly.includes(name)) removeFromWork(path.join(home.root, name), homes);
  for (const folder of spec.clearFolders?.(home) ?? [])
    for (const name of readdirSync(folder)) removeFromWork(path.join(folder, name), homes);
  const page: PageProviderHome = {
    runtime,
    home,
    credentialFiles: [],
    env: spec.env(root, home),
    envKeep: [],
    copy: {
      marker: path.join(homes, `${runtime}.login`),
      provider,
      account: spec.account(real),
      openCodeMajor: options.openCodeMajor,
    },
  };
  syncLoginCopy(page, page.copy!);
  for (const name of spec.configFiles) {
    const settings = readJsonc(path.join(page.copy!.account.config, name));
    const copied = settings && spec.copySettings!(name, settings, provider, options.model);
    const entry = path.join(home.root, name);
    if (!copied) removeFromWork(entry, homes);
    else writeHomeFile(page, entry, `${JSON.stringify(copied, null, 2)}\n`);
  }
  return page;
}

/**
 * OpenCode's settings as a page session gets them: only how to reach the page model (its
 * provider's entry, the model, the small model when it is the same provider's, and which
 * providers are turned on or off). No MCP servers, plugins, agents, commands, instructions,
 * permissions or other providers' entries (which may hold their keys).
 */
export function settingsFor(
  settings: Record<string, unknown>,
  provider: string | null,
  model: string | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof settings.$schema === "string") out.$schema = settings.$schema;
  const ofProvider = (value: unknown): value is string =>
    typeof value === "string" && provider !== null && value.startsWith(`${provider}/`);
  if (model) out.model = model;
  else if (ofProvider(settings.model)) out.model = settings.model;
  if (ofProvider(settings.small_model)) out.small_model = settings.small_model;
  for (const key of ["enabled_providers", "disabled_providers"])
    if (
      Array.isArray(settings[key]) &&
      (settings[key] as unknown[]).every((value) => typeof value === "string")
    )
      out[key] = settings[key];
  const providers = settings.provider;
  if (provider && providers && typeof providers === "object" && !Array.isArray(providers)) {
    const entry = (providers as Record<string, unknown>)[provider];
    if (entry && typeof entry === "object" && !Array.isArray(entry))
      out.provider = { [provider]: entry };
  }
  return out;
}

/** Writes a file of the page home at once, after moving away whatever the session left there. */
function writeHomeFile(page: PageProviderHome, entry: string, text: string): void {
  try {
    const stat = lstatSync(entry);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size === Buffer.byteLength(text)) {
      const fd = openSync(entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const same = Buffer.alloc(stat.size);
        readSync(fd, same, 0, stat.size, 0);
        if (same.toString("utf8") === text) return;
      } finally {
        closeSync(fd);
      }
    }
    if (!stat.isFile() || stat.isSymbolicLink()) removeFromWork(entry, homesOf(page));
  } catch {
    // nothing there yet
  }
  replaceFile(entry, text, 0o600);
}

/** `<dataDir>/page-homes/<pageId>/`: outside the runtime's home, where Kith keeps its markers. */
function homesOf(page: PageProviderHome): string {
  return path.dirname(page.copy!.marker);
}

function readMarker(marker: string): CopyMarker | null {
  try {
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.size > 4096) return null;
    const value = JSON.parse(readFileSync(marker, "utf8")) as CopyMarker;
    return typeof value.digest === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * The account's login for one provider. OpenCode 2 keeps logins in its database (`credential`,
 * read only, never written): an API key there is copied in the form of the login file, which
 * OpenCode imports when it makes the page's database. A login there that OpenCode refreshes
 * (OAuth) is refused: the refreshed one would stay in the page's database, and the user's own could
 * stop working. Without a database, the login file (OpenCode 1). Null: no login for it (a local
 * model, or a key in the environment).
 */
function accountLogin(
  copy: LoginCopy,
  runtime: PageRuntime,
): { entry: Record<string, unknown> | null; file: string | null } {
  const provider = copy.provider;
  const spec = PAGE_RUNTIME_SPECS[runtime];
  const stored = spec.database
    ? storedLogin(path.join(copy.account.login, spec.database), provider)
    : undefined;
  if (stored !== undefined) {
    if (stored === null) return { entry: null, file: null };
    const type = typeOf(stored);
    if (type === "key" && typeof stored.key === "string")
      return { entry: { type: "api", key: stored.key }, file: null };
    if (type === "api" || type === "wellknown") return { entry: stored, file: null };
    const label = runtimeProviderInfo(runtime).label;
    throw new HarnessError(
      "PROFILE_NOT_AUTHENTICATED",
      `${label} keeps your ${provider} sign-in in its own database, and a page session can't give a refreshed sign-in back to it. Pick a model of a provider you added with an API key.`,
      false,
      { runtime, provider },
    );
  }
  const file = path.join(copy.account.login, PAGE_RUNTIME_SPECS[runtime].loginFile);
  if (!provider || !existsSync(file)) return { entry: null, file: existsSync(file) ? file : null };
  const logins = readAccountLogins(file);
  const found = logins?.[provider];
  const entry =
    found && typeof found === "object" && !Array.isArray(found)
      ? (found as Record<string, unknown>)
      : null;
  // OpenCode 2 would import the login into the page's database and refresh it there, leaving the
  // user's file with a refresh token that no longer works: only OpenCode 1 gets an OAuth login.
  if (spec.oauthNeedsMajorOne && typeOf(entry) === "oauth" && copy.openCodeMajor !== "1")
    throw new HarnessError(
      "PROFILE_NOT_AUTHENTICATED",
      `${runtimeProviderInfo(runtime).label} would refresh your ${provider} sign-in inside the page's own folder, and yours would stop working. Pick a model of a provider you added with an API key.`,
      false,
      { runtime, provider },
    );
  return { entry, file };
}

/** The environment variables OpenCode reads a provider's key from (its login is that variable). */
function openCodeKeyVariables(provider: string): string[] {
  const known: Record<string, string[]> = {
    opencode: ["OPENCODE_API_KEY"],
    "opencode-go": ["OPENCODE_API_KEY"],
    google: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
  };
  return known[provider] ?? [`${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`];
}

/**
 * The newest login for `provider` in OpenCode 2's database. Undefined: no such database (or
 * table); null: none for this provider. Opened immutable: nothing is written beside the user's
 * database (no -wal or -shm file) and no lock is waited for; a login OpenCode added a moment ago
 * and has not yet moved from its -wal file into the database is not seen until it has.
 */
function storedLogin(
  database: string,
  provider: string | null,
): Record<string, unknown> | null | undefined {
  if (!existsSync(database)) return undefined;
  let db: DatabaseSync | null = null;
  try {
    const url = pathToFileURL(database);
    url.searchParams.set("mode", "ro");
    url.searchParams.set("immutable", "1");
    db = new DatabaseSync(url, { readOnly: true });
    const table = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'credential'")
      .get();
    if (!table) return undefined;
    if (!provider) return null;
    const row = db
      .prepare(
        "SELECT value FROM credential WHERE integration_id = ? ORDER BY COALESCE(active, 0) DESC, time_updated DESC LIMIT 1",
      )
      .get(provider) as { value?: unknown } | undefined;
    if (typeof row?.value !== "string") return null;
    return parseLogin(Buffer.from(row.value));
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

function readAccountLogins(file: string): Record<string, unknown> | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) return null;
    return parseLogin(readFileSync(file));
  } catch {
    return null;
  }
}

/**
 * Host side, before a page session starts and after it ends, for a home with Kith's copy of the
 * login. When the copy's entry is not the one Kith put there (a CLI that refreshed its token),
 * it is merged back into the account's login file it came from (that provider's entry only, the
 * file's other logins kept) when it is a login (read without following a link, 1 byte to 1 MiB, a
 * JSON object whose entry is an object of the same type), newer than the account's file, and the
 * file is still there; the write is atomic. Whatever is there, Kith's copy of the account's
 * current login for the page model's provider is put back, and when it is another login than the
 * one the page's OpenCode database imported, that database is removed (OpenCode imports the login
 * file only when it makes its database). Contents are never logged or returned.
 */
function syncLoginCopy(page: PageProviderHome, copy: LoginCopy): CredentialSync {
  const spec = PAGE_RUNTIME_SPECS[page.runtime];
  const folder = spec.homeLogin(page.home);
  const entry = path.join(folder, spec.loginFile);
  const previous = readMarker(copy.marker);
  let outcome: CredentialSync = { result: "relinked" };
  /** What the page's database imported, as far as Kith knows. */
  let held = previous?.digest ?? null;
  let present = false;
  try {
    lstatSync(entry);
    present = true;
  } catch {
    // no copy yet
  }
  if (present) {
    const read = readPageLogin(entry);
    if ("refused" in read) outcome = { result: "refused", reason: read.refused };
    else if (!previous) outcome = { result: "relinked" };
    else {
      const fresh = previous.provider ? read.login[previous.provider] : undefined;
      if (digestOf(fresh) === previous.digest) outcome = { result: "unchanged" };
      else {
        outcome = mergeBack(previous, fresh, read.mtimeMs);
        if (outcome.result === "written-back") held = digestOf(fresh);
      }
    }
  }
  let login: ReturnType<typeof accountLogin>;
  try {
    login = accountLogin(copy, page.runtime);
  } catch (error) {
    removeFromWork(entry, homesOf(page));
    throw error;
  }
  // A provider without a stored login reads its key from Kith's environment.
  page.envKeep = [
    ...PAGE_RUNTIME_SPECS[page.runtime].settingsEnv(copy.provider),
    ...(copy.provider && !login.entry ? (spec.keyVariables?.(copy.provider) ?? []) : []),
    ...(spec.settingsVariables?.(copy.account.config, copy.provider) ?? []),
  ];
  const digest = digestOf(login.entry);
  const text = `${JSON.stringify(copy.provider && login.entry ? { [copy.provider]: login.entry } : {}, null, 2)}\n`;
  writeHomeFile(page, entry, text);
  const database = PAGE_RUNTIME_SPECS[page.runtime].database;
  if (database && held !== digest)
    for (const suffix of ["", "-wal", "-shm", "-journal"])
      removeFromWork(path.join(folder, `${database}${suffix}`), homesOf(page));
  const marker: CopyMarker = {
    file: login.file,
    provider: copy.provider,
    digest,
    type: typeOf(login.entry),
  };
  const markerText = JSON.stringify(marker);
  if (JSON.stringify(previous) !== markerText)
    writeFileSync(copy.marker, markerText, { mode: 0o600 });
  if (outcome.result === "unchanged" && held !== digest) outcome = { result: "relinked" };
  return outcome;
}

/** Merges a refreshed entry back into the account's login file it came from. */
function mergeBack(previous: CopyMarker, fresh: unknown, freshMtimeMs: number): CredentialSync {
  if (!previous.file || !previous.provider)
    return { result: "refused", reason: "the login in the page home is not one Kith gave it" };
  // Only a sign-in OpenCode refreshes changes by itself: a changed key is the agent's own.
  if (previous.type !== "oauth")
    return { result: "refused", reason: "the login in the page home is not a refreshed sign-in" };
  if (
    !fresh ||
    typeof fresh !== "object" ||
    Array.isArray(fresh) ||
    typeOf(fresh) !== previous.type
  )
    return {
      result: "refused",
      reason: "the login in the page home is not a login of the same kind",
    };
  if (!existsSync(previous.file))
    return { result: "refused", reason: "the account's login file is gone" };
  const target = realpathSync(previous.file);
  const current = statSync(target);
  if (freshMtimeMs <= current.mtimeMs)
    return { result: "refused", reason: "the login in the page home is older than yours" };
  const logins = current.isFile() ? readAccountLogins(target) : null;
  if (!logins) return { result: "refused", reason: "your login file is not one Kith can change" };
  replaceFile(
    target,
    `${JSON.stringify({ ...logins, [previous.provider]: fresh }, null, 2)}\n`,
    current.mode & 0o777,
  );
  return { result: "written-back" };
}
