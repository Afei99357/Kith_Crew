import type { NeedItem, Project, Task, TaskWorkflow, TaskWorkflowItem } from "@kith/contracts";
import { useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "../api.js";
import { relativeTime } from "../readable.js";
import type { View } from "../types.js";
import { EmptyState, ErrorText, Modal, Panel } from "../ui.js";
import {
  shortTitle,
  workflowBlocker,
  workflowBlockers,
  workflowTaskStatus,
} from "../workflowStatus.js";

const STATE_LABEL: Record<TaskWorkflow["state"], string> = {
  draft: "Not started",
  running: "Running",
  paused: "Paused",
  done: "Done",
};

const PAUSE_HINT =
  "Starts nothing new; tasks already running keep going and finish. Resume starts what is ready.";

/** Running first, then paused, not started and done. */
const STATE_ORDER: Record<TaskWorkflow["state"], number> = {
  running: 0,
  paused: 1,
  draft: 2,
  done: 3,
};
type Filter = "active" | "draft" | "done" | "all";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "active", label: "Active" },
  { id: "draft", label: "Not started" },
  { id: "done", label: "Done" },
  { id: "all", label: "All" },
];
const inFilter = (state: TaskWorkflow["state"], filter: Filter) =>
  filter === "all" ||
  (filter === "active" ? state === "running" || state === "paused" : state === filter);

/** A workflow's state, readable at a glance: colour, and a pulsing dot while running. */
export function StatePill({ state }: { state: TaskWorkflow["state"] }) {
  return (
    <span className={`state-pill state-${state}`}>
      {state === "running" ? <span className="state-dot" aria-hidden="true" /> : null}
      {state === "paused" ? "‖ " : state === "done" ? "✓ " : state === "draft" ? "○ " : ""}
      {STATE_LABEL[state]}
    </span>
  );
}

/** A task needs you when the server lists something waiting on you, or it was interrupted. */
const RUNNING = new Set(["queued", "preparing", "running"]);

/**
 * Workflows as a list you can scan (state first, running on top, what needs you), and one
 * workflow at a time when opened. Used by the Workflows page and each project's tab.
 */
export function WorkflowsView({
  workflows,
  projects,
  tasks,
  needs,
  held = {},
  projectId,
  navigate,
  initialWorkflowId,
  refresh,
}: {
  workflows: TaskWorkflow[];
  projects: Project[];
  tasks: Task[];
  needs: Record<string, NeedItem[]>;
  held?: Record<string, string>;
  /** Fixed to one project (its Workflows tab); otherwise every project, with a filter. */
  projectId?: string;
  navigate: (view: View) => void;
  /** Open this workflow first (a task page's "Part of …" link). */
  initialWorkflowId?: string;
  refresh: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("active");
  const [projectFilter, setProjectFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(initialWorkflowId ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  // Tasks with anything waiting on you (the server's list).
  const waiting = useMemo(
    () => new Set(Object.keys(needs).filter((taskId) => needs[taskId]!.length > 0)),
    [needs],
  );
  const scope = projectId ?? projectFilter;
  const scoped = workflows.filter((workflow) => !scope || workflow.projectId === scope);
  const count = (which: Filter) =>
    scoped.filter((workflow) => inFilter(workflow.state, which)).length;
  // With nothing active, show everything rather than an empty list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: decided once the list first arrives
  useEffect(() => {
    if (filter === "active" && scoped.length && !count("active")) setFilter("all");
  }, [scoped.length]);
  const shown = scoped
    .filter((workflow) => inFilter(workflow.state, filter))
    .sort(
      (a, b) =>
        STATE_ORDER[a.state] - STATE_ORDER[b.state] || b.updatedAt.localeCompare(a.updatedAt),
    );
  const workflow = workflows.find((entry) => entry.id === selected) ?? null;
  const projectName = (id: string) => projects.find((entry) => entry.id === id)?.name ?? "";
  const inAnyWorkflow = new Set(
    workflows.flatMap((entry) => entry.items.map((item) => item.taskId)),
  );

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const create = () => {
    setError(null);
    setCreating(true);
  };
  const dialog = creating ? (
    <NewWorkflowDialog
      projects={projects.filter((entry) => !entry.folderMissing)}
      tasks={tasks}
      inAnyWorkflow={inAnyWorkflow}
      initialProjectId={scope}
      onClose={() => setCreating(false)}
      onCreated={(id) => {
        setCreating(false);
        setSelected(id);
        refresh();
      }}
    />
  ) : null;

  if (workflow)
    return (
      <Panel>
        <div className="stack">
          <button
            type="button"
            className="link small workflow-back"
            onClick={() => setSelected(null)}
          >
            ← All workflows
          </button>
          <ErrorText error={error} onDismiss={() => setError(null)} />
          <WorkflowEditor
            workflow={workflow}
            projectName={projectId ? null : projectName(workflow.projectId)}
            byId={byId}
            waiting={waiting}
            held={held}
            available={tasks.filter(
              (task) =>
                task.projectId === workflow.projectId &&
                !task.archivedAt &&
                task.status === "draft" &&
                !inAnyWorkflow.has(task.id),
            )}
            busy={busy}
            act={act}
            navigate={navigate}
            onDeleted={() => setSelected(null)}
          />
        </div>
      </Panel>
    );

  return (
    <Panel
      title={projectId ? "Workflows" : undefined}
      actions={
        projectId ? (
          <button type="button" className="primary" disabled={busy} onClick={create}>
            New workflow
          </button>
        ) : undefined
      }
    >
      <div className="stack">
        <div className="row spread wrap">
          <div className="workflow-filters" role="tablist" aria-label="Show">
            {FILTERS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={filter === entry.id}
                className={filter === entry.id ? "on" : ""}
                onClick={() => setFilter(entry.id)}
              >
                {entry.label}
                {entry.id === "all" ? null : <b>{count(entry.id)}</b>}
              </button>
            ))}
          </div>
          <div className="row wrap">
            {projectId ? null : (
              <select
                aria-label="Project"
                value={projectFilter}
                onChange={(event) => setProjectFilter(event.target.value)}
              >
                <option value="">Project: All</option>
                {projects.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </select>
            )}
            {projectId ? null : (
              <button type="button" className="primary" disabled={busy} onClick={create}>
                New workflow
              </button>
            )}
          </div>
        </div>
        <ErrorText error={error} onDismiss={() => setError(null)} />
        {dialog}
        {scoped.length === 0 ? (
          <EmptyState>
            No workflows yet. Create tasks without starting them (New task → Create), then make a
            workflow to run them in order: each starts when the tasks before it are complete.
          </EmptyState>
        ) : shown.length === 0 ? (
          <p className="muted small">No workflows here. Try another filter.</p>
        ) : (
          <div className="workflow-list">
            {shown.map((entry) => {
              const statuses = entry.items.map((item) => byId.get(item.taskId)?.status ?? "");
              const complete = statuses.filter((status) => status === "done").length;
              const needsYou = entry.items.filter(
                (item) =>
                  byId.get(item.taskId)?.status === "interrupted" || waiting.has(item.taskId),
              ).length;
              // Held back for a free session: not working yet, so not counted as running.
              const queued = entry.items.filter(
                (item) => !waiting.has(item.taskId) && Boolean(held[item.taskId]),
              ).length;
              const running = entry.items.filter(
                (item) =>
                  RUNNING.has(byId.get(item.taskId)?.status ?? "") &&
                  !waiting.has(item.taskId) &&
                  !held[item.taskId],
              ).length;
              const total = entry.items.length;
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={`workflow-row ${entry.state === "running" ? "is-running" : ""}`}
                  onClick={() => setSelected(entry.id)}
                >
                  <span>
                    <StatePill state={entry.state} />
                  </span>
                  <span className="workflow-row-name">
                    <strong>{entry.name}</strong>
                    {projectId ? null : (
                      <span className="muted small">{projectName(entry.projectId)}</span>
                    )}
                  </span>
                  <span className="workflow-row-progress">
                    <span className="progress-bar" aria-hidden="true">
                      <span style={{ width: `${total ? (complete / total) * 100 : 0}%` }} />
                    </span>
                    <span className="muted small">
                      {complete} of {total} complete
                    </span>
                  </span>
                  <span className="workflow-row-tags">
                    {running ? <span className="tag tag-running">{running} running</span> : null}
                    {needsYou ? <span className="tag tag-you">{needsYou} needs you</span> : null}
                    {queued ? (
                      <span className="tag tag-quiet">{queued} waiting for a session</span>
                    ) : null}
                    {!running && !needsYou && !queued && entry.state !== "done" ? (
                      <span className="tag tag-quiet">nothing running</span>
                    ) : null}
                  </span>
                  <span className="muted small workflow-row-time">
                    Updated {relativeTime(entry.updatedAt)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </Panel>
  );
}

/** Project → Workflows: the same view, for one project. */
export function WorkflowsPanel({
  project,
  data,
  navigate,
}: {
  project: Project;
  data: {
    workflows: TaskWorkflow[];
    projects: Project[];
    tasks: Task[];
    needs: Record<string, NeedItem[]>;
    held: Record<string, string>;
    refresh: () => void;
  };
  navigate: (view: View) => void;
}) {
  return (
    <WorkflowsView
      workflows={data.workflows}
      projects={data.projects}
      tasks={data.tasks}
      needs={data.needs}
      held={data.held}
      projectId={project.id}
      navigate={navigate}
      refresh={data.refresh}
    />
  );
}

function WorkflowEditor({
  workflow,
  projectName,
  byId,
  waiting,
  held,
  available,
  busy,
  act,
  navigate,
  onDeleted,
}: {
  workflow: TaskWorkflow;
  projectName: string | null;
  byId: Map<string, Task>;
  waiting: ReadonlySet<string>;
  held: Readonly<Record<string, string>>;
  available: Task[];
  busy: boolean;
  act: (fn: () => Promise<unknown>) => Promise<void>;
  navigate: (view: View) => void;
  onDeleted: () => void;
}) {
  const save = (items: TaskWorkflowItem[]) => act(() => api.setWorkflowItems(workflow.id, items));
  const items = workflow.items;
  const started = (taskId: string) => byId.get(taskId)?.status !== "draft";
  // Tasks and order change only while the workflow is not running.
  const editable = workflow.state !== "running";
  const lockedHint = editable ? undefined : "Pause the workflow to change it.";
  return (
    <section className="workflow-editor stack">
      <div className="row spread wrap">
        <div className="row wrap">
          <h3 className="workflow-name">{workflow.name}</h3>
          <StatePill state={workflow.state} />
          {projectName ? <span className="muted small">{projectName}</span> : null}
        </div>
        <div className="row wrap">
          {workflow.state === "running" ? (
            <button
              type="button"
              disabled={busy}
              title={PAUSE_HINT}
              onClick={() => void act(() => api.pauseWorkflow(workflow.id))}
            >
              Pause
            </button>
          ) : workflow.state !== "done" ? (
            <button
              type="button"
              className="primary"
              disabled={busy || !items.length}
              onClick={() => void act(() => api.startWorkflow(workflow.id))}
            >
              {workflow.state === "paused" ? "Resume" : "Start workflow"}
            </button>
          ) : null}
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                const name = window.prompt("Rename workflow", workflow.name);
                if (name !== null) await api.renameWorkflow(workflow.id, name);
              })
            }
          >
            Rename
          </button>
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                if (!window.confirm(`Delete the workflow "${workflow.name}"? Its tasks are kept.`))
                  return;
                await api.deleteWorkflow(workflow.id);
                onDeleted();
              })
            }
          >
            Delete
          </button>
        </div>
      </div>

      {workflowBlockers(workflow, byId).map((blocker) => (
        <div key={blocker.taskId} className="stop-reason" role="status">
          {blocker.text}{" "}
          <button
            type="button"
            className="link"
            onClick={() => navigate({ name: "task", id: blocker.taskId })}
          >
            Open {byId.get(blocker.taskId)?.title ?? "the task"}
          </button>
        </div>
      ))}
      {items.length ? (
        <>
          <div className="table-wrap">
            <table className="workflow-table">
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Starts after</th>
                  <th>Status</th>
                  <th aria-label="Remove" />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const task = byId.get(item.taskId);
                  const status = workflowTaskStatus(workflow, item, byId, waiting, held);
                  const locked = started(item.taskId);
                  const choices = items.filter(
                    (other) => other.taskId !== item.taskId && !item.after.includes(other.taskId),
                  );
                  return (
                    <tr key={item.taskId}>
                      <td>
                        <button
                          type="button"
                          className="link"
                          onClick={() => navigate({ name: "task", id: item.taskId })}
                        >
                          {task?.title ?? "(removed task)"}
                        </button>
                        {task?.status === "draft" ? (
                          <button
                            type="button"
                            className="link small workflow-edit-settings"
                            onClick={() => {
                              try {
                                localStorage.setItem(`kith.task.${item.taskId}.tab`, "settings");
                              } catch {
                                /* opening the Settings tab is only a convenience */
                              }
                              navigate({ name: "task", id: item.taskId });
                            }}
                          >
                            Edit settings
                          </button>
                        ) : null}
                      </td>
                      <td>
                        <div className="row wrap">
                          {item.after.length === 0 ? <span className="muted small">—</span> : null}
                          {item.after.map((after) => (
                            <span key={after} className="chip">
                              {byId.get(after) ? shortTitle(byId.get(after)!) : "?"}
                              {locked || !editable ? null : (
                                <button
                                  type="button"
                                  className="chip-remove"
                                  aria-label="Remove"
                                  disabled={busy}
                                  onClick={() =>
                                    void save(
                                      items.map((entry) =>
                                        entry.taskId === item.taskId
                                          ? {
                                              ...entry,
                                              after: entry.after.filter((id) => id !== after),
                                            }
                                          : entry,
                                      ),
                                    )
                                  }
                                >
                                  ×
                                </button>
                              )}
                            </span>
                          ))}
                          {!locked && editable && choices.length ? (
                            <select
                              aria-label={`Add a task that ${task?.title ?? "this task"} starts after`}
                              value=""
                              disabled={busy}
                              onChange={(event) =>
                                event.target.value &&
                                void save(
                                  items.map((entry) =>
                                    entry.taskId === item.taskId
                                      ? { ...entry, after: [...entry.after, event.target.value] }
                                      : entry,
                                  ),
                                )
                              }
                            >
                              <option value="">+ after…</option>
                              {choices.map((choice) => (
                                <option key={choice.taskId} value={choice.taskId}>
                                  {byId.get(choice.taskId)?.title ?? choice.taskId}
                                </option>
                              ))}
                            </select>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <span className={`badge badge-${status.tone}`} title={status.detail}>
                          {status.label}
                        </span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="ghost icon-button"
                          aria-label={`Remove ${task?.title ?? "task"} from the workflow`}
                          title={lockedHint ?? "Remove from the workflow (the task is kept)"}
                          disabled={busy || !editable}
                          onClick={() =>
                            void save(
                              items
                                .filter((entry) => entry.taskId !== item.taskId)
                                .map((entry) => ({
                                  ...entry,
                                  after: entry.after.filter((id) => id !== item.taskId),
                                })),
                            )
                          }
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <WorkflowGraph
            workflow={workflow}
            byId={byId}
            waiting={waiting}
            held={held}
            navigate={navigate}
          />
        </>
      ) : (
        <p className="muted small">Add the tasks this workflow should run.</p>
      )}

      {!editable ? <p className="muted small">{lockedHint}</p> : null}
      {workflow.state !== "done" ? (
        <div className="row wrap">
          <select
            aria-label="Add a task to the workflow"
            value=""
            title={lockedHint}
            disabled={busy || !available.length || !editable}
            onChange={(event) =>
              event.target.value && void save([...items, { taskId: event.target.value, after: [] }])
            }
          >
            <option value="">
              {available.length
                ? "+ Add a task…"
                : "No tasks to add (create tasks without starting them)"}
            </option>
            {available.map((task) => (
              <option key={task.id} value={task.id}>
                {task.title}
              </option>
            ))}
          </select>
        </div>
      ) : null}
    </section>
  );
}

const BOX_W = 170;
const BOX_H = 46;
const GAP_X = 60;
const GAP_Y = 16;

/** The order drawn automatically: each task one column right of its latest prerequisite. */
function WorkflowGraph({
  workflow,
  byId,
  waiting,
  held,
  navigate,
}: {
  workflow: TaskWorkflow;
  byId: Map<string, Task>;
  waiting: ReadonlySet<string>;
  held: Readonly<Record<string, string>>;
  navigate: (view: View) => void;
}) {
  const column = new Map<string, number>();
  const depth = (taskId: string, seen = new Set<string>()): number => {
    if (column.has(taskId)) return column.get(taskId)!;
    if (seen.has(taskId)) return 0;
    seen.add(taskId);
    const item = workflow.items.find((entry) => entry.taskId === taskId);
    const value = item?.after.length ? Math.max(...item.after.map((id) => depth(id, seen) + 1)) : 0;
    column.set(taskId, value);
    return value;
  };
  for (const item of workflow.items) depth(item.taskId);
  const rows = new Map<number, number>();
  const position = new Map<string, { x: number; y: number }>();
  for (const item of workflow.items) {
    const col = column.get(item.taskId)!;
    const row = rows.get(col) ?? 0;
    rows.set(col, row + 1);
    position.set(item.taskId, { x: col * (BOX_W + GAP_X), y: row * (BOX_H + GAP_Y) });
  }
  const width = (Math.max(...column.values()) + 1) * (BOX_W + GAP_X) - GAP_X;
  const height = Math.max(...rows.values()) * (BOX_H + GAP_Y) - GAP_Y;
  return (
    <div className="workflow-graph">
      <svg
        width={width + 2}
        height={height + 2}
        role="img"
        aria-label="Tasks and the order they run in"
      >
        {workflow.items.flatMap((item) =>
          item.after.map((after) => {
            const from = position.get(after);
            const to = position.get(item.taskId)!;
            if (!from) return null;
            const x1 = from.x + BOX_W;
            const y1 = from.y + BOX_H / 2;
            const x2 = to.x;
            const y2 = to.y + BOX_H / 2;
            const mid = (x1 + x2) / 2;
            return (
              <path
                key={`${after}-${item.taskId}`}
                className="workflow-edge"
                d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2 - 6} ${y2}`}
                markerEnd="url(#workflow-arrow)"
              />
            );
          }),
        )}
        <defs>
          <marker
            id="workflow-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" className="workflow-arrow" />
          </marker>
        </defs>
        {workflow.items.map((item) => {
          const at = position.get(item.taskId)!;
          const task = byId.get(item.taskId);
          const status = workflowTaskStatus(workflow, item, byId, waiting, held);
          return (
            // biome-ignore lint/a11y/useSemanticElements: an SVG group cannot be a <button>
            <g
              key={item.taskId}
              className={`workflow-node tone-${status.tone}`}
              transform={`translate(${at.x + 1}, ${at.y + 1})`}
              role="button"
              tabIndex={0}
              onClick={() => navigate({ name: "task", id: item.taskId })}
              onKeyDown={(event) => {
                if (event.key === "Enter") navigate({ name: "task", id: item.taskId });
              }}
            >
              <title>{`${task?.title ?? ""} · ${status.detail ?? status.label}`}</title>
              <rect width={BOX_W} height={BOX_H} rx={8} />
              <text x={10} y={19} className="workflow-node-title">
                {clip(task?.title ?? "(removed)", 22)}
              </text>
              <text x={10} y={36} className="workflow-node-status">
                {clip(status.label, 26)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** The workflow a task belongs to, refreshed as task statuses change. */
export function useTaskWorkflow(taskId: string, tasks: Task[]): TaskWorkflow | null {
  const [workflow, setWorkflow] = useState<TaskWorkflow | null>(null);
  // Pausing or resuming a task changes its status and updatedAt, so "it's paused" stays fresh.
  const statusKey = tasks.map((task) => `${task.id}:${task.status}:${task.updatedAt}`).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: statusKey is the refresh trigger
  useEffect(() => {
    api
      .taskWorkflow(taskId)
      .then(setWorkflow)
      .catch(() => setWorkflow(null));
  }, [taskId, statusKey]);
  return workflow?.items.some((entry) => entry.taskId === taskId) ? workflow : null;
}

/**
 * Shown instead of Start on a not-started task in a workflow: the workflow starts it. When the
 * workflow is held up, it says what holds it up, with a link to that task.
 */
export function WorkflowControlNote({
  taskId,
  workflow,
  tasks,
  navigate,
}: {
  taskId: string;
  workflow: TaskWorkflow;
  tasks: Task[];
  navigate: (view: View) => void;
}) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const item = workflow.items.find((entry) => entry.taskId === taskId);
  const blocker = item ? workflowBlocker(workflow, item, byId) : null;
  const waiting = (item?.after ?? [])
    .map((id) => byId.get(id))
    .filter((before): before is Task => Boolean(before) && before!.status !== "done");
  const text = waiting.length
    ? `starts when ${waiting.map((task) => task.title).join(" and ")} ${waiting.length > 1 ? "are" : "is"} done`
    : "starts when you start the workflow";
  return (
    <span className="muted small">
      Part of{" "}
      <button
        type="button"
        className="link"
        onClick={() => navigate({ name: "workflows", id: workflow.id })}
      >
        {workflow.name}
      </button>
      :{" "}
      {blocker ? (
        <>
          {blocker.text}{" "}
          <button
            type="button"
            className="link"
            onClick={() => navigate({ name: "task", id: blocker.taskId })}
          >
            Open {byId.get(blocker.taskId)?.title ?? "it"}
          </button>
        </>
      ) : (
        text
      )}
    </span>
  );
}

/** On a task's page: its workflow and, while it waits, what it waits for. */
export function TaskWorkflowBadge({ taskId, tasks }: { taskId: string; tasks: Task[] }) {
  const workflow = useTaskWorkflow(taskId, tasks);
  const item = workflow?.items.find((entry) => entry.taskId === taskId);
  if (!workflow || !item) return null;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const status = workflowTaskStatus(workflow, item, byId);
  const waiting = byId.get(taskId)?.status === "draft";
  return (
    <span
      className={`badge badge-${waiting ? status.tone : "muted"}`}
      style={{ textTransform: "none" }}
      title={(waiting && status.detail) || "This task is part of a workflow"}
    >
      Workflow: {workflow.name}
      {waiting ? ` · ${status.label}` : ""}
    </span>
  );
}

/**
 * Make a workflow in one step: its project, name and tasks. Only tasks a workflow can run are
 * offered (not started, not archived, in no other workflow); the rest are counted so a missing
 * task is never a mystery. Ticked tasks run one after another; finer ordering is on its page.
 */
function NewWorkflowDialog({
  projects,
  tasks,
  inAnyWorkflow,
  initialProjectId,
  onClose,
  onCreated,
}: {
  projects: Project[];
  tasks: Task[];
  inAnyWorkflow: Set<string>;
  initialProjectId: string;
  onClose: () => void;
  onCreated: (workflowId: string) => void;
}) {
  const [projectId, setProjectId] = useState(
    initialProjectId || (projects.length === 1 ? projects[0]!.id : ""),
  );
  const [name, setName] = useState("Workflow");
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inProject = tasks.filter((task) => task.projectId === projectId);
  const ready = inProject.filter(
    (task) => !task.archivedAt && task.status === "draft" && !inAnyWorkflow.has(task.id),
  );
  const archived = inProject.filter((task) => task.archivedAt).length;
  const elsewhere = inProject.filter(
    (task) => !task.archivedAt && inAnyWorkflow.has(task.id),
  ).length;
  const started = inProject.filter(
    (task) => !task.archivedAt && !inAnyWorkflow.has(task.id) && task.status !== "draft",
  ).length;
  const hidden = [
    archived ? `${archived} archived` : "",
    elsewhere ? `${elsewhere} already in another workflow` : "",
    started ? `${started} already started` : "",
  ].filter(Boolean);
  const title = (id: string) => tasks.find((task) => task.id === id)?.title ?? id;
  const toggle = (id: string) =>
    setPicked((list) => (list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id]));
  const move = (index: number, by: number) =>
    setPicked((list) => {
      const next = [...list];
      const [entry] = next.splice(index, 1);
      next.splice(index + by, 0, entry!);
      return next;
    });
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await api.createWorkflow(projectId, name.trim() || "Workflow");
      // Each ticked task starts after the one above it.
      await api.setWorkflowItems(
        created.id,
        picked.map((taskId, index) => ({ taskId, after: index ? [picked[index - 1]!] : [] })),
      );
      onCreated(created.id);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="New workflow" onClose={onClose}>
      <div className="stack">
        <label className="field">
          <span>Project</span>
          <select
            value={projectId}
            onChange={(event) => {
              setProjectId(event.target.value);
              setPicked([]);
            }}
          >
            {projectId ? null : <option value="">Choose a project</option>}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        {projectId ? (
          <div className="stack">
            <span className="small">Tasks</span>
            {ready.length === 0 ? (
              <p className="muted small">
                No tasks ready for a workflow. Create tasks first (New task → Create, without
                starting them), then come back.
              </p>
            ) : (
              ready.map((task) => (
                <label key={task.id} className="checkbox">
                  <input
                    type="checkbox"
                    checked={picked.includes(task.id)}
                    onChange={() => toggle(task.id)}
                  />
                  {task.title}
                </label>
              ))
            )}
            {hidden.length ? <p className="muted small">Not shown: {hidden.join(", ")}.</p> : null}
            {picked.length > 1 ? (
              <div className="stack">
                <span className="small">Order (each starts after the one above it is done)</span>
                <ol className="small">
                  {picked.map((id, index) => (
                    <li key={id}>
                      {title(id)}{" "}
                      <button
                        type="button"
                        className="ghost small"
                        disabled={index === 0}
                        aria-label={`Move ${title(id)} up`}
                        onClick={() => move(index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="ghost small"
                        disabled={index === picked.length - 1}
                        aria-label={`Move ${title(id)} down`}
                        onClick={() => move(index, 1)}
                      >
                        ↓
                      </button>
                    </li>
                  ))}
                </ol>
                <span className="muted small">
                  To run tasks side by side, change “Starts after” on the workflow’s page.
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
        <ErrorText error={error} onDismiss={() => setError(null)} />
        <div className="row">
          <button
            type="button"
            className="primary"
            disabled={busy || !projectId || picked.length === 0}
            onClick={() => void submit()}
          >
            Create
          </button>
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}
