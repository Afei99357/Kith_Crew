import type { ProjectCheck } from "./steps.js";

/** Why the task can't go on with this project: an alert, except while Git is being checked. */
export function ProjectProblem({
  problem,
  busy,
  onInitializeGit,
}: {
  problem: Exclude<ProjectCheck, { ok: true }>;
  busy: boolean;
  onInitializeGit: () => void;
}) {
  if (problem.kind === "checking") {
    return (
      <p className="muted small" role="status">
        {problem.message}
      </p>
    );
  }
  const git = problem.kind === "no-git" || problem.kind === "no-commit";
  return (
    <div className="error-text project-problem" role="alert">
      <span className="error-message">
        <strong>Can't continue: </strong>
        {problem.message}
      </span>
      {git ? (
        <button type="button" className="ghost small" disabled={busy} onClick={onInitializeGit}>
          Initialize Git
        </button>
      ) : null}
    </div>
  );
}
