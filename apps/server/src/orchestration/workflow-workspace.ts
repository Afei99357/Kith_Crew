import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { HarnessError, type Project, type Task } from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import type { Repositories } from "../db/repositories.js";
import { livePlaceholders } from "../sandbox/placeholders.js";
import { GitService } from "../services/git-service.js";
import type { WorktreeManager } from "../services/worktree-manager.js";
import { kithGitWrite } from "../util/git-hooks.js";
import { removeFile } from "../util/remove-file.js";
import { commitTracked, inMerge } from "./merge-conflicts.js";
import {
  isProtectedName,
  joinProtected,
  NO_CHANGES,
  type ProtectedChanges,
  protectedAndGitPaths,
  protectedFilesChanged,
} from "./protected-files.js";
import { reworkKind } from "./rework.js";
import { removeSessionGit, takeIn } from "./session-git.js";
import { gitDirs, gitInternalFiles } from "./task-paths.js";
import {
  isPlain,
  PLAIN_FINGERPRINT,
  type WorkerRecord,
  type WorkflowState,
  type WorkflowStore,
} from "./workflow-store.js";
import { trackedChanges } from "./workspace-changes.js";

const GITLINK = "160000";

/** An attempt's kept result: what is committed on the worker's branch, measured. */
export interface KeptResult {
  /** The worker branch's commit holding the attempt's work; null when it could not be kept. */
  headSha: string | null;
  /** Changes still outside that commit (conflict marks left, or nothing could be kept). */
  dirty: boolean;
  /** Files changed since the attempt's start; null when not measured. */
  changedFiles: number | null;
  /** Why the attempt's work could not be kept (a git or hook failure, a missing folder). */
  error?: string;
}

/** An id of a file's content and executable bit (of a link, its target); null when it is gone. */
/**
 * The ids with each repository that is new since `baseline` (its `.git` files had none there) as
 * one entry, `<repo>/.git`: a step that makes a repository is asked about once, not about each
 * file `git init` wrote.
 */
function newRepositoriesWhole(
  ids: Record<string, string>,
  baseline: Record<string, string>,
): Record<string, string> {
  const known = new Set(
    Object.keys(baseline).flatMap((path) => /^(.*\/)?\.git\//.exec(path)?.[0] ?? []),
  );
  const out: Record<string, string> = {};
  const groups = new Map<string, string[]>();
  for (const [path, id] of Object.entries(ids)) {
    const prefix = /^(.*\/)?\.git\//.exec(path)?.[0];
    if (!prefix || known.has(prefix)) out[path] = id;
    else groups.set(prefix, [...(groups.get(prefix) ?? []), `${path}\0${id}`]);
  }
  for (const [prefix, lines] of groups)
    out[prefix.slice(0, -1)] = createHash("sha256").update(lines.sort().join("\n")).digest("hex");
  return out;
}

/** A file, or every file under a folder (links listed, never followed). */
function filesUnder(path: string): string[] {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return stat ? [path] : [];
  return readdirSync(path).flatMap((name) => filesUnder(join(path, name)));
}

function contentId(file: string): string | null {
  try {
    const stat = lstatSync(file);
    const hash = createHash("sha256");
    if (stat.isSymbolicLink()) hash.update(`link\0${readlinkSync(file)}`);
    else hash.update(`file\0${stat.mode & 0o111 ? "x" : "-"}\0`).update(readFileSync(file));
    return hash.digest("hex");
  } catch {
    return null;
  }
}

export class WorkspaceSafetyError extends HarnessError {
  constructor(message: string) {
    super("RECOVERY_REQUIRES_ATTENTION", message);
  }
}

export function withinScope(path: string, scopes: string[]): boolean {
  return scopes.some((scope) => {
    if (scope === ".") return true;
    if (!/[*?]/.test(scope))
      return path === scope.replace(/\/$/, "") || path.startsWith(`${scope.replace(/\/$/, "")}/`);
    let expression = "";
    for (let i = 0; i < scope.length; i++) {
      const char = scope[i]!;
      if (char === "*" && scope[i + 1] === "*") {
        if (scope[i + 2] === "/") {
          expression += "(?:.*/)?";
          i += 2;
        } else {
          expression += ".*";
          i++;
        }
      } else if (char === "*") expression += "[^/]*";
      else if (char === "?") expression += "[^/]";
      else expression += "^$.*+?()[]{}|".includes(char) ? String.fromCharCode(92) + char : char;
    }
    return new RegExp(`^${expression}$`).test(path);
  });
}
export interface WorkflowPrerequisites {
  heads: string[];
  tree?: { repository: string; tree: string; path?: string };
}

export class WorkflowWorkspace {
  readonly git = new GitService();
  constructor(
    private readonly config: HarnessConfig,
    private readonly store: WorkflowStore,
    private readonly repos: Repositories,
    private readonly worktrees: WorktreeManager,
  ) {}
  async raw(path: string, args: string[]): Promise<string> {
    const result = await this.git.run(path, args);
    if (result.code !== 0)
      throw new HarnessError(
        "INTERNAL_ERROR",
        `Git evidence could not be captured: ${result.stderr.trim()}`,
      );
    return result.stdout;
  }
  /** Changes whenever the folder's contents or its HEAD change. A task in the folder: the
   * constant fingerprint (no change can be detected, so guards pass without running Git). */
  async fingerprint(path: string, plain: boolean): Promise<string> {
    if (plain) return PLAIN_FINGERPRINT;
    const [head, tree] = await Promise.all([
      this.raw(path, ["rev-parse", "HEAD"]),
      this.git.snapshotTree(path),
    ]);
    return createHash("sha256").update(`${head.trim()}\0${tree}`).digest("hex");
  }
  async baselineSnapshot(workspace: NonNullable<WorkflowState["workspace"]>) {
    const { path } = workspace;
    if (isPlain(workspace))
      // Nothing was committed anywhere: no head, no tree, and "unchanged" stays true so review
      // proceeds on what the checks and the agents' reports say.
      return { head: "", tree: "", committedTree: null, unchanged: true };
    const [head, tree, baselineTree, headTree] = await Promise.all([
      this.git.resolveCommit(path, "HEAD"),
      this.contentFingerprint(path, isPlain(workspace)),
      this.raw(path, ["rev-parse", `${workspace.baselineSha}^{tree}`]),
      this.raw(path, ["rev-parse", "HEAD^{tree}"]),
    ]);
    return {
      head: head.trim(),
      tree,
      committedTree: tree === headTree.trim() ? tree : null,
      unchanged: tree === baselineTree.trim(),
    };
  }
  /** Changes only when the folder's contents change; committing them leaves it unchanged. */
  contentFingerprint(path: string, plain: boolean): Promise<string> {
    if (plain) return Promise.resolve(PLAIN_FINGERPRINT);
    return this.git.snapshotTree(path);
  }
  /** Every path the task changed: what differs between its baseline and the folder now. Empty
   * for a task in the folder: Kith keeps no baseline there. */
  async changedPaths(workspace: NonNullable<WorkflowState["workspace"]>): Promise<string[]> {
    if (isPlain(workspace)) return [];
    return this.git.changedPaths(
      workspace.path,
      workspace.baselineSha,
      await this.git.snapshotTree(workspace.path),
    );
  }
  /** What the task's protected-file changes are compared against: its baseline, or the destination
   * commit it was last updated from (its own branch then holds that commit's files too). */
  private protectedBase(state: WorkflowState): string {
    return state.baseUpdate?.destinationSha ?? state.workspace!.baselineSha;
  }
  /**
   * Whether Kith checks a task's protected files before committing or merging its work: below
   * Full. At Full (the task is at Full now and every writing session ran at Full, as for
   * `gitWriteLevel`) Kith commits what the agent did.
   */
  checksProtectedFiles(taskId: string): boolean {
    return this.repos.gitWriteLevel(taskId) !== "full";
  }
  /** Protected files the task changed since its base (committed, uncommitted or new) that the
   * user has not approved: Kith commits none of its work while there is one. None at Full. */
  async protectedFiles(taskId: string, state: WorkflowState): Promise<ProtectedChanges> {
    if (!this.checksProtectedFiles(taskId)) return NO_CHANGES;
    const workspace = state.workspace!;
    const approved = state.protectedApproved ?? {};
    if (isPlain(workspace))
      // No Git snapshots to diff: the file scan over the folder is the whole check.
      return this.ignoredProtectedChanges(
        workspace.path,
        workspace.ignoredProtected,
        approved,
        state.protectedScanAccepted,
        true,
      );
    const [tracked, ignored] = await Promise.all([
      this.git
        .snapshotTree(workspace.path)
        .then((tree) =>
          this.protectedChanges(workspace.path, this.protectedBase(state), tree, approved),
        ),
      this.ignoredProtectedChanges(
        workspace.path,
        workspace.ignoredProtected,
        approved,
        state.protectedScanAccepted,
      ),
    ]);
    return joinProtected(tracked, ignored);
  }
  /**
   * Protected files (and nested repositories, which Git records as gitlinks) that differ
   * between `base` and `tree`, but those approved with exactly this content: an approval names
   * the content's object id, so a later change asks again.
   */
  async protectedChanges(
    cwd: string,
    base: string,
    tree: string,
    approved: Record<string, string>,
  ): Promise<ProtectedChanges> {
    const changed = await this.git.changedPaths(cwd, base, tree);
    if (!changed.length) return NO_CHANGES;
    const [before, now] = await Promise.all([
      this.treeEntries(cwd, base, changed),
      this.treeEntries(cwd, tree, changed),
    ]);
    const files = [
      ...new Set(
        changed.filter(
          (path) =>
            (protectedFilesChanged([path]).length ||
              before.get(path)?.mode === GITLINK ||
              now.get(path)?.mode === GITLINK) &&
            approved[path] !== (now.get(path)?.id ?? ""),
        ),
      ),
    ];
    return {
      files,
      contents: Object.fromEntries(files.map((path) => [path, now.get(path)?.id ?? ""])),
    };
  }
  private async treeEntries(cwd: string, treeish: string, paths: string[]) {
    const entries = new Map<string, { mode: string; id: string }>();
    const listed = await this.git.runOrThrow(cwd, [
      "ls-tree",
      "-r",
      "-z",
      treeish,
      "--",
      ...paths.map((path) => `:(literal)${path}`),
    ]);
    for (const line of listed.split("\0").filter(Boolean)) {
      const [info, path] = line.split("\t") as [string, string];
      const [mode, , id] = info.split(" ") as [string, string, string];
      entries.set(path, { mode, id });
    }
    return entries;
  }
  /**
   * The ignored protected files under a folder (`.claude/settings.local.json`, an ignored
   * `.envrc`): Git leaves them out of every snapshot, so the commit check reads them itself. By
   * path from the repository root, each with an id of its content.
   */
  async ignoredProtectedFiles(
    folder: string,
    noVcs = false,
  ): Promise<{ root: string; ids: Record<string, string>; complete: boolean }> {
    const real = realpathSync(folder);
    const scan = protectedAndGitPaths(real);
    // A live sandbox's placeholder (.mcp.json) is Git-ignored while it runs, but no one's file.
    const placeholders = new Set(livePlaceholders(folder));
    // No Git: the folder is its own root, and every protected file the scan finds counts (there
    // is no tracked/ignored split to read from Git).
    const root = noVcs ? real : (await this.raw(folder, ["rev-parse", "--show-toplevel"])).trim();
    const ids: Record<string, string> = {};
    // Repositories inside the folder (a folder of client repositories): this repository's
    // snapshots hold only their commit, so their hooks, config and protected files, tracked by
    // them or not, are read here, every one.
    const nested = scan.gitFolders
      .map((entry) => dirname(entry))
      .filter((repo) => repo !== real && gitDirs(repo).length > 0);
    const inNested = (path: string) =>
      nested.some((repo) => path === repo || path.startsWith(`${repo}/`));
    const add = (file: string) => {
      const id = contentId(file);
      if (id) ids[relative(root, file)] = id;
    };
    for (const repo of nested) gitInternalFiles(repo).forEach(add);
    for (const path of scan.found.filter((entry) => inNested(entry) && !placeholders.has(entry)))
      filesUnder(path).forEach(add);
    const outside = scan.found.filter((path) => !inNested(path) && !placeholders.has(path));
    if (noVcs) {
      for (const path of outside) filesUnder(path).forEach(add);
      return { root, ids, complete: scan.complete };
    }
    const found = outside.map((path) => relative(root, path));
    if (!found.length) return { root, ids, complete: scan.complete };
    const listed = await this.git.runOrThrow(root, [
      "ls-files",
      "-z",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--",
      ...found.map((path) => `:(literal)${path}`),
    ]);
    for (const path of listed.split("\0").filter(Boolean)) {
      const id = contentId(join(root, path));
      if (id) ids[path] = id;
    }
    return { root, ids, complete: scan.complete };
  }
  /** Where an in-place task keeps a copy of the folder's ignored protected files from its start
   * (outside the folder and its repository, so the agent never reads them through Git). */
  private ignoredProtectedCopy(taskId: string): string {
    return join(this.config.dataDir, "protected-baseline", taskId);
  }
  /** Where a task in the project folder keeps the list of ignored files it started with. */
  producedBaselineFile(taskId: string): string {
    return join(this.config.dataDir, "produced-baseline", `${taskId}.json`);
  }

  /** Records the folder's ignored protected files as they are at the start of an in-place task
   * (a copy of each, for Discard); returns their content ids. */
  private async recordIgnoredProtected(taskId: string, folder: string, noVcs = false) {
    const { root, ids } = await this.ignoredProtectedFiles(folder, noVcs);
    const copy = this.ignoredProtectedCopy(taskId);
    rmSync(copy, { recursive: true, force: true });
    for (const path of Object.keys(ids)) {
      mkdirSync(dirname(join(copy, path)), { recursive: true, mode: 0o700 });
      cpSync(join(root, path), join(copy, path), { verbatimSymlinks: true });
    }
    return ids;
  }
  /**
   * Ignored protected files that differ from `baseline` (the ones the folder had at the start:
   * none for a new worktree), but those approved with exactly this content. `baseline` is unknown
   * only for an in-place task started before Kith recorded it: those are not checked. When the
   * scan stopped early the result is `unchecked`, unless you said to go on without it.
   */
  async ignoredProtectedChanges(
    folder: string,
    baseline: Record<string, string> | undefined,
    approved: Record<string, string>,
    scanAccepted = false,
    noVcs = false,
  ): Promise<ProtectedChanges> {
    if (!baseline) return NO_CHANGES;
    const found = await this.ignoredProtectedFiles(folder, noVcs);
    const { root, complete } = found;
    const ids = newRepositoriesWhole(found.ids, baseline);
    const files = [...new Set([...Object.keys(baseline), ...Object.keys(ids)])]
      .filter(
        (path) =>
          (ids[path] ?? "") !== (baseline[path] ?? "") && approved[path] !== (ids[path] ?? ""),
      )
      .sort();
    // A file you already had may have been changed by you, not the task: when, so you can tell.
    const changedAt = Object.fromEntries(
      files
        .filter((path) => baseline[path] !== undefined && ids[path] !== undefined)
        .map((path) => [path, lstatSync(join(root, path)).mtime.toLocaleString()]),
    );
    return {
      files,
      contents: Object.fromEntries(files.map((path) => [path, ids[path] ?? ""])),
      ...(complete || scanAccepted ? {} : { unchecked: true }),
      ...(Object.keys(changedAt).length ? { changedAt } : {}),
    };
  }
  /** Discard of ignored protected files: one the folder had at the start gets its recorded copy
   * back (from `copy`); one it did not have is deleted. Other paths are not touched. */
  async discardIgnoredProtected(
    folder: string,
    baseline: Record<string, string>,
    files: string[],
    copy?: string,
    noVcs = false,
  ): Promise<void> {
    const found = await this.ignoredProtectedFiles(folder, noVcs);
    const root = found.root;
    const ids = newRepositoriesWhole(found.ids, baseline);
    for (const path of files) {
      const before = baseline[path];
      if (before === ids[path] || (before === undefined && ids[path] === undefined)) continue;
      // A repository the step made inside the folder: its Git folder goes whole.
      if (before === undefined && basename(path) === ".git") {
        rmSync(join(root, path), { recursive: true, force: true });
        continue;
      }
      removeFile(join(root, path));
      if (before === undefined || !copy) {
        // Protected folders the deletion left empty go too (`.claude/` for its one file).
        for (
          let dir = dirname(path);
          dir !== "." && isProtectedName(basename(dir));
          dir = dirname(dir)
        )
          try {
            rmdirSync(join(root, dir));
          } catch {
            break;
          }
        continue;
      }
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(join(copy, path), join(root, path), { verbatimSymlinks: true });
    }
  }
  /** Discard: the files get their content from the task's base back, or are deleted if they did
   * not exist there (ignored ones: as they were when the task started). Nothing else in the
   * folder is touched. */
  async discardProtectedFiles(
    taskId: string,
    state: WorkflowState,
    files: string[],
  ): Promise<void> {
    const workspace = state.workspace!;
    if (isPlain(workspace)) {
      // No Git snapshot of the folder: only the recorded copies of protected files go back.
      if (workspace.ignoredProtected)
        await this.discardIgnoredProtected(
          workspace.path,
          workspace.ignoredProtected,
          files,
          this.ignoredProtectedCopy(taskId),
          true,
        );
      return;
    }
    await this.git.restoreSnapshot(workspace.path, this.protectedBase(state), files);
    if (workspace.ignoredProtected)
      await this.discardIgnoredProtected(
        workspace.path,
        workspace.ignoredProtected,
        files,
        this.ignoredProtectedCopy(taskId),
      );
  }

  static baselineRef(taskId: string): string {
    return `refs/kith/baseline/${taskId}`;
  }
  async forgetBaseline(taskId: string, workspace: NonNullable<WorkflowState["workspace"]>) {
    rmSync(this.ignoredProtectedCopy(taskId), { recursive: true, force: true });
    // A task in the folder makes no snapshot; one saved by 0.1.4 left a ref, removed if Git can.
    if (workspace.kind === "project" && workspace.baselineSha)
      await this.git
        .run(workspace.path, ["update-ref", "-d", WorkflowWorkspace.baselineRef(taskId)])
        .catch(() => undefined);
  }
  async root(
    task: Task,
    project: Project,
    state: WorkflowState,
    kind: "project" | "isolated",
    prerequisite?: WorkflowPrerequisites,
  ): Promise<void> {
    if (state.workspace) {
      await this.verify(state);
      // A no-VCS task has no Git to prove the starting revision against: the workflow's own
      // ordering (every prerequisite is done) is the guarantee there.
      if (prerequisite && !isPlain(state.workspace))
        await this.requireStartingEvidence(state.workspace.path, prerequisite);
      return;
    }
    if (kind === "project") {
      const path = realpathSync(project.canonicalPath);
      if (!this.store.acquire(`workspace:${path}`, task.id, `checkout:${task.id}`))
        throw new HarnessError(
          "RESOURCE_LIMIT_UNAVAILABLE",
          "Waiting: another task is working in this project folder; this task starts after it.",
        );
      try {
        // The agents edit the folder in place, using Git where they find it; Kith keeps no
        // snapshot and runs no Git here. The protected files' recorded copies back "Put it back".
        state.workspace = {
          kind,
          path,
          branch: "",
          baseSha: "",
          baselineSha: "",
          ignoredProtected: await this.recordIgnoredProtected(task.id, path, true),
          commonDir: "",
          fingerprint: PLAIN_FINGERPRINT,
        };
      } catch (error) {
        this.store.release(`checkout:${task.id}`);
        throw error;
      }
    } else {
      if (!(await this.git.inspect(project.canonicalPath)).isGitRepo)
        throw new HarnessError(
          "VALIDATION_ERROR",
          "An isolated workspace needs Git, and this project folder is not a Git repository. Run the task in the project folder instead, or initialize Git for the project.",
          false,
          { path: project.canonicalPath },
        );
      const existing = this.repos.getWorktreeByTask(task.id);
      if (existing && this.worktrees.availability(existing) !== "exists")
        throw new HarnessError(
          "RECOVERY_REQUIRES_ATTENTION",
          "Task workspace is missing; it will not be recreated.",
        );
      let pinned: string | undefined;
      if (prerequisite && !existing) {
        const path = project.canonicalPath;
        const status = await this.git.inspect(path);
        pinned = await this.git.resolveCommit(
          path,
          task.baseRef ?? project.baseRef ?? status.branch ?? "HEAD",
        );
        await this.requireStartingEvidence(path, prerequisite, pinned);
      }
      const workspace = existing ?? (await this.worktrees.createForTask(project, task, pinned));
      if (!existing) this.repos.setTaskWorktree(task.id, workspace.id);
      if (!(await this.worktrees.verify(project, workspace)))
        throw new HarnessError("RECOVERY_REQUIRES_ATTENTION", "Task workspace identity changed.");
      if (prerequisite) await this.requireStartingEvidence(workspace.path, prerequisite);
      state.workspace = {
        kind,
        path: workspace.path,
        branch: workspace.branch,
        baseSha: workspace.baseSha,
        baselineSha: workspace.baseSha,
        // A new worktree has no ignored files.
        ignoredProtected: {},
        commonDir: (
          await this.raw(workspace.path, [
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
          ])
        ).trim(),
        fingerprint: await this.fingerprint(workspace.path, false),
      };
    }
  }
  private async requireStartingEvidence(
    path: string,
    prerequisite: WorkflowPrerequisites,
    pinnedCommit?: string,
  ): Promise<void> {
    for (const head of prerequisite.heads) {
      const ancestor = await this.git.run(path, [
        "merge-base",
        "--is-ancestor",
        head,
        pinnedCommit ?? "HEAD",
      ]);
      if (ancestor.code !== 0)
        throw new HarnessError(
          "VALIDATION_ERROR",
          "The starting revision does not contain the prerequisite's integrated commit.",
        );
    }
    if (!prerequisite.tree) return;
    const expected = prerequisite.tree;
    const [repository, tree] = await Promise.all([
      this.raw(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      pinnedCommit
        ? this.raw(path, ["rev-parse", `${pinnedCommit}^{tree}`])
        : this.contentFingerprint(path, false),
    ]);
    if (
      (expected.path && (pinnedCommit || realpathSync(path) !== expected.path)) ||
      repository.trim() !== expected.repository ||
      tree.trim() !== expected.tree
    )
      throw new HarnessError(
        "VALIDATION_ERROR",
        "The starting revision does not match the prerequisite's verified tree.",
      );
  }

  async verify(state: WorkflowState): Promise<void> {
    const workspace = state.workspace;
    if (!workspace || !existsSync(workspace.path))
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Workspace removed. Execution cannot resume without its original workspace.",
      );
    // No Git: the folder's presence is the whole identity there.
    if (isPlain(workspace)) return;
    const common = (
      await this.raw(workspace.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    ).trim();
    const branch = (await this.raw(workspace.path, ["branch", "--show-current"])).trim();
    if (common !== workspace.commonDir || branch !== workspace.branch)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Workspace Git identity changed; automation stopped.",
      );
  }
  async worker(
    task: Task,
    project: Project,
    state: WorkflowState,
    worker: WorkerRecord,
    /** Jobs of the replaced attempt still running after Kith stopped them: its folder is not
     * adopted and its leftovers are not committed; the attempt starts from its kept commit. */
    busyJobs: string[] = [],
  ): Promise<void> {
    await this.verify(state);
    if (isPlain(state.workspace!)) {
      // The worker's folder is the project folder itself: the writer lock serializes workers
      // against each other, and there is no branch or commit to create or check.
      if (!worker.worktreePath) {
        // A replacement works on what the attempt before it left in the folder: Kith keeps no
        // copy to start it from.
        const previous = worker.input.supersedesAssignmentId
          ? state.workers.find((entry) => entry.input.id === worker.input.supersedesAssignmentId)
          : undefined;
        const kind = previous ? reworkKind(previous, worker.input.agentId) : null;
        worker.worktreePath = state.workspace!.path;
        worker.branch = null;
        worker.inputSha = null;
        if (previous && kind)
          worker.rework = {
            kind: kind === "start_over" || kind === "continue" ? kind : "on_kept_result",
            from: previous.input.id,
            sha: null,
            merge: false,
          };
        this.store.transaction(() => {
          const current = this.store.get(task.id)!;
          const entry = current.workers.find((item) => item.input.id === worker.input.id)!;
          entry.worktreePath = worker.worktreePath;
          entry.branch = worker.branch;
          entry.inputSha = worker.inputSha;
          if (worker.rework) entry.rework = { ...worker.rework };
          this.store.save(task.id, current);
        });
      }
      return;
    }
    if (worker.worktreePath) {
      if (!existsSync(worker.worktreePath))
        throw new HarnessError(
          "RECOVERY_REQUIRES_ATTENTION",
          "Worker workspace removed; it will not be recreated.",
        );
      if (
        (await this.raw(worker.worktreePath, ["branch", "--show-current"])).trim() !==
          worker.branch ||
        (
          await this.raw(worker.worktreePath, [
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
          ])
        ).trim() !== state.workspace!.commonDir
      )
        throw new HarnessError("RECOVERY_REQUIRES_ATTENTION", "Worker Git identity changed.");
      return;
    }
    const previous = worker.input.supersedesAssignmentId
      ? state.workers.find((entry) => entry.input.id === worker.input.supersedesAssignmentId)
      : undefined;
    const busy = !!previous?.worktreePath && busyJobs.length > 0;
    let kind = reworkKind(previous, worker.input.agentId);
    if (busy && kind === "continue") kind = "on_kept_result";
    if (previous?.worktreePath && kind === "continue") {
      // The same agent reworks its attempt: it adopts the folder, branch, step base and
      // conversation (the session's identity has no worker id, so it resumes). Nothing is copied.
      const rework = {
        kind: "continue" as const,
        from: previous.input.id,
        sha: previous.sourceSha,
        merge: false,
      };
      const context = state.nativeContexts?.[`worker:${previous.input.id}`];
      const adopt = (record: WorkerRecord, value: WorkflowState) => {
        record.worktreePath = previous.worktreePath;
        record.branch = previous.branch;
        record.inputSha = previous.inputSha;
        record.rework = { ...rework };
        const saved = value.nativeContexts?.[`worker:${previous.input.id}`] ?? context;
        if (saved) {
          value.nativeContexts ??= {};
          value.nativeContexts[`worker:${record.input.id}`] = structuredClone(saved);
        }
      };
      this.store.transaction(() => {
        const current = this.store.get(task.id)!;
        adopt(current.workers.find((item) => item.input.id === worker.input.id)!, current);
        this.store.save(task.id, current);
      });
      adopt(worker, state);
      await this.worker(task, project, state, worker);
      return;
    }
    const suffix = createHash("sha256").update(worker.input.id).digest("hex").slice(0, 16);
    // Another agent, or a lost folder: the new folder starts from the attempt's kept result.
    const source =
      previous?.inputSha && kind === "on_kept_result"
        ? await this.keptSource(previous, task.id, busy)
        : null;
    const kept = source?.sha ?? null;
    // Only a rework that starts on the kept result was meant to carry those changes.
    worker.leftoversNotKept =
      !previous?.worktreePath || kind !== "on_kept_result"
        ? null
        : busy
          ? {
              folder: previous.worktreePath,
              reason: "a job of that attempt was still running",
              jobIds: busyJobs,
            }
          : source?.notKept
            ? { folder: previous.worktreePath, reason: source.notKept }
            : null;
    /** The commit the new folder checks out (its step base, unless it starts on kept work). */
    let start: string;
    if (state.workspace!.kind === "project") {
      if (kept && previous?.inputSha) {
        // The kept result, on the attempt's own base: integration merges it into the project
        // folder three-way from that base.
        worker.inputSha = previous.inputSha;
        start = kept;
      } else {
        // In the project folder: the worker starts from the folder as it is now, the user's
        // uncommitted work and earlier steps' changes included (phase 3).
        start = worker.inputSha = await this.git.snapshotCommit(
          state.workspace!.path,
          `refs/kith/worker-input/${task.id}/${suffix}`,
        );
      }
    } else {
      if (await trackedChanges(this.git, state.workspace!.path))
        throw new HarnessError(
          "GIT_WORKTREE_CONFLICT",
          "Settle parent edits before worker dispatch.",
        );
      start = worker.inputSha = (
        await this.raw(state.workspace!.path, ["rev-parse", "HEAD"])
      ).trim();
    }
    if (previous && !kept && kind === "on_kept_result" && !busy && previous.left)
      // Nothing committed, but files it made: the new attempt starts at the task's code with them.
      worker.rework = { kind: "on_kept_result", from: previous.input.id, sha: start, merge: false };
    else if (previous && kept) {
      // On top of the kept result when it is built on the task's code; otherwise at the task's
      // code, and the session merges the kept result in (startKithMerge).
      const onTop =
        state.workspace!.kind === "project" ||
        (await this.git.run(state.workspace!.path, ["merge-base", "--is-ancestor", start, kept]))
          .code === 0;
      if (onTop) start = kept;
      worker.rework = { kind: "on_kept_result", from: previous.input.id, sha: kept, merge: !onTop };
    } else if (previous && kind === "start_over")
      worker.rework = {
        kind: "start_over",
        from: previous.input.id,
        sha: previous.sourceSha,
        merge: false,
      };
    worker.branch = `${state.workspace!.branch}-w-${suffix}`;
    worker.worktreePath = join(this.config.worktreesDir, project.id, `${task.id}-workers`, suffix);
    mkdirSync(join(this.config.worktreesDir, project.id, `${task.id}-workers`), {
      recursive: true,
      mode: 0o700,
    });
    // Persist intent before filesystem mutation. A pre-existing path is reconciled, never removed.
    this.store.transaction(() => {
      const current = this.store.get(task.id)!;
      const entry = current.workers.find((item) => item.input.id === worker.input.id)!;
      entry.worktreePath = worker.worktreePath;
      entry.branch = worker.branch;
      entry.inputSha = worker.inputSha;
      if (worker.rework) entry.rework = { ...worker.rework };
      if (worker.leftoversNotKept) entry.leftoversNotKept = { ...worker.leftoversNotKept };
      this.store.save(task.id, current);
    });
    if (!existsSync(worker.worktreePath))
      // The worker starts from commits agents wrote: no checkout hook runs at Ask/Workspace.
      await this.raw(
        project.canonicalPath,
        kithGitWrite(this.repos.gitWriteLevel(task.id), [
          "worktree",
          "add",
          "-b",
          worker.branch,
          worker.worktreePath,
          start,
        ]),
      );
    // What the earlier attempt made and did not commit comes back as uncommitted files: the
    // new attempt continues from all of it.
    if (kind === "on_kept_result" && !busy && previous?.left)
      await this.restoreLeft(worker.worktreePath, previous.left);
    await this.worker(task, project, state, worker);
  }
  /**
   * The commit a new folder for `previous`'s step starts from: its folder's work, kept first
   * when the folder still exists and no session runs in it; else its branch; else its kept
   * commit. `sha` is null when the attempt left no work; `notKept` says why changes left in the
   * folder could not be kept (they are not in `sha`). `skipFolder`: the folder is not touched.
   */
  async keptSource(
    previous: WorkerRecord,
    taskId: string,
    skipFolder = false,
  ): Promise<{ sha: string | null; notKept?: string }> {
    let sha: string | null = null;
    let notKept: string | undefined;
    const folder = previous.worktreePath;
    if (!skipFolder && folder && existsSync(folder) && previous.dispatchState !== "running") {
      const kept = await this.keep(
        taskId,
        previous,
        `Kith worker ${previous.input.id} (kept: stopped)`,
      );
      if (kept.error) notKept = kept.error;
      else if (kept.dirty) notKept = "unresolved conflict marks";
      if (kept.headSha) {
        sha = kept.headSha;
        this.store.transaction(() => {
          const current = this.store.get(taskId)!;
          const entry = current.workers.find((item) => item.input.id === previous.input.id);
          if (!entry) return;
          entry.sourceSha = previous.sourceSha;
          entry.snapshot = previous.snapshot;
          entry.left = previous.left;
          this.store.save(taskId, current);
        });
      }
    }
    const repository = this.store.get(taskId)?.workspace?.path;
    if (!sha && previous.branch && repository) {
      const branch = await this.git.run(repository, [
        "rev-parse",
        "--verify",
        "-q",
        `refs/heads/${previous.branch}^{commit}`,
      ]);
      if (branch.code === 0 && branch.stdout.trim()) sha = branch.stdout.trim();
    }
    sha ??= previous.sourceSha;
    return { sha: !sha || sha === previous.inputSha ? null : sha, notKept };
  }

  /**
   * Keep an attempt's result on the worker's own branch (never merged; only an accepted result
   * is): the commits its agent made (taken in from its own Git folder), then its changes to
   * files Git already tracks if it left any uncommitted. New files it did not commit are not part
   * of the result: they are kept beside the branch (`worker.left`) for an attempt that continues.
   * Points `worker.sourceSha` at the result and measures it. Safe to call again. When the folder
   * cannot be read (gone), nothing is measured and `worker` is left as it was.
   */
  async keep(taskId: string, worker: WorkerRecord, message: string): Promise<KeptResult> {
    if (isPlain(this.store.get(taskId)?.workspace))
      // The worker's work is in the project folder already: nothing to take in, commit or keep.
      return { headSha: null, dirty: false, changedFiles: null };
    const draft: WorkerRecord = { ...worker };
    try {
      const cwd = worker.worktreePath;
      if (!cwd) throw new Error("The worker has no folder.");
      const level = this.repos.gitWriteLevel(taskId);
      if (worker.sessionGit && !(await inMerge(this.git, cwd))) {
        const taken = await takeIn(
          this.git,
          { ...worker.sessionGit, worktree: cwd },
          `${taskId}-${worker.input.id}`,
          level,
        );
        if (taken.kind === "refused") throw new Error(taken.reason);
        if (taken.kind === "commits") await this.raw(cwd, ["reset", "-q", "--mixed", taken.head]);
      }
      await commitTracked(this.git, cwd, level, message);
      draft.sourceSha = (await this.raw(cwd, ["rev-parse", "HEAD"])).trim();
      draft.left = await this.keepLeft(taskId, worker.input.id, cwd);
      await this.capture(draft);
      const dirty =
        !!(await this.raw(cwd, ["status", "--porcelain=v1", "--untracked-files=no"])).trim() ||
        (await inMerge(this.git, cwd));
      worker.sourceSha = draft.sourceSha;
      worker.snapshot = draft.snapshot;
      worker.left = draft.left;
      if (worker.sessionGit && !dirty) removeSessionGit(worker.sessionGit);
      return {
        headSha: draft.sourceSha,
        dirty,
        changedFiles: draft.snapshot?.paths.length ?? 0,
      };
    } catch (error) {
      return {
        headSha: null,
        dirty: true,
        changedFiles: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  /**
   * New files in `cwd` that are not committed and that Git does not ignore: recorded as a commit
   * beside HEAD (`refs/kith/left/<task>/<name>`), so nothing an attempt made is lost. Null (and
   * the ref removed) when there are none.
   */
  async keepLeft(taskId: string, name: string, cwd: string): Promise<WorkerRecord["left"]> {
    const ref = `refs/kith/left/${taskId}/${name.replace(/[^A-Za-z0-9._-]/g, "-")}`;
    const paths = (await this.raw(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]))
      .split("\0")
      .filter(Boolean);
    if (!paths.length) {
      await this.git.run(cwd, ["update-ref", "-d", ref]);
      return null;
    }
    const sha = await this.git.snapshotCommit(cwd, ref);
    return { sha, paths: paths.slice(0, 200), truncated: paths.length > 200 };
  }
  /**
   * The lead includes some of a worker's left-out files in its result: Kith commits exactly
   * those paths, as the attempt left them, on top of the worker's result ("Include ..."). Throws
   * (with a message for the lead) for a path that was not left out, or one that makes Git or an
   * agent run code (only the user approves those). Returns the worker's new result.
   */
  async includeLeft(
    taskId: string,
    worker: WorkerRecord,
    paths: string[],
  ): Promise<Pick<WorkerRecord, "sourceSha" | "left" | "snapshot">> {
    const left = worker.left;
    const cwd = worker.worktreePath;
    if (!left || !worker.sourceSha || !cwd || !existsSync(cwd))
      throw new Error("This worker left no files out of its result.");
    const wanted = [...new Set(paths)];
    const unknown = wanted.filter((path) => !left.paths.includes(path));
    if (unknown.length)
      throw new Error(
        `Not among the files this worker left out: ${unknown.slice(0, 20).join(", ")}. Left out: ${left.paths.slice(0, 50).join(", ")}.`,
      );
    const risky = protectedFilesChanged(wanted);
    if (risky.length)
      throw new Error(
        `Kith won't include ${risky.join(", ")}: these files make Git or an agent run code, and only the user approves them. Leave them out.`,
      );
    if ((await this.raw(cwd, ["rev-parse", "HEAD"])).trim() !== worker.sourceSha)
      throw new Error("The worker's folder moved after its report; Kith can't include files now.");
    const shown =
      wanted.length > 3
        ? `${wanted.slice(0, 3).join(", ")} and ${wanted.length - 3} more`
        : wanted.join(", ");
    const commit = await this.git.commitPathsFrom(
      cwd,
      worker.sourceSha,
      left.sha,
      wanted,
      `Include ${shown}`,
    );
    await this.raw(cwd, ["reset", "-q", "--mixed", commit]);
    const draft: WorkerRecord = { ...worker, sourceSha: commit };
    draft.left = await this.keepLeft(taskId, worker.input.id, cwd);
    await this.capture(draft);
    return { sourceSha: commit, left: draft.left, snapshot: draft.snapshot };
  }
  /**
   * Puts an earlier attempt's uncommitted new files (`left`) back into a new folder, as
   * uncommitted files, where nothing is there yet. Never fails the attempt.
   */
  async restoreLeft(cwd: string, left: WorkerRecord["left"]): Promise<void> {
    if (!left?.paths.length || left.truncated) return;
    const missing = left.paths.filter((path) => !existsSync(join(cwd, path)));
    if (!missing.length) return;
    await this.git.run(cwd, [
      "restore",
      `--source=${left.sha}`,
      "--worktree",
      "--",
      ...missing.map((path) => `:(literal)${path}`),
    ]);
  }
  async capture(worker: WorkerRecord): Promise<void> {
    if (!worker.worktreePath || !worker.inputSha)
      throw new Error("Worker workspace evidence is missing.");
    const cwd = worker.worktreePath;
    // The result is what is committed (and tracked files' changes, which `keep` commits); new
    // files nobody committed are not part of it.
    const paths = (await this.raw(cwd, ["diff", "--name-only", "-z", worker.inputSha]))
      .split("\0")
      .filter(Boolean);
    // The planned files are the lead's estimate, used to run steps in parallel. Work beyond
    // them is recorded for the review, not refused; real overlaps surface at merge.
    const outsideScope = paths.filter((path) => !withinScope(path, worker.input.scope));
    const sensitive =
      /(?:^|\/)(?:\.env(?:\..*)?|.*\.(?:pem|key|p12)|credentials|id_rsa|id_ed25519)$/i;
    const safePaths = paths.filter((path) => !sensitive.test(path)).slice(0, 500);
    const safePatch = safePaths.length
      ? await this.raw(cwd, [
          "diff",
          worker.inputSha,
          "--",
          ...safePaths.map((path) => `:(literal)${path}`),
        ])
      : "";
    worker.snapshot = {
      outsideScope: outsideScope.slice(0, 200),
      patch: safePatch.slice(0, 1024 * 1024),
      paths: paths.slice(0, 500),
      truncated:
        safePatch.length > 1024 * 1024 ||
        paths.length > 500 ||
        paths.some((path) => sensitive.test(path)),
    };
  }
}
