import { type Project, runtimeProviderInfo } from "@kith/contracts";
import { useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "../api.js";
import { DraftCard } from "../components/DraftNotice.js";
import { UiIcon } from "../components/Icons.js";
import { PageHeader } from "../components/PageHeader.js";
import { TaskActionsMenu } from "../components/TaskActionsMenu.js";
import { useTaskSelection } from "../components/TaskSelection.js";
import { TaskStatusFilter } from "../components/TaskStatusFilter.js";
import { ProjectModal } from "../forms.js";
import type { TaskDraftSummary } from "../taskDraft.js";
import { expandTaskFilters, TASK_STATUSES, type TaskFilter, taskVisible } from "../taskFilters.js";
import type { PageProps } from "../types.js";
import {
  EmptyState,
  ErrorText,
  formatTime,
  Modal,
  Panel,
  TaskStatusBadge,
  truncate,
} from "../ui.js";

export function TasksPage({
  data,
  navigate,
  initialFilters,
  onNewTask,
  drafts,
  onResumeDraft,
  onDiscardDraft,
}: PageProps & {
  initialFilters?: TaskFilter[];
  onNewTask: (project?: Project) => void;
  drafts: TaskDraftSummary[];
  onResumeDraft: (projectId: string) => void;
  onDiscardDraft: (draft: TaskDraftSummary) => void;
}) {
  const [projectPrompt, setProjectPrompt] = useState(false);
  const [addingProject, setAddingProject] = useState(false);
  const projects = data.projects;
  const newTask = () => (projects.length ? onNewTask() : setProjectPrompt(true));

  const [filters, setFilters] = useState<Set<string>>(
    () => new Set(expandTaskFilters(initialFilters ?? [])),
  );
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");
  const [runtimeFilter, setRuntimeFilter] = useState("all");
  const [showArchived, setShowArchived] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setFilters(new Set(expandTaskFilters(initialFilters ?? [])));
  }, [initialFilters]);

  const runtimeOptions = useMemo(() => {
    const values = new Set(data.tasks.map((task) => task.selection.runtime));
    for (const runtime of data.inventory?.runtimes ?? []) {
      if (runtime.available) values.add(runtime.runtime);
    }
    return [...values];
  }, [data.inventory, data.tasks]);

  const tasks = data.tasks.filter((task) => {
    if (!taskVisible(task, showArchived)) return false;
    if (filters.size > 0 && filters.size < TASK_STATUSES.length && !filters.has(task.status))
      return false;
    if (projectFilter !== "all" && task.projectId !== projectFilter) return false;
    if (runtimeFilter !== "all" && task.selection.runtime !== runtimeFilter) return false;
    if (query && !`${task.title} ${task.prompt}`.toLowerCase().includes(query.toLowerCase()))
      return false;
    return true;
  });

  const selection = useTaskSelection(tasks, setFeedback, setActionError, data.refresh);

  return (
    <div className="stack">
      <PageHeader
        title="Tasks"
        subtitle="Every task, across your projects"
        actions={
          <button type="button" className="primary project-action" onClick={newTask}>
            <UiIcon name="plus" size={17} />
            New task
          </button>
        }
      />
      {drafts.map((draft) => (
        <DraftCard
          key={draft.projectId}
          noun="task"
          draft={{ title: draft.title, where: draft.projectName }}
          onResume={() => onResumeDraft(draft.projectId)}
          onDiscard={() => onDiscardDraft(draft)}
        />
      ))}
      <Panel>
        <div className="task-filter-toolbar">
          <div className="task-search-box">
            <UiIcon name="search" size={16} />
            <input
              placeholder="Search tasks…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Search tasks"
            />
          </div>
          <select
            value={projectFilter}
            onChange={(event) => setProjectFilter(event.target.value)}
            aria-label="Filter by project"
            className="task-toolbar-select"
          >
            <option value="all">All projects</option>
            {data.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          <select
            value={runtimeFilter}
            onChange={(event) => setRuntimeFilter(event.target.value)}
            aria-label="Filter by runtime"
            className="task-toolbar-select"
          >
            <option value="all">All runtimes</option>
            {runtimeOptions.map((runtime) => (
              <option key={runtime} value={runtime}>
                {runtimeProviderInfo(runtime).label}
              </option>
            ))}
          </select>
          <TaskStatusFilter selected={filters} onChange={setFilters} />
          <span className="task-toolbar-divider" />
          <label className="checkbox show-archived">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(event) => setShowArchived(event.target.checked)}
            />
            Show archived
          </label>
          <span className="task-total">{tasks.length} tasks</span>
        </div>
        <ErrorText error={actionError} onDismiss={() => setActionError(null)} />
        {feedback ? (
          <p className="notice small" role="status">
            {feedback}
          </p>
        ) : null}
        {selection.bar}
        {tasks.length === 0 ? (
          <EmptyState>
            <span>
              {projects.length === 0
                ? "Create a project to start your first task."
                : data.tasks.length === 0
                  ? "No tasks yet. Create your first task."
                  : "No tasks match your filters."}
            </span>
            <br />
            {projects.length === 0 ? (
              <button type="button" className="primary" onClick={() => setAddingProject(true)}>
                Create project
              </button>
            ) : data.tasks.length === 0 ? (
              <button type="button" className="primary" onClick={newTask}>
                New task
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setFilters(new Set());
                  setQuery("");
                  setProjectFilter("all");
                  setRuntimeFilter("all");
                }}
              >
                Clear filters
              </button>
            )}
          </EmptyState>
        ) : (
          <table className="table task-list-table">
            <thead>
              <tr>
                {selection.headerBox}
                <th>Task</th>
                <th>Project</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => {
                const project = data.projects.find((entry) => entry.id === task.projectId);
                return (
                  <tr key={task.id} className={selection.rowClass(task)}>
                    {selection.rowBox(task)}
                    <td>
                      <button
                        type="button"
                        className="task-list-title"
                        onClick={() => navigate({ name: "task", id: task.id })}
                      >
                        <span className="task-list-icon">
                          <UiIcon name="agents" size={17} />
                        </span>
                        <span>
                          <span className="row wrap">
                            <strong>{task.title}</strong>
                            {task.archivedAt ? (
                              <span className="badge badge-muted">Archived</span>
                            ) : null}
                          </span>
                          <small className="muted">
                            {task.lastResultSummary ?? truncate(task.prompt, 110)}
                          </small>
                        </span>
                      </button>
                    </td>
                    <td>
                      <span className="row task-project-cell">
                        <UiIcon name="folder" size={15} />
                        {project?.name ?? task.projectId}
                      </span>
                    </td>
                    <td>
                      <TaskStatusBadge
                        status={task.status}
                        needs={data.needs[task.id]}
                        held={data.held[task.id]}
                      />
                    </td>
                    <td>
                      <div className="row end">
                        <span className="muted small task-updated">
                          {formatTime(task.updatedAt)}
                        </span>
                        <button
                          type="button"
                          className="ghost icon-button"
                          title="Open task"
                          aria-label={`Open ${task.title}`}
                          onClick={() => navigate({ name: "task", id: task.id })}
                        >
                          <UiIcon name="open" size={14} />
                        </button>
                        <TaskActionsMenu
                          task={task}
                          busy={actionBusyId === task.id}
                          onArchive={async (target) => {
                            setActionBusyId(target.id);
                            setActionError(null);
                            try {
                              await api.archiveTask(target.id);
                              setFeedback("Task archived.");
                              data.refresh();
                            } catch (caught) {
                              setActionError(errorMessage(caught));
                            } finally {
                              setActionBusyId(null);
                            }
                          }}
                          onUnarchive={async (target) => {
                            setActionBusyId(target.id);
                            setActionError(null);
                            try {
                              await api.unarchiveTask(target.id);
                              setFeedback("Task unarchived.");
                              data.refresh();
                            } catch (caught) {
                              setActionError(errorMessage(caught));
                            } finally {
                              setActionBusyId(null);
                            }
                          }}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panel>
      {projectPrompt ? (
        <Modal title="Create a project first" onClose={() => setProjectPrompt(false)}>
          <p>
            Tasks belong to projects. Create or import a project before starting your first task.
          </p>
          <div className="row end">
            <button type="button" onClick={() => setProjectPrompt(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                setProjectPrompt(false);
                setAddingProject(true);
              }}
            >
              Create project
            </button>
          </div>
        </Modal>
      ) : null}
      {addingProject ? (
        <ProjectModal
          onCancel={() => setAddingProject(false)}
          onCreated={(project) => {
            setAddingProject(false);
            data.refresh();
            onNewTask(project);
          }}
        />
      ) : null}
    </div>
  );
}
