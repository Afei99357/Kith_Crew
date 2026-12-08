import { executableVersion } from "./process.js";

/**
 * The oldest Git Kith runs with: 2.38, the first with `git merge-tree --write-tree`, which Kith
 * uses to check a merge before it makes it. With an older Git (Apple's 2.33 from old Command Line
 * Tools, found on a Mac) every task's merge fails, so Kith refuses to start instead and says why.
 */
export const GIT_FLOOR = { major: 2, minor: 38 } as const;

/** The version in `git --version`'s line ("git version 2.39.5 (Apple Git-154)"), or null. */
export function parseGitVersion(line: string): { major: number; minor: number } | null {
  const match = /git version (\d+)\.(\d+)/.exec(line);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : null;
}

/** Why Kith cannot run with the Git that answered `line` (null: no Git at all); null when it can. */
export function gitProblem(line: string | null, platform = process.platform): string | null {
  const how =
    platform === "darwin"
      ? "On macOS: brew install git (Homebrew), or update the Command Line Tools (softwareupdate --list, then install the Command Line Tools update)."
      : "Install a newer Git from your system's packages (or from https://git-scm.com).";
  if (line === null) return `Kith needs Git 2.38 or newer, and no git was found. ${how}`;
  const version = parseGitVersion(line);
  // A line Kith can't read is not a reason to refuse: the merges will say if something is wrong.
  if (!version) return null;
  const { major, minor } = version;
  if (major > GIT_FLOOR.major || (major === GIT_FLOOR.major && minor >= GIT_FLOOR.minor))
    return null;
  return `Kith needs Git 2.38 or newer; this is Git ${major}.${minor}. ${how} Then start Kith again.`;
}

/** Asks the git on PATH for its version: why Kith cannot run with it, or null when it can. */
export async function checkGit(): Promise<string | null> {
  return gitProblem(await executableVersion("git"));
}
