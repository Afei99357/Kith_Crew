/**
 * Paths as Kith sees them in an agent's request: which are part of the task, which may be read
 * without asking, and which are secret files.
 */
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface PathContext {
  /** The task's folder (worktree, or the project folder for an in-place task). */
  cwd: string;
  /** Kith's private temp folders for the session (TMPDIR in the sandbox): part of the task. */
  scratch?: string[];
  /** Folders you allowed the agent to read (task grants, saved rules): readable, not writable. */
  readable?: string[];
  home?: string;
  hideSecretFiles?: boolean;
  /** The session's wall (`wallReads`, from its sandbox); absent: the wall built from this context. */
  wall?: WallReads;
}

/** What a sandboxed session may read (`wallReads` in the sandbox): srt's read lists. */
export interface WallReads {
  /** Hidden folders and files. */
  denyRead: string[];
  /** Readable again inside a hidden folder. */
  allowRead: string[];
}

/** The real path of a path that may not exist yet: its nearest existing parent's, plus the rest. */
export function realPath(value: string, links = 0): string {
  let current = resolve(value);
  const rest: string[] = [];
  while (!existsSync(current)) {
    // A link whose target does not exist (yet) is judged by where it points, not by its own
    // name: writing through it would create that target.
    const target = links < 40 ? linkTarget(current) : null;
    if (target !== null)
      return resolve(realPath(resolve(dirname(current), target), links + 1), ...rest);
    const parent = dirname(current);
    if (parent === current) break;
    rest.unshift(basename(current));
    current = parent;
  }
  try {
    return resolve(realpathSync(current), ...rest);
  } catch {
    return resolve(value);
  }
}

/** Where a symbolic link points (as written in it); null when `path` is not a link. */
function linkTarget(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  } catch {
    return null;
  }
}

/** Whether `target` is `root` or inside it. */
export const inside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** Whether a path is part of the task: its folder, or Kith's private temp folder (symlinks resolved). */
export function inTask(target: string, context: { cwd: string; scratch?: string[] }): boolean {
  const real = realPath(target);
  return [context.cwd, ...(context.scratch ?? [])].some((root) => inside(realPath(root), real));
}

/**
 * Whether the wall hides a path, as srt applies the lists: the deepest entry holding it decides
 * (an allowRead entry re-opens part of a hidden folder, a denyRead entry hides part of a readable
 * one; allow wins a tie); a path under no denyRead entry is readable (symlinks resolved).
 */
export function wallHides(target: string, reads: WallReads): boolean {
  const real = realPath(target);
  const deepest = (entries: string[]) =>
    Math.max(
      -1,
      ...entries.map(realPath).flatMap((entry) => (inside(entry, real) ? [entry.length] : [])),
    );
  const denied = deepest(reads.denyRead);
  return denied >= 0 && deepest(reads.allowRead) < denied;
}

/**
 * Whether a path is where the sandbox looks for secret files to hide (`hiddenSecretFiles`): the
 * task, its temp folder, and the folders you allowed, as named or with symlinks resolved.
 */
export function inSecretScan(target: string, context: PathContext): boolean {
  // Where it is named (the scan lists a link there by its name) or where it really is.
  return [resolve(target), realPath(target)].some((place) =>
    [context.cwd, ...(context.scratch ?? []), ...(context.readable ?? [])].some(
      (root) => inside(resolve(root), place) || inside(realPath(root), place),
    ),
  );
}

/**
 * The folder a path a request names stands for: itself when it is a folder, else its folder. A
 * path not there yet named with a trailing slash (or a cut-off glob) or without an extension is
 * taken as a folder; a name with an extension as a file.
 */
export function folderOf(value: string, target: string): string {
  try {
    return statSync(target).isDirectory() ? target : dirname(target);
  } catch {
    return value.endsWith("/") || !/\.[^./]+$/.test(basename(target)) ? target : dirname(target);
  }
}

/** `value` with a leading `~` or `~/` replaced by the home folder `home`. */
export function expandHome(value: string, home: string = homedir()): string {
  return value === "~" ? home : value.startsWith("~/") ? join(home, value.slice(2)) : value;
}

/** A path as the shell would see it from `dir` (~ expanded), not yet symlink-resolved. */
export function resolveFrom(value: string, dir: string, context: PathContext): string {
  return resolve(dir, expandHome(value, context.home ?? homedir()));
}

/**
 * Known secret files and folders: environment files, keys, cloud and tool credentials. Example
 * files (`.env.example`, `*.example`, `*.sample`, `*.template`) are meant to be shared.
 */
export function isSecretFile(path: string): boolean {
  // Names are matched whatever their case (.ENV, Key.PEM).
  const name = basename(path).toLowerCase();
  if (/\.(example|sample|template)$/.test(name)) return false;
  const parts = resolve("/", path).toLowerCase().split("/");
  const under = (folder: string) => parts.includes(folder);
  return (
    /^\.env(rc)?([.-].+)?$/.test(name) ||
    /\.(pem|key|p12|pfx|jks|keystore|tfvars)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name) ||
    /^service-account.*\.json$/.test(name) ||
    /^secrets?\..+$/.test(name) ||
    [
      ".netrc",
      ".npmrc",
      ".pypirc",
      ".pgpass",
      ".git-credentials",
      "credentials.json",
      "credentials",
    ].includes(name) ||
    under(".ssh") ||
    under(".aws") ||
    under(".gnupg") ||
    (under(".kube") && name === "config") ||
    (under(".docker") && name === "config.json") ||
    (under("gh") && name === "hosts.yml")
  );
}

/**
 * Folders the secret and protected-file scans do not enter: Git's own (its objects are not files an
 * agent opens by name) and installed packages (node_modules holds other people's code, not this
 * project's). Virtual environments and build output are scanned: a project can keep a .env or
 * an .envrc there.
 */
const SCAN_SKIP = new Set([".git", "node_modules"]);

export interface TreeScan {
  found: string[];
  /** False when a folder couldn't be read: files there were not looked at. */
  complete: boolean;
}

/**
 * The files and folders under `root` whose name `matches`, at any depth, shallowest first. Every
 * folder is looked at, with no limit on size or depth: it is fast (a 300,000-entry cache in a
 * quarter of a second), and a limit would leave a large environment unchecked. Symlinks are
 * listed by name but never followed, so the walk always ends; a listed folder is not entered.
 */
export function scanTree(root: string, matches: (name: string) => boolean): TreeScan {
  const found: string[] = [];
  let complete = true;
  const queue: string[] = [root];
  for (let next = 0; next < queue.length; next++) {
    const dir = queue[next]!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // Gone meanwhile is nothing to check; a folder that can't be read is.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") complete = false;
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (matches(entry.name)) found.push(full);
      else if (entry.isDirectory() && !SCAN_SKIP.has(entry.name)) queue.push(full);
    }
  }
  return { found, complete };
}

/** Whether a name is Git's folder (`.git`; any case, as a case-insensitive disk treats it). */
const isGitFolderName = (name: string) => name.toLowerCase() === ".git";

/**
 * Every `.git` under `root` (its own included), at any depth: a repository's folder, a linked
 * worktree's or submodule's `.git` file, or a link. The same walk as `scanTree`: links are not
 * followed and a `.git` is not entered.
 */
export function gitFolders(root: string): TreeScan {
  return scanTree(root, isGitFolderName);
}

/**
 * The Git folders of a repository: where `<repo>/.git` leads (the folder itself, a link's target,
 * or a `.git` file's `gitdir:`), and that folder's `commondir` when it has one (a linked
 * worktree's hooks and config live there). Empty when there is none (no `.git`, or a `.GIT` on a
 * case-sensitive disk, which Git does not read).
 */
export function gitDirs(repo: string): string[] {
  const dotGit = join(repo, ".git");
  const stat = lstatSync(dotGit, { throwIfNoEntry: false });
  let dir: string | null = null;
  try {
    if (stat?.isDirectory()) dir = dotGit;
    else if (stat?.isSymbolicLink()) dir = realpathSync(dotGit);
    else if (stat?.isFile()) {
      const target = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
      if (target) dir = resolve(repo, target);
    }
  } catch {
    return [];
  }
  if (!dir || lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) return [];
  const dirs = [dir];
  try {
    const common = readFileSync(join(dir, "commondir"), "utf8").trim();
    const commonDir = resolve(dir, common);
    if (common && lstatSync(commonDir, { throwIfNoEntry: false })?.isDirectory())
      dirs.push(commonDir);
  } catch {}
  return dirs;
}

/**
 * The files of a repository's Git folders (`gitDirs`) that make Git run code or change what it
 * does: every hook (not the samples), the config, and a non-empty attributes file (an empty one
 * is what none means to Git, and the sandbox makes one).
 */
export function gitInternalFiles(repo: string): string[] {
  return [...new Set(gitDirs(repo).flatMap(gitDirInternalFiles))].sort();
}

function gitDirInternalFiles(dotGit: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      // Git never runs a sample (`pre-commit.sample`).
      else if (!entry.name.endsWith(".sample")) files.push(full);
    }
  };
  walk(join(dotGit, "hooks"));
  const config = join(dotGit, "config");
  if (lstatSync(config, { throwIfNoEntry: false })) files.push(config);
  const attributes = join(dotGit, "info", "attributes");
  const stat = lstatSync(attributes, { throwIfNoEntry: false });
  if (stat && !(stat.isFile() && stat.size === 0)) files.push(attributes);
  return files;
}

/**
 * The secret files under each folder (the task's, and folders you allowed), but the files you
 * allowed by name: below Full the sandbox hides them until you allow one. A secret file the agent
 * creates later is not hidden before the session restarts.
 */
export function secretScan(folders: string[], allowed: string[] = []): TreeScan {
  const granted = new Set(allowed.map((entry) => resolve(entry)));
  const scans = folders.map((folder) => scanTree(folder, isSecretFile));
  return {
    found: [...new Set(scans.flatMap((scan) => scan.found))].filter(
      (file) => !granted.has(resolve(file)),
    ),
    complete: scans.every((scan) => scan.complete),
  };
}

/** The one line that says the scan stopped early (agent note, check result). The secret and
 * protected-file scans walk the same folders the same way, so it speaks for both. */
export const SCAN_INCOMPLETE =
  "Some folders couldn't be read to check for secret files or files that make Git or an agent run code, so secret files there are not hidden and those files are not kept read-only.";

/**
 * A secret file allowed by name still counts only while it is a regular file whose real place is
 * inside `folder`: a link the agent put in its place (to your keys elsewhere) is not allowed.
 */
export function safeFileGrant(file: string, folder: string): boolean {
  try {
    return inside(realPath(folder), realPath(file)) && statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Request detail keys adapters use for file paths. */
const PATH_KEYS = ["path", "filePath", "file_path", "files", "paths", "patterns"];

/**
 * The paths a request names, also inside its `input`, inside nested objects and in
 * `changes`/`edits` lists; with `withCwd`, its working directory too. A trailing glob is cut
 * off, leaving the folder it names: `/a/b/**` → `/a/b/`.
 */
export function requestPaths(
  details: Record<string, unknown>,
  { withCwd = false }: { withCwd?: boolean } = {},
): string[] {
  const found: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string" && value.trim())
      found.push(value.trim().replace(/\*+$/, "") || ".");
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object")
      for (const key of PATH_KEYS) collect((value as Record<string, unknown>)[key]);
  };
  const input = details.input as Record<string, unknown> | undefined;
  for (const key of [...PATH_KEYS, "changes", "edits", ...(withCwd ? ["cwd"] : [])]) {
    collect(details[key]);
    collect(input?.[key]);
  }
  return found;
}

/** Requests that write files, and requests that run a command. */
export const EDITS = new Set(["file_change", "edit", "write"]);
export const COMMANDS = new Set(["command", "bash", "execute"]);

/** The agents' own settings and logins, relative to your home folder. */
export const PROVIDER_CONFIG_PATHS = [
  ".codex",
  ".claude",
  ".claude.json",
  ".config/opencode",
  ".local/share/opencode",
  ".pi",
];

/** System folders: never deleted by an agent, never opened for writing. */
export const SYSTEM_FOLDERS = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/boot",
  "/var",
  "/opt",
  "/root",
  "/proc",
  "/sys",
  "/dev",
  "/run",
];

/**
 * The places a search pattern names (absolute, ~ or ..), rather than files in the task: the fixed
 * start of each, with `{a,b}` choices spelled out (up to 64 spellings; past that, the whole
 * filesystem). Empty for a pattern of files in the task.
 */
export function patternPlaces(pattern: string): string[] {
  const choice = /\{([^{}]*)\}/;
  let spellings = [pattern];
  while (spellings.some((spelling) => choice.test(spelling))) {
    spellings = spellings.flatMap((spelling) => {
      const found = choice.exec(spelling);
      if (!found) return [spelling];
      const before = spelling.slice(0, found.index);
      const after = spelling.slice(found.index + found[0].length);
      return found[1]!.split(",").map((option) => before + option.trim() + after);
    });
    if (spellings.length > 64) return ["/"];
  }
  const place = (value: string) =>
    value.startsWith("/") || value.startsWith("~") || value.split("/").includes("..");
  return [
    ...new Set(
      spellings.filter(place).map((spelling) => spelling.replace(/\/?[*?[{].*$/, "") || "/"),
    ),
  ];
}

/**
 * The words of a command's text that name a path from the root or your home (`/…`, `~…`,
 * `$HOME…`, `${HOME}…`), expanded. No parsing: it only names paths for the read question.
 */
export function commandPaths(command: string, home = homedir()): string[] {
  return command
    .split(/[\s'";|&<>()=]+/)
    .map((word) => word.replace(/^\$\{HOME\}|^\$HOME(?=\/|$)/, "~"))
    .filter((word) => word.startsWith("/") || word === "~" || word.startsWith("~/"))
    .map((word) => resolveFrom(word, "/", { cwd: "/", home }));
}

/**
 * The words of a command's text that name a secret file (`cat .env`, `--env-file=.env`), resolved
 * from `cwd`. No parsing: it only names files for the read question.
 */
export function commandSecretFiles(command: string, cwd: string, home = homedir()): string[] {
  return (
    command
      // `:` and `@` too: `git show HEAD:.env`, `git cat-file -p @:.env`.
      .split(/[\s'";|&<>()=:@]+/)
      .filter((word) => word && isSecretFile(word))
      .map((word) => resolveFrom(word, cwd, { cwd, home }))
  );
}

/** Whether a secret file is still hidden: not allowed by name (a folder you allowed is not enough). */
export function hiddenSecret(target: string, readable: string[] = []): boolean {
  if (!isSecretFile(target) && !isSecretFile(realPath(target))) return false;
  const real = realPath(target);
  return !readable.some((entry) => realPath(entry) === real);
}

/** A request's command as text (`command`, or its `commandArgv` joined); null for none. */
export function commandText(details: Record<string, unknown>): string | null {
  const { command, commandArgv } = details;
  if (typeof command === "string") return command;
  const words = [command, commandArgv].find(
    (value) => Array.isArray(value) && value.every((word) => typeof word === "string"),
  ) as string[] | undefined;
  return words ? words.join(" ") : null;
}
