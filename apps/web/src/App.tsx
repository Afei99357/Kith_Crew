import type {
  EventEnvelope,
  Interaction,
  InteractionResponse,
  NeedItem,
  Page,
  Project,
  RuntimeInventory,
  Task,
  TaskWorkflow,
} from "@kith/contracts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, errorMessage } from "./api.js";
import { UnfinishedDraftModal } from "./components/DraftNotice.js";
import { Sidebar } from "./components/Sidebar.js";
import { InteractionModal } from "./InteractionModal.js";
import { type LeaveNewTask, NewTaskForm } from "./newTask/NewTaskForm.js";
import { taskFormForPage } from "./newTask/pageImport.js";
import { installOverflowTitles } from "./overflowTitle.js";
import {
  asksAboutPageDraft,
  pageDraftRevision,
  pageDraftSummary,
  readPageDraft,
  savePageDraft,
  subscribePageDrafts,
} from "./pageDraft.js";
import { Dashboard } from "./pages/Dashboard.js";
import { PageNewPage } from "./pages/PageNew.js";
import { listReloads, PagesPage } from "./pages/Pages.js";
import { PageView } from "./pages/PageView.js";
import { ProjectDetail, ProjectsPage } from "./pages/Projects.js";
import { SettingsPage } from "./pages/Settings.js";
import { SkillsPage } from "./pages/Skills.js";
import { TasksPage } from "./pages/Tasks.js";
import { TaskWorkspace } from "./pages/TaskWorkspace.js";
import { UsagePage } from "./pages/Usage.js";
import { WorkflowsPage } from "./pages/Workflows.js";
import {
  draftKey,
  hasSavedDraft,
  listTaskDrafts,
  readTaskDraft,
  saveTaskDraft,
  subscribeTaskDrafts,
  type TaskDraft,
  type TaskDraftSummary,
  taskDraftRevision,
  taskDraftTitle,
} from "./taskDraft.js";
import type { AppData, Navigate, View } from "./types.js";
import { useKithEvents } from "./useKithEvents.js";

export function App() {
  const [view, setView] = useState<View>(() => {
    // A link from chat (".../#task/<id>") opens that task.
    const linked = /^#task\/([\w-]+)$/.exec(window.location.hash)?.[1];
    if (linked) {
      window.history.replaceState(null, "", window.location.pathname);
      return { name: "task", id: linked };
    }
    // "Open ↗" on a page linked in the New task dialog (".../#page/<id>") opens that page.
    const page = /^#page\/([\w-]+)$/.exec(window.location.hash)?.[1];
    if (page) {
      window.history.replaceState(null, "", window.location.pathname);
      return { name: "page", id: page };
    }
    try {
      const stored = localStorage.getItem("kith.view");
      if (!stored) return { name: "dashboard" };
      const parsed = JSON.parse(stored) as View;
      // The old Resources page now lives in Settings.
      if ((parsed as { name?: string })?.name === "resources")
        return { name: "settings", tab: "resources" };
      if (parsed && typeof parsed === "object" && "name" in parsed) return parsed;
    } catch {
      /* ignore invalid persisted view */
    }
    return { name: "dashboard" };
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem("kith.sidebar.collapsed") === "true";
    } catch {
      return false;
    }
  });
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [projects, setProjects] = useState<AppData["projects"]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [inventory, setInventory] = useState<RuntimeInventory | null>(null);
  const [pending, setPending] = useState<Interaction[]>([]);
  const [needs, setNeeds] = useState<Record<string, NeedItem[]>>({});
  const needCount = Object.values(needs).reduce((sum, items) => sum + items.length, 0);
  const [held, setHeld] = useState<Record<string, string>>({});
  const [workflows, setWorkflows] = useState<TaskWorkflow[]>([]);
  const [eventsByTask, setEventsByTask] = useState<Map<string, EventEnvelope[]>>(new Map());
  const [streamGaps, setStreamGaps] = useState(0);
  /** Changes on each page event, so the Pages list loads again. */
  const [pagesRevision, setPagesRevision] = useState(0);
  /** The latest page event, so the open page reads itself again. */
  const [pageEvent, setPageEvent] = useState<EventEnvelope | null>(null);
  const [recent, setRecent] = useState<EventEnvelope[]>([]);
  const [interactionId, setInteractionId] = useState<string | null>(null);
  const [interactionBusy, setInteractionBusy] = useState(false);
  const [interactionError, setInteractionError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshTimer = useRef<number | null>(null);

  // Cut-off selects, inputs and textareas show their full value on hover.
  useEffect(() => installOverflowTitles(), []);

  // Dropdowns (a <details data-dropdown>) close when you click or tap outside them, or press Esc.
  useEffect(() => {
    // Esc also returns focus to the dropdown's button when focus was inside it.
    const closeOthers = (target: EventTarget | null, restoreFocus = false) => {
      for (const dropdown of document.querySelectorAll<HTMLDetailsElement>(
        "details[data-dropdown][open]",
      ))
        if (!(target instanceof Node && dropdown.contains(target))) {
          const hadFocus = dropdown.contains(document.activeElement);
          dropdown.open = false;
          if (restoreFocus && hadFocus) dropdown.querySelector("summary")?.focus();
        }
    };
    const onPointer = (event: PointerEvent) => closeOthers(event.target);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeOthers(null, true);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  const loadCore = useCallback(async () => {
    try {
      const [nextProjects, nextTasks, nextPending, nextWorkflows, nextHeld, nextNeeds] =
        await Promise.all([
          api.projects(),
          api.tasks(),
          api.interactions("pending"),
          api.allWorkflows().catch(() => [] as TaskWorkflow[]),
          api.waiting().catch(() => ({}) as Record<string, string>),
          api.needs().catch(() => ({}) as Record<string, NeedItem[]>),
        ]);
      setNeeds(nextNeeds);
      setHeld(nextHeld);
      setProjects(nextProjects);
      setTasks(nextTasks);
      setPending(nextPending);
      setWorkflows(nextWorkflows);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, []);

  const loadInventory = useCallback(async () => {
    try {
      setInventory(await api.runtimes());
    } catch {
      /* inventory is optional until discovery succeeds */
    }
  }, []);

  useEffect(() => {
    void loadCore();
    void loadInventory();
    const coreTimer = window.setInterval(() => void loadCore(), 4000);
    const inventoryTimer = window.setInterval(() => void loadInventory(), 60000);
    return () => {
      window.clearInterval(coreTimer);
      window.clearInterval(inventoryTimer);
    };
  }, [loadCore, loadInventory]);

  useEffect(() => {
    try {
      // A confirmation is shown once, not again after a reload.
      localStorage.setItem(
        "kith.view",
        JSON.stringify(view.name === "workflows" ? { name: view.name, id: view.id } : view),
      );
    } catch {
      /* view persistence is best effort */
    }
  }, [view]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void loadCore();
    }, 400);
  }, [loadCore]);

  const onEvent = (event: EventEnvelope) => {
    const noisy = new Set([
      "agent.message.delta",
      "agent.message.completed",
      "agent.reasoning.delta",
      "agent.tool.started",
      "agent.tool.completed",
      "process.output",
      "agent.turn.started",
      "agent.turn.completed",
      "message.queued",
      "message.delivered",
      "skills.provisioned",
      "skills.unprovisioned",
      "verification.started",
    ]);
    if (!noisy.has(event.type)) {
      setRecent((previous) => [...previous.slice(-400), event]);
    }
    if (event.taskId) {
      setEventsByTask((previous) => {
        const next = new Map(previous);
        const list = next.get(event.taskId!) ?? [];
        next.set(event.taskId!, [...list.slice(-800), event]);
        return next;
      });
    }
    if (event.type.startsWith("page.")) {
      if (listReloads(event.type)) setPagesRevision((count) => count + 1);
      setPageEvent(event);
    }
    if (
      event.type.startsWith("task.") ||
      event.type.startsWith("interaction.") ||
      event.type.startsWith("workflow.") ||
      event.type.startsWith("project.") ||
      event.type === "agent.turn.completed" ||
      event.type === "agent.turn.failed"
    ) {
      scheduleRefresh();
    }
  };
  const { connected } = useKithEvents(onEvent, () => {
    // The stream may have missed events: open pages catch up from their watermark.
    setStreamGaps((count) => count + 1);
    scheduleRefresh();
  });

  // Waiting requests never open by themselves: the dashboard's Needs attention lists them (with
  // their task, step and agent) and the asking task's page shows them in place.

  const interaction = useMemo(
    () => pending.find((entry) => entry.id === interactionId) ?? null,
    [pending, interactionId],
  );

  const respond = async (response: InteractionResponse) => {
    if (!interaction) return;
    setInteractionBusy(true);
    setInteractionError(null);
    try {
      await api.respond(interaction.id, response);
      setInteractionId(null);
      await loadCore();
    } catch (caught) {
      setInteractionError(errorMessage(caught));
    } finally {
      setInteractionBusy(false);
    }
  };

  const refresh = useCallback(() => {
    void loadCore();
    void loadInventory();
  }, [loadCore, loadInventory]);

  useEffect(() => {
    try {
      localStorage.setItem("kith.sidebar.collapsed", String(sidebarCollapsed));
    } catch {
      /* ignore unavailable storage */
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileSidebarOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const leaveTaskForm = useRef<LeaveNewTask>(null);
  const taskFormId = useRef(0);
  const [taskForm, setTaskForm] = useState<{
    id: number;
    projectId?: string;
    project?: Project;
    draft?: TaskDraft;
    /** "Work on this →" on a page: the dialog opens with this page version imported. */
    page?: { pageId: string; version: number };
  } | null>(null);
  useSyncExternalStore(subscribeTaskDrafts, taskDraftRevision);
  const [draftAction, setDraftAction] = useState<{
    draft: TaskDraftSummary;
    startOver: boolean;
  } | null>(null);
  const drafts = taskForm
    ? []
    : listTaskDrafts(projects).map((draft) => ({
        projectId: draft.projectId,
        projectName: projects.find((project) => project.id === draft.projectId)!.name,
        title: taskDraftTitle(draft),
      }));
  const taskFormProjects =
    taskForm?.project && !projects.some((project) => project.id === taskForm.project?.id)
      ? [...projects, taskForm.project]
      : projects;

  const leave = useCallback((action: () => void) => {
    if (leaveTaskForm.current) leaveTaskForm.current(action);
    else action();
  }, []);
  const closeTaskForm = () => leave(() => setTaskForm(null));
  const openNewTask = (project?: Project) => {
    leave(() => {
      const existing = project ? drafts.find((draft) => draft.projectId === project.id) : drafts[0];
      if (existing) {
        setDraftAction({ draft: existing, startOver: true });
        return;
      }
      setTaskForm({ id: ++taskFormId.current, projectId: project?.id, project });
    });
  };
  /** The page's project when Kith still has it, else the dialog's usual default. */
  const workOnPage = (page: Page, n: number) =>
    leave(() => {
      const form = taskFormForPage(page, n);
      const known = projects.some(
        (project) => project.id === form.projectId && !project.folderMissing,
      );
      setTaskForm({
        id: ++taskFormId.current,
        ...(known ? { projectId: form.projectId } : {}),
        page: form.page,
      });
    });
  const resumeDraft = (projectId: string) => {
    const project = projects.find((item) => item.id === projectId);
    const draft = readTaskDraft(draftKey(projectId));
    if (!project || project.folderMissing || !draft || !hasSavedDraft(draft, project)) return;
    setDraftAction(null);
    setTaskForm({ id: ++taskFormId.current, draft });
    setMobileSidebarOpen(false);
  };
  const confirmDiscard = () => {
    if (!draftAction) return;
    const { draft, startOver } = draftAction;
    saveTaskDraft(draftKey(draft.projectId), null);
    setDraftAction(null);
    if (startOver) setTaskForm({ id: ++taskFormId.current, projectId: draft.projectId });
  };

  // Counts navigations, so choosing the page you are on (e.g. Workflows in the sidebar while a
  // workflow is open) starts that page fresh.
  const [navigations, setNavigations] = useState(0);
  const go: Navigate = useCallback((next) => {
    setTaskForm(null);
    setNavigations((count) => count + 1);
    setView(next);
    setMobileSidebarOpen(false);
    window.scrollTo({ top: 0 });
  }, []);

  // The New page screen's draft: one at a time, like a project's task draft.
  useSyncExternalStore(subscribePageDrafts, pageDraftRevision);
  const [pageDraftAction, setPageDraftAction] = useState<{
    startOver: boolean;
    /** The New page to open once the draft is discarded. */
    next?: View;
  } | null>(null);
  const storedPageDraft = readPageDraft();
  const pageDraft =
    storedPageDraft && view.name !== "page-new"
      ? pageDraftSummary(storedPageDraft, projects)
      : undefined;
  const navigate: Navigate = useCallback(
    (next) =>
      leave(() => {
        if (asksAboutPageDraft(next, readPageDraft() !== null))
          setPageDraftAction({ startOver: true, next });
        else go(next);
      }),
    [go, leave],
  );
  const resumePageDraft = () => {
    setPageDraftAction(null);
    navigate({ name: "page-new", resume: true });
  };
  const confirmPageDraftDiscard = () => {
    const next = pageDraftAction?.next;
    savePageDraft(null);
    setPageDraftAction(null);
    if (pageDraftAction?.startOver && next) navigate(next);
  };

  const data: AppData = {
    projects,
    tasks,
    inventory,
    pending,
    needs,
    held,
    workflows,
    eventsByTask,
    streamGaps,
    recent,
    connected,
    refresh,
  };

  return (
    <div className={`app-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <Sidebar
        view={view}
        navigate={navigate}
        draft={drafts[0]}
        onResumeDraft={resumeDraft}
        pageDraft={pageDraft}
        onResumePageDraft={resumePageDraft}
        projects={projects}
        runningWorkflows={workflows.filter((workflow) => workflow.state === "running").length}
        connected={connected}
        collapsed={sidebarCollapsed}
        mobileOpen={mobileSidebarOpen}
        onToggleCollapsed={() => setSidebarCollapsed((value) => !value)}
        onCloseMobile={() => setMobileSidebarOpen(false)}
      />
      {mobileSidebarOpen ? (
        <button
          type="button"
          className="sidebar-scrim"
          aria-label="Close navigation"
          onClick={() => setMobileSidebarOpen(false)}
        />
      ) : null}

      <div className="app-main">
        <div className="mobile-bar">
          <button
            type="button"
            className="ghost mobile-menu"
            aria-label="Open navigation"
            onClick={() => setMobileSidebarOpen(true)}
          >
            ☰
          </button>
          <button type="button" className="brand" onClick={() => navigate({ name: "dashboard" })}>
            <span className="brand-mark">K</span>
            <span>Kith Crew</span>
          </button>
          {needCount > 0 ? (
            <button
              type="button"
              className="attention"
              onClick={() => navigate({ name: "dashboard" })}
            >
              {needCount}
            </button>
          ) : null}
        </div>

        <main className="content" id="main-content">
          {error ? <p className="error-text">{error}</p> : null}
          {view.name === "dashboard" ? <Dashboard data={data} navigate={navigate} /> : null}
          {view.name === "projects" ? <ProjectsPage data={data} navigate={navigate} /> : null}
          {view.name === "project" ? (
            <ProjectDetail data={data} navigate={navigate} view={view} onNewTask={openNewTask} />
          ) : null}
          {view.name === "tasks" ? (
            <TasksPage
              key={(view.filters ?? []).join(",")}
              data={data}
              navigate={navigate}
              initialFilters={view.filters}
              onNewTask={openNewTask}
              drafts={drafts}
              onResumeDraft={resumeDraft}
              onDiscardDraft={(draft) => setDraftAction({ draft, startOver: false })}
            />
          ) : null}
          {view.name === "task" ? (
            <TaskWorkspace
              // A new page for each task: nothing typed or shown for one task carries to another.
              key={view.id}
              data={data}
              navigate={navigate}
              taskId={view.id}
              onOpenInteraction={(next) => setInteractionId(next.id)}
              onDuplicate={(draft) => leave(() => setTaskForm({ id: ++taskFormId.current, draft }))}
            />
          ) : null}
          {view.name === "pages" ? (
            <PagesPage
              data={data}
              navigate={navigate}
              revision={pagesRevision}
              draft={pageDraft}
              onResumeDraft={resumePageDraft}
              onDiscardDraft={() => setPageDraftAction({ startOver: false })}
            />
          ) : null}
          {view.name === "page-new" ? (
            <PageNewPage
              key={navigations}
              data={data}
              navigate={navigate}
              projectId={view.projectId}
              request={view.request}
            />
          ) : null}
          {view.name === "page" ? (
            <PageView
              key={view.id}
              data={data}
              navigate={navigate}
              pageId={view.id}
              section={view.section}
              pageEvent={pageEvent}
              onWorkOnThis={workOnPage}
            />
          ) : null}
          {view.name === "usage" ? <UsagePage data={data} navigate={navigate} /> : null}
          {view.name === "workflows" ? (
            <WorkflowsPage
              key={navigations}
              data={data}
              navigate={navigate}
              workflowId={view.id}
              notice={view.notice}
            />
          ) : null}
          {view.name === "skills" ? <SkillsPage data={data} navigate={navigate} /> : null}
          {view.name === "settings" ? (
            <SettingsPage
              key={`${view.provider ?? view.tab ?? ""}:${view.library ?? ""}`}
              data={data}
              navigate={navigate}
              provider={view.provider}
              initialTab={view.tab}
              library={view.library}
            />
          ) : null}
        </main>
      </div>

      {draftAction ? (
        <UnfinishedDraftModal
          noun="task"
          draft={{ title: draftAction.draft.title, where: draftAction.draft.projectName }}
          startOver={draftAction.startOver}
          onCancel={() => setDraftAction(null)}
          onResume={() => resumeDraft(draftAction.draft.projectId)}
          onDiscard={confirmDiscard}
        />
      ) : null}
      {pageDraftAction && storedPageDraft ? (
        <UnfinishedDraftModal
          noun="page"
          draft={pageDraftSummary(storedPageDraft, projects)}
          startOver={pageDraftAction.startOver}
          onCancel={() => setPageDraftAction(null)}
          onResume={resumePageDraft}
          onDiscard={confirmPageDraftDiscard}
        />
      ) : null}

      {taskForm ? (
        <div className="modal-backdrop task-creation-backdrop">
          <div className="modal modal-wide" role="dialog" aria-label="New task">
            <button
              type="button"
              className="ghost modal-close"
              aria-label="Close"
              onClick={closeTaskForm}
            >
              ✕
            </button>
            <NewTaskForm
              key={taskForm.id}
              projects={taskFormProjects}
              inventory={inventory}
              defaultProjectId={taskForm.projectId}
              initialDraft={taskForm.draft}
              initialPage={taskForm.page}
              leaveRef={leaveTaskForm}
              onCreated={(next) => {
                refresh();
                go(next);
              }}
              onNavigate={navigate}
              onCancel={closeTaskForm}
              onDiscard={(projectId) =>
                setTaskForm({
                  id: ++taskFormId.current,
                  projectId,
                  project: taskForm.project,
                })
              }
            />
          </div>
        </div>
      ) : null}
      {interaction ? (
        <InteractionModal
          interaction={interaction}
          busy={interactionBusy}
          error={interactionError}
          onRespond={respond}
          onClose={() => setInteractionId(null)}
        />
      ) : null}
    </div>
  );
}
