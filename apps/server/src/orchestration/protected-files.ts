/**
 * What Kith refuses an agent outright, whatever it asks. Below Full: writes to the protected files,
 * the files that make Git or an agent run code (and the agents' own settings), and Kith checks
 * them before it commits a task's work. At every level, Full included: obvious deletes of
 * critical folders (the root, your home, system folders). Everything else is decided by the wall
 * and the permission level.
 */

import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { PermissionLevel } from "@kith/contracts";
import {
  COMMANDS,
  commandText,
  EDITS,
  inside,
  PROVIDER_CONFIG_PATHS,
  realPath,
  requestPaths,
  resolveFrom,
  SYSTEM_FOLDERS,
  scanTree,
  type TreeScan,
} from "./task-paths.js";

interface GuardContext {
  cwd: string;
  home?: string;
}

const CODE_REASON =
  "Files that make Git or the agents run code (.git/hooks, .git/config, .gitattributes, .mcp.json, .claude/, .envrc, agent settings) are never changed by an agent.";
const SETTINGS_REASON = "The agents' own settings are never changed by an agent.";
const DELETE_REASON = "Removing a critical folder is never allowed.";

/** Folders an agent never deletes: the system's, and the root and /home above your home. */
const CRITICAL = ["/", "/home", ...SYSTEM_FOLDERS];

const PROTECTED_NAMES = [
  ".gitattributes",
  ".mcp.json",
  ".claude",
  ".envrc",
  "opencode.json",
  "opencode.jsonc",
  ".opencode",
  ".codex",
  ".pi",
];

/** The protected file and folder names, as the agent is told them. */
export const protectedFileNames = (): string[] => [...PROTECTED_NAMES];

/** A protected file or folder name, whatever its case. */
export const isProtectedName = (name: string) => PROTECTED_NAMES.includes(name.toLowerCase());

const homeOf = (context: GuardContext) => context.home ?? homedir();

/** Whether a path is (in) a file that makes Git or an agent run code: Git's hooks and config, or
 * a protected name at any depth. Names are matched whatever their case. */
function codeRunningConfig(target: string): boolean {
  const parts = target.toLowerCase().split("/");
  const name = parts.at(-1) ?? "";
  const git = parts.indexOf(".git");
  const afterGit = git === -1 ? [] : parts.slice(git + 1);
  return (
    name === ".git" ||
    afterGit.includes("hooks") ||
    (afterGit.length > 0 && name.startsWith("config")) ||
    (afterGit.at(-2) === "info" && name === "attributes") ||
    parts.some(isProtectedName)
  );
}

/** Why a folder must never be opened for writing because it is, or is inside, a protected-file
 * name (`.claude`, `.codex`, `.opencode`, ...), or null. */
export function inProtectedFolder(folder: string): string | null {
  return folder.split("/").some(isProtectedName) ? CODE_REASON : null;
}

/** Paths that must never be removed: system folders, your home and anything above it. */
function isCriticalPath(target: string, home: string): boolean {
  return CRITICAL.some((entry) => resolve(entry) === target) || inside(target, home);
}

/** Why a write to this path is refused below Full, or null. */
export function protectedWrite(path: string, context: GuardContext): string | null {
  const home = homeOf(context);
  const plain = resolveFrom(path, context.cwd, { cwd: context.cwd, home });
  for (const candidate of [plain, realPath(plain)]) {
    if (PROVIDER_CONFIG_PATHS.some((entry) => inside(join(home, entry), candidate)))
      return SETTINGS_REASON;
    if (codeRunningConfig(candidate)) return CODE_REASON;
  }
  return null;
}

/** Redirections and their targets (`> f`, `2>/dev/null`, `&>f`, `2>&1`, `< f`). */
const REDIRECTION = /\d*(?:&>>?|[<>]>?&?)\s*[^\s;&|]+/g;
const SEGMENT_BREAK = /;|&&|\|\||\||&|\n|(?:^|\s)(?:do|then|else)(?=\s|$)/;
/** Programs that run the next command; the options of each that take a value. */
const RUNS_NEXT: Record<string, string[]> = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U"],
  command: [],
  env: ["-u", "-C", "-S"],
  nohup: [],
  nice: ["-n"],
  timeout: ["-s", "-k"],
  xargs: ["-n", "-I", "-L", "-P", "-s", "-d", "-E", "-a"],
  exec: ["-a"],
  setsid: [],
  builtin: [],
  ionice: ["-c", "-n", "-p", "-P", "-u"],
  chrt: [],
  busybox: [],
};
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);

/** Why this command line removes a critical folder (refused at every level), or null. */
export function criticalDelete(command: string, context: GuardContext): string | null {
  const home = homeOf(context);
  const text = command
    .replace(/\$\{HOME\}|\$HOME/g, home)
    .replace(/(^|[\s;&|(])~(?=\/|\s|$|[;&|)])/g, `$1${home}`)
    .replace(/["']/g, "")
    .replace(/\$\(|`/g, ";")
    .replace(REDIRECTION, " ");
  let dir = context.cwd;
  const critical = (operand: string) => {
    let value = operand.replace(/\/\*$/, "/");
    if (value.length > 1) value = value.replace(/\/$/, "");
    const target = resolveFrom(value, dir, { cwd: context.cwd, home });
    return isCriticalPath(target, home) || isCriticalPath(realPath(target), home);
  };
  for (const segment of text.split(SEGMENT_BREAK)) {
    const words = segment
      .split(/\s+/)
      .map((word) => word.replace(/[)}`]+$/, ""))
      .filter(Boolean);
    if (words[0]) words[0] = words[0].replace(/^(?:\$\(|\(|\{|`)+/, "");
    let at = words[0] === "" ? 1 : 0;
    while (at < words.length) {
      const word = words[at] as string;
      const wrapper = Object.hasOwn(RUNS_NEXT, word) ? RUNS_NEXT[word] : undefined;
      if (wrapper) {
        // `env -S 'script'`: the rest is a command line of its own.
        if (word === "env" && words[at + 1] === "-S") {
          const reason = criticalDelete(words.slice(at + 2).join(" "), { cwd: dir, home });
          if (reason) return reason;
          at = words.length;
          break;
        }
        at++;
        while (words[at]?.startsWith("-")) at += wrapper.includes(words[at] as string) ? 2 : 1;
        // timeout's duration and chrt's priority come before the command.
        if (word === "timeout" || (word === "chrt" && /^\d+$/.test(words[at] ?? ""))) at++;
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) at++;
      else break;
    }
    const name = basename(words[at] ?? "");
    const args = words.slice(at + 1);
    const script = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
    if (SHELLS.has(name) && script !== -1) {
      const reason = criticalDelete(args.slice(script + 1).join(" "), { cwd: dir, home });
      if (reason) return reason;
      continue;
    }
    if (name === "eval") {
      const reason = criticalDelete(args.join(" "), { cwd: dir, home });
      if (reason) return reason;
      continue;
    }
    if (name === "cd") {
      // Its folder is the first word that is not an option; a bare `cd` goes home (`cd ~` and
      // `cd "$HOME"` are expanded above). `cd -` goes back to a folder Kith does not know.
      const to = args.find((arg) => arg === "-" || !arg.startsWith("-"));
      if (to === undefined) dir = home;
      else if (to !== "-") dir = resolveFrom(to, dir, { cwd: context.cwd, home });
    } else if (name === "rm") {
      const forced = args.some(
        (arg) => arg === "--recursive" || arg === "--force" || /^-[a-zA-Z]*[rRf]/.test(arg),
      );
      if (forced && args.some((arg) => !arg.startsWith("-") && critical(arg))) return DELETE_REASON;
    } else if (name === "find") {
      const first = args.find((arg) => !arg.startsWith("-"));
      if (first !== undefined && args.includes("-delete") && critical(first)) return DELETE_REASON;
    }
  }
  return null;
}

/** Why this agent request is refused at this level, or null: a critical delete at every level,
 * a write to the protected files below Full. */
export function refusedAction(
  level: PermissionLevel | undefined,
  request: { operation: string; details: Record<string, unknown> },
  context: GuardContext,
): string | null {
  if (COMMANDS.has(request.operation)) {
    const text = commandText(request.details);
    return text === null ? null : criticalDelete(text, context);
  }
  if (level !== "full" && EDITS.has(request.operation))
    for (const path of requestPaths(request.details)) {
      const reason = protectedWrite(path, context);
      if (reason) return reason;
    }
  return null;
}

/**
 * The protected files and folders that exist in a worktree, at any depth. Symlinks
 * are listed by name but never followed; a listed folder is not entered.
 */
export function protectedPaths(worktree: string): TreeScan {
  return scanTree(worktree, isProtectedName);
}

/**
 * One walk for both: the protected files and folders under `root`, and every `.git` there (its
 * own and those of repositories inside it, as `gitFolders` lists them).
 */
export function protectedAndGitPaths(root: string): TreeScan & { gitFolders: string[] } {
  const scan = scanTree(root, (name) => isProtectedName(name) || name.toLowerCase() === ".git");
  const isGit = (entry: string) => basename(entry).toLowerCase() === ".git";
  return {
    found: scan.found.filter((entry) => !isGit(entry)),
    gitFolders: scan.found.filter(isGit),
    complete: scan.complete,
  };
}

/**
 * The protected files among a task's changed paths (relative to the repository): those that
 * make Git or an agent run code, at any depth, and anything inside a `.git` folder. Kith asks
 * before committing any of them.
 */
export function protectedFilesChanged(changedPaths: string[]): string[] {
  return changedPaths.filter((path) =>
    path.split("/").some((part) => part.toLowerCase() === ".git" || isProtectedName(part)),
  );
}

/** Protected files a task changed and an id of each one's content now ("" deleted). */
export interface ProtectedChanges {
  files: string[];
  contents: Record<string, string>;
  /** Kith's scan for ignored protected files stopped early (some couldn't be read)
   * and you have not said to go on without it. */
  unchecked?: boolean;
  /** When each ignored file the folder already had at the task's start was last changed. */
  changedAt?: Record<string, string>;
}
export const NO_CHANGES: ProtectedChanges = { files: [], contents: {} };

/** Both lists of protected-file changes as one (their paths do not overlap). */
export function joinProtected(a: ProtectedChanges, b: ProtectedChanges): ProtectedChanges {
  return {
    files: [...a.files, ...b.files],
    contents: { ...a.contents, ...b.contents },
    ...(a.unchecked || b.unchecked ? { unchecked: true } : {}),
    ...(a.changedAt || b.changedAt ? { changedAt: { ...a.changedAt, ...b.changedAt } } : {}),
  };
}

/** Whether Kith must stop for the user's Approve or Discard before committing. */
export const needsProtectedDecision = (never: ProtectedChanges) =>
  never.files.length > 0 || never.unchecked === true;

/** The stop shown when a task changed protected files (or Kith could not check them all):
 * nothing is committed until you choose. */
export function protectedFilesMessage(never: ProtectedChanges): string {
  const named = never.files.map((file) =>
    never.changedAt?.[file] ? `${file} (last changed ${never.changedAt[file]})` : file,
  );
  const changed = named.length
    ? ` The task changed files that make Git or an agent run code: ${named.join(", ")}.`
    : "";
  const unchecked = never.unchecked
    ? " Kith couldn't check every folder for protected files (some couldn't be read), so files there that make Git or an agent run code may have changed unseen; Approve goes on without that check."
    : "";
  const yours = never.changedAt
    ? " Discard puts back the version from the task's start, so an edit you made to one of these yourself during the task is lost."
    : "";
  return `Needs your help:${changed}${unchecked} Approve keeps them; Discard reverts them.${yours} Nothing is committed until you choose.`;
}
