import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { linuxGetCwdMandatoryDenyPaths } from "@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js";
import { runCommand } from "../util/process.js";

// On Linux srt keeps its mandatory write-protected paths (.bashrc, .gitconfig, .mcp.json, .vscode,
// .claude/commands, ...) read-only by bind-mounting over them; for each one missing under the
// sandbox's cwd it creates an empty placeholder on the host, which stays until the sandbox ends.
// Kith keeps one sandbox per agent session, so those placeholders sit in the worktree whenever Kith
// records the agent's work. Inside the sandbox the agent can neither create, change nor delete
// these paths, so nothing there is ever agent work: while a sandbox is alive on a worktree, Kith's
// git commands there ignore them. They are passed as ignore rules (core.excludesFile for that one
// command), not pathspecs: ignore rules only hide untracked files, and a placeholder only exists
// where the path did not, so tracked content (a project's own .vscode/ or .gitmodules) is never
// affected, in staging, status, diffs or merges alike. The rules name only the placeholders srt
// makes: a path missing when a sandbox started there that is still what srt makes (an empty file
// or an empty folder). They are worked out again for every git command, so a real file at one of
// those paths (one a writer at Full access made or filled meanwhile, or the user's own) stays
// visible to Kith's git commands, whichever session started first and wherever it ran.

interface Entry {
  sessions: number;
  /** The user's own global ignore rules, kept in front of the placeholders'. */
  own: string;
  /** srt's paths that were missing when a sandbox started in this worktree (absolute), from
   * every session's cwd. */
  candidates: Set<string>;
}

/** Live sandboxes by git top level of the worktree they run in. */
const live = new Map<string, Entry>();

/** The mandatory deny paths srt derives from a cwd, relative to it (srt's own list): an agent in
 * the sandbox can neither create nor change them in its folder. */
export function mandatoryDenyNames(): string[] {
  const cwd = process.cwd();
  return linuxGetCwdMandatoryDenyPaths().map((entry) => path.relative(cwd, entry));
}

/** The user's own global ignore file, which a per-command core.excludesFile would replace. */
async function userExcludes(topLevel: string): Promise<string> {
  const configured = await runCommand("git", [
    "-C",
    topLevel,
    "config",
    "--path",
    "--get",
    "core.excludesFile",
  ]);
  const file =
    configured.code === 0 && configured.stdout.trim()
      ? configured.stdout.trim()
      : path.join(
          process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
          "git",
          "ignore",
        );
  try {
    return readFileSync(path.resolve(topLevel, file), "utf8");
  } catch {
    return "";
  }
}

/**
 * Record a sandbox about to start with `cwd` as its working directory. Returns the function to call
 * once the sandbox has ended (srt has removed its placeholders by then).
 */
export interface SandboxPlaceholders {
  topLevel: string;
  excludes: string;
  release(): void;
}

/** Register a sandbox before it creates placeholders. Release after its cleanup finishes. */
export async function trackSandboxPlaceholders(cwd: string): Promise<SandboxPlaceholders | null> {
  const top = await runCommand("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return null;
  const topLevel = realpathSync(top.stdout.trim());
  const base = realpathSync(cwd);
  const missing = (process.platform === "linux" ? mandatoryDenyNames() : [])
    .map((name) => path.join(base, name))
    .filter((entry) => !existsSync(entry));
  let entry = live.get(topLevel);
  if (!entry) {
    const own = await userExcludes(topLevel);
    // A concurrent registration for the worktree may have won while reading Git settings.
    entry = live.get(topLevel) ?? { sessions: 0, own, candidates: new Set() };
    live.set(topLevel, entry);
  }
  for (const candidate of missing) entry.candidates.add(candidate);
  entry.sessions++;
  const tracked = entry;
  let released = false;
  return {
    topLevel,
    // The sandbox masks all paths that were absent, including those another live session made.
    excludes: excludeContents(
      topLevel,
      tracked,
      [...tracked.candidates].filter(
        (candidate) => !existsSync(candidate) || isPlaceholder(candidate),
      ),
    ),
    release() {
      if (released) return;
      released = true;
      tracked.sessions--;
      if (tracked.sessions === 0 && live.get(topLevel) === tracked) live.delete(topLevel);
    },
  };
}

/** Whether `entry` is still what srt makes for a missing path: an empty file or empty folder. */
function isPlaceholder(entry: string): boolean {
  try {
    const stat = lstatSync(entry);
    if (stat.isFile()) return stat.size === 0;
    return stat.isDirectory() && readdirSync(entry).length === 0;
  } catch {
    return false;
  }
}

/** The live sandbox entry for the worktree `cwd` is in, if any. */
function liveEntry(cwd: string): { topLevel: string; entry: Entry } | null {
  if (live.size === 0 || !existsSync(cwd)) return null;
  const real = realpathSync(cwd);
  for (const [topLevel, entry] of live)
    if (real === topLevel || real.startsWith(`${topLevel}${path.sep}`)) return { topLevel, entry };
  return null;
}

function excludeContents(topLevel: string, entry: Entry, paths: string[]): string {
  const rules = paths
    .map((candidate) => path.relative(topLevel, candidate))
    .filter((relative) => relative && !relative.startsWith(".."))
    .map(
      (relative) =>
        `/${relative
          .split(path.sep)
          .join("/")
          .replace(/[\\*?[\] ]/g, "\\$&")}`,
    );
  const own = entry.own;
  return `${own}${own && !own.endsWith("\n") ? "\n" : ""}${rules.join("\n")}\n`;
}

/** A private snapshot for this Git command. It stays alive until that command has exited. */
export async function withPlaceholderGitOptions<T>(
  cwd: string,
  run: (args: string[]) => Promise<T>,
): Promise<T> {
  const found = liveEntry(cwd);
  if (!found) return run([]);
  const placeholders = [...found.entry.candidates].filter(isPlaceholder);
  if (!placeholders.length) return run([]);
  const dir = mkdtempSync(path.join(os.tmpdir(), "kith-git-excludes-"));
  const file = path.join(dir, "exclude");
  try {
    writeFileSync(file, excludeContents(found.topLevel, found.entry, placeholders));
    return await run(["-c", `core.excludesFile=${file}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The live sandbox placeholders in the worktree `cwd` is in (absolute paths). Git counts them
 * as ignored files while the sandbox runs (see above): a listing of ignored files leaves them out.
 */
export function livePlaceholders(cwd: string): string[] {
  return [...(liveEntry(cwd)?.entry.candidates ?? [])].filter(isPlaceholder);
}
