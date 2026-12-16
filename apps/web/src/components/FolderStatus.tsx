import type { FolderStatus } from "../api.js";

/** "3 changed, 1 new", or "no changes", for one repository. */
function repositoryState(repo: FolderStatus["repositories"][number]): string {
  const parts = [
    repo.changed ? `${repo.changed} changed` : null,
    repo.untracked ? `${repo.untracked} new` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "no changes";
}

const repositoryName = (path: string) => (path === "." ? "This folder" : path);

/** The folder's state in one line, for the review's decision bar (seen without scrolling). */
export function folderSummary(status: FolderStatus): string {
  if (status.gitMissing) return "Git isn't installed";
  const repos = status.repositories;
  if (!repos.length) return "No Git repository in the folder";
  if (repos.length > 3) {
    const changed = repos.filter((repo) => repo.changed || repo.untracked).length;
    return `${repos.length} repositories, ${changed} with changes`;
  }
  return repos.map((repo) => `${repositoryName(repo.path)}: ${repositoryState(repo)}`).join(" · ");
}

/** What each repository in the folder reports, in a line each. */
export function FolderStatusList({ status }: { status: FolderStatus }) {
  if (status.gitMissing)
    return <p className="muted small">Git isn't installed, so Kith can't list what changed.</p>;
  return (
    <section className="small">
      {status.repositories.length ? (
        <ul className="discard-list">
          {status.repositories.map((repo) => (
            <li key={repo.path}>
              <code>{repositoryName(repo.path)}</code>
              {": "}
              {repositoryState(repo)}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="muted">
        {status.repositories.length
          ? "Files outside these repositories are not tracked by Git."
          : "This folder holds no Git repository, so nothing tracks what changed."}
      </p>
    </section>
  );
}
