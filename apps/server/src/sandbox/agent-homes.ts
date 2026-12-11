import { randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  HarnessError,
  type PermissionLevel,
  type RuntimeName,
  runtimeProviderInfo,
} from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import { removeFromWork } from "../pages/work-files.js";
import { readJsonc } from "../util/jsonc.js";
import {
  type CopiedLogin,
  type CredentialSync,
  codexAccount,
  digestOf,
  readAccountLogins,
  replaceFile,
  storedLogins,
  syncCopiedLogin,
  syncLinkedLogin,
  typeOf,
} from "./login-link.js";
import { type ProviderHome, providerAccess } from "./provider-access.js";
import { providerHome } from "./provider-homes.js";

/**
 * Agent homes: below Full access, a task session's CLI runs in a folder Kith owns,
 * `<dataDir>/agent-homes/<account>/<runtime>/`, instead of the user's own (`~/.pi/agent`, ...).
 * It holds:
 * - a copy of everything the CLI loads from its folder by itself (the runtime's protected paths:
 *   settings, MCP servers, instructions, add-ons), refreshed before each session from the user's
 *   folder. A protected path the user lacks is made empty, so every one exists and the sandbox
 *   keeps all of them read-only (a missing path cannot be protected without creating it);
 * - a link to the user's login file, with a refreshed login written back (login-link);
 * - the CLI's own state (sessions, caches, downloaded tools), written by the CLI.
 * Nothing a session writes reaches the user's own CLI or a Full access session, and nothing is
 * ever created in the user's folder. One home per account and runtime: the account's sessions
 * share it as they share the user's folder at Full access.
 */

export type AgentHomeRuntime = "pi" | "codex" | "claude" | "opencode";

export interface AgentHome {
  runtime: AgentHomeRuntime;
  /** Kith's folder for the CLI. */
  home: ProviderHome;
  /** The user's own folder for the account (settings copied from it, login linked to it). */
  real: ProviderHome;
  /** The user's login files the home links: the only paths of `real` a session may write. */
  credentialFiles: string[];
  /** The home holds Kith's copy of the login (its login is synced through this). */
  loginCopy?: CopiedLogin;
  /** The variables that move the CLI to the home. */
  env: Record<string, string>;
}

interface AgentHomeSpec {
  /**
   * How the home has the login: "link" to the user's file (one login), or Kith's "copy" of it
   * (a file of several providers' logins the CLI locks beside itself: pi), or Kith's copy of the
   * account's API keys only ("keys": OpenCode, whose sign-ins Kith cannot give back, see
   * openCodeKeys).
   */
  login: "link" | "copy" | "keys";
  /** The login file, in the account's folder. */
  loginFile: string;
  /** The account a login names (Codex): a login of another account is not written back. */
  accountOf?(login: Record<string, unknown>): string | null;
  /**
   * The content a protected FILE the user lacks gets: content the CLI treats as no setting.
   * Every protected file should have one: a missing one is blocked by the sandbox with a
   * placeholder the CLI may see (pi reads an unreadable SYSTEM.md's path as its prompt).
   */
  neutral: Readonly<Record<string, string>>;
  /** Protected names that are folders: an empty one when the user lacks it. */
  folders: readonly string[];
  env(home: ProviderHome): Record<string, string>;
  /** Where the CLI's folders are in the home (default: the home is its one folder). */
  layout?(base: string): ProviderHome;
}

const OPENCODE_FOLDERS = ["config", "data", "cache", "state"] as const;

const SPECS: Record<AgentHomeRuntime, AgentHomeSpec> = {
  claude: {
    // Linux: one login file, linked (Claude Code refreshes it by rename). macOS keeps it in the
    // Keychain: no file, and the default login's sessions sign in with Kith's token.
    login: "link",
    loginFile: ".credentials.json",
    neutral: { "settings.json": "{}\n", "settings.local.json": "{}\n", "CLAUDE.md": "" },
    folders: ["hooks", "agents", "commands", "plugins", "skills", "output-styles"],
    // Claude Code then keeps its state file (.claude.json) in the home too, not in yours.
    env: (home) => ({ CLAUDE_CONFIG_DIR: home.root }),
  },
  codex: {
    // One login of one account: linked, as page homes do (Codex refreshes it by rename).
    login: "link",
    loginFile: "auth.json",
    accountOf: codexAccount,
    neutral: {
      // An empty config.toml is Codex's defaults; hooks.json with no hooks.
      "config.toml": "",
      "hooks.json": '{"hooks":{}}\n',
      "AGENTS.md": "",
      "AGENTS.override.md": "",
    },
    folders: ["rules", "prompts", "skills", "plugins"],
    env: (home) => ({ CODEX_HOME: home.root }),
  },
  opencode: {
    login: "keys",
    loginFile: "auth.json",
    neutral: {
      "opencode.json": "{}\n",
      "opencode.jsonc": "{}\n",
      "config.json": "{}\n",
      "AGENTS.md": "",
    },
    folders: [
      ...["agent", "agents", "command", "commands", "mode", "modes", "plugin", "plugins"],
      ...["tool", "tools", "skill", "skills"],
    ],
    // OpenCode's four XDG folders, each with its own `opencode` folder, as in your home.
    layout: (base) => {
      const opencode = Object.fromEntries(
        OPENCODE_FOLDERS.map((name) => [name, path.join(base, name, "opencode")]),
      ) as Required<ProviderHome>["opencode"];
      return { root: opencode.config, opencode };
    },
    env: (home) =>
      Object.fromEntries(
        OPENCODE_FOLDERS.map((name) => [
          `XDG_${name.toUpperCase()}_HOME`,
          path.dirname(home.opencode![name]),
        ]),
      ),
  },
  pi: {
    login: "copy",
    loginFile: "auth.json",
    neutral: {
      "settings.json": "{}\n",
      "mcp.json": '{"mcpServers":{}}\n',
      // pi 1.8 refuses a models.json without "providers".
      "models.json": '{"providers":{}}\n',
      "keybindings.json": "{}\n",
      "AGENTS.md": "",
      "AGENTS.MD": "",
      "AGENTS.override.md": "",
      "CLAUDE.md": "",
      "CLAUDE.MD": "",
      // pi treats an empty SYSTEM.md as none and uses its own system prompt (if (customPrompt)).
      "SYSTEM.md": "",
      "APPEND_SYSTEM.md": "",
    },
    folders: ["extensions", "skills", "prompts", "themes"],
    env: (home) => ({ PI_CODING_AGENT_DIR: home.root }),
  },
};

const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;
/** The most entries a copied folder may have: more is not settings (a loop, a huge tree). */
const MAX_ENTRIES = 50_000;

export function hasAgentHome(runtime: RuntimeName): runtime is AgentHomeRuntime {
  return Object.hasOwn(SPECS, runtime);
}

function homesOf(config: Pick<HarnessConfig, "dataDir">): string {
  return path.join(path.resolve(config.dataDir), "agent-homes");
}

export function agentHomeRoot(
  config: Pick<HarnessConfig, "dataDir">,
  runtime: AgentHomeRuntime,
  profileId: string | null,
): string {
  const account = profileId ?? "default";
  if (!ACCOUNT.test(account))
    throw new HarnessError("VALIDATION_ERROR", "Not an account id.", false, { account });
  return path.join(homesOf(config), account, runtime);
}

/** Whether a folder is one of Kith's agent homes. */
export function isAgentHome(config: Pick<HarnessConfig, "dataDir">, root: string): boolean {
  const relative = path.relative(homesOf(config), path.resolve(root));
  const parts = relative.split(path.sep);
  if (
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    !hasAgentHome(parts[1] as RuntimeName)
  )
    return false;
  const spec = SPECS[parts[1] as AgentHomeRuntime];
  const base = path.join(homesOf(config), parts[0]!, parts[1]!);
  const home = spec.layout?.(base) ?? { root: base };
  return path.resolve(root) === home.root;
}

/**
 * The home for a session of this account and runtime, ready: created (0700), its copies of the
 * user's settings refreshed, its login linked. Host side, before the session starts.
 */
export function prepareAgentHome(
  config: HarnessConfig,
  runtime: AgentHomeRuntime,
  profile: Parameters<typeof providerHome>[2],
): AgentHome {
  const spec = SPECS[runtime];
  const real = providerHome(config, runtime, profile);
  const base = agentHomeRoot(
    config,
    runtime,
    profile && "id" in profile ? (profile.id ?? null) : null,
  );
  const account = path.dirname(base);
  const home: ProviderHome = spec.layout?.(base) ?? { root: base };
  for (const folder of [base, home.root, ...Object.values(home.opencode ?? {})])
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(account, 0o700);
  chmodSync(base, 0o700);
  const root = home.root;
  clearLeftovers(account, path.join(real.opencode?.data ?? real.root, spec.loginFile));
  copySettings(spec, real, root, account, runtime);
  if (spec.login === "keys") {
    copyOpenCodeKeys(real, home, account);
    return { runtime, home, real, credentialFiles: [], env: spec.env(home) };
  }

  const credential = path.join(real.root, spec.loginFile);
  const entry = path.join(root, spec.loginFile);
  const agentHome: AgentHome = {
    runtime,
    home,
    real,
    credentialFiles: spec.login === "link" && existsSync(credential) ? [credential] : [],
    env: spec.env(home),
    ...(spec.login === "copy"
      ? {
          loginCopy: {
            entry,
            credential,
            marker: path.join(account, `${runtime}.login.json`),
            trashParent: account,
          },
        }
      : {}),
  };
  if (agentHome.loginCopy || agentHome.credentialFiles.length > 0) syncAgentHome(agentHome);
  else if (isLink(entry)) removeFromWork(entry, account);
  return agentHome;
}

/**
 * The agent home a task session's CLI runs in: none at Full access (the CLI uses the user's own
 * folder there) or for a runtime without one yet.
 */
export function sessionAgentHome(
  config: HarnessConfig,
  runtime: RuntimeName,
  level: PermissionLevel,
  profile: Parameters<typeof providerHome>[2],
  /** The session model's provider (OpenCode: a sign-in provider keeps the user's folders). */
  provider: string | null = null,
): AgentHome | undefined {
  if (level === "full" || !hasAgentHome(runtime)) return undefined;
  if (runtime === "opencode") {
    const real = providerHome(config, runtime, profile);
    if (!openCodeKeys(real).has(provider ?? openCodeDefaultProvider(real))) return undefined;
  }
  return prepareAgentHome(config, runtime, profile);
}

/**
 * The provider a model is from: OpenCode names some models with it (`opencode-go/deepseek-…`,
 * listed under the provider `opencode`), else the agent's provider.
 */
export function modelProvider(selection: {
  provider: string | null;
  model: string | null;
}): string | null {
  const slash = selection.model?.indexOf("/") ?? -1;
  return slash > 0 ? selection.model!.slice(0, slash) : selection.provider;
}

/**
 * The provider of the default model in the account's OpenCode settings (`"model":
 * "provider/model"`), which a session with no model chosen runs on; a project's own settings are
 * not read in Kith's sessions. Files read in OpenCode's order, the last one's wins. Null: none set.
 */
function openCodeDefaultProvider(real: ProviderHome): string | null {
  let model: string | null = null;
  for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) {
    const value = readJsonc(path.join(real.root, name))?.model;
    if (typeof value === "string") model = value;
  }
  return model ? modelProvider({ provider: null, model }) : null;
}

/**
 * The account's OpenCode logins Kith can give a home: API keys only, from OpenCode 2's database
 * (read only) or else OpenCode 1's login file. A sign-in (OAuth) is never copied: OpenCode would
 * refresh it inside Kith's folder, and the account's own could stop working (its refresh token
 * spent), with no way for Kith to give it back to OpenCode 2's database.
 * `has(provider)`: a session on that provider can run in the home: it has a key login, or none
 * (a key in the environment, a local model); not a sign-in, nor an unknown provider (OpenCode's
 * own default model, which may be a sign-in one).
 */
function openCodeKeys(real: ProviderHome): {
  keys: Record<string, Record<string, unknown>>;
  has(provider: string | null): boolean;
} {
  const data = real.opencode?.data ?? real.root;
  const logins =
    storedLogins(path.join(data, "opencode.db")) ??
    readAccountLogins(path.join(data, "auth.json")) ??
    {};
  const keys: Record<string, Record<string, unknown>> = {};
  for (const [provider, login] of Object.entries(logins)) {
    if (!login || typeof login !== "object" || Array.isArray(login)) continue;
    const entry = login as Record<string, unknown>;
    const type = typeOf(entry);
    // OpenCode 2's database calls a key "key"; its login file (which it imports) calls it "api".
    if (type === "key" && typeof entry.key === "string")
      keys[provider] = { type: "api", key: entry.key };
    else if (type === "api" || type === "wellknown") keys[provider] = entry;
  }
  return {
    keys,
    has: (provider) =>
      provider !== null && (Object.hasOwn(keys, provider) || !Object.hasOwn(logins, provider)),
  };
}

/**
 * Host side, before each session: the home's login file holds the account's API keys. OpenCode 2
 * imports that file only when it makes its database, so when the keys changed since the home's
 * database was made, that database (its sessions with it) is moved away and made anew.
 */
function copyOpenCodeKeys(real: ProviderHome, home: ProviderHome, account: string): void {
  const data = home.opencode!.data;
  const { keys } = openCodeKeys(real);
  const marker = path.join(account, "opencode.login.json");
  let held: string | null = null;
  try {
    held = (JSON.parse(readFileSync(marker, "utf8")) as { digest?: string }).digest ?? null;
  } catch {
    // none yet
  }
  const digest = digestOf(keys);
  replaceFile(path.join(data, "auth.json"), `${JSON.stringify(keys, null, 2)}\n`, 0o600);
  if (held !== digest) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = path.join(data, `opencode.db${suffix}`);
      if (lstatExists(file)) removeFromWork(file, account);
    }
    writeFileSync(marker, JSON.stringify({ digest }), { mode: 0o600 });
  }
}

/**
 * While a session runs: its home's login is synced every `everyMs`, so a login the CLI refreshed
 * (spending the old refresh token) reaches the user's own file within moments, not at the end of
 * a long session, when the user's own CLI may already have failed with the spent token. Returns
 * the stop; the session's final sync follows it.
 */
export function keepAgentHomeInSync(
  home: AgentHome,
  sync: (home: AgentHome) => void,
  everyMs = 15_000,
): () => void {
  const timer = setInterval(() => sync(home), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Host side, after a session ends (and before the next): a refreshed login goes back. */
export function syncAgentHome(home: AgentHome): CredentialSync {
  if (home.loginCopy) return syncCopiedLogin(home.loginCopy);
  const credential = home.credentialFiles[0];
  if (!credential) return { result: "unchanged" };
  const spec = SPECS[home.runtime];
  return syncLinkedLogin({
    entry: path.join(home.home.root, spec.loginFile),
    credential,
    trashParent: path.dirname(home.home.root),
    signIn: () => signInError(home.runtime, credential),
    ...(spec.accountOf ? { accountOf: spec.accountOf } : {}),
  });
}

function signInError(runtime: AgentHomeRuntime, credential: string): HarnessError {
  const label = runtimeProviderInfo(runtime).label;
  return new HarnessError(
    "PROFILE_NOT_AUTHENTICATED",
    `Sign in to ${label} first: Kith found no ${label} login on this computer (${credential}).`,
    false,
    { runtime, credentialFile: credential },
  );
}

function isLink(entry: string): boolean {
  try {
    return lstatSync(entry).isSymbolicLink();
  } catch {
    return false;
  }
}

/** What a path holds, to tell whether it changed: kind, entries, total size, newest change. */
function signature(target: string, follow: boolean): string | null {
  let stat: Stats;
  try {
    stat = follow ? statSync(target) : lstatSync(target);
  } catch {
    return null;
  }
  if (stat.isFile()) return `file:${stat.size}:${stat.mtimeMs}:${stat.mode & 0o777}`;
  if (!stat.isDirectory()) return `other:${stat.mode}`;
  let entries = 0;
  let size = 0;
  let newest = stat.mtimeMs;
  const seen = new Set<string>();
  const walk = (folder: string) => {
    if (follow) {
      const resolved = realpathSync(folder);
      if (seen.has(resolved)) return;
      seen.add(resolved);
    }
    for (const name of readdirSync(folder)) {
      if (++entries > MAX_ENTRIES) return;
      const child = path.join(folder, name);
      let inner: Stats;
      try {
        inner = follow ? statSync(child) : lstatSync(child);
      } catch {
        continue;
      }
      newest = Math.max(newest, inner.mtimeMs);
      if (inner.isDirectory()) walk(child);
      else size += inner.size;
    }
  };
  walk(target);
  return `dir:${entries}:${size}:${newest}`;
}

/**
 * Refreshes the home's copy of each protected path. A path whose source (the user's, or the
 * neutral content) and copy are both as recorded is left alone; anything else at the home's path
 * (a changed copy, a link, a file where a folder belongs) is moved away without following it,
 * then copied anew.
 */
function copySettings(
  spec: AgentHomeSpec,
  real: ProviderHome,
  root: string,
  account: string,
  runtime: AgentHomeRuntime,
): void {
  const manifestFile = path.join(account, `${runtime}.copied.json`);
  let manifest: Record<string, { source: string; copy: string | null }> = {};
  try {
    manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  } catch {
    // none yet
  }
  const next: typeof manifest = {};
  const folders = new Set(spec.folders);
  // On a case-insensitive disk (macOS) AGENTS.md and AGENTS.MD are one file: handled once.
  const handled = new Set<number>();
  for (const source of providerAccess(runtime, real).readOnlyPaths) {
    const name = path.relative(real.root, source);
    const target = path.join(root, name);
    const sourceSignature =
      signature(source, true) ??
      (folders.has(name)
        ? "neutral:dir"
        : name in spec.neutral
          ? `neutral:${spec.neutral[name]}`
          : "none");
    const recorded = manifest[name];
    const existing = inode(target);
    if (existing !== null && handled.has(existing)) continue;
    if (recorded?.source === sourceSignature && recorded.copy === signature(target, false)) {
      next[name] = recorded;
      if (existing !== null) handled.add(existing);
      continue;
    }
    if (lstatExists(target)) removeFromWork(target, account);
    if (!sourceSignature.startsWith("neutral:") && sourceSignature !== "none")
      copyIn(source, target, account);
    else if (sourceSignature === "neutral:dir") mkdirSync(target, { mode: 0o700 });
    else if (sourceSignature.startsWith("neutral:"))
      writeFileSync(target, spec.neutral[name]!, { mode: 0o600, flag: "wx" });
    next[name] = { source: sourceSignature, copy: signature(target, false) };
    const made = inode(target);
    if (made !== null) handled.add(made);
  }
  // A name Kith no longer protects (a later version's list) is taken out: its copy may be a hard
  // link to the user's file, which the sandbox would no longer keep read-only.
  for (const name of Object.keys(manifest))
    if (!Object.hasOwn(next, name) && !path.isAbsolute(name) && !name.startsWith("..")) {
      const stale = path.join(root, name);
      if (lstatExists(stale)) removeFromWork(stale, account);
    }
  writeFileSync(manifestFile, JSON.stringify(next), { mode: 0o600 });
}

/**
 * What a Kith that was killed mid-way left: copies being staged and removals being finished in the
 * account's folder, and a half-written login beside the user's own (replaceFile's temp file, by
 * its exact name: nothing else of the user's is touched). Kith prepares homes one at a time, so
 * none of these belongs to work in progress.
 */
function clearLeftovers(account: string, credential: string): void {
  for (const name of readdirSync(account))
    if (/^\.(copy|trash)-[0-9a-f-]+$/.test(name))
      rmSync(path.join(account, name), { recursive: true, force: true });
  const folder = path.dirname(credential);
  const temp = new RegExp(`^\\.${escapeRegExp(path.basename(credential))}\\.kith-[0-9a-f]{12}$`);
  let names: string[] = [];
  try {
    names = readdirSync(folder);
  } catch {
    return;
  }
  for (const name of names)
    if (temp.test(name))
      try {
        if (lstatSync(path.join(folder, name)).isFile())
          rmSync(path.join(folder, name), { force: true });
      } catch {
        // gone already
      }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function inode(target: string): number | null {
  try {
    return lstatSync(target).ino;
  } catch {
    return null;
  }
}

/**
 * One file of the copy. Linux: a hard link to the user's file when both are on one disk (no
 * space, no time: Codex's plugins are hundreds of MB; bubblewrap mounts the home's protected
 * paths read-only, so the file can't be written through them, measured). macOS: never a hard
 * link, as its sandbox makes no promise for a second name of a file; a copy-on-write clone
 * (APFS: no space either). Else a copy.
 */
function copyFile(from: string, to: string): void {
  if (process.platform !== "darwin")
    try {
      linkSync(realpathSync(from), to);
      return;
    } catch {
      // another disk, or links not allowed here
    }
  copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}

function lstatExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies the user's file or folder into the home: built beside the home (out of a session's
 * reach) and moved into place. Links are followed (a skill kept elsewhere and linked is loaded by
 * the CLI the same way); a link loop or more than MAX_ENTRIES entries stops the copy short.
 */
function copyIn(source: string, target: string, account: string): void {
  const staging = path.join(account, `.copy-${randomBytes(6).toString("hex")}`);
  let entries = 0;
  const seen = new Set<string>();
  const copy = (from: string, to: string) => {
    let stat: Stats;
    try {
      stat = statSync(from);
    } catch {
      return; // a dangling link
    }
    if (stat.isFile()) {
      copyFile(from, to);
      return;
    }
    if (!stat.isDirectory()) return;
    const resolved = realpathSync(from);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    mkdirSync(to, { mode: 0o700 });
    for (const name of readdirSync(from)) {
      if (++entries > MAX_ENTRIES) return;
      copy(path.join(from, name), path.join(to, name));
    }
  };
  try {
    copy(source, staging);
    if (lstatExists(staging)) renameSync(staging, target);
  } finally {
    if (lstatExists(staging)) removeFromWork(staging, account);
  }
}
