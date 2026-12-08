import { findLoop, workflowStages, wouldCreateLoop } from "@kith/contracts";
import { Fragment, useState } from "react";
import { type ImportedTask, type RunsAfter, rowKey, toWorkflowItems } from "./importOrder.js";

/** Why a task can't run after the given tasks: they already wait for it. */
export function loopNote(taskKey: string, blockedKeys: string[]): string {
  const several = blockedKeys.length > 1;
  return `${taskKey} can't run after ${blockedKeys.join(" or ")} — ${several ? "they" : "it"} already ${several ? "wait" : "waits"} for ${taskKey}.`;
}

/** The workflow's order: what each task runs after, and the stages that order makes. */
export function RunsAfterEditor({
  tasks,
  runsAfter,
  notes,
  onChange,
  openMenuFor = null,
}: {
  tasks: ImportedTask[];
  runsAfter: RunsAfter;
  /** Linear relations left out, e.g. to issues that weren't imported. */
  notes: string[];
  onChange: (runsAfter: RunsAfter) => void;
  /** The row whose "+ add" menu starts open. */
  openMenuFor?: string | null;
}) {
  const [menuFor, setMenuFor] = useState<string | null>(openMenuFor);
  const items = toWorkflowItems(
    tasks.map((task) => task.id),
    runsAfter,
  );
  const keyOf = new Map(tasks.map((task, index) => [task.id, rowKey(task, index)]));
  const titleOf = new Map(tasks.map((task) => [task.id, task.title]));
  const name = (id: string) => keyOf.get(id) ?? id;
  const loop = findLoop(items);
  const menuTask = tasks.find((task) => task.id === menuFor);
  const choices = menuTask
    ? tasks.filter(
        (other) => other.id !== menuTask.id && !(runsAfter[menuTask.id] ?? []).includes(other.id),
      )
    : [];
  const blocked = menuTask
    ? choices.filter((other) => wouldCreateLoop(items, menuTask.id, other.id))
    : [];
  const warnings = [
    ...notes.map((text, index) => ({ key: `note-${index}`, text })),
    ...(loop?.[0] && loop[1]
      ? [{ key: "loop", text: loopNote(name(loop[0]), [name(loop[1])]) }]
      : []),
    ...(menuTask && blocked.length > 0
      ? [
          {
            key: "menu",
            text: loopNote(
              name(menuTask.id),
              blocked.map((other) => name(other.id)),
            ),
          },
        ]
      : []),
  ];
  const set = (taskId: string, after: string[]) => onChange({ ...runsAfter, [taskId]: after });
  return (
    <div className="stack runs-after">
      <table className="runs-after-table">
        <thead>
          <tr>
            <th>Task</th>
            <th>Runs after</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task, index) => {
            const after = runsAfter[task.id] ?? [];
            return (
              <tr key={task.id}>
                <td>
                  <span className="issue-key">{rowKey(task, index)}</span> {task.title}
                </td>
                <td>
                  <div className="row runs-after-chips">
                    {after.length === 0 ? (
                      <span className="muted small">Nothing — starts first</span>
                    ) : null}
                    {after.map((id) => (
                      <button
                        key={id}
                        type="button"
                        className="chip"
                        aria-label={`${rowKey(task, index)} no longer runs after ${name(id)}`}
                        onClick={() =>
                          set(
                            task.id,
                            after.filter((other) => other !== id),
                          )
                        }
                      >
                        {`${name(id)} ✕`}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="link"
                      aria-expanded={menuFor === task.id}
                      onClick={() => setMenuFor(menuFor === task.id ? null : task.id)}
                    >
                      + add
                    </button>
                  </div>
                  {menuFor === task.id ? (
                    <div className="runs-after-menu" role="menu">
                      {choices.map((other) => {
                        const loops = blocked.includes(other);
                        return (
                          <button
                            key={other.id}
                            type="button"
                            role="menuitem"
                            disabled={loops}
                            onClick={() => {
                              set(task.id, [...after, other.id]);
                              setMenuFor(null);
                            }}
                          >
                            {`${name(other.id)} ${titleOf.get(other.id) ?? ""}`}
                            {loops ? <em className="small">would create a loop</em> : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {warnings.length > 0 ? (
        <div className="warn-note small" role="status">
          {warnings.map((warning) => (
            <p key={warning.key}>{warning.text}</p>
          ))}
        </div>
      ) : null}
      {loop ? null : (
        <div className="row workflow-stages">
          {workflowStages(items).map((stage, index) => (
            <Fragment key={stage.join(",")}>
              {index > 0 ? (
                <span className="muted" aria-hidden="true">
                  →
                </span>
              ) : null}
              <div className="workflow-stage">
                <div className="small muted">
                  {stage.length > 1 ? `Stage ${index + 1} · side by side` : `Stage ${index + 1}`}
                </div>
                {stage.map((id) => (
                  <div key={id} className="workflow-stage-task small">
                    <span className="issue-key">{name(id)}</span> {titleOf.get(id)}
                  </div>
                ))}
              </div>
            </Fragment>
          ))}
        </div>
      )}
      <p className="muted small">
        Tasks in the same stage run side by side. You can also change the order later on the
        Workflows page.
      </p>
    </div>
  );
}
