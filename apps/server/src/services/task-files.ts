import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Kith's own files for a task's sessions. All of them are in Kith's data folder, one folder per
 * task under each root; none is ever written into the task's working folder (the user's project
 * or a worktree of it), so agents there see only the project.
 *
 * - `task-skills/<taskId>/`: copies of the task's skills, one read-only folder per role.
 * - `task-page-skills/<taskId>/`: copies of the project's page skills, read-only.
 * - `task-page-drafts/<taskId>/<agent>/`: the page files an agent writes before `submit_page`.
 *
 * They go when the task ends or is removed (`removeTaskFiles`) and are made again if an ended
 * task runs again.
 */
const TASK_FILE_ROOTS = ["task-skills", "task-page-skills", "task-page-drafts"] as const;

/** A task id or a drafts folder's agent key: one path segment, never `..`. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

function segment(value: string): string {
  if (!SEGMENT.test(value)) throw new Error(`Not a task folder name: ${JSON.stringify(value)}`);
  return value;
}

/** Kith's copies of the task's skills: one folder per role inside it. */
export function taskSkillsDir(dataDir: string, taskId: string): string {
  return join(dataDir, "task-skills", segment(taskId));
}

/** Kith's copies of the project's page skills for one task (each a folder with its references). */
export function taskPageSkillsDir(dataDir: string, taskId: string): string {
  return join(dataDir, "task-page-skills", segment(taskId));
}

/** Every agent's page drafts for one task. */
export function taskPageDraftsRoot(dataDir: string, taskId: string): string {
  return join(dataDir, "task-page-drafts", segment(taskId));
}

/**
 * Where one agent of a task writes its page drafts (`<name>.html`): `agent` is "lead" for the
 * lead and for a step done in the task's own folder, or a worker's assignment id.
 */
export function taskPageDraftsDir(dataDir: string, taskId: string, agent: string): string {
  return join(taskPageDraftsRoot(dataDir, taskId), segment(agent));
}

/** Removes every file Kith keeps for the task (it ended or was removed). */
export function removeTaskFiles(dataDir: string, taskId: string): void {
  if (!SEGMENT.test(taskId)) return;
  for (const root of TASK_FILE_ROOTS)
    rmSync(join(dataDir, root, taskId), { recursive: true, force: true });
}

/**
 * At start: removes the files of every task `keep` turns down (one that ended or no longer
 * exists), including files a session made again after its task ended.
 */
export function sweepTaskFiles(dataDir: string, keep: (taskId: string) => boolean): void {
  const tasks = new Set<string>();
  for (const root of TASK_FILE_ROOTS) {
    try {
      for (const name of readdirSync(join(dataDir, root))) tasks.add(name);
    } catch {
      // no such root yet
    }
  }
  for (const taskId of tasks) if (!keep(taskId)) removeTaskFiles(dataDir, taskId);
}
