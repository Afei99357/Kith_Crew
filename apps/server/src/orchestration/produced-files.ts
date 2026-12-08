/**
 * Produced files (foundations phase 3): what a task makes outside Git's tracking (reports,
 * models, generated data in ignored folders such as output/) is part of its result. Kith finds
 * these files itself (nothing is declared), carries them from a worker's copy into the task's
 * copy, lists them in the review, and places the ones the user keeps into the project.
 */

import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { livePlaceholders } from "../sandbox/placeholders.js";
import { inKithSkillCopy } from "../services/skills-service.js";
import { removeFile } from "../util/remove-file.js";
import { inProtectedFolder } from "./protected-files.js";
import { isToolCache } from "./tool-caches.js";

export interface ProducedFile {
  /** Path from the folder's root. */
  path: string;
  size: number;
  mtimeMs: number;
}

/** A folder left where it is: the tools a step worked with, not its result. */
export interface LeftFolder {
  path: string;
  kind: "environment" | "cache";
}

type Git = {
  runOrThrow(
    cwd: string,
    args: string[],
    timeoutMs?: number,
    env?: NodeJS.ProcessEnv,
    maxBuffer?: number,
  ): Promise<string>;
};

/** Kith's folder in an agent's copy: the pages it writes (`.kith/pages/`), kept out of Git. */
const KITH_FOLDER = ".kith";

/** The first line of a CACHEDIR.TAG (bford.info/cachedir): "everything here is a cache". */
const CACHEDIR_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

/**
 * A folder that says what it is: a Python environment (`pyvenv.cfg`, written by venv, virtualenv
 * and uv) or a cache (`CACHEDIR.TAG`, written by uv, pip, cargo and others). Both are rebuilt by
 * their tools and are never a step's result.
 */
export function environmentOrCache(dir: string): LeftFolder["kind"] | null {
  if (existsSync(join(dir, "pyvenv.cfg"))) return "environment";
  try {
    if (readFileSync(join(dir, "CACHEDIR.TAG"), "utf8").startsWith(CACHEDIR_SIGNATURE))
      return "cache";
  } catch {
    // no tag
  }
  return null;
}

/**
 * The files Git ignores under `folder` (its repository root): the candidates for produced files.
 * Git names whole ignored folders once; Kith looks inside each, leaving out environments and
 * caches that mark themselves, tool caches, Git's own folders, Kith's `.kith/`, the skill copies
 * Kith put in `.agents/skills/`, protected files and live sandbox placeholders. Each file is
 * listed once, also when Git names a folder and folders inside it. There is no limit on how many
 * files: a listing that fails throws. With `notIgnored`, the same for the new files Git does
 * not ignore that nobody committed (left in the folder, never merged).
 */
export async function ignoredFiles(
  git: Git,
  folder: string,
  notIgnored = false,
): Promise<{ files: ProducedFile[]; left: LeftFolder[] }> {
  const listed = await git.runOrThrow(
    folder,
    [
      "ls-files",
      "-z",
      "--others",
      ...(notIgnored ? [] : ["--ignored"]),
      "--exclude-standard",
      "--directory",
    ],
    120_000,
    undefined,
    Number.POSITIVE_INFINITY,
  );
  const placeholders = new Set(livePlaceholders(folder).map((path) => relative(folder, path)));
  const files: ProducedFile[] = [];
  const left: LeftFolder[] = [];
  const seen = new Set<string>();
  const visit = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    if (placeholders.has(path) || path.split("/").includes(".git")) return;
    // Kith's own folder in the agent's copy (task pages): saved by Kith, never a result file.
    if (path === KITH_FOLDER || path.startsWith(`${KITH_FOLDER}/`)) return;
    // A skill Kith copied in for the session: Kith's, never a result file.
    if (inKithSkillCopy(folder, path)) return;
    const full = join(folder, path);
    if (inProtectedFolder(full)) return;
    let stat: Stats;
    try {
      stat = lstatSync(full);
    } catch {
      return; // gone meanwhile
    }
    if (stat.isDirectory()) {
      if (isToolCache(`${path}/`)) return;
      const kind = environmentOrCache(full);
      if (kind) {
        left.push({ path, kind });
        return;
      }
      for (const name of readdirSync(full).sort()) visit(`${path}/${name}`);
      return;
    }
    if (stat.isFile() && !isToolCache(path))
      files.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
  };
  for (const entry of listed.split("\0")) if (entry) visit(entry.replace(/\/$/, ""));
  return { files, left };
}

/** A record of the ignored files at a moment (path → size and time), to compare later. */
export function saveBaseline(file: string, files: ProducedFile[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(
      Object.fromEntries(files.map((entry) => [entry.path, [entry.size, entry.mtimeMs]])),
    ),
  );
}

/** The files new or changed since a baseline (all of them when there is none). */
export function sinceBaseline(file: string | null, files: ProducedFile[]): ProducedFile[] {
  if (!file || !existsSync(file)) return files;
  let before: Record<string, [number, number]> = {};
  try {
    before = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return files;
  }
  return files.filter((entry) => {
    const old = before[entry.path];
    return !old || old[0] !== entry.size || old[1] !== entry.mtimeMs;
  });
}

/** Bytes read from a file at an offset. */
function sample(file: string, at: number, length: number): Buffer {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, at);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether two files hold the same content: compared in full up to 64 MB; above that, the size
 * and 1 MB at the start, middle and end (reading GBs of a model to compare is not worth it).
 */
export const sameContent = (left: string, right: string): boolean => {
  const a = statSync(left);
  const b = statSync(right);
  if (a.size !== b.size) return false;
  if (a.size <= 64 * 1024 * 1024) return readFileSync(left).equals(readFileSync(right));
  const chunk = 1024 * 1024;
  return [0, Math.floor(a.size / 2), a.size - chunk].every((at) =>
    sample(left, at, chunk).equals(sample(right, at, chunk)),
  );
};

/** A file that did not arrive, and why. */
export interface NotDelivered {
  path: string;
  reason: string;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether the file at `target` arrived whole: the size it had at the source. */
function arrived(target: string, size: number): boolean {
  try {
    return statSync(target).size === size;
  } catch {
    return false;
  }
}

/** Move a file (cheap on one disk), copying when the move crosses disks. The source is removed
 * only once the copy arrived whole. */
function move(from: string, to: string, size: number) {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  copyFileSync(from, to, constants.COPYFILE_FICLONE);
  if (!arrived(to, size)) throw new Error("the copy is incomplete");
  unlinkSync(from);
}

/**
 * Move produced files from a worker's copy into the task's copy at the same paths. A different
 * file already there is replaced (the newer step's), and reported. A file that can't be moved
 * stays in the worker's copy and is returned in `failed`; the rest still move.
 */
export function carryProduced(
  from: string,
  to: string,
  files: ProducedFile[],
): { moved: string[]; replaced: string[]; failed: NotDelivered[] } {
  const moved: string[] = [];
  const replaced: string[] = [];
  const failed: NotDelivered[] = [];
  for (const entry of files) {
    const source = join(from, entry.path);
    const target = join(to, entry.path);
    if (!existsSync(source)) continue;
    try {
      if (existsSync(target)) {
        if (sameContent(source, target)) continue;
        replaced.push(entry.path);
        removeFile(target);
      }
      move(source, target, entry.size);
      if (!arrived(target, entry.size)) throw new Error("it arrived incomplete");
      moved.push(entry.path);
    } catch (error) {
      failed.push({ path: entry.path, reason: reasonOf(error) });
    }
  }
  return { moved, replaced, failed };
}

/** Whether `path` is `chosen` or inside it (a chosen folder is given as its path). */
const within = (path: string, chosen: string) =>
  path === chosen || path.startsWith(chosen.endsWith("/") ? chosen : `${chosen}/`);

/**
 * The files a choice names: each chosen path is a file or a whole folder, less the paths in
 * `skip` (files or folders left out of a chosen folder).
 */
export function chosenFiles(
  files: ProducedFile[],
  paths: string[],
  skip: string[] = [],
): ProducedFile[] {
  return files.filter(
    (file) =>
      paths.some((path) => within(file.path, path)) &&
      !skip.some((path) => within(file.path, path)),
  );
}

/**
 * The task's outputs that never reached the project: files not in a tool cache whose project
 * copy is missing (`new`) or differs (`different`). Removing the task's folder loses them.
 */
export function unplacedOutputs(
  files: Array<{
    size: number;
    destination: "new" | "same" | "different" | "here";
    cache: string | null;
  }>,
): { count: number; bytes: number } {
  const unplaced = files.filter(
    (file) =>
      file.cache === null && (file.destination === "new" || file.destination === "different"),
  );
  return { count: unplaced.length, bytes: unplaced.reduce((sum, file) => sum + file.size, 0) };
}

/**
 * Place the files the user kept into the project at the same paths (copied, so the task keeps
 * its own: instant on disks that share file blocks). A file the project already has with
 * different content is placed only when the user chose to replace it (that file, or a folder
 * holding it). A file that can't be placed is returned in `failed`, to try again.
 */
export function placeProduced(
  from: string,
  project: string,
  files: ProducedFile[],
  replace: string[],
): { placed: string[]; skipped: string[]; failed: NotDelivered[] } {
  const placed: string[] = [];
  const skipped: string[] = [];
  const failed: NotDelivered[] = [];
  for (const { path } of files) {
    const source = join(from, path);
    const target = join(project, path);
    if (relative(project, target).startsWith("..") || !existsSync(source)) {
      skipped.push(path);
      continue;
    }
    try {
      if (existsSync(target)) {
        if (sameContent(source, target)) {
          placed.push(path);
          continue;
        }
        if (!replace.some((chosen) => within(path, chosen))) {
          skipped.push(path);
          continue;
        }
      }
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target, constants.COPYFILE_FICLONE);
      if (!arrived(target, statSync(source).size)) throw new Error("the copy is incomplete");
      placed.push(path);
    } catch (error) {
      failed.push({ path, reason: reasonOf(error) });
    }
  }
  return { placed, skipped, failed };
}

/**
 * Everything a worker's copy produced, moved into the task's copy. Never throws: what can't be
 * listed or moved is returned in `failed` (a listing that failed is the path "."), and stays in
 * the worker's copy to try again.
 */
export async function carryFromWorker(
  git: Git,
  from: string,
  to: string,
): Promise<{ moved: string[]; replaced: string[]; failed: NotDelivered[] }> {
  try {
    return carryProduced(from, to, (await ignoredFiles(git, from)).files);
  } catch (error) {
    return {
      moved: [],
      replaced: [],
      failed: [{ path: ".", reason: `Kith couldn't list them: ${reasonOf(error)}` }],
    };
  }
}
