import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BlockerAction } from "@kith/contracts";
import type { GitService } from "../services/git-service.js";

/**
 * Unexpected changes in a task's workspace (e.g. a check rewrote committed caches). `files` are
 * the ones Kith can fix from the stop: tracked and modified, nothing staged. The rest are `others`.
 */
export interface WorkspaceChanges {
  files: string[];
  others: string[];
}

/**
 * What makes a task's folder "changed": changes to files Git tracks, as `git status --porcelain`
 * lines. New files nobody committed are not changes: they are never part of a task's work
 * (agents commit theirs), whatever made them (a check, a cache, a log).
 */
export async function trackedChanges(
  git: Pick<GitService, "runOrThrow">,
  path: string,
): Promise<string> {
  return (await git.runOrThrow(path, ["status", "--porcelain=v1", "--untracked-files=no"])).trim();
}

export async function workspaceChanges(git: GitService, path: string): Promise<WorkspaceChanges> {
  const result = await git.run(path, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]);
  if (result.code !== 0) throw new Error(`git status failed: ${result.stderr.trim()}`);
  const entries = result.stdout.split("\0");
  const files: string[] = [];
  const others: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    // A rename or copy is followed by its original path.
    if (code[0] === "R" || code[0] === "C") index++;
    (code === " M" ? files : others).push(file);
  }
  return { files, others };
}

/** The git object id of each file's current content, and of .gitignore ("" when absent). */
export async function contentIds(
  git: GitService,
  path: string,
  files: string[],
): Promise<Record<string, string>> {
  const names = [...files, ...(existsSync(join(path, ".gitignore")) ? [".gitignore"] : [])];
  const ids = names.length
    ? (await git.runOrThrow(path, ["hash-object", "--", ...names])).trim().split("\n")
    : [];
  const contents: Record<string, string> = { ".gitignore": "" };
  names.forEach((name, index) => {
    contents[name] = ids[index]!;
  });
  return contents;
}

/**
 * The .gitignore line that stops tracking a file: a whole __pycache__ folder for Python bytecode,
 * otherwise exactly that file (anchored to the repository root).
 */
export function ignoreEntry(file: string): string {
  return /(^|\/)__pycache__\//.test(file) ? "__pycache__/" : `/${file}`;
}

/** The stop's action, or null when nothing in the workspace can be fixed from it. */
export async function workspaceChangedAction(
  git: GitService,
  path: string,
  stepId: string | null,
  workerId: string | null,
): Promise<BlockerAction | null> {
  const { files, others } = await workspaceChanges(git, path);
  if (!files.length) return null;
  return {
    kind: "workspace_changed",
    stepId,
    workerId,
    files,
    others,
    contents: await contentIds(git, path, files),
    preselected: files.filter((file) => ignoreEntry(file) === "__pycache__/"),
    ignoreLines: Object.fromEntries(files.map((file) => [file, ignoreEntry(file)])),
  };
}

/** True when the chosen files (and, for untracking, .gitignore) still hold what the user saw. */
export async function unchangedSincePreview(
  git: GitService,
  path: string,
  action: BlockerAction,
  chosen: string[],
  untrack: boolean,
): Promise<boolean> {
  const { files } = await workspaceChanges(git, path);
  if (chosen.some((file) => !files.includes(file))) return false;
  const now = await contentIds(git, path, chosen);
  const shown = action.contents ?? {};
  return (
    chosen.every((file) => now[file] === shown[file]) &&
    (!untrack || now[".gitignore"] === (shown[".gitignore"] ?? ""))
  );
}

/** Add the ignore lines the chosen files need (skipping ones already there); returns those added. */
export function addIgnoreLines(path: string, chosen: string[]): string[] {
  const file = join(path, ".gitignore");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const present = new Set(text.split("\n").map((line) => line.trim()));
  const added = [...new Set(chosen.map(ignoreEntry))].filter((line) => !present.has(line));
  if (added.length)
    writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${added.join("\n")}\n`);
  return added;
}
