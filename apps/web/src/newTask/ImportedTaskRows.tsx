import type { ReactNode } from "react";
import { Field } from "../ui.js";
import { type ImportedTask, type RunsAfter, rowKey } from "./importOrder.js";

export type RowText = Pick<ImportedTask, "title" | "prompt" | "acceptance">;

export function criteriaCount(acceptance: string): number {
  return acceptance.split("\n").filter((line) => line.trim() !== "").length;
}

/** Step 1 with several tasks: one row per task; the open row edits its text. */
export function ImportedTaskRows({
  tasks,
  runsAfter,
  open,
  onOpen,
  onChange,
  onRemove,
  importMenu,
  allLinear,
  wrapDescription,
}: {
  /** Every row comes from a Linear issue (none is the typed task). */
  allLinear: boolean;
  tasks: ImportedTask[];
  runsAfter: RunsAfter;
  /** The row being edited, by id. */
  open: string | null;
  onOpen: (id: string | null) => void;
  onChange: (index: number, text: Partial<RowText>) => void;
  onRemove: (index: number) => void;
  importMenu: ReactNode;
  wrapDescription: (task: ImportedTask, field: ReactNode) => ReactNode;
}) {
  const keyOf = new Map(tasks.map((task, index) => [task.id, rowKey(task, index)]));
  return (
    <div className="stack imported-tasks">
      <div className="row spread">
        <strong>{allLinear ? `${tasks.length} tasks from Linear` : `${tasks.length} tasks`}</strong>
        {importMenu}
      </div>
      <ul className="imported-rows">
        {tasks.map((task, index) => {
          const key = rowKey(task, index);
          const criteria = criteriaCount(task.acceptance);
          const waits = (runsAfter[task.id] ?? []).map((id) => keyOf.get(id) ?? id);
          const editing = open === task.id;
          return (
            <li key={task.id} className={`imported-row${editing ? " open" : ""}`}>
              <span className="issue-key">{key}</span>
              <div className="stack imported-row-body">
                <button
                  type="button"
                  className="link imported-row-title"
                  aria-expanded={editing}
                  onClick={() => onOpen(editing ? null : task.id)}
                >
                  <strong>{task.title || "Untitled"}</strong>
                </button>
                {editing ? (
                  <>
                    <Field label="Title ✱">
                      <input
                        value={task.title}
                        onChange={(event) => onChange(index, { title: event.target.value })}
                      />
                    </Field>
                    <Field label="Description ✱" group>
                      {wrapDescription(
                        task,
                        <textarea
                          aria-label="Description"
                          rows={4}
                          value={task.prompt}
                          onChange={(event) => onChange(index, { prompt: event.target.value })}
                        />,
                      )}
                    </Field>
                    <Field label="Acceptance criteria (optional)" hint="One per line.">
                      <textarea
                        rows={2}
                        value={task.acceptance}
                        onChange={(event) => onChange(index, { acceptance: event.target.value })}
                      />
                    </Field>
                  </>
                ) : (
                  <span className="muted small imported-row-preview">
                    {task.issue ? (task.issue.description ?? "") : task.prompt}
                    {criteria > 0
                      ? ` · ${criteria} ${criteria === 1 ? "criterion" : "criteria"}`
                      : ""}
                  </span>
                )}
                {waits.length > 0 ? (
                  <span className="small waits-for">{`waits for ${waits.join(", ")}`}</span>
                ) : null}
              </div>
              <button
                type="button"
                className="ghost"
                aria-label={`Remove ${key}`}
                onClick={() => onRemove(index)}
              >
                ✕
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
