import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeConflict } from "@kith/contracts";

interface GitRunner {
  run(
    cwd: string,
    args: string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

const MAX_FILES = 20;
const MAX_REGION = 4000;

/**
 * The conflicts merging `incoming` (e.g. master) into `task` would cause, worked out without
 * touching any checkout: Git's merge-tree names the conflicting files and their three versions,
 * and merge-file shows exactly which lines clash. Each region holds the incoming side and the
 * task side as plain text.
 */
export async function predictConflicts(
  git: GitRunner,
  repo: string,
  incoming: string,
  task: string,
): Promise<MergeConflict[]> {
  const tree = await git.run(repo, ["merge-tree", "--write-tree", "-z", incoming, task]);
  if (tree.code === 0) return [];
  // Output: tree id, then "mode sha stage\tpath" entries, NUL-separated, then an empty field.
  const stages = new Map<string, Record<string, string>>();
  for (const entry of tree.stdout.split("\0").slice(1)) {
    const match = /^\d+ ([0-9a-f]+) ([123])\t(.+)$/.exec(entry);
    if (!match) continue;
    const [, sha, stage, path] = match;
    stages.set(path!, { ...(stages.get(path!) ?? {}), [stage!]: sha! });
  }
  const conflicts: MergeConflict[] = [];
  for (const [path, blobs] of [...stages].slice(0, MAX_FILES)) {
    const read = async (sha?: string) =>
      sha ? (await git.run(repo, ["cat-file", "-p", sha])).stdout : "";
    const [base, ours, theirs] = await Promise.all([
      read(blobs["1"]),
      read(blobs["2"]),
      read(blobs["3"]),
    ]);
    conflicts.push({ path, regions: await clashingRegions(git, repo, ours, base, theirs) });
  }
  return conflicts;
}

/** The clashing parts of one file: incoming (ours) vs task (theirs). */
async function clashingRegions(
  git: GitRunner,
  repo: string,
  incoming: string,
  base: string,
  task: string,
): Promise<MergeConflict["regions"]> {
  const dir = mkdtempSync(join(tmpdir(), "kith-conflict-"));
  try {
    const files = {
      incoming: join(dir, "incoming"),
      base: join(dir, "base"),
      task: join(dir, "task"),
    };
    writeFileSync(files.incoming, incoming);
    writeFileSync(files.base, base);
    writeFileSync(files.task, task);
    const merged = await git.run(repo, [
      "merge-file",
      "-p",
      "-L",
      "incoming",
      "-L",
      "base",
      "-L",
      "task",
      files.incoming,
      files.base,
      files.task,
    ]);
    const regions: MergeConflict["regions"] = [];
    let side: "incoming" | "task" | null = null;
    let line = 0;
    let current = { line: 0, incoming: [] as string[], task: [] as string[] };
    for (const text of merged.stdout.split("\n")) {
      line++;
      if (text.startsWith("<<<<<<< ")) {
        side = "incoming";
        current = { line, incoming: [], task: [] };
      } else if (text === "=======" && side === "incoming") side = "task";
      else if (text.startsWith(">>>>>>> ") && side === "task") {
        regions.push({
          line: current.line,
          incoming: current.incoming.join("\n").slice(0, MAX_REGION),
          task: current.task.join("\n").slice(0, MAX_REGION),
        });
        side = null;
      } else if (side) current[side].push(text);
    }
    // A conflict Git cannot show as lines (e.g. one side deleted the file) still gets a region.
    if (!regions.length)
      regions.push({
        line: 1,
        incoming: incoming.slice(0, MAX_REGION) || "(file deleted)",
        task: task.slice(0, MAX_REGION) || "(file deleted)",
      });
    return regions;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
