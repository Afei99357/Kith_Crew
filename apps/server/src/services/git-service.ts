import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GitStatus } from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import { withPlaceholderGitOptions } from "../sandbox/placeholders.js";
import { runCommand } from "../util/process.js";
import { removeFile } from "../util/remove-file.js";

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const GIT_METADATA = new Set([".git", ".hg", ".svn", ".jj"]);

/** The paths `restoreSnapshot` changes, by what it does to each (from the repository root),
 * and the tree of the folder they were read from. */
export interface SnapshotChanges {
  root: string;
  tree: string;
  restore: string[];
  bringBack: string[];
  remove: string[];
}

export interface TreeEntry {
  mode: string;
  sha: string;
}

/** See `GitService.commitPlan`. A null entry commits a deletion. */
export interface CommitPlan {
  root: string;
  files: Array<{ path: string; entry: TreeEntry | null; mixed: boolean }>;
  conflicts: Array<{ path: string; entry: TreeEntry | null }>;
  uncommitted: string[];
}

/**
 * The git subcommand `args` run ("worktree", "status", ...), past leading options such as
 * `-c core.hooksPath=/dev/null`; null when there is none.
 */
export function gitSubcommand(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-c" || arg === "-C") i++;
    else if (!arg.startsWith("-")) return arg;
  }
  return null;
}

/**
 * Kith's `git worktree` commands run one at a time. Git does not support two at once on a
 * repository: one can read the other's half-written entry under .git/worktrees ("failed to read
 * .git/worktrees/<id>/commondir"), as when a task starts several workers together. They are few
 * and quick, so one queue for all repositories costs nothing noticeable.
 */
let worktreeQueue: Promise<unknown> = Promise.resolve();
function oneWorktreeCommandAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = worktreeQueue.then(run, run);
  worktreeQueue = next.catch(() => {});
  return next;
}

export class GitService {
  assertNotMetadataPath(path: string): void {
    const parts = resolve(path).split(sep);
    const metadata = parts.find((part) => GIT_METADATA.has(part));
    if (metadata) {
      throw new HarnessError(
        "INVALID_PROJECT_PATH",
        `${metadata} is repository metadata, not a project directory. Select the working directory instead.`,
        false,
        { path, metadata },
      );
    }
  }

  async run(
    cwd: string,
    args: string[],
    timeoutMs = 20000,
    env?: NodeJS.ProcessEnv,
    maxBuffer?: number,
  ): Promise<GitResult> {
    // A live sandbox's placeholders in this worktree are never anyone's work (see placeholders.ts).
    const command = () =>
      withPlaceholderGitOptions(cwd, (options) =>
        runCommand("git", ["-C", cwd, ...options, ...args], {
          timeoutMs,
          env,
          ...(maxBuffer ? { maxBuffer } : {}),
        }),
      );
    const result = await (gitSubcommand(args) === "worktree"
      ? oneWorktreeCommandAtATime(command)
      : command());
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }

  async runOrThrow(
    cwd: string,
    args: string[],
    timeoutMs = 20000,
    env?: NodeJS.ProcessEnv,
    maxBuffer?: number,
  ): Promise<string> {
    const result = await this.run(cwd, args, timeoutMs, env, maxBuffer);
    if (result.code !== 0) {
      throw new HarnessError(
        "INTERNAL_ERROR",
        `git ${args.join(" ")} failed: ${result.stderr.trim()}`,
        false,
        {
          args,
          code: result.code,
        },
      );
    }
    return result.stdout.trim();
  }

  /** Runs `use` with a private index file, so the user's own index is never read or written
   * by the commands it runs. The index starts as a copy of the user's (for its file stat cache)
   * unless `seed` names a tree to load instead. */
  private async withTemporaryIndex<T>(
    cwd: string,
    use: (env: NodeJS.ProcessEnv) => Promise<T>,
    seed?: string,
  ): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "kith-index-"));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
      if (seed) await this.runOrThrow(cwd, ["read-tree", seed], 60000, env);
      else {
        const real = await this.runOrThrow(cwd, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "index",
        ]);
        if (existsSync(real)) copyFileSync(real, env.GIT_INDEX_FILE);
      }
      return await use(env);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The tree of the folder exactly as it is now: tracked changes and untracked, non-ignored
   * files included. The user's index, working tree and stash are left untouched. */
  async snapshotTree(cwd: string): Promise<string> {
    return this.withTemporaryIndex(cwd, async (env) => {
      await this.runOrThrow(cwd, ["add", "-A", ":/"], 120000, env);
      return this.runOrThrow(cwd, ["write-tree"], 60000, env);
    });
  }

  /**
   * What the folder has that `head` does not: changed or deleted files `head` tracks, and new
   * files Git does not ignore. Read with the repository's own settings and a temporary index, so
   * the real index and branch are untouched.
   */
  async uncommittedSince(
    cwd: string,
    head: string,
  ): Promise<{ tracked: string[]; untracked: string[] }> {
    return this.withTemporaryIndex(
      cwd,
      async (env) => {
        await this.run(cwd, ["update-index", "-q", "--refresh"], 60000, env);
        const list = async (args: string[]) =>
          (await this.runOrThrow(cwd, args, 60000, env)).split("\0").filter(Boolean);
        return {
          tracked: await list(["diff", "--name-only", "--no-renames", "-z"]),
          untracked: await list(["ls-files", "--others", "--exclude-standard", "-z"]),
        };
      },
      head,
    );
  }

  /** Records the folder as it is now as a commit on top of HEAD, kept alive by `ref`. */
  async snapshotCommit(cwd: string, ref: string): Promise<string> {
    const tree = await this.snapshotTree(cwd);
    const identity = {
      ...process.env,
      GIT_AUTHOR_NAME: "Kith",
      GIT_AUTHOR_EMAIL: "kith@localhost",
      GIT_COMMITTER_NAME: "Kith",
      GIT_COMMITTER_EMAIL: "kith@localhost",
    };
    const commit = await this.runOrThrow(
      cwd,
      ["commit-tree", tree, "-p", "HEAD", "-m", "Kith baseline: the folder before the task"],
      20000,
      identity,
    );
    await this.runOrThrow(cwd, ["update-ref", ref, commit]);
    return commit;
  }

  /**
   * A commit on top of `parent` that adds `paths` as they are in `source` (a commit), and
   * nothing else. Made with a temporary index: the folder, its index and its branch are untouched.
   */
  async commitPathsFrom(
    cwd: string,
    parent: string,
    source: string,
    paths: string[],
    message: string,
  ): Promise<string> {
    return this.withTemporaryIndex(
      cwd,
      async (env) => {
        const entries = await this.runOrThrow(
          cwd,
          ["ls-tree", "-r", "-z", source, "--", ...paths.map((path) => `:(literal)${path}`)],
          60000,
          env,
        );
        const found = entries.split("\0").filter(Boolean);
        if (found.length !== paths.length)
          throw new Error(`Some of ${paths.join(", ")} are not in ${source}.`);
        // Each entry: "<mode> blob <sha>\t<path>".
        const infos = found.map((entry) => {
          const [meta, ...path] = entry.split("\t");
          const [mode, , sha] = meta!.split(" ");
          return `${mode},${sha},${path.join("\t")}`;
        });
        for (let start = 0; start < infos.length; start += 100)
          await this.runOrThrow(
            cwd,
            [
              "update-index",
              "--add",
              ...infos.slice(start, start + 100).flatMap((info) => ["--cacheinfo", info]),
            ],
            60000,
            env,
          );
        const tree = (await this.runOrThrow(cwd, ["write-tree"], 60000, env)).trim();
        return (
          await this.runOrThrow(cwd, ["commit-tree", tree, "-p", parent, "-m", message], 20000, {
            ...env,
            GIT_AUTHOR_NAME: "Kith",
            GIT_AUTHOR_EMAIL: "kith@localhost",
            GIT_COMMITTER_NAME: "Kith",
            GIT_COMMITTER_EMAIL: "kith@localhost",
          })
        ).trim();
      },
      parent,
    );
  }

  /** Paths (from the repository root) whose content differs between two commits or trees. */
  async changedPaths(cwd: string, from: string, to: string): Promise<string[]> {
    return (await this.runOrThrow(cwd, ["diff", "--name-only", "--no-renames", "-z", from, to]))
      .split("\0")
      .filter(Boolean);
  }

  /** What `restoreSnapshot` would do now, without touching anything: paths that exist in both
   * the snapshot and the folder but differ (`restore`), paths only the snapshot has (`bringBack`)
   * and paths the snapshot did not have (`remove`); with `only`, just those paths. */
  async snapshotChanges(cwd: string, snapshot: string, only?: string[]): Promise<SnapshotChanges> {
    const root = await this.runOrThrow(cwd, ["rev-parse", "--show-toplevel"]);
    const tree = await this.snapshotTree(root);
    const changed = (await this.changedPaths(root, snapshot, tree)).filter(
      (path) => !only || only.includes(path),
    );
    if (!changed.length) return { root, tree, restore: [], bringBack: [], remove: [] };
    const present = async (treeish: string) =>
      new Set(
        (
          await this.runOrThrow(root, [
            "ls-tree",
            "-r",
            "-z",
            "--name-only",
            treeish,
            "--",
            ...changed.map((path) => `:(literal)${path}`),
          ])
        )
          .split("\0")
          .filter(Boolean),
      );
    const [before, now] = await Promise.all([present(snapshot), present(tree)]);
    return {
      root,
      tree,
      restore: changed.filter((path) => before.has(path) && now.has(path)),
      bringBack: changed.filter((path) => before.has(path) && !now.has(path)),
      remove: changed.filter((path) => !before.has(path)),
    };
  }

  /** Puts every path that differs from `snapshot` back to its content there, deleting paths the
   * snapshot did not have (with `only`, just those paths). Paths that match the snapshot are not
   * touched, nor is the index. Returns the paths it restored. */
  async restoreSnapshot(cwd: string, snapshot: string, only?: string[]): Promise<string[]> {
    const { root, restore, bringBack, remove } = await this.snapshotChanges(cwd, snapshot, only);
    for (const path of remove) {
      removeFile(join(root, path));
      // Remove folders the deletion left empty, never the repository root.
      for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
        try {
          rmdirSync(join(root, dir));
        } catch {
          break;
        }
      }
    }
    const checkout = [...restore, ...bringBack];
    if (checkout.length)
      await this.withTemporaryIndex(
        root,
        (env) => this.runOrThrow(root, ["checkout-index", "-f", "--", ...checkout], 120000, env),
        snapshot,
      );
    return [...restore, ...bringBack, ...remove].sort();
  }

  /** The merge, rebase, cherry-pick or revert the folder is in the middle of, if any. */
  async operationInProgress(cwd: string): Promise<string | null> {
    const markers: Array<[string, string]> = [
      ["MERGE_HEAD", "merge"],
      ["rebase-merge", "rebase"],
      ["rebase-apply", "rebase"],
      ["CHERRY_PICK_HEAD", "cherry-pick"],
      ["REVERT_HEAD", "revert"],
    ];
    for (const [marker, operation] of markers) {
      const path = await this.runOrThrow(cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        marker,
      ]);
      if (existsSync(path)) return operation;
    }
    return null;
  }

  /** Tree entries (mode and blob) for `paths` in `treeish`; a path it lacks is left out. */
  private async entries(
    root: string,
    treeish: string,
    paths: string[],
  ): Promise<Map<string, TreeEntry>> {
    if (!paths.length) return new Map();
    return new Map(
      (
        await this.runOrThrow(root, [
          "ls-tree",
          "-r",
          "-z",
          "--full-tree",
          treeish,
          "--",
          ...paths.map((path) => `:(literal)${path}`),
        ])
      )
        .split("\0")
        .filter(Boolean)
        .map((line) => {
          const [meta, path] = line.split("\t") as [string, string];
          const [mode, , sha] = meta.split(" ") as [string, string, string];
          return [path, { mode, sha }] as const;
        }),
    );
  }

  /** What committing a task's changes to the folder would take: for every path that differs
   * between `baseline` (the folder when the task started) and the folder now, the content to
   * commit. A path the user had not changed before the task is committed as it is now. A path
   * the user had already changed is committed as HEAD plus only the task's edits (a three-way
   * merge of baseline, HEAD and now); when those edits cannot be separated it is a conflict the
   * user decides. Paths that differ from HEAD but the task did not touch are `uncommitted`. */
  async commitPlan(cwd: string, baseline: string): Promise<CommitPlan> {
    const { root, tree, restore, bringBack, remove } = await this.snapshotChanges(cwd, baseline);
    const changed = [...restore, ...bringBack, ...remove].sort();
    const [before, head, now] = await Promise.all([
      this.entries(root, baseline, changed),
      this.entries(root, "HEAD", changed),
      this.entries(root, tree, changed),
    ]);
    const same = (left?: TreeEntry, right?: TreeEntry) =>
      left?.sha === right?.sha && left?.mode === right?.mode;
    const files: CommitPlan["files"] = [];
    const conflicts: CommitPlan["conflicts"] = [];
    for (const path of changed) {
      const [base, ours, theirs] = [before.get(path), head.get(path), now.get(path)];
      if (same(ours, theirs)) continue; // Already committed as it is now.
      if (same(base, ours)) {
        files.push({ path, entry: theirs ?? null, mixed: false });
        continue;
      }
      // The user had changed this path before the task: keep only the task's edits.
      const merged =
        base && ours && theirs && base.mode === ours.mode && ours.mode === theirs.mode
          ? await this.run(root, ["merge-file", "--object-id", ours.sha, base.sha, theirs.sha])
          : null;
      if (merged?.code !== 0) {
        conflicts.push({ path, entry: theirs ?? null });
        continue;
      }
      const sha = merged.stdout.trim();
      if (sha !== ours!.sha) files.push({ path, entry: { mode: ours!.mode, sha }, mixed: true });
    }
    const taskPaths = new Set(changed);
    const uncommitted = (await this.changedPaths(root, "HEAD", tree)).filter(
      (path) => !taskPaths.has(path),
    );
    return { root, files, conflicts, uncommitted };
  }

  /** Commits `files` (path to entry; null is a deletion) on top of HEAD as a normal
   * `git commit`: the user's identity, config and hooks apply. The commit is built in a private
   * index seeded from HEAD, so nothing else the user changed or staged is included; afterwards
   * the user's index takes the committed content for those paths only. A failing commit (a
   * hook, say) changes nothing and reports git's output. Returns the new commit. */
  async commitEntries(
    root: string,
    files: Array<{ path: string; entry: TreeEntry | null }>,
    message: string,
  ): Promise<string> {
    const commit = await this.withTemporaryIndex(
      root,
      async (env) => {
        for (const { path, entry } of files)
          await this.runOrThrow(
            root,
            entry
              ? ["update-index", "--add", "--cacheinfo", entry.mode, entry.sha, path]
              : ["update-index", "--force-remove", "--", path],
            20000,
            env,
          );
        const result = await this.run(root, ["commit", "--quiet", "-m", message], 600000, env);
        if (result.code !== 0)
          throw new HarnessError(
            "VALIDATION_ERROR",
            `Git did not make the commit; nothing was committed.\n${`${result.stdout}\n${result.stderr}`.trim()}`,
          );
        return this.runOrThrow(root, ["rev-parse", "HEAD"]);
      },
      "HEAD",
    );
    await this.runOrThrow(root, [
      "reset",
      "--quiet",
      "HEAD",
      "--",
      ...files.map(({ path }) => `:(literal)${path}`),
    ]);
    return commit;
  }

  canonicalize(path: string): string {
    if (!isAbsolute(path)) {
      throw new HarnessError("INVALID_PROJECT_PATH", "Path must be absolute.", false, { path });
    }
    if (!existsSync(path)) {
      throw new HarnessError("INVALID_PROJECT_PATH", `Path does not exist: ${path}`, false, {
        path,
      });
    }
    return realpathSync(path);
  }

  async inspect(path: string): Promise<GitStatus> {
    let canonical: string;
    try {
      canonical = this.canonicalize(path);
    } catch {
      return {
        isGitRepo: false,
        isBare: false,
        isNested: false,
        isWorktree: false,
        branch: null,
        headSha: null,
        detached: false,
        dirty: false,
        untrackedCount: 0,
        changedCount: 0,
        gitCommonDir: null,
        repoRoot: null,
      };
    }
    const inside = await this.run(canonical, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.code !== 0 || inside.stdout.trim() !== "true") {
      const bare = await this.run(canonical, ["rev-parse", "--is-bare-repository"]);
      return {
        isGitRepo: false,
        isBare: bare.stdout.trim() === "true",
        isNested: false,
        isWorktree: false,
        branch: null,
        headSha: null,
        detached: false,
        dirty: false,
        untrackedCount: 0,
        changedCount: 0,
        gitCommonDir: null,
        repoRoot: null,
      };
    }
    const repoRoot = await this.runOrThrow(canonical, ["rev-parse", "--show-toplevel"]);
    const gitCommonDirRaw = await this.runOrThrow(canonical, ["rev-parse", "--git-common-dir"]);
    const gitDirRaw = await this.runOrThrow(canonical, ["rev-parse", "--git-dir"]);
    const gitCommonDir = resolve(canonical, gitCommonDirRaw);
    const gitDir = resolve(canonical, gitDirRaw);
    const branchResult = await this.run(canonical, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = branchResult.code === 0 ? branchResult.stdout.trim() : null;
    const headResult = await this.run(canonical, ["rev-parse", "HEAD"]);
    const headSha = headResult.code === 0 ? headResult.stdout.trim() : null;
    const statusResult = await this.run(canonical, ["status", "--porcelain=v1"]);
    const lines = statusResult.stdout.split("\n").filter((line) => line.trim().length > 0);
    const untrackedCount = lines.filter((line) => line.startsWith("??")).length;
    const changedCount = lines.length - untrackedCount;
    const isNested = resolve(repoRoot) !== canonical;
    const isWorktree =
      resolve(gitDir) !== resolve(gitCommonDir) && !gitCommonDir.endsWith(`${sep}.git`);
    return {
      isGitRepo: true,
      isBare: false,
      isNested,
      isWorktree,
      branch,
      headSha,
      detached: branch === "HEAD",
      dirty: lines.length > 0,
      untrackedCount,
      changedCount,
      gitCommonDir,
      repoRoot: resolve(repoRoot),
    };
  }

  async resolveCommit(cwd: string, ref: string | null): Promise<string> {
    const target = ref && ref.length > 0 ? ref : "HEAD";
    const result = await this.run(cwd, ["rev-parse", "--verify", `${target}^{commit}`]);
    if (result.code !== 0) {
      throw new HarnessError(
        "GIT_NO_BASE_COMMIT",
        `Ref ${target} does not resolve to a commit in ${cwd}. Create an initial commit first.`,
        false,
        { ref: target },
      );
    }
    return result.stdout.trim();
  }

  async listBranches(cwd: string): Promise<{
    current: string | null;
    branches: Array<{ name: string; sha: string }>;
  }> {
    const current = await this.currentBranch(cwd);
    const result = await this.run(cwd, [
      "for-each-ref",
      "--format=%(refname:short)%09%(objectname)",
      "refs/heads",
    ]);
    const branches: Array<{ name: string; sha: string }> = [];
    if (result.code === 0) {
      for (const line of result.stdout.split("\n")) {
        if (!line.trim()) continue;
        const [name, sha] = line.split("\t");
        if (name && sha) branches.push({ name, sha });
      }
    }
    branches.sort((left, right) => left.name.localeCompare(right.name));
    return { current, branches };
  }

  async currentBranch(cwd: string): Promise<string | null> {
    const result = await this.run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (result.code !== 0) return null;
    const branch = result.stdout.trim();
    return branch === "HEAD" ? null : branch;
  }

  async initializeRepository(directory: string, createInitialCommit: boolean): Promise<void> {
    const init = await this.run(directory, ["init"]);
    if (init.code !== 0) {
      throw new HarnessError("GIT_NOT_INITIALIZED", `git init failed: ${init.stderr.trim()}`);
    }
    if (createInitialCommit) {
      await this.createInitialCommit(directory);
    }
  }

  async createInitialCommit(directory: string): Promise<void> {
    const add = await this.run(directory, ["add", "-A"]);
    if (add.code !== 0) {
      throw new HarnessError("GIT_NOT_INITIALIZED", `git add failed: ${add.stderr.trim()}`);
    }
    const commit = await this.run(directory, [
      "-c",
      "user.name=Kith Crew",
      "-c",
      "user.email=kith@localhost",
      "commit",
      "-m",
      "Initial commit",
      "--no-gpg-sign",
      // An empty folder still needs a first commit for Kith to track changes from.
      "--allow-empty",
    ]);
    if (commit.code !== 0) {
      // Git explains some failures (such as "nothing to commit") on stdout.
      throw new HarnessError(
        "GIT_NO_BASE_COMMIT",
        `git commit failed: ${commit.stderr.trim() || commit.stdout.trim() || `exit code ${commit.code}`}`,
      );
    }
  }

  createProjectDirectory(input: {
    parentDir: string;
    slug: string;
    initializeGit: boolean;
    createReadme: boolean;
    createInitialCommit: boolean;
    projectsRoot: string | null;
  }): { path: string; realPath: string } {
    const parent = this.canonicalize(input.parentDir);
    this.assertNotMetadataPath(parent);
    if (GIT_METADATA.has(input.slug)) {
      throw new HarnessError(
        "INVALID_PROJECT_PATH",
        `"${input.slug}" is not a valid project folder name.`,
      );
    }
    const parentStat = statSync(parent);
    if (!parentStat.isDirectory()) {
      throw new HarnessError("INVALID_PROJECT_PATH", `Parent path is not a directory: ${parent}`);
    }
    if (input.projectsRoot) {
      // Compared as the same kind of path as `parent` (links resolved): on macOS the temp folder
      // /var/… is really /private/var/…, and a root given through a link would otherwise never
      // contain anything.
      const given = resolve(input.projectsRoot);
      const root = existsSync(given) ? realpathSync(given) : given;
      const target = resolve(parent, input.slug);
      const rel = relative(root, target);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        throw new HarnessError(
          "INVALID_PROJECT_PATH",
          `Projects root policy (${root}) does not allow ${target}.`,
          false,
          { root, target },
        );
      }
    }
    const target = join(parent, input.slug);
    if (existsSync(target)) {
      throw new HarnessError(
        "INVALID_PROJECT_PATH",
        `Target path already exists: ${target}`,
        false,
        {
          path: target,
        },
      );
    }
    mkdirSync(target, { recursive: false, mode: 0o700 });
    if (input.createReadme) {
      writeFileSync(join(target, "README.md"), `# ${input.slug}\n`, { mode: 0o600 });
    }
    return { path: target, realPath: realpathSync(target) };
  }
}
