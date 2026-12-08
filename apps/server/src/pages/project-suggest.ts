import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { type GitStatus, HarnessError, type Project } from "@kith/contracts";
import { type Router, sendJson } from "../http/server.js";

/** `GET /api/projects/suggest?path=`: where a folder's work could happen. */
export interface ProjectSuggestion {
  /** The Git repository the folder is in, or null when there is none above it. */
  repoRoot: string | null;
  /** The Kith project that holds the folder: the one at `repoRoot`, else one whose folder holds it. */
  project: { id: string; name: string } | null;
  /** The folder is inside that project's folder. */
  inProject: boolean;
}

export interface ProjectSuggestOptions {
  git: { inspect(path: string): Promise<GitStatus> };
  projects: () => Project[];
}

const inside = (folder: string, path: string) => {
  const rest = relative(folder, path);
  return rest === "" || (!rest.startsWith(`..${sep}`) && rest !== ".." && !isAbsolute(rest));
};

/**
 * Walks up from `path` to its Git repository and names the Kith project there. Reads only:
 * nothing is created or changed. `path` must be an absolute path to an existing folder.
 */
export async function suggestProject(
  path: string | null,
  options: ProjectSuggestOptions,
): Promise<ProjectSuggestion> {
  if (!path || !isAbsolute(path))
    throw new HarnessError("VALIDATION_ERROR", "path must be an absolute path.");
  let canonical: string;
  try {
    canonical = realpathSync(path);
    if (!statSync(canonical).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new HarnessError("VALIDATION_ERROR", `The folder no longer exists: ${path}`, false, {
      path,
    });
  }
  const status = await options.git.inspect(canonical);
  const repoRoot = status.isGitRepo ? status.repoRoot : null;
  const projects = options.projects();
  const atRoot = repoRoot ? projects.find((entry) => entry.canonicalPath === repoRoot) : undefined;
  // The innermost project whose folder holds the path (a project need not be a repository root).
  const holding = projects
    .filter((entry) => inside(entry.canonicalPath, canonical))
    .sort((left, right) => right.canonicalPath.length - left.canonicalPath.length)[0];
  const found = atRoot ?? holding ?? null;
  return {
    repoRoot,
    project: found ? { id: found.id, name: found.name } : null,
    inProject: found !== null && inside(found.canonicalPath, canonical),
  };
}

export function registerProjectSuggestRoute(router: Router, options: ProjectSuggestOptions): void {
  router.get("/api/projects/suggest", async ({ res, url }) => {
    sendJson(res, 200, await suggestProject(url.searchParams.get("path"), options));
  });
}
