/**
 * A writing session's own Git folder (design: 2026-12-06-what-a-task-delivers-design.md).
 *
 * A task's folder is a linked worktree: its Git data is inside the user's repository's `.git`,
 * which a sandboxed agent may not write (hooks and config there run code outside the sandbox).
 * So each writing session gets a Git folder of its own, outside the task's folder: its own HEAD,
 * index, refs and new objects, reading the repository's existing objects through
 * `objects/info/alternates` (nothing is copied). The sandbox's `git` uses it for the task's folder
 * (see `sandbox-git.ts`), so the agent commits its work as a developer does.
 *
 * Kith never runs Git with this folder's config or hooks: it reads its HEAD as a file, and takes
 * the commits in with `git fetch` run in the task's folder (fetching is what Git documents as safe
 * from a repository you do not trust), with every object checked.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PermissionLevel } from "@kith/contracts";
import { kithGitWrite } from "../util/git-hooks.js";
import type { GitRunner } from "./merge-conflicts.js";

export interface SessionGit {
  /** The session's Git folder. */
  dir: string;
  /** The task's folder it stands in for. */
  worktree: string;
  /** The commit the session started from: what it commits must descend from it. */
  start: string;
}

/** What `takeIn` found: the session's new commits, or why they cannot be taken in. */
export type TakenIn =
  | { kind: "none" }
  | { kind: "commits"; head: string; commits: Array<{ sha: string; subject: string }> }
  | { kind: "refused"; reason: string };

const git = (dir: string, worktree: string, args: string[]) => [
  `--git-dir=${dir}`,
  `--work-tree=${worktree}`,
  ...args,
];

/**
 * Makes `dir` the session's Git folder for `worktree`, on the worktree's branch at its current
 * commit. The index is read from that commit, so the folder's uncommitted files (a continued
 * attempt's) show as uncommitted, as they are.
 */
export async function createSessionGit(
  runner: GitRunner,
  options: { dir: string; worktree: string },
): Promise<SessionGit> {
  const { dir, worktree } = options;
  const common = path.resolve(
    worktree,
    (await runner.runOrThrow(worktree, ["rev-parse", "--git-common-dir"])).trim(),
  );
  const start = (await runner.runOrThrow(worktree, ["rev-parse", "HEAD"])).trim();
  const symbolic = await runner.run(worktree, ["symbolic-ref", "-q", "HEAD"]);
  const branch = symbolic.code === 0 ? symbolic.stdout.trim() : "refs/heads/kith-session";
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  await runner.runOrThrow(path.dirname(dir), ["init", "-q", "--bare", dir]);
  await runner.runOrThrow(path.dirname(dir), [`--git-dir=${dir}`, "config", "core.bare", "false"]);
  writeFileSync(
    path.join(dir, "objects", "info", "alternates"),
    `${path.join(common, "objects")}\n`,
  );
  // The repository's own ignore rules for this checkout (Kith's `.kith/`, the skill copies).
  let excludes = "";
  try {
    excludes = readFileSync(path.join(common, "info", "exclude"), "utf8");
  } catch {
    // none
  }
  writeFileSync(path.join(dir, "info", "exclude"), `${excludes.trimEnd()}\n.kith/\n`);
  await runner.runOrThrow(worktree, git(dir, worktree, ["update-ref", branch, start]));
  await runner.runOrThrow(worktree, git(dir, worktree, ["symbolic-ref", "HEAD", branch]));
  await runner.runOrThrow(worktree, git(dir, worktree, ["read-tree", "HEAD"]));
  // Stat information for the index, so unchanged files are not reported as changed.
  await runner.run(worktree, git(dir, worktree, ["update-index", "-q", "--refresh"]));
  return { dir, worktree, start };
}

/** The session's HEAD as written on disk: a commit, or null when it has none. Never runs Git there. */
function sessionHead(dir: string): string | null {
  try {
    let head = readFileSync(path.join(dir, "HEAD"), "utf8").trim();
    for (let depth = 0; depth < 5 && head.startsWith("ref: "); depth++) {
      const ref = head.slice(5).trim();
      if (!/^refs\/[A-Za-z0-9._/-]+$/.test(ref) || ref.includes("..")) return null;
      const loose = path.join(dir, ref);
      if (existsSync(loose)) head = readFileSync(loose, "utf8").trim();
      else {
        const packed = existsSync(path.join(dir, "packed-refs"))
          ? readFileSync(path.join(dir, "packed-refs"), "utf8")
          : "";
        const line = packed.split("\n").find((entry) => entry.endsWith(` ${ref}`));
        head = line ? line.split(" ")[0]! : "";
      }
    }
    return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) ? head : null;
  } catch {
    return null;
  }
}

/**
 * Takes the session's commits into the task's repository: fetched onto `refs/kith/take/<name>`
 * with every object checked, and accepted only when they descend from the session's start. The
 * task's branch is not moved here (the caller checks protected files first).
 */
export async function takeIn(
  runner: GitRunner,
  session: SessionGit,
  name: string,
  level: PermissionLevel | undefined,
): Promise<TakenIn> {
  const head = sessionHead(session.dir);
  if (!head || head === session.start) return { kind: "none" };
  const ref = `refs/kith/take/${name.replace(/[^A-Za-z0-9._-]/g, "-")}`;
  const fetched = await runner.run(
    session.worktree,
    kithGitWrite(level, [
      "-c",
      "fetch.fsckObjects=true",
      "-c",
      "protocol.file.allow=always",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      session.dir,
      `+HEAD:${ref}`,
    ]),
  );
  if (fetched.code !== 0)
    return {
      kind: "refused",
      reason: `Kith could not take in the step's commits: ${fetched.stderr.trim() || "git fetch failed"}`,
    };
  const sha = (await runner.runOrThrow(session.worktree, ["rev-parse", ref])).trim();
  const descends = await runner.run(session.worktree, [
    "merge-base",
    "--is-ancestor",
    session.start,
    sha,
  ]);
  if (descends.code !== 0)
    return {
      kind: "refused",
      reason:
        "The step's commits do not start from the commit it was given (the branch was reset or switched). Its work was kept in its folder.",
    };
  const log = (
    await runner.runOrThrow(session.worktree, [
      "log",
      "--format=%H%x09%s",
      `${session.start}..${sha}`,
    ])
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commit, ...subject] = line.split("\t");
      return { sha: commit!, subject: subject.join("\t") };
    });
  return log.length ? { kind: "commits", head: sha, commits: log } : { kind: "none" };
}

/** Removes the session's Git folder (its objects are in the repository once taken in). */
export function removeSessionGit(session: Pick<SessionGit, "dir">): void {
  rmSync(session.dir, { recursive: true, force: true });
}
