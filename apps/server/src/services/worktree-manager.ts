import { existsSync, lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type {
  Project,
  ProjectWorktrees,
  Task,
  TaskStatus,
  Worktree,
  WorktreeDetail,
  WorktreeReclaimResult,
} from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import type { Logger } from "../logger.js";
import { kithGitWrite } from "../util/git-hooks.js";
import { runCommand } from "../util/process.js";
import type { GitService } from "./git-service.js";

const PROTECTED_STATUSES = new Set<TaskStatus>([
  "draft",
  "queued",
  "preparing",
  "running",
  "needs_attention",
  "stopped",
  "awaiting_review",
  "interrupted",
]);

function directorySize(path: string): number {
  let stats: ReturnType<typeof lstatSync> | undefined;
  try {
    stats = lstatSync(path);
  } catch {
    return 0;
  }
  if (!stats.isDirectory()) return stats.size;
  let total = 0;
  let entries: string[] = [];
  try {
    entries = readdirSync(path);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    total += directorySize(join(path, entry));
  }
  return total;
}

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
}

export class WorktreeManager {
  additionalOwnedPath: (worktree: Worktree) => boolean = () => false;
  externalTaskActive: (taskId: string) => boolean = () => false;
  constructor(
    private readonly config: HarnessConfig,
    private readonly repos: Repositories,
    private readonly events: EventStore,
    private readonly git: GitService,
    private readonly logger: Logger,
  ) {}

  /** How many task folders a project keeps (its own number, else the Kith-wide one). */
  keepFor: (project: Project) => number = (project) => project.worktreeRetention ?? 10;
  /** Why a task's folder must stay because of its results, or null when nothing would be lost. */
  holdsResults?: (taskId: string, folder: string) => Promise<string | null>;
  /**
   * The produced files (not tool caches) in a task's own folder: how many, and how many (and how
   * large) never reached the project. `carry`: bring a worker's leftovers over first (only when
   * the user is asked). Throws when the folder can't be read.
   */
  producedIn?: (
    taskId: string,
    folder: string,
    carry: boolean,
  ) => Promise<{ outputs: number; unplaced: number; unplacedBytes: number }>;
  private readonly reclaiming = new Map<string, Promise<unknown>>();
  private readonly reclaimAgain = new Set<string>();

  /**
   * Removes a project's old task folders in the background, one run at a time per project. A run
   * already going may have listed the folders before this one arrived, so one more run follows it.
   */
  private reclaimSoon(projectId: string): void {
    const running = this.reclaiming.get(projectId);
    if (running) {
      this.reclaimAgain.add(projectId);
      return;
    }
    this.reclaiming.set(
      projectId,
      this.reclaim(projectId)
        .catch((error) =>
          this.logger.warn("Removing old task folders failed", { error: String(error) }),
        )
        .finally(() => {
          this.reclaiming.delete(projectId);
          if (this.reclaimAgain.delete(projectId)) this.reclaimSoon(projectId);
        }),
    );
  }

  /** Waits for the old-folder removals running in the background (Kith waits before it stops). */
  async settle(): Promise<void> {
    while (this.reclaiming.size > 0) await Promise.allSettled([...this.reclaiming.values()]);
  }

  branchName(task: Task): string {
    const shortId = task.id.replace(/^tsk_/, "").slice(0, 8);
    const slug = task.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    return `harness/task-${shortId}-${slug || "work"}`;
  }

  worktreePath(projectId: string, taskId: string): string {
    return join(this.config.worktreesDir, projectId, taskId);
  }

  async createForTask(project: Project, task: Task, pinned?: string): Promise<Worktree> {
    const existing = this.repos.getWorktreeByTask(task.id);
    if (existing) return this.reconcileOne(existing);
    const status = await this.git.inspect(project.canonicalPath);
    if (!status.isGitRepo) {
      throw new HarnessError("GIT_NOT_INITIALIZED", "Project is not a Git repository.");
    }
    const ref = pinned ?? task.baseRef ?? project.baseRef ?? status.branch ?? "HEAD";
    const baseSha = await this.git.resolveCommit(project.canonicalPath, ref);
    const branch = this.branchName(task);
    const path = this.worktreePath(project.id, task.id);
    const root = join(this.config.worktreesDir, project.id);
    mkdirSync(root, { recursive: true, mode: 0o700 });

    const worktree = this.repos.createWorktree({
      projectId: project.id,
      taskId: task.id,
      path,
      branch,
      baseSha,
      state: "creating",
    });
    this.events.append("worktree.create_requested", {
      taskId: task.id,
      projectId: project.id,
      payload: { path, branch, baseSha },
    });

    if (existsSync(path)) {
      const reconciled = await this.reconcileOne(worktree);
      if (reconciled.state === "ready") return reconciled;
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        `Worktree path already exists and could not be verified: ${path}`,
        false,
        { path },
      );
    }

    const add = await this.git.run(
      project.canonicalPath,
      kithGitWrite(this.repos.gitWriteLevel(task.id), [
        "worktree",
        "add",
        "-b",
        branch,
        path,
        baseSha,
      ]),
    );
    if (add.code !== 0) {
      this.repos.updateWorktreeState(worktree.id, "needs_reconciliation");
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        `git worktree add failed: ${add.stderr.trim()}`,
        false,
        {
          branch,
          path,
          baseSha,
        },
      );
    }
    const verified = await this.verify(project, worktree);
    if (!verified) {
      this.repos.updateWorktreeState(worktree.id, "needs_reconciliation");
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        "Worktree was created but its identity could not be verified.",
        false,
        { path, branch },
      );
    }
    this.repos.updateWorktreeState(worktree.id, "ready", true);
    this.events.append("worktree.created", {
      taskId: task.id,
      projectId: project.id,
      payload: { path, branch, baseSha },
    });
    const ready = this.repos.getWorktree(worktree.id)!;
    await this.runLifecycleScript(project, ready, task, "setup", project.worktreeSetupScript);
    // Older finished task folders beyond the project's number go now; never in the new task's way.
    this.reclaimSoon(project.id);
    return ready;
  }

  async verify(project: Project, worktree: Worktree): Promise<boolean> {
    if (!existsSync(worktree.path)) return false;
    const entries = await this.listGitWorktrees(project.canonicalPath);
    const entry = entries.find((candidate) => resolve(candidate.path) === resolve(worktree.path));
    if (!entry) return false;
    if (entry.branch !== worktree.branch) return false;
    const status = await this.git.inspect(worktree.path);
    return status.isGitRepo && status.repoRoot === resolve(worktree.path);
  }

  async reconcileOne(worktree: Worktree): Promise<Worktree> {
    const project = this.repos.getProject(worktree.projectId);
    if (!project) return this.repos.updateWorktreeState(worktree.id, "needs_reconciliation");
    const ok = await this.verify(project, worktree);
    if (ok) {
      const updated = this.repos.updateWorktreeState(worktree.id, "ready", true);
      this.events.append("worktree.reconciled", {
        taskId: worktree.taskId,
        projectId: project.id,
        payload: { path: worktree.path, state: "ready" },
      });
      return updated;
    }
    return this.repos.updateWorktreeState(worktree.id, "needs_reconciliation");
  }

  async listGitWorktrees(projectPath: string): Promise<GitWorktreeEntry[]> {
    const result = await this.git.run(projectPath, ["worktree", "list", "--porcelain"]);
    if (result.code !== 0) return [];
    const entries: GitWorktreeEntry[] = [];
    let current: GitWorktreeEntry | null = null;
    for (const line of result.stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (current) entries.push(current);
        current = {
          path: line.slice("worktree ".length),
          head: null,
          branch: null,
          bare: false,
          detached: false,
        };
      } else if (current && line.startsWith("HEAD ")) {
        current.head = line.slice(5).trim();
      } else if (current && line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
      } else if (current && line === "bare") {
        current.bare = true;
      } else if (current && line === "detached") {
        current.detached = true;
      }
    }
    if (current) entries.push(current);
    return entries;
  }

  isOwnedPath(worktree: Worktree): boolean {
    const root = resolve(this.config.worktreesDir);
    const target = resolve(worktree.path);
    return (
      target.startsWith(root + sep) &&
      (target === resolve(this.worktreePath(worktree.projectId, worktree.taskId)) ||
        this.additionalOwnedPath(worktree))
    );
  }

  availability(
    worktree: Pick<Worktree, "path" | "state"> | null,
  ): "exists" | "removed" | "missing" | "unknown" {
    if (!worktree) return "missing";
    try {
      return statSync(worktree.path).isDirectory() ? "exists" : "unknown";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return worktree.state === "removed" ? "removed" : "missing";
      return "unknown";
    }
  }

  captureHistory?: (taskId: string) => Promise<void>;
  cleanupChildren?: (taskId: string) => Promise<void>;

  async remove(
    project: Project,
    worktree: Worktree,
    deleteBranch: boolean,
    options: {
      force?: boolean;
      /** The user discards the task: its branch is deleted even though it is not merged. */
      discardBranch?: boolean;
      /** Remove the folder of an unmerged task; its branch is kept, so its commits stay. */
      allowUnmerged?: boolean;
      managed?: { capture(): Promise<void>; removed(): void };
      /**
       * The user removes it: refuse (400, to be asked) while produced files were never placed, or
       * when that can't be checked. Answered with `removeUnplaced` by leaving this off.
       */
      askUnplaced?: boolean;
    } = {},
  ): Promise<void> {
    if (options.discardBranch && !(options.force && deleteBranch))
      throw new HarnessError("INTERNAL_ERROR", "Discarding a branch requires a forced removal.");
    if (!this.isOwnedPath(worktree)) {
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        "Refusing to remove a worktree outside harness storage.",
        false,
        {
          path: worktree.path,
        },
      );
    }
    const task = this.repos.getTask(worktree.taskId);
    const users = this.repos
      .listTasks(project.id, true)
      .filter(
        (candidate) =>
          candidate.id === worktree.taskId ||
          candidate.worktreeId === worktree.id ||
          this.repos.getWorktreeByTask(candidate.id)?.path === worktree.path,
      );
    if (
      users.some(
        (candidate) =>
          this.externalTaskActive(candidate.id) ||
          ["queued", "preparing", "running", "needs_attention"].includes(candidate.status) ||
          this.repos
            .listAttempts(candidate.id)
            .some((attempt) => ["starting", "running"].includes(attempt.state)),
      )
    ) {
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Worktree is still used by an active task.",
      );
    }
    const availability = this.availability(worktree);
    if (availability === "unknown")
      throw new HarnessError("GIT_WORKTREE_CONFLICT", "Unable to inspect worktree availability.");
    if (availability !== "exists") {
      if (options.managed) options.managed.removed();
      else this.repos.updateWorktreeState(worktree.id, "removed");
      this.events.append("worktree.removed", {
        taskId: worktree.taskId,
        projectId: project.id,
        payload: { alreadyMissing: true },
      });
      return;
    }
    if (!(await this.verify(project, worktree)))
      throw new HarnessError(
        "GIT_WORKTREE_CONFLICT",
        "Worktree Git identity does not match its ownership record.",
      );
    const produced = await this.producedOnRemoval(worktree, options);
    const destination = project.baseRef ?? "HEAD";
    const mergedWork = await this.git.run(project.canonicalPath, [
      "merge-base",
      "--is-ancestor",
      worktree.branch,
      destination,
    ]);
    if (mergedWork.code !== 0 && !options.force && !options.allowUnmerged) {
      throw new HarnessError(
        "MERGE_CONFLICT",
        "Task branch is not merged. Explicit destructive confirmation is required.",
      );
    }
    // Changed tracked files refuse; new files nobody committed are asked about with the
    // produced files (`producedOnRemoval`), or keep the folder in automatic cleanup.
    const tracked = await this.git.run(worktree.path, [
      "status",
      "--porcelain=v1",
      "--untracked-files=no",
    ]);
    if (tracked.code !== 0)
      throw new HarnessError("GIT_WORKTREE_CONFLICT", "Unable to inspect worktree Git state.");
    if (!options.force && tracked.stdout.trim()) {
      throw new HarnessError(
        "MERGE_CONFLICT",
        "Worktree contains uncommitted changes; commit or discard them explicitly before cleanup.",
        false,
        { path: worktree.path },
      );
    }
    let base: string | null = null;
    if (deleteBranch && !options.discardBranch) {
      const status = await this.git.inspect(project.canonicalPath);
      base = project.baseRef ?? status.branch ?? "HEAD";
      const merged = await this.git.run(project.canonicalPath, [
        "merge-base",
        "--is-ancestor",
        worktree.branch,
        base,
      ]);
      if (merged.code !== 0) {
        throw new HarnessError(
          "MERGE_CONFLICT",
          `Branch ${worktree.branch} is not merged into ${base}; refusing to delete it.`,
          false,
          { branch: worktree.branch, base },
        );
      }
    }
    const capture =
      options.managed?.capture ??
      (this.captureHistory ? () => this.captureHistory!(worktree.taskId) : null);
    if (!capture)
      throw new HarnessError("INTERNAL_ERROR", "Historical snapshot capture is unavailable.");
    await capture();
    if (task)
      await this.runLifecycleScript(
        project,
        worktree,
        task,
        "cleanup",
        project.worktreeCleanupScript,
      );
    const finalStatus = await this.git.run(worktree.path, [
      "status",
      "--porcelain=v1",
      "--untracked-files=no",
    ]);
    if (finalStatus.code !== 0 || (!options.force && finalStatus.stdout.trim()))
      throw new HarnessError(
        "MERGE_CONFLICT",
        "The worktree has uncommitted changes (after the project's cleanup script, if any) or Git state could not be inspected.",
      );
    // Capture again after the project's cleanup script (when one is set), before Git removes anything.
    await capture();
    if (!options.managed) await this.cleanupChildren?.(worktree.taskId);
    const entries = await this.listGitWorktrees(project.canonicalPath);
    const entry = entries.find((candidate) => resolve(candidate.path) === resolve(worktree.path));
    if (entry) {
      // Tracked changes were refused above (unless forced); new files nobody committed were
      // asked about with the produced files, so Git's own refusal of them no longer applies.
      const remove = await this.git.run(project.canonicalPath, [
        "worktree",
        "remove",
        "--force",
        worktree.path,
      ]);
      if (remove.code !== 0) {
        throw new HarnessError(
          "GIT_WORKTREE_CONFLICT",
          `git worktree remove failed: ${remove.stderr.trim()}`,
        );
      }
    }
    if (existsSync(worktree.path))
      throw new HarnessError("GIT_WORKTREE_CONFLICT", "Worktree directory remains after cleanup.");
    if (deleteBranch && options.discardBranch) {
      const deleted = await this.git.run(project.canonicalPath, ["branch", "-D", worktree.branch]);
      if (deleted.code !== 0)
        throw new HarnessError(
          "GIT_WORKTREE_CONFLICT",
          `git branch -D ${worktree.branch} failed: ${deleted.stderr.trim()}`,
        );
    } else if (deleteBranch && base) {
      await this.git.run(project.canonicalPath, ["branch", "-d", worktree.branch]);
    }
    if (options.managed) options.managed.removed();
    else this.repos.updateWorktreeState(worktree.id, "removed", false, produced);
    this.events.append("worktree.removed", {
      taskId: worktree.taskId,
      projectId: project.id,
      payload: {
        path: worktree.path,
        branch: worktree.branch,
        branchKept: !deleteBranch,
        ...(produced ? { outputs: produced.outputs, unplaced: produced.unplaced } : {}),
      },
    });
  }

  /**
   * What a task's own folder holds before it is removed, recorded with the removal (null when
   * not known). With `askUnplaced`, outputs never placed, or a check that failed, refuse first.
   */
  private async producedOnRemoval(
    worktree: Worktree,
    options: { managed?: unknown; askUnplaced?: boolean },
  ): Promise<{ outputs: number; unplaced: number } | null> {
    if (options.managed || !this.producedIn) return null;
    if (this.repos.getWorktreeByTask(worktree.taskId)?.id !== worktree.id) return null;
    let produced: { outputs: number; unplaced: number; unplacedBytes: number };
    try {
      produced = await this.producedIn(worktree.taskId, worktree.path, !!options.askUnplaced);
    } catch (error) {
      if (options.askUnplaced)
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "Kith couldn't check for produced files never placed.",
          false,
          { unplacedUnknown: true },
        );
      this.logger.warn("Could not read a task folder's produced files before removing it", {
        taskId: worktree.taskId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    if (options.askUnplaced && produced.unplaced)
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        `${produced.unplaced} produced file(s) were never placed.`,
        false,
        { unplacedProduced: produced.unplaced, unplacedBytes: produced.unplacedBytes },
      );
    return { outputs: produced.outputs, unplaced: produced.unplaced };
  }

  async listDetails(projectId: string): Promise<ProjectWorktrees> {
    const project = this.repos.getProject(projectId);
    if (!project) throw new HarnessError("NOT_FOUND", "Project not found.");
    const worktrees = this.repos
      .listWorktrees(projectId)
      .filter((worktree) => worktree.state !== "removed" && existsSync(worktree.path));
    const details = await Promise.all(
      worktrees.map(async (worktree): Promise<WorktreeDetail | null> => {
        const task = this.repos.getTask(worktree.taskId);
        if (!task) return null;
        const [status, sizeBytes] = await Promise.all([
          existsSync(worktree.path)
            ? this.git.inspect(worktree.path).catch(() => null)
            : Promise.resolve(null),
          Promise.resolve(directorySize(worktree.path)),
        ]);
        const protectedTask = PROTECTED_STATUSES.has(task.status);
        return {
          id: worktree.id,
          taskId: task.id,
          taskTitle: task.title,
          taskStatus: task.status,
          taskAgentId: task.agentId,
          branch: worktree.branch,
          path: worktree.path,
          state: worktree.state,
          createdAt: worktree.createdAt,
          sizeBytes,
          dirty: status?.dirty ?? false,
          changedCount: status?.changedCount ?? 0,
          untrackedCount: status?.untrackedCount ?? 0,
          protected: protectedTask,
          reclaimable: !protectedTask && worktree.state === "ready",
        };
      }),
    );
    const list = details.filter((entry): entry is WorktreeDetail => entry !== null);
    return {
      worktrees: list,
      summary: {
        total: list.length,
        active: list.filter((entry) =>
          ["queued", "preparing", "running"].includes(entry.taskStatus),
        ).length,
        needsReview: list.filter((entry) =>
          ["needs_attention", "awaiting_review"].includes(entry.taskStatus),
        ).length,
        uncommitted: list.filter((entry) => entry.dirty).length,
        totalBytes: list.reduce((total, entry) => total + entry.sizeBytes, 0),
      },
    };
  }

  /**
   * Keeps the newest `keep` task folders of a project and removes older ones, with their agents'
   * folders. Never removed: protected tasks (running, stopped, needing the user, in review), a
   * folder with uncommitted changes, or one holding results that would be lost. An unmerged task's
   * branch is kept; a merged one's is deleted.
   */
  async reclaim(projectId: string, keep?: number): Promise<WorktreeReclaimResult> {
    const project = this.repos.getProject(projectId);
    if (!project) throw new HarnessError("NOT_FOUND", "Project not found.");
    const limit = keep ?? this.keepFor(project);
    const { worktrees } = await this.listDetails(projectId);
    const candidates = worktrees.sort(
      (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
    );
    const toRemove = candidates.slice(Math.max(0, limit));
    const removed: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    let reclaimedBytes = 0;
    for (const entry of toRemove) {
      if (!entry.reclaimable) {
        skipped.push({ id: entry.id, reason: "Task execution or review protects this workspace." });
        continue;
      }
      if (entry.dirty) {
        skipped.push({ id: entry.id, reason: "It has uncommitted changes." });
        continue;
      }
      const worktree = this.repos.getWorktree(entry.id);
      if (!worktree) continue;
      try {
        const held = await this.holdsResults?.(entry.taskId, worktree.path);
        if (held) {
          skipped.push({ id: entry.id, reason: held });
          // Kept on the task's record, so the task can say why its folder is still there: once,
          // and again only when the reason changes (not on every reclaim run).
          const last = this.events.latest("worktree.kept", entry.taskId)?.payload;
          if (last?.worktreeId !== entry.id || last?.reason !== held)
            this.events.append("worktree.kept", {
              taskId: entry.taskId,
              projectId,
              payload: { worktreeId: entry.id, reason: held },
            });
          continue;
        }
        const merged =
          (
            await this.git.run(project.canonicalPath, [
              "merge-base",
              "--is-ancestor",
              worktree.branch,
              project.baseRef ?? "HEAD",
            ])
          ).code === 0;
        await this.remove(project, worktree, merged, { allowUnmerged: true });
        removed.push(entry.id);
        reclaimedBytes += entry.sizeBytes;
      } catch (error) {
        skipped.push({
          id: entry.id,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (removed.length || skipped.length)
      this.events.append("worktree.reclaimed", {
        projectId,
        payload: { removed: removed.length, skipped: skipped.length, reclaimedBytes },
      });
    return { removed, skipped, reclaimedBytes };
  }

  private async runLifecycleScript(
    project: Project,
    worktree: Worktree,
    task: Task,
    phase: "setup" | "cleanup",
    script: string | null,
  ): Promise<void> {
    if (!script?.trim()) return;
    const result = await runCommand(process.env.SHELL || "/bin/bash", ["-lc", script], {
      cwd: worktree.path,
      timeoutMs: 10 * 60 * 1000,
      env: {
        ...process.env,
        KITH_PROJECT_PATH: project.canonicalPath,
        KITH_PROJECT_NAME: project.name,
        KITH_WORKTREE_PATH: worktree.path,
        KITH_TASK_ID: task.id,
        KITH_TASK_TITLE: task.title,
        KITH_TASK_STATUS: task.status,
        KITH_BRANCH: worktree.branch,
        KITH_LIFECYCLE_PHASE: phase,
      },
    });
    const output = `${result.stdout}\n${result.stderr}`.trim().slice(-4000);
    if (result.code !== 0 || result.timedOut) {
      this.events.append(phase === "setup" ? "worktree.setup_failed" : "worktree.cleanup_failed", {
        taskId: task.id,
        projectId: project.id,
        payload: {
          phase,
          code: result.code,
          timedOut: result.timedOut,
          output,
        },
      });
      throw new HarnessError(
        "SCRIPT_FAILED",
        `${phase === "setup" ? "Worktree setup" : "Worktree cleanup"} script failed.`,
        false,
        { phase, code: result.code, timedOut: result.timedOut, output },
      );
    }
    this.events.append(
      phase === "setup" ? "worktree.setup_completed" : "worktree.cleanup_completed",
      {
        taskId: task.id,
        projectId: project.id,
        payload: { phase, output },
      },
    );
  }
}
