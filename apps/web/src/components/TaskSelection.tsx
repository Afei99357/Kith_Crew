import type { Task } from "@kith/contracts";
import { useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";

/** Checkbox selection over a list of shown tasks, with bulk archive/unarchive. */
export function useTaskSelection(
  tasks: Task[],
  onDone: (feedback: string) => void,
  onError: (message: string | null) => void,
  refresh: () => void,
) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const chosen = tasks.filter((task) => selected.has(task.id));
  const allChosen = tasks.length > 0 && chosen.length === tasks.length;

  // Forget tasks that are no longer shown (filtered out or archived away).
  const shownKey = tasks.map((task) => task.id).join(",");
  useEffect(() => {
    const shown = new Set(shownKey.split(","));
    setSelected((current) => {
      const kept = [...current].filter((id) => shown.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [shownKey]);

  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const run = async (archive: boolean) => {
    const targets = chosen.filter((task) => Boolean(task.archivedAt) !== archive);
    setBusy(true);
    onError(null);
    let done = 0;
    try {
      for (const task of targets) {
        await (archive ? api.archiveTask(task.id) : api.unarchiveTask(task.id));
        done += 1;
      }
      setSelected(new Set());
    } catch (caught) {
      onError(errorMessage(caught));
    } finally {
      onDone(`${done} ${done === 1 ? "task" : "tasks"} ${archive ? "archived" : "unarchived"}.`);
      setBusy(false);
      refresh();
    }
  };

  const archivable = chosen.filter((task) => !task.archivedAt).length;
  const unarchivable = chosen.length - archivable;

  const headerBox = (
    <th className="select-cell">
      <input
        type="checkbox"
        aria-label="Select all shown tasks"
        checked={allChosen}
        ref={(box) => {
          if (box) box.indeterminate = chosen.length > 0 && !allChosen;
        }}
        onChange={() => setSelected(allChosen ? new Set() : new Set(tasks.map((task) => task.id)))}
      />
    </th>
  );

  const rowBox = (task: Task) => (
    <td className="select-cell">
      <input
        type="checkbox"
        aria-label={`Select ${task.title}`}
        checked={selected.has(task.id)}
        onChange={() => toggle(task.id)}
      />
    </td>
  );

  const bar =
    chosen.length > 0 ? (
      <div className="bulk-bar" role="toolbar" aria-label="Selected tasks">
        <strong>{chosen.length} selected</strong>
        {archivable > 0 ? (
          <button type="button" disabled={busy} onClick={() => run(true)}>
            Archive {archivable}
          </button>
        ) : null}
        {unarchivable > 0 ? (
          <button type="button" disabled={busy} onClick={() => run(false)}>
            Unarchive {unarchivable}
          </button>
        ) : null}
        <button
          type="button"
          className="ghost"
          disabled={busy}
          onClick={() => setSelected(new Set())}
        >
          Clear selection
        </button>
      </div>
    ) : null;

  const rowClass = (task: Task) => (selected.has(task.id) ? "selected" : undefined);

  return { headerBox, rowBox, bar, rowClass };
}
