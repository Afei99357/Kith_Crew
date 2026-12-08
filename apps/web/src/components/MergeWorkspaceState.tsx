import type { MergeWorkspaceState as WorkspaceState } from "@kith/contracts";
export function MergeWorkspaceState({
  title,
  workspace,
}: {
  title: string;
  workspace: WorkspaceState;
}) {
  const status = (value: string) =>
    value === "??"
      ? "Untracked"
      : value.includes("D")
        ? "Deleted"
        : value.includes("A")
          ? "Added"
          : value.includes("R")
            ? "Renamed"
            : "Modified";
  return (
    <section className="merge-workspace-state">
      <h4>
        {title} · {workspace.dirty ? "Changes to resolve" : "Clean for merge"}
      </h4>
      <code className="small">{workspace.path}</code>
      {workspace.changes.length ? (
        <ul>
          {workspace.changes.map((change) => (
            <li key={`${change.status}:${change.path}`}>
              <span className="muted small">{status(change.status)}</span>{" "}
              <code>{change.path}</code>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">No uncommitted changes.</p>
      )}
      {workspace.truncated ? (
        <p className="muted small">File list truncated to 200 entries.</p>
      ) : null}
    </section>
  );
}
