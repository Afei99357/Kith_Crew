import { type ChildProcess, execFileSync, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import {
  DEFAULT_KITH_PORT,
  DOCKER_API_SOCKETS,
  HarnessError,
  type RuntimeName,
} from "@kith/contracts";
import { COMMAND_BRIDGE_ROOT } from "../orchestration/command-bridge.js";
import { protectedAndGitPaths } from "../orchestration/protected-files.js";
import { gitDirs, secretScan, type TreeScan, type WallReads } from "../orchestration/task-paths.js";
import { ownFile } from "../util/own-file.js";
import { isProcessAlive, resolveExecutable } from "../util/process.js";
import type { DeviceGrant } from "./devices.js";
import { trackSandboxPlaceholders } from "./placeholders.js";
import { homeReads, type ProviderHome, providerAccess } from "./provider-access.js";
import { prepareSandboxGit } from "./sandbox-git.js";
import type { HostMessage, ParentMessage } from "./sandbox-host.js";

export interface SandboxRequest {
  id: string;
  kind: "network";
  host: string;
  port: number | null;
}

/** A connection the user (or a session rule) refused. Source for the "permission" blocker. */
export interface SandboxDenial {
  host: string;
  port: number | null;
  reason: string;
}

export interface SandboxAnswer {
  allow: boolean;
  reason?: string;
  scope?: "once" | "session";
}

export interface SandboxSessionOptions {
  /** Device files bound in (all ordinary devices unless the project says "No devices"). */
  devices?: DeviceGrant;
  /** "No local services": local addresses ask like the internet. */
  noLocalServices?: boolean;
  /** "Allow local sockets": programs may use local (Unix) sockets; Docker's stay hidden. */
  localSockets?: boolean;
  /** "Keep agents' reads to this project": the home folder is hidden but for the project. */
  projectOnlyReads?: boolean;
  /** The session's private folder (see newSandboxBaseDir); a fresh one when absent. */
  baseDir?: string;
  /** null: the project's check commands (no provider hosts, state or home). */
  runtime: RuntimeName | null;
  worktree: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /**
   * The CLI's folders: Kith's agent home for it (`ownedHome`), else the user's own (see
   * providerHome). Its state is writable, its settings read-only; in the user's own folders only
   * the settings that exist, as nothing is created there.
   */
  providerHome: ProviderHome;
  /**
   * The provider home is Kith's own (an agent home): every protected path in it is read-only,
   * missing ones too (on Linux the sandbox makes a placeholder for a missing one, in Kith's
   * folder, never in the user's).
   */
  ownedHome?: boolean;
  hideSecretFiles?: boolean;
  /** Project allow rules and task grants (srt patterns): allowed without a question. */
  allowedDomains: string[];
  /** Project deny rules (srt patterns): refused without a question, and reported. */
  deniedDomains: string[];
  /**
   * Addresses (IPs or CIDRs) a name may not resolve to when the sandbox dials it, on top of srt's
   * own (loopback, link-local, this machine's): checked on the address dialled (page sessions:
   * the private ranges).
   */
  deniedResolvedAddresses?: string[];
  /**
   * The provider's own model servers by address and port (`192.168.1.50:1234`), which its host
   * names may resolve to although `deniedResolvedAddresses` covers them (a page's model server on
   * the local network). Listed for srt as literal allows, port and all.
   */
  modelServerAddresses?: string[];
  /**
   * Ports of Kith servers (this one and the default): refused on every local address without a
   * question, whatever the rules say. The default port is always included.
   */
  kithPorts?: number[];
  ask: (request: SandboxRequest) => Promise<SandboxAnswer>;
  /** Called for every request answered with deny. */
  onDenied?: (denial: SandboxDenial) => void;
  /**
   * A site the sandbox dialed for an allowed connection (its client still waiting), or refused by
   * an earlier answer of the session without asking (`allowed: false`).
   */
  onReached?: (site: { host: string; port: number | null; allowed: boolean }) => void;
  /** Extra paths kept read-only inside writable folders. */
  readOnlyPaths?: string[];
  /** Folders outside the worktree the project's folder rules open for writing (existing only). */
  writablePaths?: string[];
  /** Folders you allowed the session to read (rules, task grants, an "Allow once" answer). */
  readablePaths?: string[];
  /**
   * A writing session's own Git folder (`orchestration/session-git.ts`): writable by this session
   * only, and what its `git` uses for the task's folder.
   */
  sessionGit?: string;
  /** Folders kept hidden inside the readable parts of your home (Kith's own data folder). */
  hiddenPaths?: string[];
  /**
   * The session only reads: the worktree is readable, not a write root (so the sandbox puts no
   * write protections of its own inside it either).
   */
  readOnly?: boolean;
}

export interface SandboxSession {
  /** The sandboxed command's process group (its leader); ending it ends everything it started. */
  pid: number;
  /** The sandbox host; its exit code is the CLI's. Its own stdio is not the CLI's. */
  child: ChildProcess;
  /** The wrapped CLI's own stdin, stdout and stderr (never the host's, see sandbox-host.ts). */
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** Allow these hosts for the rest of this session without asking. */
  allow(hosts: string[]): void;
  /** End the CLI and everything it started, and remove the session's temp folder. */
  stop(): Promise<void>;
}

const HOST_ENTRY = fileURLToPath(ownFile(import.meta.url, "./sandbox-host"));
const FIX =
  process.platform === "linux"
    ? "Install bubblewrap, socat and ripgrep (for example `sudo apt install bubblewrap socat ripgrep` or `sudo pacman -S bubblewrap socat ripgrep`), then start the task again."
    : "Kith can only sandbox agents on Linux and macOS.";

type Availability = { ok: true } | { ok: false; reason: string };

/** The tools the sandbox needs are installed (srt's own check). */
function dependenciesAvailable(): Availability {
  if (!SandboxManager.isSupportedPlatform()) {
    return { ok: false, reason: `The agent sandbox is not supported on this system. ${FIX}` };
  }
  const check = SandboxManager.checkDependencies();
  if (check.errors.length > 0) {
    return {
      ok: false,
      reason: `The agent sandbox can't start: ${check.errors.join("; ")}. ${FIX}`,
    };
  }
  return { ok: true };
}

/** A failed start is checked again after this long (the user may have fixed the system). */
const PROBE_RETRY_MS = 60_000;
let probe: { result: Promise<Availability>; until: number } | null = null;

/**
 * Whether Kith's sandbox can run agents here. Installed tools are not enough: some systems refuse
 * the user namespaces it needs (Ubuntu 24.04 restricts them by default; some virtual machines
 * refuse a nested one), and every agent would then fail with a cryptic error. So the first call
 * starts `true` in a real sandbox and remembers the answer: for good when it works, for a minute
 * when it does not (the user may fix the system meanwhile).
 */
export async function sandboxAvailable(): Promise<Availability> {
  const dependencies = dependenciesAvailable();
  if (!dependencies.ok) return dependencies;
  if (!probe || Date.now() > probe.until) {
    const result = probeSandbox();
    const current = { result, until: Number.POSITIVE_INFINITY };
    probe = current;
    void result.then((answer) => {
      if (!answer.ok) current.until = Date.now() + PROBE_RETRY_MS;
    });
  }
  return probe.result;
}

const USER_NAMESPACES =
  process.platform === "linux"
    ? " This system does not let programs create the user namespaces the sandbox needs. On Ubuntu 23.10 and later they are restricted by default: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` allows them (add it to /etc/sysctl.d/ to keep it after a restart). Some virtual machines and containers do not allow them at all."
    : "";

const NAMESPACE_WORDS = /namespace|userns|setgroups|uid_map|gid_map/i;

async function probeSandbox(): Promise<Availability> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "kith-sandbox-check-")));
  let output = "";
  try {
    const session = await launchSandboxed({
      runtime: null,
      worktree: dir,
      argv: ["true"],
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: path.join(dir, "home") },
      providerHome: { root: path.join(dir, "provider") },
      allowedDomains: [],
      deniedDomains: [],
      ask: async () => ({ allow: false }),
    });
    session.stdout.on("data", (data) => (output += String(data)));
    session.stderr.on("data", (data) => (output += String(data)));
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 30_000);
      session.child.once("exit", (exit) => {
        clearTimeout(timer);
        resolve(exit);
      });
    });
    await session.stop();
    if (code === 0) return { ok: true };
    // The line that names the cause when there is one (a refused namespace), else the first.
    const lines = output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const namespaceLine = lines.find((line) => NAMESPACE_WORDS.test(line));
    const first = namespaceLine ?? lines[0];
    const namespaces = namespaceLine !== undefined;
    return {
      ok: false,
      reason: `Kith's sandbox could not start on this system${first ? `: ${first}` : code === null ? ": it did not finish in 30 seconds" : ""}.${namespaces ? USER_NAMESPACES : ""}`,
    };
  } catch (error) {
    return {
      ok: false,
      reason: `Kith's sandbox could not start on this system: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Whether this runtime's sessions may open local ports, and so reach this computer's local
 * addresses: OpenCode on macOS (its server; see the network rules above).
 */
export function opensLocalPorts(
  runtime: RuntimeName | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return runtime === "opencode" && platform === "darwin";
}

/** Where the sandbox runtime is installed (its seccomp helper runs inside the sandbox). */
const SANDBOX_RUNTIME_ROOT = path.dirname(
  path.dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/sandbox-runtime"))),
);

/**
 * The repository a linked worktree (or a submodule) belongs to, which Git must read: the `.git`
 * folder its `.git` file names, accepted only when it really is `<repo>/.git/worktrees/<name>` or
 * `<repo>/.git/modules/…` and that `.git` folder is not your home or above it. For a folder with
 * its own `.git` folder, nothing extra.
 */
export function gitRepository(worktree: string, userHome: string = homedir()): string[] {
  const dotGit = path.join(worktree, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return [];
    const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
    if (!target) return [];
    const real = realpathSync(path.resolve(worktree, target));
    const match = /^(.*\/\.git)\/(?:worktrees\/[^/]+|modules\/.+)$/.exec(real);
    if (!match) return [];
    const repository = match[1]!;
    // Never a repository of your home folder or of anything holding it.
    if (!path.relative(path.dirname(repository), userHome).startsWith("..")) return [];
    return [repository];
  } catch {
    return [];
  }
}

/**
 * Where the program being run is installed: its own folder, or the install folder holding its
 * `bin` (a versioned toolchain such as `…/nodejs/node-v24/bin`), never a shared folder such as
 * `~/.local`, `/usr` or your home.
 */
export function programRoot(command: string, userHome: string = homedir()): string | null {
  try {
    const real = realpathSync(
      command.includes("/") ? command : (resolveExecutable(command) ?? command),
    );
    const folder = path.dirname(real);
    const parent = path.dirname(folder);
    const shared = new Set(
      ["/", "/usr", "/usr/local", "/opt", userHome, path.join(userHome, ".local")].map((entry) =>
        path.resolve(entry),
      ),
    );
    const holdsHome = (dir: string) => !path.relative(dir, userHome).startsWith("..");
    if (path.basename(folder) === "bin" && !shared.has(parent) && !holdsHome(parent)) return parent;
    return holdsHome(folder) ? null : folder;
  } catch {
    return null;
  }
}

/**
 * What stays read-only in a folder the agent may write: its protected files, and the `.git`
 * internals of its own repository and of every repository inside it (a folder of client
 * repositories). A nested `.git` that is a link or a `.git` file is followed to its Git folder
 * (`gitDirs`), wherever that is, and a `.git` file itself stays read-only.
 */
function readOnlyIn(folder: string): string[] {
  const scan = protectedAndGitPaths(folder);
  const own = path.join(folder, ".git");
  return [
    ...gitInternals(folder),
    ...scan.gitFolders
      .filter((entry) => entry !== own)
      .flatMap((entry) => {
        const repo = path.dirname(entry);
        const dotGit = path.join(repo, ".git");
        const file = lstatSync(dotGit, { throwIfNoEntry: false })?.isFile() === true;
        return [...(file ? [dotGit] : []), ...gitDirs(repo).flatMap(gitDirInternals)];
      }),
    ...scan.found,
  ];
}

/** `.git` internals of the worktree: hooks and config of a repository, or a linked worktree's `.git` file. */
function gitInternals(worktree: string): string[] {
  const dotGit = path.join(worktree, ".git");
  if (!existsSync(dotGit)) return [];
  if (!statSync(dotGit).isDirectory()) return [dotGit];
  return gitDirInternals(dotGit);
}

/** Hooks, config and attributes of one Git folder, and of its submodules. */
function gitDirInternals(dotGit: string): string[] {
  // An empty hooks folder is what `git init` makes; creating it ourselves means srt never needs a
  // host-side placeholder there (which a SIGKILLed host could not remove).
  mkdirSync(path.join(dotGit, "hooks"), { recursive: true });
  // Likewise an empty attributes file (Git reads none as no attributes), so it can be kept
  // read-only without a placeholder.
  const attributes = path.join(dotGit, "info", "attributes");
  if (!existsSync(attributes)) {
    mkdirSync(path.dirname(attributes), { recursive: true });
    writeFileSync(attributes, "");
  }
  return [
    path.join(dotGit, "hooks"),
    path.join(dotGit, "config"),
    attributes,
    ...submoduleInternals(dotGit),
  ];
}

/** Hooks, config and attributes of each existing submodule repository (`.git/modules/**`), nested ones too. */
function submoduleInternals(gitDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const child = path.join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(child).isDirectory();
      } catch {
        // a dangling link or a folder that vanished
      }
      if (!isDir) continue;
      if (existsSync(path.join(child, "config"))) {
        for (const part of ["hooks", "config", "info/attributes"])
          if (existsSync(path.join(child, part))) found.push(path.join(child, part));
        walk(path.join(child, "modules"));
      } else walk(child);
    }
  };
  walk(path.join(gitDir, "modules"));
  return found;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * The secret files a session with these options cannot read: in the task, the folders opened for
 * writing and the folders you allowed, but those you allowed by name.
 */
export function hiddenSecretFiles(
  options: Pick<
    SandboxSessionOptions,
    "worktree" | "writablePaths" | "readablePaths" | "hideSecretFiles"
  >,
): TreeScan {
  if (options.hideSecretFiles === false) return { found: [], complete: true };
  const readable = (options.readablePaths ?? []).map((entry) => path.resolve(entry));
  return secretScan(
    [
      path.resolve(options.worktree),
      ...(options.writablePaths ?? []).map((e) => path.resolve(e)),
      ...readable,
    ],
    readable,
  );
}

/** The inputs that decide what a session may read. */
export type WallOptions = Pick<
  SandboxSessionOptions,
  | "runtime"
  | "providerHome"
  | "worktree"
  | "argv"
  | "writablePaths"
  | "readablePaths"
  | "hiddenPaths"
  | "projectOnlyReads"
>;

/**
 * The wall's reads for a session (below Full), the one rule for "may this session read X": the
 * sandbox is built from it (`buildConfig`) and the permission gate decides reads by it
 * (`wallHides`). Your home is hidden but for the toolchains, Git settings and this agent's own
 * provider folders; the task's folder, the temp folder, the repository it belongs to, the program
 * being run and every folder you allowed are readable again; your session's runtime folder is
 * hidden; everything else (system folders) is readable. Secret files are hidden by name on top
 * (`hiddenSecretFiles`). Paths are not checked for existence.
 */
export function wallReads(
  options: WallOptions,
  tmpDir: string | null,
  userHome: string = homedir(),
): WallReads {
  const access = providerAccess(options.runtime, options.providerHome);
  const reads = homeReads(
    options.runtime === null ? null : options.providerHome,
    options.hiddenPaths ?? [],
    userHome,
    options.projectOnlyReads === true,
  );
  const worktree = path.resolve(options.worktree);
  const program = options.argv[0] ? programRoot(options.argv[0], userHome) : null;
  return {
    denyRead: unique([
      ...reads.denyRead,
      // Your session's runtime folder (desktop sockets: keyring, D-Bus, display).
      ...(process.env.XDG_RUNTIME_DIR ? [process.env.XDG_RUNTIME_DIR] : []),
      // Kith's command channels (their tokens): a session reads only its own again.
      COMMAND_BRIDGE_ROOT,
    ]),
    allowRead: unique([
      ...reads.allowRead,
      // The sandbox's own helpers (seccomp filter) run inside it.
      SANDBOX_RUNTIME_ROOT,
      worktree,
      ...(tmpDir ? [tmpDir] : []),
      ...gitRepository(worktree, userHome),
      ...(program ? [program] : []),
      ...access.writablePaths,
      ...(options.writablePaths ?? []).map((entry) => path.resolve(entry)),
      ...(options.readablePaths ?? []).map((entry) => path.resolve(entry)),
    ]),
  };
}

/** The sandbox's settings for one session (exported for the per-level contract tests). */
export function buildConfig(
  options: SandboxSessionOptions,
  tmpDir: string,
  hidden = hiddenSecretFiles(options),
  platform: NodeJS.Platform = process.platform,
): SandboxRuntimeConfig {
  const access = providerAccess(options.runtime, options.providerHome);
  for (const state of access.writablePaths) {
    // State folders are created so the CLI can use them (as it would itself); state files
    // (~/.claude.json) are not.
    if (!existsSync(state) && path.extname(state) === "") mkdirSync(state, { recursive: true });
  }
  // In Kith's own provider home every protected path is read-only, missing ones too. In the
  // user's real folders (pages and providers without an agent home) only the ones that exist:
  // on Linux srt can only block a missing path by making a placeholder for it on disk (removed
  // afterwards, but left behind if Kith is killed), so there a missing one is not protected.
  const protectedSettings = options.ownedHome
    ? access.readOnlyPaths
    : access.readOnlyPaths.filter((entry) => existsSync(entry));
  const worktree = path.resolve(options.worktree);
  const extra = (options.writablePaths ?? [])
    .map((entry) => path.resolve(entry))
    .filter(existsSync);
  // What the session may read: the wall Kith's permission gate decides reads by too.
  const reads = wallReads(options, tmpDir);
  // srt sees only the provider's own hosts; project rules are applied by the host's ask().
  return {
    // macOS: programs that check HTTPS certificates the system's way (Codex, Go and Swift
    // tools, Rust's platform verifier) ask Apple's trustd; without it every HTTPS connection
    // fails inside the sandbox ("error sending request"). Allowing it lets trustd itself fetch
    // certificate status outside Kith's proxy, the library's "weaker network isolation".
    ...(platform === "darwin" ? { enableWeakerNetworkIsolation: true } : {}),
    network: {
      allowedDomains: [...access.allowedDomains, ...(options.modelServerAddresses ?? [])],
      deniedDomains: access.deniedDomains,
      ...(options.deniedResolvedAddresses?.length
        ? { deniedResolvedAddresses: options.deniedResolvedAddresses }
        : {}),
      // The sandbox otherwise blocks every local socket (multiprocessing fails or hangs).
      ...(options.localSockets ? { allowAllUnixSockets: true } : {}),
      // macOS: OpenCode 2 starts its own server on a local port and stops without it. The macOS
      // sandbox can only open local ports all together, so its sessions may also reach other
      // programs on this computer's local addresses, Kith's own server among them (Linux gives
      // each session its own network instead). Settings → Providers → OpenCode says so.
      ...(opensLocalPorts(options.runtime, platform) ? { allowLocalBinding: true } : {}),
    },
    filesystem: {
      denyRead: unique([
        ...reads.denyRead,
        ...(options.localSockets ? DOCKER_API_SOCKETS : []),
        // Secret files (.env, keys, ...) in the task and the folders you allowed, until you
        // allow one by name (the gate asks for them by name: `hiddenSecret`).
        ...hidden.found,
      ]).filter((entry) => existsSync(entry)),
      allowRead: reads.allowRead.filter((entry) => existsSync(entry)),
      allowWrite: unique([
        ...(options.readOnly ? [] : [worktree]),
        tmpDir,
        ...access.writablePaths.filter(existsSync),
        ...extra,
      ]),
      denyWrite: unique([
        // The `.git` internals of the folder's repository and of each repository inside it, and
        // the protected files (provider settings, .mcp.json, .envrc, ...) that exist there.
        // Only existing ones: a missing one would need a placeholder on disk.
        ...readOnlyIn(worktree),
        // A folder opened by a rule: the same.
        ...extra.flatMap(readOnlyIn),
        ...protectedSettings,
        ...(options.readOnlyPaths ?? []),
      ]),
    },
  };
}

const TMP_PREFIX = "kith-sbx-";

/**
 * A fresh, not yet created folder for one sandboxed session's private files. Its `t` folder is
 * the session's temp folder (TMPDIR/TMP/TEMP, and zsh's TMPPREFIX), known before the session starts.
 */
export function newSandboxBaseDir(): string {
  return path.join("/tmp", `${TMP_PREFIX}${process.pid}-${randomBytes(6).toString("hex")}`);
}

/** The session temp folder (TMPDIR inside the sandbox) under a sandbox base folder. */
export const sandboxTmpDir = (baseDir: string) => path.join(baseDir, "t");

/**
 * Remove session folders left by Kith servers that are gone (a host killed with SIGKILL cannot
 * clean up). Names are `kith-sbx-<server pid>-<random>`; other names are left alone.
 */
export function sweepStaleSandboxDirs(root = "/tmp"): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const match = new RegExp(`^${TMP_PREFIX}(\\d+)-\\w+$`).exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!isProcessAlive(pid)) rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

/** Variables every sandboxed command keeps: the basics of a shell, locale, terminal and certificates. */
const BASE_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TERM",
  "COLORTERM",
  "TZ",
  "NO_COLOR",
  "FORCE_COLOR",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);
/** Each provider CLI's own variables (its folders, its login and Kith's settings for it). */
const PROVIDER_ENV: Record<RuntimeName, RegExp> = {
  codex: /^(CODEX_|OPENAI_)/,
  claude: /^(CLAUDE_|ANTHROPIC_)/,
  opencode: /^OPENCODE_|_API_KEY$/,
  pi: /^PI_|_API_KEY$/,
  antigravity: /^$/,
  copilot: /^$/,
  cursor: /^$/,
};

/** Your Git name and email (Git's own settings stay hidden from the sandbox). */
let gitIdentity: Record<string, string> | null = null;
function gitIdentityEnv(): Record<string, string> {
  if (gitIdentity) return gitIdentity;
  const read = (key: string) => {
    try {
      return execFileSync("git", ["config", "--global", "--get", key], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  const name = read("user.name");
  const email = read("user.email");
  gitIdentity = {
    ...(name ? { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name } : {}),
    ...(email ? { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } : {}),
  };
  return gitIdentity;
}

/**
 * The environment a sandboxed command gets: only the basics, the locale, the provider's own
 * variables and Kith's (KITH_*), plus your Git identity. Tokens and keys in Kith's own
 * environment (GITHUB_TOKEN, AWS_*, HF_TOKEN, …) never reach it.
 */
export function sandboxEnv(
  env: NodeJS.ProcessEnv,
  runtime: RuntimeName | null,
  extra: Record<string, string>,
): Record<string, string> {
  const own = runtime ? PROVIDER_ENV[runtime] : null;
  const out: Record<string, string> = { ...gitIdentityEnv() };
  for (const [key, value] of Object.entries(env))
    if (
      value !== undefined &&
      (BASE_ENV.has(key) || key.startsWith("LC_") || key.startsWith("KITH_") || own?.test(key))
    )
      out[key] = value;
  return { ...out, ...extra };
}

/**
 * Resolves once the host is gone: it exited, or its fork never started (then no exit comes).
 * Its 'error' (a closed channel, a failed fork) is handled here, so it is never an uncaught
 * exception in Kith; a host whose channel failed is killed, and its exit follows.
 */
export function watchHost(host: ChildProcess): Promise<void> {
  return new Promise<void>((resolve) => {
    host.once("exit", () => resolve());
    host.on("error", () => {
      if (host.pid === undefined) resolve();
      else if (!host.connected) host.kill("SIGKILL");
    });
  });
}

/**
 * Sends to the host when its channel is open. The channel can close before Kith hears of it
 * (the host died while Kith was busy): the send then fails into its callback and is dropped,
 * since the host's exit settles everything that waited on it.
 */
export function postToHost(host: ChildProcess, message: object): void {
  if (!host.connected) return;
  host.send(message, () => {});
}

/** The session's own Git folder joins the folders it may write (and so read). */
export function withSessionGit<T extends { writablePaths?: string[]; sessionGit?: string }>(
  options: T,
): T {
  return options.sessionGit
    ? { ...options, writablePaths: [...(options.writablePaths ?? []), options.sessionGit] }
    : options;
}

export async function startSandboxed(input: SandboxSessionOptions): Promise<SandboxSession> {
  const available = await sandboxAvailable();
  if (!available.ok) throw new HarnessError("SANDBOX_UNAVAILABLE", available.reason);
  return launchSandboxed(input);
}

/** Starts the session; the caller has checked that the sandbox is available. */
async function launchSandboxed(input: SandboxSessionOptions): Promise<SandboxSession> {
  const options = withSessionGit(input);

  // Short paths: srt's unix sockets live under `s` (108-byte sun_path limit). `t` is the CLI's
  // temp folder (writable); `s` holds srt's sockets and is not writable from inside.
  // Private to this user: created here, never reused (mkdir fails if the name is taken).
  const baseDir = options.baseDir ?? newSandboxBaseDir();
  mkdirSync(baseDir, { mode: 0o700 });
  const tmpDir = sandboxTmpDir(baseDir);
  const srtTmpDir = path.join(baseDir, "s");
  mkdirSync(tmpDir);
  mkdirSync(srtTmpDir);
  const removeTmp = () => rmSync(baseDir, { recursive: true, force: true });
  let config: SandboxRuntimeConfig;
  // Registered before srt can create placeholders, released once the host (and srt's cleanup) is done.
  let releasePlaceholders = () => {};
  let git: ReturnType<typeof prepareSandboxGit> | undefined;
  try {
    const hidden = hiddenSecretFiles(options);
    const placeholders = await trackSandboxPlaceholders(options.cwd);
    if (placeholders) {
      releasePlaceholders = placeholders.release;
      git = prepareSandboxGit(baseDir, placeholders, hidden.found, options.sessionGit);
    }
    config = buildConfig(options, tmpDir, hidden);
  } catch (error) {
    releasePlaceholders();
    removeTmp();
    throw error;
  }
  let host: ChildProcess;
  try {
    host = fork(HOST_ENTRY, [], {
      cwd: options.cwd,
      execArgv: [],
      // 0-2: the host's own (stdout to nowhere, stderr drained); 3: IPC; 4-6: the CLI's stdio.
      stdio: ["ignore", "ignore", "pipe", "ipc", "pipe", "pipe", "pipe"],
      serialization: "json",
    });
  } catch (error) {
    releasePlaceholders();
    removeTmp();
    throw error;
  }

  // The host's own stderr (a Node warning, a crash): drained so it can never block the host.
  host.stderr?.resume();
  let cliPid: number | undefined;
  const exited = watchHost(host);
  void exited.then(() => {
    // Backstop if the host died without cleaning up: end the CLI's process group.
    if (cliPid) {
      try {
        process.kill(-cliPid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    removeTmp();
    releasePlaceholders();
  });

  const post = (message: ParentMessage) => postToHost(host, message);

  const started = new Promise<void>((resolve, reject) => {
    host.on("message", (message: HostMessage) => {
      switch (message.type) {
        case "started":
          cliPid = message.pid;
          resolve();
          return;
        case "start-failed":
          reject(
            new HarnessError(
              "SANDBOX_UNAVAILABLE",
              `The agent sandbox can't start: ${message.message}`,
            ),
          );
          return;
        case "ask":
          options
            .ask({ id: message.id, kind: "network", host: message.host, port: message.port })
            .catch((error: unknown) => ({
              allow: false,
              reason: error instanceof Error ? error.message : String(error),
            }))
            .then((answer: SandboxAnswer) => post({ type: "answer", id: message.id, ...answer }));
          return;
        case "denied":
          options.onDenied?.({ host: message.host, port: message.port, reason: message.reason });
          return;
        case "reached":
          options.onReached?.({
            host: message.host,
            port: message.port,
            allowed: message.allowed,
          });
          return;
        case "exit":
          return;
      }
    });
    void exited.then(() =>
      reject(
        new HarnessError(
          "SANDBOX_UNAVAILABLE",
          "The agent sandbox stopped before the agent started.",
        ),
      ),
    );
  });

  const env = sandboxEnv(
    options.env,
    options.runtime,
    providerAccess(options.runtime, options.providerHome).env,
  );
  if (git?.bin)
    env.PATH = [git.bin, env.PATH || process.env.PATH].filter(Boolean).join(path.delimiter);
  const argv =
    git?.executable && path.basename(options.argv[0] ?? "") === "git"
      ? [git.executable, ...options.argv.slice(1)]
      : options.argv;
  post({
    type: "start",
    argv,
    cwd: options.cwd,
    env: { ...env, ...git?.env, ...options.devices?.env },
    devices: options.devices?.paths ?? [],
    tmpDir,
    srtTmpDir,
    projectDenied: options.deniedDomains,
    projectAllowed: options.allowedDomains,
    kithPorts: [...new Set([DEFAULT_KITH_PORT, ...(options.kithPorts ?? [])])],
    noLocalServices: options.noLocalServices === true,
    config,
  });

  try {
    await started;
  } catch (error) {
    host.kill("SIGKILL");
    await exited;
    throw error;
  }

  return {
    pid: cliPid ?? host.pid ?? 0,
    child: host,
    // Node types stdio as five slots; the fork above made seven.
    stdin: (host.stdio as unknown as Writable[])[4]!,
    stdout: (host.stdio as unknown as Readable[])[5]!,
    stderr: (host.stdio as unknown as Readable[])[6]!,
    allow(hosts) {
      post({ type: "allow", hosts });
    },
    async stop() {
      if (host.exitCode !== null || host.signalCode !== null) {
        await exited;
        return;
      }
      post({ type: "stop" });
      const timer = setTimeout(() => host.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    },
  };
}
