/**
 * Results that conflict when Kith merges them into the task. Parallel steps often touch the same
 * spot (two tests added at the end of one file): Git cannot combine those by itself, but an agent
 * can in a moment. So instead of asking the lead for a repair, Kith starts a new attempt at the
 * step that begins with the conflicted result already merged into the current task code, conflict
 * marks and all, and asks only for the marks to be resolved. One such attempt runs at a time, so
 * two resolutions cannot conflict with each other. After a few tries the lead decides, as before.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PermissionLevel } from "@kith/contracts";
import { kithGitWrite } from "../util/git-hooks.js";
import type { WorkerRecord, WorkflowState } from "./workflow-store.js";

/** How many conflicts of one step Kith resolves itself before the lead is asked. */
export const AUTO_RESOLVE_LIMIT = 2;

const live = (worker: WorkerRecord) =>
  worker.dispatchState !== "cancelled" && worker.reviewState !== "superseded";

/** The assignment this one replaces, when that one's result conflicted at merge. */
export function conflictedPredecessor(
  state: WorkflowState,
  worker: WorkerRecord,
): WorkerRecord | undefined {
  const previousId = worker.input.supersedesAssignmentId;
  const previous = previousId
    ? state.workers.find((entry) => entry.input.id === previousId)
    : undefined;
  return previous?.integration?.state === "conflicted" && previous.sourceSha ? previous : undefined;
}

/** An attempt that resolves a conflict is under way and has not landed yet. */
export function resolvingConflict(state: WorkflowState): boolean {
  return state.workers.some(
    (worker) =>
      live(worker) &&
      worker.dispatchState !== "failed" &&
      worker.integrationState !== "verified" &&
      !!conflictedPredecessor(state, worker),
  );
}

/** The step's latest attempt conflicted at merge: its next attempt resolves that conflict. */
export function waitsToResolve(state: WorkflowState, stepId: string): boolean {
  const latest = state.workers.findLast((worker) => worker.input.stepIds?.includes(stepId));
  return latest?.integration?.state === "conflicted";
}

/**
 * Hand a conflicted result back to Kith's schedule as a resolution attempt, without a lead turn.
 * False when the step already conflicted too often: then the lead decides (repair_worker).
 */
export function resolveConflictAutomatically(state: WorkflowState, worker: WorkerRecord): boolean {
  const steps = worker.input.stepIds ?? [];
  if (!steps.length || !worker.sourceSha) return false;
  const conflicts = state.workers.filter(
    (entry) =>
      entry.integration?.state === "conflicted" &&
      entry.input.stepIds?.some((id) => steps.includes(id)),
  ).length;
  if (conflicts > AUTO_RESOLVE_LIMIT) return false;
  const files = worker.integration?.conflictFiles ?? [];
  worker.dispatchState = "cancelled";
  worker.repairRequested = true;
  for (const step of state.plan)
    if (steps.includes(step.id) && step.status !== "completed") {
      step.status = "failed";
      step.outcome =
        `${step.outcome ?? ""}\nIts accepted result conflicted with other work merged into the task${files.length ? ` (${files.join(", ")})` : ""}; Kith merges it again for the conflict to be resolved.`.slice(
          -10000,
        );
    }
  return true;
}

export interface GitRunner {
  run(
    cwd: string,
    args: string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
  runOrThrow(cwd: string, args: string[]): Promise<string>;
}

export async function inMerge(git: GitRunner, cwd: string): Promise<boolean> {
  return (await git.run(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
}

/**
 * Start merging `sha` into the working copy, leaving conflict marks for the agent to resolve.
 * Idempotent: a merge already in progress, or already done, is left as it is.
 */
export async function startKithMerge(
  git: GitRunner,
  cwd: string,
  sha: string,
  level: PermissionLevel,
): Promise<string> {
  if ((await git.run(cwd, ["merge-base", "--is-ancestor", sha, "HEAD"])).code === 0) return "";
  if (!(await inMerge(git, cwd)))
    await git.run(cwd, kithGitWrite(level, ["merge", "--no-ff", "--no-commit", sha]));
  const conflicted = (await git.run(cwd, ["diff", "--name-only", "--diff-filter=U"])).stdout
    .split("\n")
    .filter(Boolean);
  return conflicted.length
    ? `\nKith has started the merge in your working copy. Files with conflict marks to resolve: ${conflicted.join(", ")}. Do not run Git commands; Kith finishes the merge.\n`
    : "\nKith has merged the incoming changes into your working copy without conflicts. Do not run Git commands; Kith finishes the merge.\n";
}

/** The files of a merge in progress that still hold conflict marks (none outside a merge). */
export async function unresolvedMarks(git: GitRunner, cwd: string): Promise<string[]> {
  if (!(await inMerge(git, cwd))) return [];
  const files = (await git.run(cwd, ["diff", "--name-only", "--diff-filter=U"])).stdout
    .split("\n")
    .filter(Boolean);
  const marked: string[] = [];
  for (const file of files) {
    const text = (await git.run(cwd, ["show", `:${file}`])).stdout;
    const working = await readFile(join(cwd, file), "utf8").catch(() => "");
    if (/^(<<<<<<<|>>>>>>>)( |$)/m.test(working || text)) marked.push(file);
  }
  return marked;
}

/** Before Kith commits a merge: refuse if the agent left conflict marks in any file. */
export async function finishKithMerge(git: GitRunner, cwd: string): Promise<void> {
  const marked = await unresolvedMarks(git, cwd);
  if (marked.length)
    throw new Error(
      `Conflict marks are still in ${marked.join(", ")}; the conflict is not resolved.`,
    );
}

/**
 * Commits what a step left uncommitted in files Git already tracks (changed or deleted), and
 * finishes a merge Kith started. New files are never added here: a new file is part of the work
 * only when the agent committed it (`session-git.ts`). Returns whether a commit was made.
 */
export async function commitTracked(
  git: GitRunner,
  cwd: string,
  level: PermissionLevel,
  message: string,
): Promise<boolean> {
  const merging = await inMerge(git, cwd);
  const tracked = !!(
    await git.runOrThrow(cwd, ["status", "--porcelain=v1", "--untracked-files=no"])
  ).trim();
  if (!tracked && !merging) return false;
  if ((await unresolvedMarks(git, cwd)).length) return false;
  const before = (await git.runOrThrow(cwd, ["rev-parse", "HEAD"])).trim();
  await git.runOrThrow(cwd, ["add", "-u"]);
  await git.runOrThrow(cwd, kithGitWrite(level, ["commit", "-m", message]));
  return (await git.runOrThrow(cwd, ["rev-parse", "HEAD"])).trim() !== before;
}
