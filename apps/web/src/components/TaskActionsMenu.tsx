import type { Task } from "@kith/contracts";
import { useRef } from "react";

export function TaskActionsMenu({
  task,
  busy,
  onArchive,
  onUnarchive,
}: {
  task: Task;
  busy: boolean;
  onArchive: (task: Task) => Promise<void>;
  onUnarchive: (task: Task) => Promise<void>;
}) {
  const details = useRef<HTMLDetailsElement | null>(null);
  return (
    <details className="menu task-actions-menu" ref={details} data-dropdown>
      <summary aria-label={`Task actions for ${task.title}`}>⋯</summary>
      <div className="menu-panel">
        <button
          type="button"
          className="ghost"
          disabled={busy}
          onClick={async () => {
            if (task.archivedAt) await onUnarchive(task);
            else await onArchive(task);
            if (details.current) details.current.open = false;
          }}
        >
          {task.archivedAt ? "Unarchive" : "Archive"}
        </button>
      </div>
    </details>
  );
}
