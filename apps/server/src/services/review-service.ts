import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import type {
  ChangeFile,
  CommitDetail,
  CommitEntry,
  DiffFilePatch,
  MergeConflict,
  MergePreflight,
  Project,
  Task,
  TaskChangeSet,
  Worktree,
  WorktreeFileContent,
  WorktreeFileListing,
} from "@kith/contracts";
import { HarnessError, TaskChangeSetSchema } from "@kith/contracts";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import { redactText } from "../logger.js";
import { protectedFilesChanged } from "../orchestration/protected-files.js";
import { gitFolders } from "../orchestration/task-paths.js";
import { kithGitWrite } from "../util/git-hooks.js";
import { executableVersion, runCommand } from "../util/process.js";
import type { GitService } from "./git-service.js";
import { predictConflicts } from "./merge-conflicts.js";
import type { WorktreeManager } from "./worktree-manager.js";

const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;

interface GitContext {
  task: Task;
  project: Project;
  worktree: ReviewedWorkspace;
  cwd: string;
  live: boolean;
  /** For a task working in the user's own folder: a snapshot of the folder now, untracked
   * files included. Its work is what differs between the baseline and this snapshot. */
  snapshot: string | null;
}

type ReviewedWorkspace = Pick<Worktree, "path" | "baseSha" | "branch" | "state"> & {
  /** The user's own project folder; `baseSha` is the snapshot taken when the task started. */
  inPlace?: true;
};

/** The changed files from `git diff`/`git show` output with --numstat and with --name-status. */
function changedFiles(numstat: string, nameStatus: string): ChangeFile[] {
  const counts = new Map<
    string,
    { additions: number | null; deletions: number | null; binary: boolean }
  >();
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue;
    const [additionsRaw, deletionsRaw, ...fileParts] = line.split("\t");
    const binary = additionsRaw === "-" || deletionsRaw === "-";
    counts.set(fileParts.join("\t"), {
      additions: binary ? null : Number(additionsRaw),
      deletions: binary ? null : Number(deletionsRaw),
      binary,
    });
  }
  const files: ChangeFile[] = [];
  for (const line of nameStatus.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0] ?? "M";
    const filePath = parts[parts.length - 1] ?? "";
    const count = counts.get(filePath);
    files.push({
      path: filePath,
      oldPath: code.startsWith("R") || code.startsWith("C") ? (parts[1] ?? null) : null,
      status: code.startsWith("A")
        ? "added"
        : code.startsWith("D")
          ? "deleted"
          : code.startsWith("R")
            ? "renamed"
            : code.startsWith("U")
              ? "conflicted"
              : "modified",
      additions: count?.additions ?? null,
      deletions: count?.deletions ?? null,
      binary: count?.binary ?? false,
    });
  }
  return files;
}

/** What `ReviewService.folderStatus` reports. */
export interface FolderStatus {
  repositories: Array<{ path: string; changed: number; untracked: number }>;
  gitMissing: boolean;
}

export class ReviewService {
  projectWorkspace: (taskId: string) => (ReviewedWorkspace & { state: "ready" }) | null = () =>
    null;
  constructor(
    private readonly repos: Repositories,
    private readonly events: EventStore,
    private readonly git: GitService,
    private readonly worktrees: WorktreeManager,
    /** Refuses committing or merging a task's work that holds a protected file the user has not
     * approved (the coordinator's check). */
    private readonly requireProtectedFilesDecided: (taskId: string) => Promise<void>,
  ) {
    worktrees.captureHistory = async (taskId) => {
      repos.saveChangeSnapshot(taskId, await this.getChangeSet(taskId, true));
    };
  }

  /**
   * For the review of a task in the project folder: what each Git repository in the folder
   * reports now (`git status`, read-only), the folder itself first as ".". Kith keeps no copy
   * of the folder, so this is the folder as it is, the user's own changes included.
   */
  async folderStatus(taskId: string): Promise<FolderStatus> {
    const workspace = this.projectWorkspace(taskId);
    if (!workspace)
      throw new HarnessError("NOT_FOUND", "Only a task in the project folder has a folder status.");
    const root = workspace.path;
    const repositories: FolderStatus["repositories"] = [];
    let gitMissing = false;
    for (const entry of gitFolders(root).found) {
      const repo = dirname(entry);
      // Only a repository whose `.git` is a folder of its own (not a link, a `.git` file, or a
      // `.GIT` on a case-sensitive disk): Git there reads its config from inside the folder.
      if (lstatSync(join(repo, ".git"), { throwIfNoEntry: false })?.isDirectory() !== true)
        continue;
      const result = await this.git.run(repo, [
        ...(await inertGitOptions(this.git, repo)),
        "status",
        "--porcelain=v1",
        "-z",
        "-uall",
        "--ignore-submodules=all",
      ]);
      if (result.code !== 0) {
        // Git that does not start at all is said once, not as repositories with no changes.
        gitMissing ||= (await executableVersion("git")) === null;
        continue;
      }
      const lines = result.stdout.split("\0").filter(Boolean);
      // A rename's second entry is its old name, not a change of its own.
      const changes = lines.filter(
        (line, index) => !/^R/.test(lines[index - 1] ?? "") || /^.. /.test(line),
      );
      repositories.push({
        path: relative(root, repo) || ".",
        changed: changes.filter((line) => /^.. /.test(line) && !line.startsWith("??")).length,
        untracked: changes.filter((line) => line.startsWith("??")).length,
      });
    }
    repositories.sort((a, b) =>
      a.path === "." ? -1 : b.path === "." ? 1 : a.path.localeCompare(b.path),
    );
    return { repositories, gitMissing };
  }

  private async gitContext(taskId: string): Promise<GitContext> {
    const task = this.getTask(taskId);
    const worktree = this.repos.getWorktreeByTask(taskId) ?? this.projectWorkspace(taskId);
    if (!worktree) throw new HarnessError("NOT_FOUND", "Task has no worktree.");
    const project = this.getProject(task.projectId);
    const availability = this.worktrees.availability(worktree);
    if (availability === "unknown")
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        "Workspace availability is temporarily unknown.",
      );
    const live = availability === "exists";
    const cwd = live ? worktree.path : project.canonicalPath;
    return { task, project, worktree, cwd, live, snapshot: await this.snapshot(worktree, live) };
  }

  private async snapshot(worktree: ReviewedWorkspace, live: boolean): Promise<string | null> {
    return worktree.inPlace && live ? this.git.snapshotTree(worktree.path) : null;
  }

  private diffArgs(context: GitContext, extra: string[] = []): string[] {
    return context.live
      ? [
          "diff",
          context.worktree.baseSha,
          ...(context.snapshot ? [context.snapshot] : []),
          ...extra,
        ]
      : ["diff", `${context.worktree.baseSha}..${context.worktree.branch}`, ...extra];
  }

  private async contextHead(context: GitContext): Promise<string | null> {
    const ref = context.live ? "HEAD" : context.worktree.branch;
    const result = await this.git.run(context.cwd, ["rev-parse", ref]);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  async getChangeSet(taskId: string, capture = false): Promise<TaskChangeSet> {
    if (this.projectWorkspace(taskId))
      // No Git: there is no baseline to diff against, so there is no changeset to show.
      return {
        baseSha: null,
        headSha: null,
        branch: null,
        files: [],
        commits: [],
        patch: "",
        hasChanges: false,
        warnings: [
          "This task worked in your project folder, where Kith keeps no copy, so it lists no changes of its own. Git in the folder shows them.",
        ],
      };
    const task = this.getTask(taskId);
    const worktree = this.repos.getWorktreeByTask(taskId) ?? this.projectWorkspace(taskId);
    if (!worktree) {
      return {
        baseSha: null,
        headSha: null,
        branch: null,
        files: [],
        commits: [],
        patch: "",
        hasChanges: false,
        warnings: ["No worktree exists for this task."],
      };
    }
    if (this.worktrees.availability(worktree) === "unknown")
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        "Workspace availability is temporarily unknown.",
      );
    if (!existsSync(worktree.path)) {
      const saved = this.repos.getChangeSnapshot(taskId);
      if (saved) {
        const snapshot = TaskChangeSetSchema.parse(saved);
        return {
          ...snapshot,
          warnings: ["Saved snapshot — worktree removed.", ...snapshot.warnings],
        };
      }
      return {
        baseSha: worktree.baseSha,
        headSha: null,
        branch: worktree.branch,
        files: [],
        commits: [],
        patch: "",
        hasChanges: false,
        warnings: ["Worktree removed. No saved changes snapshot is available."],
      };
    }
    const project = this.getProject(task.projectId);
    const availability = this.worktrees.availability(worktree);
    if (availability === "unknown")
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        "Workspace availability is temporarily unknown.",
      );
    const live = availability === "exists";
    const cwd = live ? worktree.path : project.canonicalPath;
    const snapshot = await this.snapshot(worktree, live);
    const context: GitContext = { task, project, worktree, cwd, live, snapshot };
    const base = worktree.baseSha;
    const headSha = await this.contextHead(context);
    const statusResult = live
      ? await this.git.run(cwd, ["status", "--porcelain=v1"])
      : { stdout: "", code: 0 };
    // The snapshot already holds untracked files; only the task's own appear in its diff.
    const untracked = (snapshot ? "" : statusResult.stdout)
      .split("\n")
      .filter((line) => line.startsWith("?? "))
      .map((line) => line.slice(3).trim())
      .filter(Boolean);

    const trackedDirty = statusResult.stdout
      .split("\n")
      .some((line) => line.trim() && !line.startsWith("?? "));
    if (capture && statusResult.code !== 0)
      throw new HarnessError("INTERNAL_ERROR", "Unable to capture Git status.");
    const numstat = await this.git.run(cwd, this.diffArgs(context, ["--numstat"]));
    const nameStatus = await this.git.run(cwd, this.diffArgs(context, ["--name-status"]));
    const files = changedFiles(numstat.stdout, nameStatus.stdout);
    // New files nobody committed are not the task's result (its agents commit their work): they
    // are listed apart, as left in the task's folder, and never merged.
    const left: ChangeFile[] = [];
    for (const file of untracked) {
      const stat = await runCommand(
        "git",
        ["-C", cwd, "diff", "--no-index", "--numstat", "--", "/dev/null", file],
        { timeoutMs: 10000 },
      );
      const line = stat.stdout.split("\n").find((entry) => entry.trim());
      const [additionsRaw, deletionsRaw] = (line ?? "").split("\t");
      const binary = additionsRaw === "-" || deletionsRaw === "-" || !line;
      left.push({
        path: file,
        oldPath: null,
        status: "untracked",
        additions: binary ? null : Number(additionsRaw),
        deletions: binary ? null : Number(deletionsRaw),
        binary,
      });
    }

    const commits: CommitEntry[] = [];
    const log = await this.git.run(cwd, [
      "log",
      "--format=%H%x1f%s%x1f%an%x1f%cI",
      `${base}..${live ? "HEAD" : worktree.branch}`,
    ]);
    for (const line of log.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [sha, subject, author, committedAt] = line.split("\x1f");
      if (!sha) continue;
      commits.push({
        sha,
        subject: subject ?? "",
        author: author ?? "",
        committedAt: committedAt ?? "",
      });
    }

    if (capture && [numstat, nameStatus, log].some((result) => result.code !== 0))
      throw new HarnessError("INTERNAL_ERROR", "Unable to capture historical Git evidence.");
    const warnings: string[] = [];
    if (capture)
      warnings.push(
        "Saved snapshot: committed changes and tracked working changes are combined relative to the base. Untracked file contents are omitted.",
      );
    if (!live) warnings.push("Worktree has been removed; showing committed task-branch changes.");
    const patchResult = await this.git.run(cwd, this.diffArgs(context));
    if (capture && patchResult.code !== 0)
      throw new HarnessError("INTERNAL_ERROR", "Unable to capture historical diff.");
    let patch = patchResult.stdout;
    if (capture) {
      const sensitive =
        /(?:^|\/)(?:\.env(?:\..*)?|.*\.(?:pem|key|p12)|credentials|id_rsa|id_ed25519)$/i;
      const excluded = files.filter((file) => sensitive.test(file.path));
      if (excluded.length) {
        const sections = patch.split(/(?=^diff --git )/m);
        patch = sections
          .filter(
            (section) =>
              !excluded.some((file) => section.split("\n")[0]?.endsWith(` b/${file.path}`)),
          )
          .join("");
        warnings.push("Sensitive file patches were omitted from this snapshot.");
      }
      patch = redactText(patch);
      if (files.length > 200 || commits.length > 200)
        warnings.push("Historical file or commit metadata was truncated to 200 entries.");
    }
    if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
      warnings.push("Diff exceeds 2 MB and was truncated.");
      patch = `${patch.slice(0, MAX_PATCH_BYTES)}\n... (truncated)`;
    }
    if (files.some((file) => file.binary)) warnings.push("Change set contains binary files.");
    if (files.length > 200) warnings.push("Change set contains more than 200 files.");

    return {
      ...(capture
        ? {
            snapshot: {
              capturedAt: new Date().toISOString(),
              dirty: trackedDirty,
              committedHead: headSha,
              untrackedContentsOmitted: true,
            },
          }
        : {}),
      ...(live && statusResult.code === 0 ? { workingTreeDirty: trackedDirty } : {}),
      baseSha: base,
      headSha,
      branch: worktree.branch,
      files: capture ? files.slice(0, 200) : files,
      left: left.slice(0, 200),
      commits: capture ? commits.slice(0, 200) : commits,
      patch,
      hasChanges: files.length > 0 || commits.length > 0,
      warnings,
    };
  }

  async getFilePatch(taskId: string, filePath: string): Promise<DiffFilePatch> {
    if (this.projectWorkspace(taskId))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "This task worked in your project folder, where Kith keeps no copy: Git in the folder shows its changes.",
        false,
      );
    const context = await this.gitContext(taskId);
    const changeSet = await this.getChangeSet(taskId);
    const file = [...changeSet.files, ...(changeSet.left ?? [])].find(
      (entry) => entry.path === filePath,
    );
    if (!file) throw new HarnessError("NOT_FOUND", "Changed file not found.");
    if (file.binary) {
      return {
        path: file.path,
        oldPath: file.oldPath,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        binary: true,
        patch: "",
        truncated: false,
      };
    }
    let patch = "";
    if (!context.live) {
      const sections = changeSet.patch.split(/(?=^diff --git )/m);
      patch = sections
        .filter((section) => section.split("\n")[0]?.endsWith(` b/${file.path}`))
        .join("");
      return {
        ...file,
        patch,
        truncated: changeSet.warnings.some((warning) => warning.includes("truncated")),
      };
    }
    if (file.status === "untracked" && context.live) {
      const diff = await runCommand(
        "git",
        ["-C", context.cwd, "diff", "--no-index", "--", "/dev/null", file.path],
        { timeoutMs: 10000 },
      );
      patch = diff.stdout;
    } else {
      patch = (await this.git.run(context.cwd, this.diffArgs(context, ["--", file.path]))).stdout;
    }
    const truncated = Buffer.byteLength(patch) > MAX_PATCH_BYTES;
    if (truncated) patch = `${patch.slice(0, MAX_PATCH_BYTES)}\n... (truncated)`;
    return {
      path: file.path,
      oldPath: file.oldPath,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      binary: false,
      patch,
      truncated,
    };
  }

  async getCommitDetail(taskId: string, sha: string): Promise<CommitDetail> {
    if (this.projectWorkspace(taskId))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "This task worked in your project folder, where Kith commits nothing.",
        false,
      );
    const context = await this.gitContext(taskId);
    const headRef = context.live ? "HEAD" : context.worktree.branch;
    const saved = this.repos.getChangeSnapshot(taskId);
    const savedCommit = saved
      ? TaskChangeSetSchema.parse(saved).commits.some((commit) => commit.sha === sha)
      : false;
    const object = await this.git.run(context.cwd, ["cat-file", "-e", `${sha}^{commit}`]);
    if (object.code !== 0)
      throw new HarnessError(
        "NOT_FOUND",
        "The original Git objects are no longer available. Saved commit IDs and messages remain in the commit list.",
      );
    const allowed = await this.git.run(context.cwd, [
      "log",
      "--format=%H",
      `${context.worktree.baseSha}..${headRef}`,
    ]);
    if (!savedCommit && !allowed.stdout.split("\n").includes(sha)) {
      throw new HarnessError("NOT_FOUND", "Commit is not part of this task branch.");
    }
    const header = await this.git.run(context.cwd, [
      "show",
      "-s",
      "--format=%H%x1f%s%x1f%an%x1f%cI%x1f%b",
      sha,
    ]);
    if (header.code !== 0) throw new HarnessError("NOT_FOUND", "Commit not found.");
    const [commitSha, subject, author, committedAt, body] = header.stdout.trimEnd().split("\x1f");
    const files = changedFiles(
      (await this.git.run(context.cwd, ["show", "--numstat", "--format=", sha])).stdout,
      (await this.git.run(context.cwd, ["show", "--name-status", "--format=", sha])).stdout,
    );
    let patch = (await this.git.run(context.cwd, ["show", "--format=", "--patch", sha])).stdout;
    const truncated = Buffer.byteLength(patch) > MAX_PATCH_BYTES;
    if (truncated) patch = `${patch.slice(0, MAX_PATCH_BYTES)}\n... (truncated)`;
    return {
      sha: commitSha ?? sha,
      subject: subject ?? "",
      author: author ?? "",
      committedAt: committedAt ?? "",
      body: body ?? "",
      files,
      patch,
      additions: files.reduce((total, file) => total + (file.additions ?? 0), 0),
      deletions: files.reduce((total, file) => total + (file.deletions ?? 0), 0),
      truncated,
    };
  }

  private worktreeRoot(taskId: string): string {
    const worktree = this.repos.getWorktreeByTask(taskId) ?? this.projectWorkspace(taskId);
    if (!worktree || !existsSync(worktree.path)) {
      throw new HarnessError(
        "NOT_FOUND",
        "The task worktree is unavailable. It may have been cleaned up.",
      );
    }
    return worktree.path;
  }

  private safeWorktreePath(root: string, relativePath: string): string {
    const clean = relativePath.replace(/^\/+/, "");
    const target = resolve(root, clean);
    if (target !== root && !target.startsWith(root + sep)) {
      throw new HarnessError("VALIDATION_ERROR", "Invalid worktree path.");
    }
    if (relative(root, target).split(sep).includes(".git")) {
      throw new HarnessError("VALIDATION_ERROR", "Git metadata is not browsable.");
    }
    return target;
  }

  async listWorktreeFiles(taskId: string, path = ""): Promise<WorktreeFileListing> {
    const root = this.worktreeRoot(taskId);
    const target = this.safeWorktreePath(root, path);
    let stats: ReturnType<typeof lstatSync> | undefined;
    try {
      stats = lstatSync(target);
    } catch {
      throw new HarnessError("NOT_FOUND", "Directory not found.");
    }
    if (!stats.isDirectory()) throw new HarnessError("VALIDATION_ERROR", "Not a directory.");
    const entries = readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.name !== ".git" && !entry.isSymbolicLink())
      .map((entry) => {
        const absolute = resolve(target, entry.name);
        const fileStats = entry.isFile() ? lstatSync(absolute) : null;
        return {
          name: entry.name,
          path: relative(root, absolute).split(sep).join("/"),
          type: entry.isDirectory() ? ("directory" as const) : ("file" as const),
          size: fileStats?.size ?? 0,
        };
      })
      .sort((left, right) => {
        if (left.type !== right.type) return left.type === "directory" ? -1 : 1;
        return left.name.localeCompare(right.name);
      });
    return { path: path.replace(/^\/+/, ""), entries };
  }

  async readWorktreeFile(taskId: string, path: string): Promise<WorktreeFileContent> {
    const root = this.worktreeRoot(taskId);
    const target = this.safeWorktreePath(root, path);
    let stats: ReturnType<typeof lstatSync> | undefined;
    try {
      stats = lstatSync(target);
    } catch {
      throw new HarnessError("NOT_FOUND", "File not found.");
    }
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new HarnessError("VALIDATION_ERROR", "Not a regular file.");
    }
    const buffer = readFileSync(target);
    const truncated = buffer.length > MAX_FILE_BYTES;
    const slice = truncated ? buffer.subarray(0, MAX_FILE_BYTES) : buffer;
    const binary = slice.includes(0);
    return {
      path: relative(root, target).split(sep).join("/"),
      absolutePath: target,
      size: stats.size,
      content: binary ? "" : slice.toString("utf8"),
      encoding: binary ? "binary" : "utf8",
      truncated,
    };
  }

  /** A worktree file's bytes, for opening a PDF or image in the browser. */
  readWorktreeFileBytes(taskId: string, path: string): { name: string; bytes: Buffer } {
    const target = this.safeWorktreePath(this.worktreeRoot(taskId), path);
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(target);
    } catch {
      throw new HarnessError("NOT_FOUND", "File not found.");
    }
    if (!stats.isFile() || stats.isSymbolicLink())
      throw new HarnessError("VALIDATION_ERROR", "Not a regular file.");
    if (stats.size > 50 * 1024 * 1024)
      throw new HarnessError("VALIDATION_ERROR", "File is too large to open here (over 50 MB).");
    return { name: target.split(sep).at(-1) ?? "file", bytes: readFileSync(target) };
  }

  async commit(
    taskId: string,
    message: string,
  ): Promise<{ commitSha: string | null; committed: boolean }> {
    const task = this.getTask(taskId);
    if (this.projectWorkspace(taskId))
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "In-place task changes already exist in the project checkout. Commit them explicitly outside Kith.",
      );
    if (task.status !== "awaiting_review") {
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        `Changes can only be committed during review (current ${task.status}).`,
      );
    }
    const worktree = this.repos.getWorktreeByTask(taskId) ?? this.projectWorkspace(taskId);
    if (!worktree) throw new HarnessError("NOT_FOUND", "Task has no worktree.");
    this.worktreeRoot(taskId);
    // Covers the merge too: it commits first, and the check counts the branch's commits.
    await this.requireProtectedFilesDecided(taskId);
    // Changes to tracked files nobody committed are the task's; new files nobody committed are
    // not (the agents commit their work), so they are never added here.
    const status = await this.git.run(worktree.path, [
      "status",
      "--porcelain=v1",
      "--untracked-files=no",
    ]);
    if (status.code !== 0)
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        `Unable to inspect task worktree before commit: ${status.stderr.trim()}`,
      );
    const changed = status.stdout.split("\n").filter((line) => line.trim().length > 0);
    if (changed.length === 0) return { commitSha: null, committed: false };
    const add = await this.git.run(worktree.path, ["add", "-u"]);
    if (add.code !== 0) {
      throw new HarnessError("INTERNAL_ERROR", `git add failed: ${add.stderr.trim()}`);
    }
    const commit = await this.git.run(
      worktree.path,
      kithGitWrite(this.repos.gitWriteLevel(taskId), [
        "-c",
        "user.name=Kith Crew",
        "-c",
        "user.email=kith@localhost",
        "commit",
        "-m",
        message.trim() || `Kith task ${task.title}`,
        "--no-gpg-sign",
      ]),
    );
    if (commit.code !== 0) {
      throw new HarnessError("INTERNAL_ERROR", `git commit failed: ${commit.stderr.trim()}`);
    }
    const sha = await this.git.runOrThrow(worktree.path, ["rev-parse", "HEAD"]);
    this.events.append("git.diff_updated", {
      taskId,
      projectId: task.projectId,
      payload: { commitSha: sha, files: changed.length },
    });
    this.repos.appendAudit("user", "git.commit", taskId, { commitSha: sha, files: changed.length });
    return { commitSha: sha, committed: true };
  }

  /**
   * The user includes files the task left out (new files nobody committed, listed as `left`):
   * Kith commits exactly those, as they are in the folder ("Include ..."). A path must be one the
   * review lists (a folder line takes the files under it). Files that make Git or an agent run
   * code are refused here: the user commits those themselves.
   */
  async includeLeft(
    taskId: string,
    paths: string[],
  ): Promise<{ commitSha: string; files: string[] }> {
    const task = this.getTask(taskId);
    if (this.projectWorkspace(taskId))
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "This task works in your project folder: its new files are already there.",
      );
    if (task.status !== "awaiting_review")
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        `Files can only be included during review (current ${task.status}).`,
      );
    const worktree = this.repos.getWorktreeByTask(taskId);
    if (!worktree || !existsSync(worktree.path))
      throw new HarnessError("NOT_FOUND", "The task's folder is gone.");
    this.worktreeRoot(taskId);
    const listed = new Set(((await this.getChangeSet(taskId)).left ?? []).map((file) => file.path));
    const wanted = [...new Set(paths)];
    const unknown = wanted.filter((path) => !listed.has(path));
    if (!wanted.length || unknown.length)
      throw new HarnessError(
        "VALIDATION_ERROR",
        unknown.length
          ? `Not left in the task's folder: ${unknown.slice(0, 20).join(", ")}.`
          : "Choose the files to include.",
      );
    const files = (
      await this.git.runOrThrow(worktree.path, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ...wanted.map((path) => `:(literal)${path}`),
      ])
    )
      .split("\0")
      .filter(Boolean);
    const risky = protectedFilesChanged(files);
    if (risky.length)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `Kith won't commit ${risky.join(", ")}: these files make Git or an agent run code. Commit them yourself if you want them.`,
        false,
        { files: risky },
      );
    const shown =
      wanted.length > 3
        ? `${wanted.slice(0, 3).join(", ")} and ${wanted.length - 3} more`
        : wanted.join(", ");
    await this.git.runOrThrow(worktree.path, [
      "add",
      "--",
      ...files.map((path) => `:(literal)${path}`),
    ]);
    const commit = await this.git.run(
      worktree.path,
      kithGitWrite(this.repos.gitWriteLevel(taskId), [
        "-c",
        "user.name=Kith Crew",
        "-c",
        "user.email=kith@localhost",
        "commit",
        "-m",
        `Include ${shown}`,
        "--no-gpg-sign",
        "--",
        ...files.map((path) => `:(literal)${path}`),
      ]),
    );
    if (commit.code !== 0) {
      await this.git.run(worktree.path, [
        "reset",
        "-q",
        "--",
        ...files.map((p) => `:(literal)${p}`),
      ]);
      throw new HarnessError("INTERNAL_ERROR", `git commit failed: ${commit.stderr.trim()}`);
    }
    const sha = (await this.git.runOrThrow(worktree.path, ["rev-parse", "HEAD"])).trim();
    this.events.append("git.diff_updated", {
      taskId,
      projectId: task.projectId,
      payload: { commitSha: sha, files: files.length, included: true },
    });
    this.repos.appendAudit("user", "git.include", taskId, { commitSha: sha, files });
    return { commitSha: sha, files };
  }

  private async workspaceState(path: string, includeUntracked: boolean) {
    const result = await this.git.run(path, ["status", "--porcelain=v1", "-z"]);
    if (result.code !== 0)
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        `Unable to inspect Git changes in ${path}: ${result.stderr.trim()}`,
      );
    const entries = result.stdout.split("\0");
    const changes: Array<{ path: string; status: string }> = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (!entry) continue;
      const status = entry.slice(0, 2);
      changes.push({ status, path: entry.slice(3) });
      if (status.includes("R") || status.includes("C")) index += 1;
    }
    return {
      path,
      dirty: changes.some((change) => includeUntracked || change.status !== "??"),
      changes: changes.slice(0, 200),
      truncated: changes.length > 200,
    };
  }

  async preflight(taskId: string, destinationBranch: string): Promise<MergePreflight> {
    if (this.projectWorkspace(taskId))
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "In-place tasks have no branch merge operation.",
      );
    const task = this.getTask(taskId);
    this.worktreeRoot(taskId);
    const project = this.getProject(task.projectId);
    const worktree = this.repos.getWorktreeByTask(taskId) ?? this.projectWorkspace(taskId);
    if (!worktree) throw new HarnessError("NOT_FOUND", "Task has no worktree.");
    const messages: string[] = [];
    let destinationSha: string;
    try {
      destinationSha = await this.git.resolveCommit(project.canonicalPath, destinationBranch);
    } catch {
      throw new HarnessError(
        "VALIDATION_ERROR",
        `Destination branch ${destinationBranch} does not exist.`,
      );
    }
    const [taskWorkspace, destinationWorkspace] = await Promise.all([
      this.workspaceState(worktree.path, false),
      this.workspaceState(project.canonicalPath, false),
    ]);
    // Only a merge into the branch your folder has checked out touches your folder's files.
    const projectBranch = await this.git.currentBranch(project.canonicalPath);
    const checkedOut = projectBranch === destinationBranch;
    const destinationDirty = checkedOut && destinationWorkspace.dirty;
    if (taskWorkspace.dirty)
      messages.push(
        "The task's uncommitted changes to tracked files will be committed when you merge.",
      );
    if (destinationDirty)
      messages.push(
        `Project checkout ${project.canonicalPath} has uncommitted tracked changes. Task commits do not change this checkout; resolve its local changes before merging.`,
      );
    if (checkedOut && destinationWorkspace.changes.some((change) => change.status === "??"))
      messages.push(
        "The project checkout also contains untracked files. Git will refuse the merge if any would be overwritten.",
      );
    if (!checkedOut)
      messages.push(
        `Your project folder is on ${projectBranch ?? "no branch"}, so Kith merges into ${destinationBranch} in a temporary checkout and leaves your folder's files alone. Switch to ${destinationBranch} to see the result.`,
      );
    const taskSha = await this.git.resolveCommit(worktree.path, "HEAD");
    const fastForward = await this.git.run(project.canonicalPath, [
      "merge-base",
      "--is-ancestor",
      destinationSha,
      taskSha,
    ]);
    const fastForwardPossible = fastForward.code === 0;
    let divergent = false;
    if (!fastForwardPossible) {
      const other = await this.git.run(project.canonicalPath, [
        "merge-base",
        "--is-ancestor",
        taskSha,
        destinationSha,
      ]);
      divergent = other.code !== 0;
    }
    let conflictPredicted = false;
    const mergeTree = await this.git.run(project.canonicalPath, [
      "merge-tree",
      "--write-tree",
      destinationSha,
      taskSha,
    ]);
    let conflicts: MergeConflict[] = [];
    if (mergeTree.code !== 0) {
      conflictPredicted = true;
      conflicts = await predictConflicts(this.git, project.canonicalPath, destinationSha, taskSha);
      messages.push(
        `Merging would conflict in ${conflicts.map((conflict) => conflict.path).join(", ") || "some files"}: ${destinationBranch} changed the same lines since this task started.`,
      );
    }
    return {
      taskWorkspace,
      destinationWorkspace,
      taskBranch: worktree.branch,
      destinationBranch,
      destinationDirty,
      projectBranch,
      divergent,
      fastForwardPossible,
      conflictPredicted,
      conflicts,
      messages,
    };
  }

  async merge(
    taskId: string,
    destinationBranch: string,
    commitMessage?: string,
  ): Promise<{ task: Task; mergedSha: string }> {
    if (this.projectWorkspace(taskId))
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "In-place tasks cannot merge into their own checkout.",
      );
    const task = this.getTask(taskId);
    if (!["awaiting_review", "merge_conflict"].includes(task.status)) {
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        `Task must be awaiting review before merging (current ${task.status}).`,
      );
    }
    const project = this.getProject(task.projectId);
    const worktree = this.repos.getWorktreeByTask(taskId) ?? this.projectWorkspace(taskId);
    if (!worktree) throw new HarnessError("NOT_FOUND", "Task has no worktree.");
    // Merging takes the task's work as it is: uncommitted changes are committed first.
    await this.commit(taskId, commitMessage?.trim() || `Kith task ${task.title}`);
    const preflight = await this.preflight(taskId, destinationBranch);
    if (preflight.destinationDirty) {
      throw new HarnessError(
        "MERGE_CONFLICT",
        `Destination project checkout is dirty: ${project.canonicalPath}. Committing the task does not change these local files. Resolve them in the project checkout before merging.`,
        false,
        {
          preflight,
        },
      );
    }
    // A predicted conflict stops here, before your project checkout is touched.
    if (preflight.conflictPredicted)
      throw new HarnessError(
        "MERGE_CONFLICT",
        `Merging would conflict in ${preflight.conflicts.map((conflict) => conflict.path).join(", ") || "some files"}. Use Resolve conflicts first.`,
        false,
        { preflight },
      );
    const message = `Merge ${worktree.branch} (Kith task ${task.id})`;
    const level = this.repos.gitWriteLevel(taskId);
    const merge: { code: number | null; stderr: string; sha?: string } =
      preflight.projectBranch === destinationBranch
        ? await this.git.run(
            project.canonicalPath,
            kithGitWrite(level, ["merge", "--no-ff", "-m", message, worktree.branch]),
          )
        : await this.mergeElsewhere(
            project.canonicalPath,
            destinationBranch,
            worktree.branch,
            message,
            level,
          );
    if (merge.code !== 0) {
      if (preflight.projectBranch === destinationBranch)
        await this.git.run(project.canonicalPath, ["merge", "--abort"]).catch(() => {});
      const conflict = this.repos.transitionTask(taskId, [task.status], "merge_conflict");
      this.events.append("git.merge_failed", {
        taskId,
        projectId: task.projectId,
        payload: { message: merge.stderr.trim().slice(0, 2000) },
      });
      this.repos.appendAudit("user", "git.merge_failed", taskId, { destinationBranch });
      throw new HarnessError("MERGE_CONFLICT", "Merge failed; branches were preserved.", false, {
        task: conflict.id,
        stderr: merge.stderr.trim().slice(0, 2000),
      });
    }
    const mergedSha =
      merge.sha ?? (await this.git.runOrThrow(project.canonicalPath, ["rev-parse", "HEAD"])).trim();
    const merged = this.repos.completeTask(
      taskId,
      [task.status],
      { kind: "merged", head: mergedSha, branch: destinationBranch },
      `Merged into ${destinationBranch} (${mergedSha.slice(0, 7)}).`,
    );
    this.events.append("task.merged", {
      taskId,
      projectId: task.projectId,
      payload: { mergedSha, destinationBranch },
    });
    this.events.append("git.merge_completed", {
      taskId,
      projectId: task.projectId,
      payload: { mergedSha },
    });
    this.repos.appendAudit("user", "git.merge_completed", taskId, { destinationBranch, mergedSha });
    return { task: merged, mergedSha };
  }

  /**
   * Merges into a branch your folder doesn't have checked out: in a temporary checkout of that
   * branch, then moves the branch to the result only if nobody moved it meanwhile. Your folder's
   * files and branch are never touched. Refused when another worktree has the branch checked out,
   * since moving it would leave that checkout out of date.
   */
  private async mergeElsewhere(
    repo: string,
    destination: string,
    branch: string,
    message: string,
    level: ReturnType<Repositories["gitWriteLevel"]>,
  ): Promise<{ code: number | null; stderr: string; sha?: string }> {
    const ref = `refs/heads/${destination}`;
    const list = await this.git.runOrThrow(repo, ["worktree", "list", "--porcelain"]);
    if (list.split("\n").some((line) => line === `branch ${ref}`))
      throw new HarnessError(
        "MERGE_CONFLICT",
        `${destination} is checked out in another worktree. Merge from that checkout instead.`,
        false,
      );
    const before = (
      await this.git.runOrThrow(repo, ["rev-parse", "--verify", `${ref}^{commit}`])
    ).trim();
    const temporary = mkdtempSync(join(tmpdir(), "kith-merge-"));
    try {
      await this.git.runOrThrow(repo, ["worktree", "add", "--detach", temporary, before]);
      const merge = await this.git.run(
        temporary,
        kithGitWrite(level, ["merge", "--no-ff", "-m", message, branch]),
      );
      if (merge.code !== 0) {
        await this.git.run(temporary, ["merge", "--abort"]).catch(() => {});
        return merge;
      }
      const sha = (await this.git.runOrThrow(temporary, ["rev-parse", "HEAD"])).trim();
      // Compare-and-swap: fails if the branch moved since the merge started.
      const moved = await this.git.run(repo, ["update-ref", "-m", message, ref, sha, before]);
      if (moved.code !== 0)
        throw new HarnessError(
          "MERGE_CONFLICT",
          `${destination} changed while Kith was merging. Nothing was changed; try the merge again.`,
          false,
        );
      return { code: 0, stderr: "", sha };
    } finally {
      await this.git.run(repo, ["worktree", "remove", "--force", temporary]).catch(() => {});
      rmSync(temporary, { recursive: true, force: true });
    }
  }

  async cleanup(
    taskId: string,
    deleteBranch: boolean,
    force = false,
    askUnplaced = false,
  ): Promise<{ removed: boolean; message: string }> {
    const task = this.getTask(taskId);
    const project = this.getProject(task.projectId);
    const worktree = this.repos.getWorktreeByTask(taskId);
    if (!worktree) return { removed: false, message: "No worktree to clean up." };
    await this.worktrees.remove(project, worktree, deleteBranch, { force, askUnplaced });
    this.events.append("worktree.reconciled", {
      taskId,
      projectId: task.projectId,
      payload: { action: "cleanup", path: worktree.path, deleteBranch },
    });
    this.repos.appendAudit("user", "worktree.cleanup", taskId, {
      path: worktree.path,
      deleteBranch,
    });
    return {
      removed: true,
      message: deleteBranch
        ? "Worktree and merged branch removed."
        : "Worktree removed; branch kept.",
    };
  }

  /** What Discard removes for a task in its own worktree: the folder, the branch, its commits. */
  async discardPreview(taskId: string): Promise<{ path: string; branch: string; commits: number }> {
    const task = this.getTask(taskId);
    const project = this.getProject(task.projectId);
    const worktree = this.repos.getWorktreeByTask(taskId);
    if (!worktree || worktree.state === "removed")
      throw new HarnessError("NOT_FOUND", "This task has no worktree to discard.");
    const count = await this.git.run(project.canonicalPath, [
      "rev-list",
      "--count",
      `${worktree.baseSha}..${worktree.branch}`,
    ]);
    return {
      path: worktree.path,
      branch: worktree.branch,
      commits: count.code === 0 ? Number(count.stdout.trim()) || 0 : 0,
    };
  }

  /** Removes a cancelled task's worktree and deletes its branch, merged or not. */
  async discardWorktree(taskId: string): Promise<void> {
    const task = this.getTask(taskId);
    const project = this.getProject(task.projectId);
    const worktree = this.repos.getWorktreeByTask(taskId);
    if (!worktree) throw new HarnessError("NOT_FOUND", "This task has no worktree to discard.");
    await this.worktrees.remove(project, worktree, true, { force: true, discardBranch: true });
    this.events.append("worktree.reconciled", {
      taskId,
      projectId: task.projectId,
      payload: { action: "discard", path: worktree.path, branch: worktree.branch },
    });
    this.repos.appendAudit("user", "worktree.discard", taskId, {
      path: worktree.path,
      branch: worktree.branch,
    });
  }

  private getTask(id: string): Task {
    const task = this.repos.getTask(id);
    if (!task) throw new HarnessError("NOT_FOUND", `Task ${id} not found`);
    return task;
  }

  private getProject(id: string): Project {
    const project = this.repos.getProject(id);
    if (!project) throw new HarnessError("NOT_FOUND", `Project ${id} not found`);
    return project;
  }
}

/**
 * Options that keep Git from running anything a repository's config names while Kith only reads
 * it, unsandboxed: an agent in the folder may have written that config (a repository it made).
 * No fsmonitor, untracked cache or optional locks, and every filter driver the config (with its
 * includes) defines is emptied.
 */
async function inertGitOptions(git: GitService, repo: string): Promise<string[]> {
  const listed = await git.run(repo, ["config", "--list", "--name-only", "--includes", "-z"]);
  const drivers = new Set(
    (listed.code === 0 ? listed.stdout.split("\0") : [])
      .map((key) => /^filter\.(.+)\.(?:clean|smudge|process)$/i.exec(key)?.[1])
      .filter((name): name is string => Boolean(name)),
  );
  return [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    ...[...drivers].flatMap((name) =>
      ["clean", "smudge", "process"].flatMap((part) => ["-c", `filter.${name}.${part}=`]),
    ),
  ];
}
