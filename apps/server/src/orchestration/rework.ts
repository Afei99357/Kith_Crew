import { existsSync } from "node:fs";
import type { WorkerRecord } from "./workflow-store.js";

/** Where a worker's next attempt at a step starts. */
export type ReworkKind =
  | "fresh"
  | "resolve_conflict"
  | "continue"
  | "on_kept_result"
  | "start_over";

type FolderExists = (path: string) => boolean;

/** The earlier attempt left work: a kept commit, or a folder that still exists. */
export function hasKeptWork(
  previous: WorkerRecord,
  folderExists: FolderExists = existsSync,
): boolean {
  return !!previous.sourceSha || (!!previous.worktreePath && folderExists(previous.worktreePath));
}

export function reworkKind(
  previous: WorkerRecord | undefined,
  agentId: string,
  folderExists: FolderExists = existsSync,
): ReworkKind {
  if (!previous) return "fresh";
  if (previous.integration?.state === "conflicted") return "resolve_conflict";
  if (previous.startOver) return "start_over";
  if (
    previous.input.agentId === agentId &&
    previous.worktreePath &&
    folderExists(previous.worktreePath)
  )
    return "continue";
  if (hasKeptWork(previous, folderExists)) return "on_kept_result";
  return "fresh";
}

/** The one sentence the lead's review and repair questions use about the next attempt. */
export function nextAttemptText(
  worker: WorkerRecord,
  folderExists: FolderExists = existsSync,
): string {
  if (!hasKeptWork(worker, folderExists))
    return "This attempt left no changes: the next attempt starts from the task's code.";
  const changed = worker.report?.changedFiles;
  const measure = typeof changed === "number" ? `${changed} changed files` : "changes not measured";
  if (worker.report && worker.report.headSha === null && !worker.sourceSha)
    // Kith could not commit this attempt's work: only its folder holds it.
    return `Kith could not keep this attempt's work on its branch (${measure}); it is only in the attempt's folder. The next attempt by the same agent continues in that folder and conversation; another agent would start from the task's code without it. Say what to change, not the whole step. Set startOver: true only if the work went the wrong way; the next attempt then starts from the task's code without it.`;
  return `The next attempt continues from this work (${measure}, kept on its branch): the same agent in its own folder and conversation, or, if another agent takes the step, a new folder that starts from this work. Say what to change, not the whole step. Set startOver: true only if the work went the wrong way; the next attempt then starts from the task's code without it.`;
}

/** The latest later attempt that adopted `worker`'s folder (it now owns that folder). */
export function folderContinuesIn(
  workers: WorkerRecord[],
  worker: WorkerRecord,
): WorkerRecord | undefined {
  const index = workers.indexOf(worker);
  if (!worker.worktreePath || index < 0) return undefined;
  return workers.slice(index + 1).findLast((entry) => entry.worktreePath === worker.worktreePath);
}
