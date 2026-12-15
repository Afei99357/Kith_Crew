import {
  builtInKind,
  type GitStatus,
  type Project,
  type Skill,
  type SkillDetail,
  type SkillList,
} from "@kith/contracts";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api.js";
import { AgentSettings } from "../components/AgentSettings.js";
import { CodeSnippet } from "../components/CodeSnippet.js";
import { UiIcon } from "../components/Icons.js";
import { LinearSettings } from "../components/LinearSettings.js";
import { PageHeader } from "../components/PageHeader.js";
import { ProjectSettingsPanel } from "../components/ProjectSettingsPanel.js";
import { Tabs } from "../components/Tabs.js";
import { TaskActionsMenu } from "../components/TaskActionsMenu.js";
import { useTaskSelection } from "../components/TaskSelection.js";
import { WebhookSettings } from "../components/WebhookSettings.js";
import { WorkflowsPanel } from "../components/WorkflowsPanel.js";
import { WorktreesSettings } from "../components/WorktreesSettings.js";
import { DirectoryPicker } from "../DirectoryPicker.js";
import { ProjectModal } from "../forms.js";
import { SkillEditor, type SkillFormValue, SkillImporter } from "../SkillEditor.js";
import { taskVisible } from "../taskFilters.js";
import type { Navigate, PageProps, ProjectTab, View } from "../types.js";
import { EmptyState, ErrorText, formatTime, Panel, TaskStatusBadge } from "../ui.js";
import {
  BUILT_IN_BADGE,
  BUILT_IN_OFF_BADGE,
  BUILT_IN_TASK_BADGE,
  BUILT_IN_TASK_OFF_BADGE,
  pageDefaultIds,
  rolesLabel,
} from "./Skills.js";

export function ProjectsPage({ data, navigate }: PageProps) {
  const [adding, setAdding] = useState(false);

  return (
    <div className="stack">
      <PageHeader
        title="Projects"
        subtitle="Repositories available to Kith"
        actions={
          <button type="button" className="primary" onClick={() => setAdding(true)}>
            Add project
          </button>
        }
      />
      <Panel>
        {data.projects.length === 0 ? (
          <EmptyState>
            No projects yet. Create a new repository or import an existing one.
          </EmptyState>
        ) : (
          <div className="card-grid">
            {data.projects.map((project) => {
              const projectTasks = data.tasks.filter(
                (task) => task.projectId === project.id && !task.archivedAt,
              );
              return (
                <button
                  type="button"
                  key={project.id}
                  className="card"
                  onClick={() => navigate({ name: "project", id: project.id })}
                >
                  <strong>
                    {project.name}
                    {project.folderMissing ? (
                      <span className="badge badge-warn folder-missing-badge">Folder missing</span>
                    ) : null}
                  </strong>
                  <code className="muted">{project.canonicalPath}</code>
                  <span className="muted">
                    {projectTasks.length} task(s) · base {project.baseRef ?? "unborn"}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </Panel>
      {adding ? (
        <ProjectModal
          onCreated={(project) => {
            setAdding(false);
            data.refresh();
            navigate({ name: "project", id: project.id });
          }}
          onCancel={() => setAdding(false)}
        />
      ) : null}
    </div>
  );
}

/** A project's header buttons: start a task, or make a page that reads this project. */
export function ProjectActions({
  project,
  onNewTask,
  navigate,
}: {
  project: Project;
  onNewTask: (project: Project) => void;
  navigate: Navigate;
}) {
  const missing = project.folderMissing ? "The project folder no longer exists" : undefined;
  return (
    <>
      <button
        type="button"
        className="primary project-action"
        disabled={project.folderMissing}
        title={missing}
        onClick={() => onNewTask(project)}
      >
        <UiIcon name="plus" size={17} />
        New task
      </button>
      <button
        type="button"
        className="project-action"
        disabled={project.folderMissing}
        title={missing}
        onClick={() => navigate({ name: "page-new", projectId: project.id })}
      >
        <UiIcon name="plus" size={17} />
        New page
      </button>
    </>
  );
}

export function ProjectDetail({
  data,
  navigate,
  view,
  onNewTask,
}: PageProps & {
  view: Extract<View, { name: "project" }>;
  onNewTask: (project: Project) => void;
}) {
  const projectId = view.id;
  const project = data.projects.find((entry) => entry.id === projectId) ?? null;
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [skills, setSkills] = useState<SkillList | null>(null);
  const [skillQuery, setSkillQuery] = useState("");
  const [skillDefaults, setSkillDefaults] = useState<string[]>(project?.skillDefaults ?? []);
  const [pageSkillIds, setPageSkillIds] = useState<string[] | null>(project?.pageSkillIds ?? null);
  // Every skill of the project, whatever the search shows: the built-in ones count as the pages
  // default until the project sets its own.
  const [allSkills, setAllSkills] = useState<Skill[]>([]);
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillEditor, setSkillEditor] = useState<SkillDetail | "new" | null>(null);
  const [skillImportOpen, setSkillImportOpen] = useState(false);
  const [skillBrowseOpen, setSkillBrowseOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showArchivedTasks, setShowArchivedTasks] = useState(false);
  const [taskActionBusyId, setTaskActionBusyId] = useState<string | null>(null);
  const [taskFeedback, setTaskFeedback] = useState<string | null>(null);
  const [projectTab, setProjectTab] = useState<ProjectTab>(view.tab ?? "overview");
  // Every navigation here is a new view object, so a link to a tab opens it even when already on this page.
  useEffect(() => {
    if (view.tab) setProjectTab(view.tab);
  }, [view]);

  const initializedProject = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: search is refreshed by the input handler
  useEffect(() => {
    if (!project || initializedProject.current === project.id) return;
    initializedProject.current = project.id;
    setSkillDefaults(project.skillDefaults ?? []);
    setPageSkillIds(project.pageSkillIds ?? null);
    api
      .gitStatus(project.id)
      .then((result) => {
        setGitStatus(result.status);
        setInstructions(result.instructions);
      })
      .catch((caught) => setError(errorMessage(caught)));
    api
      .projectSkills(project.id, skillQuery)
      .then(setSkills)
      .catch((caught) => setError(errorMessage(caught)));
    api
      .projectSkills(project.id)
      .then((list) => setAllSkills(list.skills))
      .catch((caught) => setError(errorMessage(caught)));
  }, [project]);

  const selection = useTaskSelection(
    data.tasks.filter(
      (task) => task.projectId === project?.id && taskVisible(task, showArchivedTasks),
    ),
    setTaskFeedback,
    setError,
    data.refresh,
  );
  if (!project) return <EmptyState>Project not found.</EmptyState>;
  const projectTasks = data.tasks.filter((task) => task.projectId === project.id);
  const tasks = projectTasks.filter((task) => taskVisible(task, showArchivedTasks));

  const initializeGit = async () => {
    setBusy(true);
    try {
      await api.gitInit(project.id, true);
      const status = await api.gitStatus(project.id);
      setGitStatus(status.status);
      data.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const question = project.folderMissing
      ? `Remove ${project.name}? Its folder no longer exists, so its tasks and their worktrees are removed too.`
      : `Remove ${project.name} from the dashboard? Local files are not deleted.`;
    if (!window.confirm(question)) return;
    try {
      await api.removeProject(project.id);
      data.refresh();
      navigate({ name: "projects" });
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  return (
    <div className="stack project-detail">
      <PageHeader
        className="project-header"
        icon={<UiIcon name="folder" size={34} />}
        title={project.name}
        subtitle={project.canonicalPath}
        breadcrumb={
          <>
            <button
              type="button"
              className="link crumb-link"
              onClick={() => navigate({ name: "projects" })}
            >
              Projects
            </button>
            <UiIcon name="chevron" size={13} className="crumb-separator" />
            <span>{project.name}</span>
          </>
        }
        actions={<ProjectActions project={project} onNewTask={onNewTask} navigate={navigate} />}
      />

      <ErrorText error={error} onDismiss={() => setError(null)} />

      {project.folderMissing ? (
        <div className="folder-missing" role="alert">
          <span>
            This project's folder no longer exists, so no new tasks can start here. If you moved it,
            remove this project and import it again from the new location.
          </span>
          <button type="button" className="danger" onClick={() => void remove()}>
            Remove project
          </button>
        </div>
      ) : null}

      <Tabs
        ariaLabel="Project sections"
        active={projectTab}
        onChange={setProjectTab}
        tabs={[
          { id: "overview", label: "Overview", icon: <UiIcon name="overview" size={16} /> },
          {
            id: "tasks",
            label: "Tasks",
            icon: <UiIcon name="tasks" size={16} />,
            badge: data.tasks.filter((task) => task.projectId === project.id && !task.archivedAt)
              .length,
          },
          { id: "workflows", label: "Workflows", icon: <UiIcon name="layers" size={16} /> },
          { id: "agents", label: "Agents", icon: <UiIcon name="agents" size={16} /> },
          { id: "worktrees", label: "Worktrees", icon: <UiIcon name="worktree" size={16} /> },
          { id: "webhooks", label: "Integrations", icon: <UiIcon name="webhooks" size={16} /> },
          { id: "skills", label: "Skills", icon: <UiIcon name="skills" size={16} /> },
          { id: "settings", label: "Settings", icon: <UiIcon name="settings" size={16} /> },
        ]}
      />

      <div className={projectTab === "overview" ? "" : "tab-hidden"}>
        <Panel title="Repository">
          {gitStatus ? (
            <div className="kv">
              <span>Git</span>
              <code>{gitStatus.isGitRepo ? "repository" : "not initialized"}</code>
              <span>Branch</span>
              <code>{gitStatus.branch ?? "unborn / detached"}</code>
              <span>HEAD</span>
              <code>{gitStatus.headSha?.slice(0, 12) ?? "none"}</code>
              <span>Status</span>
              <code>
                {gitStatus.dirty
                  ? `dirty (${gitStatus.changedCount} changed, ${gitStatus.untrackedCount} untracked)`
                  : "clean"}
              </code>
              <span>Common dir</span>
              <code>{gitStatus.gitCommonDir ?? "—"}</code>
            </div>
          ) : (
            <p className="muted">Checking repository…</p>
          )}
          {gitStatus && !gitStatus.isGitRepo ? (
            <p className="muted small">
              Not a Git repository: tasks work in this folder, where Kith keeps no copy. An isolated
              workspace needs Git; initializing it makes one possible, and your files stay as they
              are.
            </p>
          ) : null}
          {!gitStatus?.isGitRepo || !gitStatus?.headSha ? (
            <button type="button" className="ghost" disabled={busy} onClick={initializeGit}>
              Initialize Git + initial commit
            </button>
          ) : null}
        </Panel>
      </div>

      <div className={projectTab === "settings" ? "" : "tab-hidden"}>
        <ProjectSettingsPanel project={project} onChanged={data.refresh} onRemove={remove} />
      </div>

      <div className={projectTab === "agents" ? "" : "tab-hidden"}>
        <AgentSettings
          key={`${project.id}:${view.provider ?? ""}`}
          initialProvider={view.provider}
          project={project}
          inventory={data.inventory}
          onChanged={data.refresh}
        />
      </div>

      <div className={projectTab === "worktrees" ? "" : "tab-hidden"}>
        <WorktreesSettings
          project={project}
          onChanged={data.refresh}
          onOpenTask={(taskId) => navigate({ name: "task", id: taskId })}
        />
      </div>

      <div className={projectTab === "workflows" ? "" : "tab-hidden"}>
        <WorkflowsPanel project={project} data={data} navigate={navigate} />
      </div>

      <div className={projectTab === "webhooks" ? "" : "tab-hidden"}>
        <div className="stack">
          <LinearSettings project={project} />
          <WebhookSettings project={project} onChanged={data.refresh} />
        </div>
      </div>

      <Panel
        title="Skills"
        className={projectTab === "skills" ? "" : "tab-hidden"}
        actions={
          <div className="row">
            <button type="button" className="ghost" onClick={() => setSkillImportOpen(true)}>
              Import
            </button>
            <button type="button" className="primary" onClick={() => setSkillEditor("new")}>
              New skill
            </button>
          </div>
        }
      >
        <div className="stack">
          <p className="muted small">
            Global and project skills available to this project. Checked skills are preselected for
            new tasks and new pages, each list on its own. Kith copies selected skills into each
            task worktree or page; it does not execute skill scripts or modify global runtime
            configuration.
          </p>
          <div className="row">
            <input
              placeholder="Search skills by name or description…"
              value={skillQuery}
              onChange={(event) => {
                setSkillQuery(event.target.value);
                if (project) {
                  api
                    .projectSkills(project.id, event.target.value)
                    .then(setSkills)
                    .catch((caught) => setError(errorMessage(caught)));
                }
              }}
            />
            <button
              type="button"
              className="ghost"
              disabled={skillBusy}
              onClick={async () => {
                setSkillBusy(true);
                try {
                  setSkills(await api.projectSkills(project.id, skillQuery));
                } catch (caught) {
                  setError(errorMessage(caught));
                } finally {
                  setSkillBusy(false);
                }
              }}
            >
              Refresh
            </button>
          </div>
          {skills?.legacyUnmappedNames.length ? (
            <p className="warn-text">
              Legacy name-based selections could not be migrated:{" "}
              {skills.legacyUnmappedNames.join(", ")}. Select Kith-managed skills explicitly below.
            </p>
          ) : null}
          {skills ? (
            skills.skills.length === 0 ? (
              <EmptyState>No skills available. Create or import one.</EmptyState>
            ) : (
              <ProjectSkillList
                skills={skills.skills}
                taskDefaults={skillDefaults}
                pageDefaults={pageDefaultIds(pageSkillIds, allSkills)}
                busy={skillBusy}
                onToggle={async (which, skill, checked) => {
                  const current =
                    which === "tasks" ? skillDefaults : pageDefaultIds(pageSkillIds, allSkills);
                  const next = new Set(current);
                  if (checked) next.add(skill.id);
                  else next.delete(skill.id);
                  const ids = [...next];
                  if (which === "tasks") setSkillDefaults(ids);
                  else setPageSkillIds(ids);
                  setSkillBusy(true);
                  try {
                    if (which === "tasks")
                      setSkillDefaults((await api.setSkillDefaults(project.id, ids)).skillDefaults);
                    else
                      setPageSkillIds(
                        (await api.setPageSkillDefaults(project.id, ids)).pageSkillIds,
                      );
                    data.refresh();
                  } catch (caught) {
                    setError(errorMessage(caught));
                  } finally {
                    setSkillBusy(false);
                  }
                }}
                onEdit={async (skill) => {
                  setSkillBusy(true);
                  try {
                    if (skill.builtIn) {
                      const copy = await api.duplicateSkill(skill.id);
                      setSkills(await api.projectSkills(project.id, skillQuery));
                      setAllSkills((await api.projectSkills(project.id)).skills);
                      setSkillEditor(await api.getSkill(copy.id));
                    } else setSkillEditor(await api.getSkill(skill.id));
                  } catch (caught) {
                    setError(errorMessage(caught));
                  } finally {
                    setSkillBusy(false);
                  }
                }}
                onDelete={async (skill) => {
                  if (
                    !window.confirm(
                      `Delete skill "${skill.name}"? Existing task snapshots are kept.`,
                    )
                  )
                    return;
                  setSkillBusy(true);
                  try {
                    await api.deleteSkill(skill.id);
                    setSkills(await api.projectSkills(project.id, skillQuery));
                    setAllSkills((await api.projectSkills(project.id)).skills);
                    setSkillDefaults((current) => current.filter((id) => id !== skill.id));
                    setPageSkillIds((current) =>
                      current ? current.filter((id) => id !== skill.id) : current,
                    );
                    data.refresh();
                  } catch (caught) {
                    setError(errorMessage(caught));
                  } finally {
                    setSkillBusy(false);
                  }
                }}
              />
            )
          ) : (
            <p className="muted">Loading skills…</p>
          )}
        </div>
      </Panel>

      <Panel title="Native instructions" className={projectTab === "overview" ? "" : "tab-hidden"}>
        {instructions ? (
          <CodeSnippet title="AGENTS.md" text={instructions} copyLabel="Copy instructions" />
        ) : (
          <EmptyState>
            No AGENTS.md found. Native runtime instructions remain authoritative.
          </EmptyState>
        )}
      </Panel>

      <Panel
        title={`Tasks (${tasks.length})`}
        className={projectTab === "tasks" ? "" : "tab-hidden"}
        actions={
          <label className="checkbox show-archived">
            <input
              type="checkbox"
              checked={showArchivedTasks}
              onChange={(event) => setShowArchivedTasks(event.target.checked)}
            />
            Show archived
          </label>
        }
      >
        <ErrorText error={error} onDismiss={() => setError(null)} />
        {taskFeedback ? (
          <p className="notice small" role="status">
            {taskFeedback}
          </p>
        ) : null}
        {selection.bar}
        {tasks.length === 0 ? (
          <EmptyState>No tasks yet.</EmptyState>
        ) : (
          <table className="table project-task-table">
            <thead>
              <tr>
                {selection.headerBox}
                <th>Title</th>
                <th>Status</th>
                <th>Model</th>
                <th>Updated</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => (
                <tr key={task.id} className={selection.rowClass(task)}>
                  {selection.rowBox(task)}
                  <td>
                    <button
                      type="button"
                      className="link"
                      onClick={() => navigate({ name: "task", id: task.id })}
                    >
                      {task.title}
                    </button>
                    {task.archivedAt ? <span className="badge badge-muted">Archived</span> : null}
                  </td>
                  <td>
                    <TaskStatusBadge status={task.status} needs={data.needs[task.id]} />
                  </td>
                  <td>
                    <code>{task.selection.model ?? "default"}</code>
                  </td>
                  <td className="muted">{formatTime(task.updatedAt)}</td>
                  <td>
                    <TaskActionsMenu
                      task={task}
                      busy={taskActionBusyId === task.id}
                      onArchive={async (target) => {
                        setTaskActionBusyId(target.id);
                        setError(null);
                        try {
                          await api.archiveTask(target.id);
                          setTaskFeedback("Task archived.");
                          data.refresh();
                        } catch (caught) {
                          setError(errorMessage(caught));
                        } finally {
                          setTaskActionBusyId(null);
                        }
                      }}
                      onUnarchive={async (target) => {
                        setTaskActionBusyId(target.id);
                        setError(null);
                        try {
                          await api.unarchiveTask(target.id);
                          setTaskFeedback("Task unarchived.");
                          data.refresh();
                        } catch (caught) {
                          setError(errorMessage(caught));
                        } finally {
                          setTaskActionBusyId(null);
                        }
                      }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      {skillEditor ? (
        <SkillEditor
          title={skillEditor === "new" ? "New project skill" : `Edit ${skillEditor.name}`}
          initial={skillEditor === "new" ? null : skillEditor}
          onSave={async (value: SkillFormValue) => {
            if (skillEditor === "new") await api.createProjectSkill(project.id, value);
            else await api.updateSkill(skillEditor.id, value);
            setSkillEditor(null);
            setSkills(await api.projectSkills(project.id, skillQuery));
            data.refresh();
          }}
          onClose={() => setSkillEditor(null)}
        />
      ) : null}
      {skillImportOpen ? (
        <SkillImporter
          title="Import project skill"
          onBrowse={() => setSkillBrowseOpen(true)}
          onImport={async (path) => {
            await api.importProjectSkill(project.id, path);
            setSkillImportOpen(false);
            setSkills(await api.projectSkills(project.id, skillQuery));
          }}
          onClose={() => setSkillImportOpen(false)}
        />
      ) : null}
      {skillBrowseOpen ? (
        <DirectoryPicker
          title="Choose a skill folder"
          selectLabel="Use this folder"
          onSelect={(path) => {
            setSkillBrowseOpen(false);
            void api
              .importProjectSkill(project.id, path)
              .then(async () => {
                setSkillImportOpen(false);
                setSkills(await api.projectSkills(project.id, skillQuery));
              })
              .catch((caught) => setError(errorMessage(caught)));
          }}
          onClose={() => setSkillBrowseOpen(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * Project → Skills: each skill with two defaults, "preselect for new tasks" and "preselect for
 * new pages". A built-in skill says whether it is on for this project's pages and offers
 * Duplicate to edit instead of Edit.
 */
export function ProjectSkillList({
  skills,
  taskDefaults,
  pageDefaults,
  busy,
  onToggle,
  onEdit,
  onDelete,
}: {
  skills: Skill[];
  taskDefaults: string[];
  /** The skills ticked for new pages (`pageDefaultIds` over every skill of the project). */
  pageDefaults: string[];
  busy: boolean;
  onToggle: (which: "tasks" | "pages", skill: Skill, checked: boolean) => void;
  onEdit: (skill: Skill) => void;
  onDelete: (skill: Skill) => void;
}) {
  const pages = pageDefaults;
  return (
    <div className="skill-list">
      <div className="skill-list-head muted small">
        <span className="skill-default">New tasks</span>
        <span className="skill-default">New pages</span>
        <span>Skill</span>
      </div>
      {skills.map((skill) => (
        <div className="skill-row" key={skill.id}>
          <span className="skill-default">
            <input
              type="checkbox"
              aria-label={`Preselect ${skill.name} for new tasks`}
              title="Preselect for new tasks"
              disabled={busy}
              checked={taskDefaults.includes(skill.id)}
              onChange={(event) => onToggle("tasks", skill, event.target.checked)}
            />
          </span>
          <span className="skill-default">
            <input
              type="checkbox"
              aria-label={`Preselect ${skill.name} for new pages`}
              title="Preselect for new pages"
              disabled={busy}
              checked={pages.includes(skill.id)}
              onChange={(event) => onToggle("pages", skill, event.target.checked)}
            />
          </span>
          <span>
            <strong>{skill.name}</strong>
            <span className={`badge ${skill.scope === "project" ? "badge-info" : "badge-muted"}`}>
              {skill.scope}
            </span>
            {skill.builtIn ? (
              <span className="badge badge-info">
                {builtInKind(skill) === "tasks"
                  ? taskDefaults.includes(skill.id)
                    ? BUILT_IN_TASK_BADGE
                    : BUILT_IN_TASK_OFF_BADGE
                  : pages.includes(skill.id)
                    ? BUILT_IN_BADGE
                    : BUILT_IN_OFF_BADGE}
              </span>
            ) : null}
            <span className="muted"> — {skill.description}</span>
            <div className="muted small">{rolesLabel(skill.roles)}</div>
            <div className="muted small">
              <code>{skill.directory}</code>
            </div>
          </span>
          <div className="row end">
            <button
              type="button"
              className="ghost small"
              disabled={busy}
              onClick={() => onEdit(skill)}
            >
              {skill.builtIn ? "Duplicate to edit" : "Edit"}
            </button>
            <button
              type="button"
              className="danger ghost small"
              disabled={busy}
              onClick={() => onDelete(skill)}
            >
              Delete
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
