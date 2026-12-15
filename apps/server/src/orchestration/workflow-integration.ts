import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VerificationRun } from "@kith/contracts";
import { kithGitWrite } from "../util/git-hooks.js";
import { removeFile } from "../util/remove-file.js";
import type { Execution, TaskCoordinator } from "./coordinator.js";
import { resolveConflictAutomatically } from "./merge-conflicts.js";
import { carryFromWorker } from "./produced-files.js";
import { taskChecks } from "./project-checks.js";
import {
  joinProtected,
  NO_CHANGES,
  needsProtectedDecision,
  type ProtectedChanges,
  protectedFilesMessage,
} from "./protected-files.js";
import { isPlain, type WorkerRecord, type WorkflowState } from "./workflow-store.js";
import { trackedChanges, workspaceChangedAction } from "./workspace-changes.js";

/** The stops' reasons when their panel lists the files (no need to name them twice). */
export const DIRTY_WORKSPACE_SHORT =
  "Kith can't merge the next worker's result: files in the task's workspace changed outside any step. Choose what to do with them:";
export const CHECKS_CHANGED_SHORT =
  "Your checks changed committed files in the task's workspace (often caches or build output). Choose what to do with them:";

/** The project's checks, run after merging a worker, left these files changed. */
export function checksChangedMessage(porcelain: string): string {
  return `Your checks changed files in the task's workspace: ${changedList(porcelain)}. Changes were preserved. If they rewrite committed files (build output, caches), stop tracking them or undo their changes.`;
}

/** Why integration stopped on a dirty task workspace, naming the files so the user can act. */
export function dirtyWorkspaceMessage(porcelain: string): string {
  return `Can't merge workers' results: these files in the task's workspace changed outside any step: ${changedList(porcelain)}. Changes were preserved. If your checks rewrite committed files (build output, caches), stop tracking them or undo their changes.`;
}

/** The first five changed paths from `git status --porcelain`, then how many more. */
function changedList(porcelain: string): string {
  const files = porcelain
    .split("\n")
    .filter((line) => line.trim())
    // The status code (" M", "??"); output may arrive trimmed, so the first line can lose its space.
    .map((line) => line.trimStart().replace(/^\S+\s+/, ""));
  const more = files.length > 5 ? ` (+${files.length - 5} more)` : "";
  return `${files.slice(0, 5).join(", ")}${more}`;
}

export function coversPriorChecks(
  ids: string[],
  history: VerificationRun[],
  current: VerificationRun[],
): boolean {
  if (!ids.length) return false;
  const prior = ids.map((id) => history.find((run) => run.id === id));
  return prior.every(
    (run) =>
      run &&
      current.some(
        (candidate) =>
          candidate.commandRef === run.commandRef &&
          candidate.commandDisplay === run.commandDisplay &&
          candidate.result === "passed" &&
          candidate.exitCode === 0,
      ),
  );
}

/** Protected files an accepted worker's work holds that the user has not approved: those its
 * commits changed, and ignored ones it left in its own worktree (which started with none). */
async function workerProtectedFiles(
  host: TaskCoordinator,
  state: WorkflowState,
  inputSha: string,
  sourceSha: string,
  worktreePath: string,
): Promise<ProtectedChanges> {
  const approved = state.protectedApproved ?? {};
  const committed = await host.workspace.protectedChanges(
    state.workspace!.path,
    inputSha,
    sourceSha,
    approved,
  );
  const ignored = await host.workspace.ignoredProtectedChanges(
    worktreePath,
    {},
    approved,
    state.protectedScanAccepted,
  );
  return joinProtected(committed, ignored);
}

/**
 * In a conflicted merge whose every conflicting file is one you stopped tracking, keep those files
 * untracked (on disk, ignored) and commit the merge. False, touching nothing, for any other conflict.
 */
async function keepUntracked(
  host: TaskCoordinator,
  taskId: string,
  path: string,
  untracked: string[],
  workerId: string,
): Promise<boolean> {
  if (!untracked.length) return false;
  const git = host.workspace.git;
  const conflicts = (await git.run(path, ["diff", "--name-only", "--diff-filter=U"])).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!conflicts.length || conflicts.some((file) => !untracked.includes(file))) return false;
  await git.runOrThrow(path, ["rm", "-q", "--cached", "--ignore-unmatch", "--", ...conflicts]);
  if ((await git.run(path, ["diff", "--name-only", "--diff-filter=U"])).stdout.trim()) return false;
  await git.runOrThrow(
    path,
    kithGitWrite(host.repos.gitWriteLevel(taskId), [
      "commit",
      "--no-edit",
      "-m",
      `Integrate worker ${workerId}`,
    ]),
  );
  host.event(taskId, "untracked_files_kept", { workerId, files: conflicts });
  return true;
}

export async function integrateWorker(host: TaskCoordinator, execution: Execution): Promise<void> {
  const { taskId, generation, workerId } = execution;
  const state = host.workflows.get(taskId)!;
  const workspace = state.workspace!;
  const worker = state.workers.find((entry) => entry.input.id === workerId)!;
  if (isPlain(workspace)) {
    // The worker's work is in the project folder already: nothing to merge, apply or carry.
    if (!worker.reviewed || worker.reviewState !== "accepted")
      throw new Error("Supervisor acceptance is required for integration.");
    await host.workspace.verify(state);
    if (!host.current(execution)) return;
    // Protected files changed since the task started: stop for the user's decision, as in a
    // Git task (the recorded copies back their Discard).
    if (host.workspace.checksProtectedFiles(taskId)) {
      const never = await host.workspace.ignoredProtectedChanges(
        workspace.path,
        workspace.ignoredProtected,
        state.protectedApproved ?? {},
        state.protectedScanAccepted,
        true,
      );
      if (!host.current(execution)) return;
      if (needsProtectedDecision(never)) {
        host.block(taskId, protectedFilesMessage(never), {
          kind: "protected_files_changed",
          stepId: worker.input.stepIds?.[0] ?? null,
          workerId,
          ...never,
        });
        return;
      }
    }
    host.workflows.mutate(taskId, generation, (value) => {
      const entry = value.workers.find((item) => item.input.id === workerId)!;
      entry.integration = {
        beforeSha: "",
        sourceSha: "",
        afterSha: null,
        state: "merged",
        verificationIds: [],
      };
      entry.integrationState = "integrated";
    });
    await finishIntegration(host, execution, {
      taskId,
      generation,
      workerId,
      workspace,
      worker,
      head: "",
      afterSha: null,
      noVcs: true,
    });
    return;
  }
  if (
    !worker.reviewed ||
    worker.reviewState !== "accepted" ||
    !worker.sourceSha ||
    !worker.inputSha ||
    !worker.worktreePath
  )
    throw new Error("Worker evidence and supervisor acceptance are required for integration.");
  await host.workspace.verify(state);
  await host.workspace.worker(
    host.repos.getTask(taskId)!,
    host.repos.getProject(host.repos.getTask(taskId)!.projectId)!,
    state,
    worker,
  );
  await host.workspace.capture(worker);
  const git = host.workspace.git;
  const actual = (await git.runOrThrow(worker.worktreePath, ["rev-parse", "HEAD"])).trim();
  if (actual !== worker.sourceSha || (await trackedChanges(git, worker.worktreePath)))
    throw new Error("Worker source commit or files changed after its report; review is stale.");
  if (
    (
      await git.run(workspace.path, [
        "merge-base",
        "--is-ancestor",
        worker.inputSha,
        worker.sourceSha,
      ])
    ).code !== 0
  )
    throw new Error("Worker result is not descended from its recorded input commit.");
  if (!host.current(execution)) return;
  const head = (await git.runOrThrow(workspace.path, ["rev-parse", "HEAD"])).trim();
  // In the project folder a worker's changes are applied to the files, not committed (phase 3).
  const inPlace = workspace.kind === "project";
  const landed = inPlace
    ? worker.integration?.state === "merged"
    : worker.integration &&
      (
        await git.run(workspace.path, [
          "merge-base",
          "--is-ancestor",
          worker.integration.sourceSha,
          head,
        ])
      ).code === 0;
  if (
    existsSync(`${workspace.path}/.git/MERGE_HEAD`) ||
    (await git.run(workspace.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0
  )
    throw new Error("An unfinished Git merge is preserved. Resolve it explicitly before resuming.");
  /**
   * Whether the worker changed protected files and the task now stops for your decision, or the
   * run was replaced meanwhile: either way the caller returns.
   */
  const stopsForProtectedFiles = async (): Promise<boolean> => {
    const never = host.workspace.checksProtectedFiles(taskId)
      ? await workerProtectedFiles(
          host,
          state,
          worker.inputSha!,
          worker.sourceSha!,
          worker.worktreePath!,
        )
      : NO_CHANGES;
    if (!host.current(execution)) return true;
    if (!needsProtectedDecision(never)) return false;
    host.block(taskId, protectedFilesMessage(never), {
      kind: "protected_files_changed",
      stepId: worker.input.stepIds?.[0] ?? null,
      workerId,
      ...never,
    });
    return true;
  };
  /** Record that the worker's result is about to land on `head`, for recovery after a crash. */
  const recordIntent = () =>
    host.workflows.mutate(taskId, generation, (value) => {
      const entry = value.workers.find((item) => item.input.id === workerId)!;
      entry.integration = {
        beforeSha: head,
        sourceSha: worker.sourceSha!,
        afterSha: null,
        state: "intent",
        verificationIds: [],
      };
    });
  if (!landed && inPlace) {
    if (await stopsForProtectedFiles()) return;
    const applied = await applyToFolder(
      git,
      workspace.path,
      `refs/kith/folder-before/${taskId}/${workerId}`,
      worker,
    );
    if (!host.current(execution)) return;
    if (!applied.ok) {
      host.workflows.mutate(
        taskId,
        generation,
        (value) => {
          const entry = value.workers.find((item) => item.input.id === workerId)!;
          entry.integration = {
            beforeSha: head,
            sourceSha: worker.sourceSha!,
            afterSha: null,
            state: "conflicted",
            verificationIds: [],
            conflictFiles: applied.conflictFiles,
          };
          entry.integrationState = "conflicted";
          value.stepId = null;
        },
        "reviewing",
      );
      host.event(taskId, "integration_conflict", {
        workerId,
        conflictFiles: applied.conflictFiles,
      });
      return;
    }
    recordIntent();
  }
  if (!landed && !inPlace) {
    if (worker.integration && worker.integration.beforeSha !== head)
      throw new Error(
        "Integration recovery is ambiguous: destination HEAD differs from recorded intent.",
      );
    const dirty = await trackedChanges(git, workspace.path);
    if (dirty.trim()) {
      // Changes no step made (e.g. a check rewrote committed caches): the user picks a fix.
      const action =
        workspace.kind === "isolated"
          ? await workspaceChangedAction(
              git,
              workspace.path,
              worker.input.stepIds?.[0] ?? null,
              workerId,
            )
          : null;
      if (!action) throw new Error(dirtyWorkspaceMessage(dirty));
      if (!host.current(execution)) return;
      host.block(taskId, DIRTY_WORKSPACE_SHORT, action);
      return;
    }
    if (await stopsForProtectedFiles()) return;
    // A new file nobody committed in the task's folder, at a path the worker's result brings:
    // Git would refuse the merge. It is set aside (kept on a ref, never lost) and the merge goes on.
    const asideRef = `refs/kith/left/${taskId}/set-aside-${workerId!.replace(/[^A-Za-z0-9._-]/g, "-")}`;
    const inTheWay = await untrackedInTheWay(git, workspace.path, head, worker.sourceSha);
    if (inTheWay.length) {
      const sha = await git.snapshotCommit(workspace.path, asideRef);
      for (const path of inTheWay) removeFile(join(workspace.path, path));
      host.event(taskId, "left_set_aside", { workerId, paths: inTheWay.slice(0, 50), sha });
    }
    recordIntent();
    const merge = await git.run(
      workspace.path,
      kithGitWrite(host.repos.gitWriteLevel(taskId), [
        "merge",
        "--no-ff",
        worker.sourceSha,
        "-m",
        `Integrate worker ${workerId}`,
      ]),
    );
    // A worker started before you chose Stop tracking still changes those files: keep them
    // untracked and finish the merge, as long as they are the only conflict.
    const merged =
      merge.code === 0 ||
      (await keepUntracked(host, taskId, workspace.path, state.untrackedFiles ?? [], workerId!));
    if (!merged) {
      // Abort so the task branch stays exactly as it was; the worker branch is kept, and the
      // lead is asked how to repair. Only an abort that fails to restore stops the task.
      const conflictFiles = (
        await git.run(workspace.path, ["diff", "--name-only", "--diff-filter=U"])
      ).stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      await git.run(workspace.path, ["merge", "--abort"]);
      // Restored means: no merge in progress and a clean task workspace.
      const restored =
        (await git.run(workspace.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code !== 0 &&
        !(await trackedChanges(git, workspace.path));
      if (!restored)
        throw new Error(`Integration conflict preserved for inspection: ${merge.stderr.trim()}`);
      if (!host.current(execution)) return;
      let resolving = false;
      host.workflows.mutate(
        taskId,
        generation,
        (value) => {
          const entry = value.workers.find((item) => item.input.id === workerId)!;
          entry.integration = {
            ...entry.integration!,
            state: "conflicted",
            conflictFiles,
          };
          entry.integrationState = "conflicted";
          value.stepId = null;
          // Usually two steps touched the same spot: Kith has an agent resolve it (see
          // merge-conflicts.ts); the lead is asked only when that keeps failing.
          resolving = resolveConflictAutomatically(value, entry);
        },
        "reviewing",
      );
      host.event(taskId, "integration_conflict", { workerId, conflictFiles, resolving });
      return;
    }
  }
  if (!host.current(execution)) return;
  // In the project folder: a snapshot of the folder with the worker's changes (nothing is
  // committed on the user's branch).
  const afterSha = inPlace
    ? await git.snapshotCommit(workspace.path, `refs/kith/applied/${taskId}/${workerId}`)
    : (await git.runOrThrow(workspace.path, ["rev-parse", "HEAD"])).trim();
  // Files the step made outside Git's tracking (output/, a model) come along with its result,
  // before the checks run, so the checks and the review see them. What can't come stays in the
  // worker's copy, which is kept until it does (the task's review tries again).
  const carried = await carryFromWorker(git, worker.worktreePath, workspace.path);
  host.workflows.mutate(taskId, generation, (value) => {
    const entry = value.workers.find((item) => item.input.id === workerId)!;
    entry.integration!.afterSha = afterSha;
    entry.integration!.state = "merged";
    entry.integrationState = "integrated";
    if (carried.moved.length || carried.failed.length)
      entry.produced = {
        files: carried.moved.length,
        replaced: carried.replaced,
        ...(carried.failed.length ? { notCarried: carried.failed } : {}),
      };
  });
  if (carried.moved.length)
    host.event(taskId, "produced_files_carried", {
      workerId,
      files: carried.moved.length,
      replaced: carried.replaced,
    });
  if (carried.failed.length)
    host.event(taskId, "produced_files_not_carried", {
      workerId,
      folder: worker.worktreePath,
      files: carried.failed.slice(0, 20),
      count: carried.failed.length,
    });
  await finishIntegration(host, execution, {
    taskId,
    generation,
    workerId,
    workspace,
    worker,
    head,
    afterSha,
    noVcs: false,
  });
}

/** The shared tail of a worker's integration: the project's checks run on the task's folder,
 * their result is recorded, and (Git tasks only) files the checks rewrote are stopped on. */
async function finishIntegration(
  host: TaskCoordinator,
  execution: Execution,
  info: {
    taskId: string;
    generation: number;
    workerId: string | null;
    workspace: NonNullable<WorkflowState["workspace"]>;
    worker: WorkerRecord;
    head: string;
    afterSha: string | null;
    noVcs: boolean;
  },
): Promise<void> {
  const { taskId, generation, workerId, workspace, worker } = info;
  const git = host.workspace.git;
  const task = host.repos.getTask(taskId)!;
  const room = await host.checkSandbox(execution, workspace.path);
  const checks = await host.verification
    .runAssignment({
      taskId,
      assignmentId: worker.input.id,
      projectId: task.projectId,
      worktreePath: workspace.path,
      signal: execution.controller.signal,
      sandbox: room.sandbox,
    })
    .finally(room.finish);
  if (!host.current(execution)) return;
  const verificationHistory = host.verification.listRuns(taskId);
  host.workflows.mutate(
    taskId,
    generation,
    (value) => {
      const entry = value.workers.find((item) => item.input.id === workerId)!;
      entry.integration!.verificationIds = checks.runs.map((check) => check.id);
      if (checks.passed) {
        entry.integration!.state = "verified";
        entry.integrationState = "verified";
      }
      if (!checks.passed) {
        entry.integrationState = "checks_failed";
        value.stepId = null;
      } else {
        for (const previous of value.workers)
          if (
            previous.integrationState === "checks_failed" &&
            previous.reviewed &&
            previous.integration &&
            // A no-VCS worker's result is the folder itself: there is no after-commit to check.
            (info.noVcs || previous.integration.afterSha) &&
            coversPriorChecks(
              previous.integration.verificationIds,
              verificationHistory,
              checks.runs,
            )
          ) {
            previous.integrationState = "verified";
            previous.integration.state = "verified";
            previous.integration.verificationIds = checks.runs.map((check) => check.id);
          }
        value.stepId = null;
        for (const step of value.plan) {
          const assignments = value.workers.filter(
            (item) =>
              item.input.stepIds?.includes(step.id) &&
              item.reviewState !== "superseded" &&
              item.dispatchState !== "cancelled",
          );
          if (
            !["completed", "reported"].includes(step.status) &&
            assignments.length &&
            assignments.every((item) => item.integrationState === "verified")
          ) {
            step.status = "reported";
            step.outcome = assignments
              .map((item) => `${item.input.id}: ${item.report?.summary ?? "Integrated result"}`)
              .join("\n")
              .slice(-10000);
            value.stepId = null;
          }
        }
      }
    },
    checks.passed ? "waiting_workers" : "reviewing",
  );
  host.event(taskId, "worker_integrated", {
    workerId,
    beforeSha: worker.integration?.beforeSha ?? info.head,
    sourceSha: worker.sourceSha,
    afterSha: info.afterSha,
    verification: checks.skipped ? "skipped" : checks.passed ? "passed" : "failed",
    verificationIds: checks.runs.map((check) => check.id),
  });
  // The checks themselves may have rewritten committed files (e.g. Python's __pycache__): stop
  // here, naming them, before the next merge, dispatch or lead turn trips over them.
  if (!host.current(execution)) return;
  // No VCS: there is no Git snapshot to diff the checks' changes against.
  if (info.noVcs) return;
  const inPlace = workspace.kind === "project";
  if (inPlace) {
    // The project folder holds uncommitted work by design: what counts is what the checks changed
    // since the snapshot taken just before them.
    // Files the checks changed or deleted; a new file they left (a cache) is not a change.
    const changed = (
      await git.runOrThrow(workspace.path, [
        "diff",
        "--name-only",
        "--no-renames",
        "--diff-filter=MDT",
        "-z",
        info.afterSha!,
        await git.snapshotTree(workspace.path),
      ])
    )
      .split("\0")
      .filter(Boolean);
    // Kith's own change to the folder: the next turn's "changed outside this task" guard starts
    // from here.
    const fingerprint = await host.workspace.fingerprint(workspace.path, isPlain(workspace));
    host.workflows.mutate(taskId, generation, (value) => {
      value.workspace!.fingerprint = fingerprint;
    });
    if (changed.length)
      host.block(
        taskId,
        checksChangedMessage(changed.map((path) => ` M ${path}`).join("\n")),
        null,
      );
    return;
  }
  const dirty = await trackedChanges(git, workspace.path);
  if (!dirty.trim()) return;
  const action =
    workspace.kind === "isolated"
      ? await workspaceChangedAction(
          git,
          workspace.path,
          worker.input.stepIds?.[0] ?? null,
          workerId,
        )
      : null;
  host.block(taskId, action ? CHECKS_CHANGED_SHORT : checksChangedMessage(dirty), action);
}
export async function verifyCompletion(host: TaskCoordinator, execution: Execution): Promise<void> {
  const { taskId, generation } = execution;
  const task = host.repos.getTask(taskId)!;
  const state = host.workflows.get(taskId)!;
  await host.workspace.verify(state);
  const timeout = setTimeout(() => execution.controller.abort(), host.budget(taskId));
  try {
    const room = await host.checkSandbox(execution, state.workspace!.path);
    const candidate = state.completion?.kind === "already_satisfied" ? state.completion : null;
    const checks = taskChecks(host.repos.getProject(task.projectId)!.verificationCommands);
    if (
      candidate &&
      (candidate.checks !== JSON.stringify(checks) ||
        candidate.permissionLevel !== host.core.get(taskId)!.policy.permissionLevel)
    ) {
      room.finish();
      if (!host.current(execution)) return;
      host.workflows.mutate(
        taskId,
        generation,
        (value) => {
          value.completion = null;
          value.criteria = [];
          value.stepId = null;
        },
        "reviewing",
      );
      return;
    }
    const outcome = await host.verification
      .runParent({
        taskId,
        projectId: task.projectId,
        worktreePath: state.workspace!.path,
        signal: execution.controller.signal,
        sandbox: room.sandbox,
      })
      .finally(room.finish);
    if (!host.current(execution)) return;
    const fingerprint = await host.workspace.fingerprint(
      state.workspace!.path,
      isPlain(state.workspace!),
    );
    if (
      state.completion?.kind === "already_satisfied" &&
      fingerprint !== state.workspace!.fingerprint
    ) {
      host.workflows.mutate(taskId, generation, (value) => {
        value.completion = null;
        value.stepId = null;
      });
      host.block(
        taskId,
        "The workspace changed during verification. Review the changes before resuming.",
      );
      return;
    }
    const contentFingerprint = await host.workspace.contentFingerprint(
      state.workspace!.path,
      isPlain(state.workspace!),
    );
    host.workflows.mutate(
      taskId,
      generation,
      (value) => {
        value.verification = {
          status: outcome.skipped ? "skipped" : outcome.passed ? "passed" : "failed",
          runIds: outcome.runs.map((run) => run.id),
          fingerprint,
          contentFingerprint,
        };
        value.workspace!.fingerprint = fingerprint;
        value.stepId = null;
      },
      "reviewing",
    );
    host.event(taskId, "completion_checks", {
      status: outcome.skipped ? "skipped" : outcome.passed ? "passed" : "failed",
      runIds: outcome.runs.map((run) => run.id),
    });
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Bring a worker's change into the project folder (a direct-folder task) without committing on the
 * user's branch: a three-way merge of the worker's input (base), the folder as it is now and the
 * worker's result, done by Git in its object store; the difference it makes is then applied to the
 * folder. Changes both made the same way merge cleanly; a clash leaves the folder untouched and
 * names the files.
 */
async function applyToFolder(
  git: TaskCoordinator["workspace"]["git"],
  folder: string,
  ref: string,
  worker: { inputSha: string | null; sourceSha: string | null },
): Promise<{ ok: true } | { ok: false; conflictFiles: string[] }> {
  const now = await git.snapshotCommit(folder, ref);
  const merge = await git.run(folder, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    `--merge-base=${worker.inputSha!}`,
    now,
    worker.sourceSha!,
  ]);
  const [tree, ...conflicted] = merge.stdout.split("\n").filter(Boolean);
  if (merge.code !== 0 || !tree)
    return {
      ok: false,
      conflictFiles: conflicted.length ? [...new Set(conflicted)] : ["(see the worker's changes)"],
    };
  const patch = await git.runOrThrow(folder, ["diff", "--binary", now, tree], 120_000);
  if (!patch.trim()) return { ok: true };
  const dir = mkdtempSync(join(tmpdir(), "kith-apply-"));
  const file = join(dir, "worker.patch");
  try {
    writeFileSync(file, patch.endsWith("\n") ? patch : `${patch}\n`);
    // The folder may have changed since the snapshot a moment ago: checked first.
    const check = await git.run(folder, ["apply", "--check", "--whitespace=nowarn", file]);
    if (check.code !== 0)
      return {
        ok: false,
        conflictFiles: (await git.changedPaths(folder, now, tree)).slice(0, 50),
      };
    await git.runOrThrow(folder, ["apply", "--whitespace=nowarn", file]);
    return { ok: true };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * New files Git does not ignore and nobody committed in `cwd`, at paths `source` changes since
 * it parted from `head`: the files a merge of `source` would refuse to overwrite.
 */
async function untrackedInTheWay(
  git: TaskCoordinator["workspace"]["git"],
  cwd: string,
  head: string,
  source: string,
): Promise<string[]> {
  const untracked = (
    await git.runOrThrow(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])
  )
    .split("\0")
    .filter(Boolean);
  if (!untracked.length) return [];
  const base = (await git.runOrThrow(cwd, ["merge-base", head, source])).trim();
  const brought = new Set(await git.changedPaths(cwd, base, source));
  return untracked.filter((path) => brought.has(path));
}
