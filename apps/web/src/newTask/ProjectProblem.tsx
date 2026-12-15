import type { ProjectCheck } from "./steps.js";

/** Why the task can't go on with this project: an alert, except while Git is being checked. */
export function ProjectProblem({ problem }: { problem: Exclude<ProjectCheck, { ok: true }> }) {
  if (problem.kind === "checking") {
    return (
      <p className="muted small" role="status">
        {problem.message}
      </p>
    );
  }
  return (
    <div className="error-text project-problem" role="alert">
      <span className="error-message">
        <strong>Can't continue: </strong>
        {problem.message}
      </span>
    </div>
  );
}
