import type { TaskPageLink } from "../api.js";
import type { Navigate } from "../types.js";

/** The page version a task started from, under the task's title, with a way back to the page. */
export function StartedFromPage({
  link,
  navigate,
}: {
  link: TaskPageLink | null;
  navigate: Navigate;
}) {
  if (!link) return null;
  if (link.deleted || link.title === null)
    return (
      <div className="task-page-origin">
        <strong>Started from page v{link.version} (deleted since)</strong>
      </div>
    );
  return (
    <div className="task-page-origin">
      <strong>
        Started from page “{link.title}” v{link.version}
      </strong>
      <button
        type="button"
        className="link"
        onClick={() => navigate({ name: "page", id: link.pageId })}
      >
        Open page ↗
      </button>
    </div>
  );
}
