import type {
  LinearIssue,
  PermissionLevel,
  Project,
  ProjectAgent,
  ProviderModelDefault,
  RuntimeInventory,
  RuntimeName,
  RuntimeProfile,
  RuntimeSelection,
  Skill,
  Task,
  TaskAttachment,
  TaskAttachmentPages,
  TaskWorkflow,
  WorkerModel,
} from "@kith/contracts";
import {
  DEFAULT_TASK_TIMEOUT_MINUTES,
  findLoop,
  OFFERED_PROVIDERS,
  usableHelperRows,
} from "@kith/contracts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, errorMessage } from "../api.js";
import { useAutosave } from "../autosave.js";
import { filterInventory, useModelAccess } from "../components/AvailableModels.js";
import { helperSaveState } from "../components/HelperAgentRows.js";
import { ADVANCED_DEFAULTS, type AdvancedKey, defaultSelection } from "../forms.js";
import { installationDefault, selectionModels } from "../openCode.js";
import type { TaskPlace } from "../permissions.js";
import { defaultEffort, reasoningOptions } from "../reasoning.js";
import { attachmentRequest } from "../TaskAttachments.js";
import { hasDraftContent, leadForAgents, type TaskDraft } from "../taskDraft.js";
import type { View } from "../types.js";
import { changedFromProject, type NewTaskSettings, type ProjectDefaults } from "./changed.js";
import type { RowText } from "./ImportedTaskRows.js";
import {
  defaultWorkflowName,
  type ImportedTask,
  mergeRunsAfter,
  type RunsAfter,
  recommendWorkflow,
  runsAfterFromIssues,
  sharedOf,
  TYPED_TASK_ID,
  toWorkflowItems,
  withoutRow,
} from "./importOrder.js";
import {
  cutSection,
  descriptionHint,
  type FolderCheck,
  firstImport,
  folderPlace,
  hasImportablePages,
  type LinkedPage,
  pageBlock,
  pageCreateInput,
  pageFenceIntact,
  pageTextIssue,
  projectSuggestions,
  putBackBlock,
  removePageBlock,
  retick,
  sectionsParam,
  toggleSection,
} from "./pageImport.js";
import { clampStep, isolatedAvailable, type NewTaskStep, projectCheck, stepGate } from "./steps.js";
import { useTaskDraftSession } from "./useTaskDraftSession.js";

/** Runtimes in Kith's provider order (the order a turned-off helper's replacement is chosen). */
function inProviderOrder<T extends string>(runtimes: T[]): T[] {
  return OFFERED_PROVIDERS.map((provider) => provider.id as string).filter((id): id is T =>
    runtimes.includes(id as T),
  );
}

/**
 * Where to go after Create: a workflow opens on the Workflows page with a confirmation,
 * several separate tasks go to the task list, and one task opens its own page.
 */
export function createdView(created: CreatedTasks, keys: string[], allLinear: boolean): View {
  const { tasks, workflow } = created;
  if (workflow)
    return {
      name: "workflows",
      id: workflow.id,
      notice: `Created workflow "${workflow.name}" with ${tasks.length} tasks${allLinear ? " from Linear" : ""} (${keys.join(", ")}).`,
    };
  const [only] = tasks;
  return tasks.length === 1 && only ? { name: "task", id: only.id } : { name: "tasks" };
}

/** Whether Linear links survive (re)loading a project: only when a draft restores that project. */
export function keepsLinks(restoredProjectId: string | null, projectId: string): boolean {
  return restoredProjectId === projectId;
}

/** Text and order are fixed once a batch exists: Create then only retries starting it. */
export function formLocked(input: { readOnly: boolean; busy: boolean; created: boolean }): boolean {
  return input.readOnly || input.busy || input.created;
}

/** What one Create made: its tasks, and the workflow holding them when created as one. */
export type CreatedTasks = { tasks: Task[]; workflow: TaskWorkflow | null };

/** Create once, then start. What was made is kept, so after a failed start Create only retries it. */
export async function runCreate(
  created: CreatedTasks | null,
  steps: {
    make: () => Promise<CreatedTasks>;
    keep: (made: CreatedTasks) => void;
    start: (made: CreatedTasks) => Promise<void>;
  },
): Promise<{ made: CreatedTasks; error: null } | { made: CreatedTasks | null; error: string }> {
  let made = created;
  try {
    if (!made) {
      made = await steps.make();
      steps.keep(made);
    }
    await steps.start(made);
    return { made, error: null };
  } catch (caught) {
    const message = errorMessage(caught);
    return { made, error: made ? startFailed(made.tasks.length, message) : message };
  }
}

/** The error after Create made tasks but could not start them; `message` is a full sentence. */
/** The model choices a task keeps: its workers' (`agentIds`), none for other agents. */
export function taskWorkerModels<T>(
  workerModels: Record<string, T>,
  agentIds: string[],
): Record<string, T> {
  return Object.fromEntries(Object.entries(workerModels).filter(([id]) => agentIds.includes(id)));
}

export function startFailed(count: number, message: string): string {
  return `${count === 1 ? "Task was" : "Tasks were"} created but could not start: ${message} Click Create again to retry.`;
}

/** Editing an existing task instead of creating one (the task page's Settings tab). */
export interface TaskSettingsEdit {
  /** The task's saved settings, in the form's own shape. */
  draft: TaskDraft;
  attachmentTaskId?: string;
  /** Once the task has started its settings are fixed: shown, not editable. */
  readOnly: boolean;
  /**
   * A started task whose permission level can still change: the Describe step shows that one
   * choice live (same confirmations and call as the header chip) while the rest stays fixed.
   */
  livePermissions?: {
    taskId: string;
    level: PermissionLevel;
    place: TaskPlace;
    onChanged: () => void | Promise<void>;
  };
  /** Opened from "Switch agents…" beside Resume now: show the worker-switch setting. */
  focusFallback?: boolean;
  /**
   * A started task that delegates to workers: "When a worker's login runs out, switch agents"
   * stays live in How it runs while the rest stays fixed.
   */
  liveFallback?: {
    taskId: string;
    value: { enabled: boolean; order: string[] };
    onChanged: () => void | Promise<void>;
  };
  onSave: (values: {
    task: {
      title: string;
      prompt: string;
      acceptanceCriteria: string | null;
      baseRef: string | null;
      selectedSkillIds: string[];
    };
    attachmentIds?: string[];
    attachmentPages?: TaskAttachmentPages;
    policy: Record<string, unknown> & { leadAgentId: string };
  }) => Promise<void>;
  /** Extra details shown at the end of the Skills section (e.g. snapshot details). */
  skillsDetails?: ReactNode;
}

export type Branches = {
  current: string | null;
  baseRef: string | null;
  branches: Array<{ name: string; sha: string }>;
  dirty: boolean;
  changedCount: number;
  untrackedCount: number;
};

/** All of the New task form's state: the task text, its settings and the step it is on. */
export function useNewTaskState({
  projects: givenProjects,
  inventory,
  defaultProjectId,
  edit,
  initialDraft,
  initialStep,
  initialPage,
  trackDraft,
  onCreated,
}: {
  projects: Project[];
  inventory: RuntimeInventory | null;
  defaultProjectId?: string;
  edit?: TaskSettingsEdit;
  initialDraft?: TaskDraft;
  initialStep?: NewTaskStep;
  /** Open with this page version imported ("Work on this →" on a page). */
  initialPage?: { pageId: string; version: number };
  trackDraft: boolean;
  onCreated: (next: View) => void;
}) {
  const [draft] = useState(() => edit?.draft ?? initialDraft);
  // Projects added from the dialog (a page folder's repository) until the app's list has them.
  const [addedProjects, setAddedProjects] = useState<Project[]>([]);
  const projects = useMemo(
    () => [
      ...givenProjects,
      ...addedProjects.filter((added) => !givenProjects.some((entry) => entry.id === added.id)),
    ],
    [givenProjects, addedProjects],
  );
  const restoredProject = useRef(draft?.projectId ?? null);
  const [draftEdited, markDraftEdited] = useState(false);
  const [projectId, setProjectId] = useState(
    draft?.projectId ??
      defaultProjectId ??
      projects.find((entry) => !entry.folderMissing)?.id ??
      "",
  );
  const modelAccess = useModelAccess(projectId || null);
  const allowedInventory = filterInventory(inventory, modelAccess.entries);
  const [continueAutomatically, setContinueAutomatically] = useState(
    draft?.continueAutomatically ?? false,
  );
  const [allowMultipleAgents, setAllowMultipleAgents] = useState(
    draft?.allowMultipleAgents ?? false,
  );
  // null follows the project's default permission level.
  const [permissionOverride, setPermissionOverride] = useState<PermissionLevel | null>(
    draft?.permissionLevel ?? null,
  );
  // null follows the project's default for "Allow local sockets".
  const [localSocketsOverride, setLocalSocketsOverride] = useState<boolean | null>(
    draft?.allowLocalSockets ?? null,
  );
  const [workerAgentIds, setWorkerAgentIds] = useState<string[]>(draft?.workerAgentIds ?? []);
  /** This task's model and thinking level for some workers, by agent id. */
  const [workerModels, setWorkerModels] = useState<Record<string, WorkerModel>>(
    draft?.workerModels ?? {},
  );
  const initialFallback =
    draft?.agentFallback ??
    draft?.workerFallback ??
    projects.find((entry) => entry.id === projectId)?.agentFallback;
  const [fallbackEnabled, setFallbackEnabled] = useState(initialFallback?.enabled ?? true);
  const [fallbackSaved, setFallbackSaved] = useState<string[]>(initialFallback?.order ?? []);
  const [workspace, setWorkspace] = useState<"isolated" | "project">(
    draft?.workspace ?? "isolated",
  );
  const [advanced, setAdvancedValues] = useState<Record<AdvancedKey, number>>({
    maxRepairs: draft?.maxRepairs ?? ADVANCED_DEFAULTS.maxRepairs,
    maxNoProgress: draft?.maxNoProgress ?? ADVANCED_DEFAULTS.maxNoProgress,
    maxWallClockMinutes: draft?.maxWallClockMinutes ?? DEFAULT_TASK_TIMEOUT_MINUTES,
    maxHelperAgents: draft?.maxHelperAgents ?? ADVANCED_DEFAULTS.maxHelperAgents,
    maxHelperSteps: draft?.maxHelperSteps ?? ADVANCED_DEFAULTS.maxHelperSteps,
    helperHangMinutes: draft?.helperHangMinutes ?? ADVANCED_DEFAULTS.helperHangMinutes,
  });
  const setAdvanced = (field: AdvancedKey, value: number) =>
    setAdvancedValues((current) => ({ ...current, [field]: value }));
  const project = projects.find((entry) => entry.id === projectId);
  // Kith tracks a task's changes with Git in both workspace modes; say so before submitting.
  // "checking" until the project's folder is inspected; Create stays off meanwhile.
  const [gitMissing, setGitMissing] = useState<"repository" | "commit" | "checking" | null>(
    "checking",
  );
  const [gitBusy, setGitBusy] = useState(false);
  // Uncommitted changes in the project's repository: a task in the folder mixes with them.
  const [dirty, setDirty] = useState(false);
  // An isolated workspace (a Git worktree) needs a repository with a commit; a task in the
  // folder works in any folder.
  const noIsolated = !isolatedAvailable(gitMissing) && gitMissing !== "checking";
  useEffect(() => {
    if (noIsolated) setWorkspace("project");
  }, [noIsolated]);
  useEffect(() => {
    let active = true;
    setGitMissing("checking");
    if (!projectId) return;
    api
      .gitStatus(projectId)
      .then(({ status }) => {
        if (!active) return;
        setGitMissing(!status.isGitRepo ? "repository" : status.headSha ? null : "commit");
        setDirty(status.isGitRepo && status.dirty);
      })
      // The server still refuses a task without Git; don't block on a failed check.
      .catch(() => active && setGitMissing(null));
    return () => {
      active = false;
    };
  }, [projectId]);
  const initializeGit = async () => {
    if (!projectId) return;
    setGitBusy(true);
    try {
      await api.gitInit(projectId, true);
      setGitMissing(null);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setGitBusy(false);
    }
  };
  // Helper rows start from the project's default rows; a restored draft keeps its own.
  const [helperRows, setHelperRows] = useState<RuntimeSelection[]>(
    draft?.helperAgents ?? project?.helperAgents ?? [],
  );
  // Providers turned on for this project and globally; null until provider settings load.
  const [enabledRuntimes, setEnabledRuntimes] = useState<RuntimeName[] | null>(null);
  const [noGlobalProviders, setNoGlobalProviders] = useState(false);
  const [helpersEnabled, setHelpersEnabled] = useState(
    draft
      ? (draft.helpersEnabled ?? Boolean(draft.helperAgents?.length))
      : (project?.helpersEnabled ?? false),
  );
  const helper = helpersEnabled
    ? helperSaveState(helperRows, enabledRuntimes)
    : { canSave: true, warning: null };
  const permissionLevel: PermissionLevel = permissionOverride ?? project?.permissionLevel ?? "ask";
  const localSocketsDefault = project?.agentAccess?.localSockets ?? false;
  const localSockets = localSocketsOverride ?? localSocketsDefault;
  const [title, setTitle] = useState(draft?.title ?? "");
  const [prompt, setPrompt] = useState(draft?.prompt ?? "");
  const [attachments, setAttachments] = useState<TaskAttachment[]>(draft?.attachments ?? []);
  const [uploads, setUploads] = useState(0);
  const countUpload = (delta: number) => setUploads((count) => count + delta);
  const changeRowAttachments = (
    id: string,
    update: (items: TaskAttachment[]) => TaskAttachment[],
  ) =>
    setImported((rows) =>
      rows.map((row) =>
        row.id === id ? { ...row, attachments: update(row.attachments ?? []) } : row,
      ),
    );
  const [acceptance, setAcceptance] = useState(draft?.acceptance ?? "");
  // Acceptance criteria are optional and rarely needed: folded until asked for, and always
  // shown once there is text (typed, from a draft, or copied from a Linear issue).
  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const showCriteria = criteriaOpen || acceptance.trim() !== "";
  // A task started from a Linear issue: Kith links them and posts progress back.
  const [linkedIssue, setLinkedIssue] = useState<LinearIssue | null>(draft?.linkedIssue ?? null);
  const [linearReady, setLinearReady] = useState(false);
  const [picking, setPicking] = useState(false);
  // A task filled from a page version: the lead gets the ticked sections; its folders open.
  const [linkedPage, setLinkedPage] = useState<LinkedPage | null>(draft?.linkedPage ?? null);
  const [pagePicking, setPagePicking] = useState(false);
  const [pagesReady, setPagesReady] = useState(false);
  // "Importing the page…" while the first draft loads; ticking reloads only the draft.
  const [pageLoading, setPageLoading] = useState(Boolean(initialPage));
  const [ticking, setTicking] = useState(false);
  const [blockKept, setBlockKept] = useState(false);
  const tickRequest = useRef(0);
  const [folderChecks, setFolderChecks] = useState<Record<string, FolderCheck>>({});
  // Suggestions the user answered with "Keep <project>", for the project chosen now.
  const [dismissed, setDismissed] = useState<string[]>([]);
  // Several imported Linear issues and how they run together (filled in by the import picker).
  const [imported, setImported] = useState<ImportedTask[]>(() => draft?.imported ?? []);
  const [runsAfter, setRunsAfter] = useState<RunsAfter>(draft?.runsAfter ?? {});
  const [runAs, setRunAs] = useState<"workflow" | "separate">(draft?.runAs ?? "workflow");
  const [workflowName, setWorkflowName] = useState(draft?.workflowName ?? "");
  // The row whose title, description and criteria are open for editing.
  const [openRow, setOpenRow] = useState<string | null>(null);
  const issues = useMemo(
    () => imported.flatMap((row) => (row.issue ? [row.issue] : [])),
    [imported],
  );
  // Linear relations left out of the order, e.g. to issues that weren't imported.
  const orderNotes = useMemo(() => runsAfterFromIssues(issues).notes, [issues]);
  const workflowItems = toWorkflowItems(
    imported.map((row) => row.id),
    runsAfter,
  );
  const orderLoop = findLoop(workflowItems) !== null;
  // Fixed for the form's life: editing a task's settings imports nothing.
  const editing = Boolean(edit);
  useEffect(() => {
    setLinearReady(false);
    setPagesReady(false);
    setDismissed([]);
    // Links belong to the project (and its Linear team) they were made in; a restored draft keeps them.
    // A page link stays: pages are not tied to the project the task works in.
    if (!keepsLinks(restoredProject.current, projectId)) {
      setLinkedIssue(null);
      setImported([]);
      setRunsAfter({});
      setWorkflowName("");
      setOpenRow(null);
    }
    // Page… is on when this project, or no project, has a page with a saved version.
    if (!editing)
      Promise.all([projectId ? api.pages(projectId) : Promise.resolve([]), api.pages("none")])
        .then((lists) => setPagesReady(hasImportablePages(lists)))
        .catch(() => setPagesReady(false));
    if (!projectId) return;
    api
      .linear(projectId)
      .then((connection) => setLinearReady(connection.connected && connection.teamId !== null))
      .catch(() => setLinearReady(false));
  }, [projectId, editing]);
  const [selection, setSelection] = useState<RuntimeSelection>(
    draft?.selection ?? project?.defaultSelection ?? defaultSelection(inventory),
  );
  const [profiles, setProfiles] = useState<RuntimeProfile[]>([]);
  const [agents, setAgents] = useState<ProjectAgent[]>([]);
  const [agentId, setAgentId] = useState<string | null>(draft?.agentId ?? null);
  const [globalDefaults, setGlobalDefaults] = useState<ProviderModelDefault[]>([]);
  // Reasoning effort belongs to the task. Until the user picks one it follows the lead model:
  // Low when the model offers it, otherwise the model's default. A saved task keeps its effort.
  const [effortChosen, setEffortChosen] = useState<boolean>(draft?.effortChosen ?? false);
  const inherited = installationDefault(profiles, globalDefaults, selection);
  const effortModel = selection.model
    ? { provider: selection.provider, model: selection.model }
    : (inherited ?? {
        provider: null,
        model: null,
      });
  const effortLevels = reasoningOptions(
    selectionModels(
      allowedInventory,
      profiles,
      selection,
      modelAccess.entries.find((entry) => entry.runtime === selection.runtime)?.available,
    ),
    effortModel.provider,
    effortModel.model,
  );
  const autoEffort = defaultEffort(effortLevels);
  // Also re-applied when something else (a project or agent switch) replaces the selection.
  const effortOff = !effortChosen && !edit?.readOnly && selection.reasoningEffort !== autoEffort;
  useEffect(() => {
    if (effortOff) setSelection((current) => ({ ...current, reasoningEffort: autoEffort }));
  }, [effortOff, autoEffort]);
  // The lead's own agent can be a worker too: its steps run as separate sessions in their own
  // worktrees, so one provider can still work in parallel.
  const multipleEnabled = allowMultipleAgents && agents.length > 0;
  const selectedWorkerIds = useMemo(
    () => workerAgentIds.filter((id) => agents.some((agent) => agent.id === id)),
    [workerAgentIds, agents],
  );
  const agentFallback = {
    enabled: fallbackEnabled,
    order: fallbackSaved.filter((id) => agents.some((agent) => agent.id === id)),
  };
  // Only the task's workers have a model and thinking level in the task. An agent that is only
  // in the fallback list runs with its own model (the project's Agents tab), as the lead's agent
  // does unless it is also a worker.
  const modelAgentIds = multipleEnabled ? selectedWorkerIds : [];
  const [baseRef, setBaseRef] = useState(draft?.baseRef ?? project?.baseRef ?? "");
  const [branches, setBranches] = useState<Branches | null>(null);
  const [availableSkills, setAvailableSkills] = useState<Skill[]>([]);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>(
    draft?.selectedSkillIds ?? project?.skillDefaults ?? [],
  );
  const [skillQuery, setSkillQuery] = useState("");
  const [busy, setBusy] = useState(false);
  // Off every time the form opens: starting agents always takes a deliberate tick.
  const [startNow, setStartNow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Ticked issues from the picker: one issue (into an empty form) fills this task and links it;
  // otherwise every task becomes a row, the typed or linked one first.
  // The values addIssues reads once the issue details arrive (not the ones from when it began).
  const latest = useRef({
    attachments,
    title,
    prompt,
    acceptance,
    linkedIssue,
    linkedPage,
    imported,
    runsAfter,
    workflowName,
  });
  latest.current = {
    attachments,
    title,
    prompt,
    acceptance,
    linkedIssue,
    linkedPage,
    imported,
    runsAfter,
    workflowName,
  };
  const addIssues = async (picked: LinearIssue[]) => {
    setPicking(false);
    setBusy(true);
    try {
      const rows: ImportedTask[] = await Promise.all(
        picked.map(async (issue) => {
          const { draft: proposed } = await api.linearIssue(projectId, issue.id);
          return {
            id: issue.id,
            issue,
            title: proposed.title,
            prompt: proposed.prompt,
            acceptance: proposed.acceptanceCriteria ?? "",
          };
        }),
      );
      const {
        attachments,
        title,
        prompt,
        acceptance,
        linkedIssue,
        imported,
        runsAfter,
        workflowName,
      } = latest.current;
      const typed =
        attachments.length > 0 ||
        linkedIssue !== null ||
        latest.current.linkedPage !== null ||
        title.trim() !== "" ||
        prompt.trim() !== "";
      const [only] = rows;
      if (imported.length === 0 && !typed && rows.length === 1 && only) {
        setTitle(only.title);
        setPrompt(only.prompt);
        setAcceptance(only.acceptance);
        setLinkedIssue(only.issue);
        return;
      }
      const current: ImportedTask[] =
        imported.length > 0 || !typed
          ? imported
          : [
              {
                id: linkedIssue?.id ?? TYPED_TASK_ID,
                issue: linkedIssue,
                title,
                prompt,
                acceptance,
                attachments,
              },
            ];
      const next = [...current, ...rows];
      const nextIssues = next.flatMap((row) => (row.issue ? [row.issue] : []));
      // Rows already there keep their order, even if it was edited; new rows follow Linear.
      const order = mergeRunsAfter(
        imported.length > 0 ? runsAfter : {},
        runsAfterFromIssues(nextIssues).runsAfter,
      );
      setImported(next);
      setRunsAfter(order);
      if (imported.length === 0) setRunAs(recommendWorkflow(order) ? "workflow" : "separate");
      if (!workflowName.trim()) setWorkflowName(defaultWorkflowName(next, sharedOf(nextIssues)));
      setTitle("");
      setPrompt("");
      setAttachments([]);
      setAcceptance("");
      setLinkedIssue(null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  /** Import a page version, every section ticked: empty fields take the page's text. */
  const importPage = async (pageId: string, version: number) => {
    setPagePicking(false);
    setPageLoading(true);
    setError(null);
    const request = ++tickRequest.current;
    try {
      const [response, detail] = await Promise.all([
        api.pageDraft(pageId, version, "all"),
        api.page(pageId),
      ]);
      if (request !== tickRequest.current) return;
      const { title, prompt, acceptance } = latest.current;
      const next = firstImport({ title, prompt, acceptance }, response, detail.folders);
      setTitle(next.fields.title);
      setPrompt(next.fields.prompt);
      setAcceptance(next.fields.acceptance);
      setLinkedPage(next.linked);
      setBlockKept(false);
    } catch (caught) {
      if (request === tickRequest.current) setError(errorMessage(caught));
    } finally {
      if (request === tickRequest.current) setPageLoading(false);
    }
  };
  /**
   * Tick or untick a section: the draft is read again for the ticked sections (the server keeps
   * each version's sections), and only fields not edited since the page filled them change.
   */
  const tickSection = async (id: string, on: boolean) => {
    const current = latest.current.linkedPage;
    if (!current) return;
    const ticked = toggleSection(current, id, on);
    if (ticked === current.ticked) return;
    const request = ++tickRequest.current;
    setLinkedPage({ ...current, ticked });
    setTicking(true);
    try {
      const response = await api.pageDraft(
        current.pageId,
        current.version,
        sectionsParam({ sections: current.sections, ticked }),
      );
      const linked = latest.current.linkedPage;
      // A newer tick (or an unlink) wins over this answer.
      if (request !== tickRequest.current || !linked) return;
      const { title, prompt, acceptance } = latest.current;
      const next = retick({ title, prompt, acceptance }, linked, response, ticked);
      setTitle(next.fields.title);
      setPrompt(next.fields.prompt);
      setAcceptance(next.fields.acceptance);
      setLinkedPage(next.linked);
      setBlockKept(next.blockKept);
    } catch (caught) {
      if (request !== tickRequest.current) return;
      setError(errorMessage(caught));
      setLinkedPage((linked) => (linked ? { ...linked, ticked: current.ticked } : linked));
    } finally {
      if (request === tickRequest.current) setTicking(false);
    }
  };
  // Unlink asks first when the page text in the description was changed.
  const [unlinkAsk, setUnlinkAsk] = useState(false);
  /** Unlink, taking the page text out of the description (the user's own text stays). */
  const confirmUnlink = () => {
    const linked = latest.current.linkedPage;
    tickRequest.current += 1;
    setTicking(false);
    setBlockKept(false);
    setUnlinkAsk(false);
    if (linked) setPrompt(removePageBlock(latest.current.prompt, linked.block));
    setLinkedPage(null);
  };
  const unlinkPage = () => {
    const linked = latest.current.linkedPage;
    if (linked && !pageFenceIntact(latest.current.prompt, linked.block)) setUnlinkAsk(true);
    else confirmUnlink();
  };
  /**
   * "Put the page text back": the draft for the current ticks, in place of the changed page text
   * (or after the description when it is gone). The user's other text stays.
   */
  const restorePageText = async () => {
    const current = latest.current.linkedPage;
    if (!current) return;
    const request = ++tickRequest.current;
    setTicking(true);
    setError(null);
    try {
      const response = await api.pageDraft(current.pageId, current.version, sectionsParam(current));
      const linked = latest.current.linkedPage;
      if (request !== tickRequest.current || !linked) return;
      const block = pageBlock(response);
      setPrompt(putBackBlock(latest.current.prompt, linked.block, block));
      setLinkedPage({ ...linked, block, cut: cutSection(response) });
      setBlockKept(false);
    } catch (caught) {
      if (request === tickRequest.current) setError(errorMessage(caught));
    } finally {
      if (request === tickRequest.current) setTicking(false);
    }
  };
  const setAllowWrite = (folder: string, on: boolean) =>
    setLinkedPage((linked) =>
      linked
        ? {
            ...linked,
            allowWrite: on
              ? [...linked.allowWrite.filter((entry) => entry !== folder), folder]
              : linked.allowWrite.filter((entry) => entry !== folder),
          }
        : linked,
    );
  // Once per form, also when an effect runs twice (React's strict mode).
  const pageImported = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: imported once, when the form opens
  useEffect(() => {
    if (!initialPage || pageImported.current) return;
    pageImported.current = true;
    void importPage(initialPage.pageId, initialPage.version);
  }, []);
  // Where each page folder lives (its Git repository and Kith project), read again when the
  // project list changes; whether it is "in the project" follows the chosen project.
  const pageFolders = linkedPage?.folders ?? [];
  const folderKey = pageFolders.join("\n");
  const projectKey = projects.map((entry) => `${entry.id}:${entry.canonicalPath}`).join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the folder and project lists
  useEffect(() => {
    let active = true;
    if (!folderKey) {
      setFolderChecks({});
      return;
    }
    const folders = folderKey.split("\n");
    setFolderChecks(Object.fromEntries(folders.map((folder) => [folder, { state: "checking" }])));
    for (const folder of folders)
      api
        .suggestProject(folder)
        .then((suggestion): FolderCheck => ({ state: "ok", suggestion }))
        .catch(
          (caught): FolderCheck =>
            caught instanceof ApiError && caught.code === "VALIDATION_ERROR"
              ? { state: "missing" }
              : { state: "unknown" },
        )
        .then((check) => {
          if (active) setFolderChecks((current) => ({ ...current, [folder]: check }));
        });
    return () => {
      active = false;
    };
  }, [folderKey, projectKey]);
  const folderPlaces = Object.fromEntries(
    pageFolders.map((folder) => [folder, folderPlace(folderChecks[folder], projectId)]),
  );
  const suggestions = projectSuggestions(pageFolders, folderChecks, projectId, dismissed);
  const foldersInProject = pageFolders.filter(
    (folder) => folderPlaces[folder]?.kind === "in-project",
  );
  const [addingProject, setAddingProject] = useState(false);
  const updateRow = (index: number, text: Partial<RowText>) =>
    setImported((rows) => rows.map((row, at) => (at === index ? { ...row, ...text } : row)));
  /** Removing down to one row returns to the single-task layout, keeping its link. */
  const removeRow = (index: number) => {
    const removed = imported[index];
    if (!removed) return;
    const rest = imported.filter((_, at) => at !== index);
    const [last] = rest;
    if (rest.length === 1 && last) {
      setTitle(last.title);
      setPrompt(last.prompt);
      setAttachments(last.attachments ?? []);
      setAcceptance(last.acceptance);
      setLinkedIssue(last.issue);
      setImported([]);
      setRunsAfter({});
      setWorkflowName("");
      return;
    }
    setImported(rest);
    setRunsAfter((order) => withoutRow(order, removed.id));
  };
  const several = imported.length > 0;
  // A typed row has no issue: then the tasks aren't all from Linear.
  const allLinear = imported.every((row) => row.issue !== null);
  // What Create made but could not start: Create then retries only the start.
  const [created, setCreated] = useState<CreatedTasks | null>(draft?.created ?? null);

  const gate = stepGate(
    several
      ? imported.map((row) => ({ key: row.issue?.identifier ?? null, ...row }))
      : [{ key: linkedIssue?.identifier ?? null, title, prompt, acceptance }],
  );
  const [step, setStepValue] = useState<NewTaskStep>(() =>
    clampStep(initialStep ?? draft?.step ?? 1, gate),
  );
  // A task needs a project whose folder exists and has Git; editing a task's settings doesn't ask.
  const projectProblem = edit
    ? ({ ok: true } as const)
    : projectCheck({
        projectId,
        usable: projects.filter((entry) => !entry.folderMissing).length,
        folderMissing: Boolean(projects.find((entry) => entry.id === projectId)?.folderMissing),
        git: gitMissing,
      });
  /** Whether Describe can be left for How it runs or Review: the text and the project are ready. */
  const canLeaveDescribe = gate.ok && projectProblem.ok;
  /** Later steps open only once the required text is there, and (going forward) the project is ready. */
  const setStep = (next: NewTaskStep) =>
    setStepValue(next > step && !projectProblem.ok ? step : clampStep(next, gate));

  // biome-ignore lint/correctness/useExhaustiveDependencies: defaults are inherited only when the project changes
  useEffect(() => {
    let active = true;
    if (!projectId) return;
    api
      .projectSkills(projectId)
      .then((result) => {
        if (!active) return;
        setAvailableSkills(result.skills);
        if (restoredProject.current !== projectId)
          setSelectedSkillIds(project?.skillDefaults ?? []);
      })
      .catch((caught) => {
        if (active) setError(errorMessage(caught));
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  useEffect(() => {
    let active = true;
    if (!projectId) return;
    api
      .projectBranches(projectId)
      .then((result) => {
        if (!active) return;
        setBranches(result);
        if (restoredProject.current !== projectId)
          setBaseRef(result.baseRef ?? result.current ?? "");
      })
      .catch((caught) => {
        if (active) setError(errorMessage(caught));
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: initialize defaults only when the project changes
  useEffect(() => {
    let active = true;
    if (!projectId) return;
    Promise.all([api.projectAgents(projectId), api.providerSettings(), api.profiles()])
      .then(([result, providerSettings, installations]) => {
        if (!active) return;
        setGlobalDefaults(providerSettings.defaultModels);
        setNoGlobalProviders(providerSettings.enabled.length === 0);
        setProfiles(installations);
        const allowed = (project?.enabledRuntimes ?? []).filter((runtime) =>
          providerSettings.enabled.includes(runtime),
        );
        const enabled = result.filter((agent) => agent.enabled && allowed.includes(agent.runtime));
        setAgents(enabled);
        setEnabledRuntimes(allowed);
        if (restoredProject.current !== projectId) {
          // A project row on a provider that is off gives way to the next provider on.
          setHelperRows(usableHelperRows(project?.helperAgents ?? [], inProviderOrder(allowed)));
          setHelpersEnabled(project?.helpersEnabled ?? false);
        }
        const choice = leadForAgents(
          enabled,
          restoredProject.current === projectId && draft
            ? {
                agentId: draft.agentId,
                selection: draft.selection,
                workerAgentIds: draft.workerAgentIds ?? [],
              }
            : null,
        );
        setAgentId(choice.agentId);
        setWorkerAgentIds(choice.workerAgentIds);
        if (choice.selection) {
          setSelection(choice.selection);
        } else {
          setSelection((current) => ({
            ...current,
            runtime:
              inventory?.runtimes.find(
                (runtime) => runtime.available && allowed.includes(runtime.runtime),
              )?.runtime ??
              allowed[0] ??
              current.runtime,
            profileId: null,
            provider: null,
            model: null,
          }));
        }
      })
      .catch((caught) => {
        if (active) setError(errorMessage(caught));
      });
    return () => {
      active = false;
    };
  }, [projectId, project?.id]);

  const settings: NewTaskSettings = {
    agentId,
    selection,
    effortChosen,
    workspace,
    baseRef,
    permissionLevel,
    localSockets,
    continueAutomatically,
    helpersEnabled,
    helperAgents: helperRows,
    workers: multipleEnabled ? selectedWorkerIds : [],
    skillIds: selectedSkillIds,
    advanced,
  };
  const defaults: ProjectDefaults = {
    agent: agents.find((agent) => agent.isDefault) ?? agents[0] ?? null,
    baseRef: project?.baseRef ?? branches?.current ?? "",
    permissionLevel: project?.permissionLevel ?? "ask",
    localSockets: localSocketsDefault,
    helpersEnabled: project?.helpersEnabled ?? false,
    helperAgents: enabledRuntimes
      ? usableHelperRows(project?.helperAgents ?? [], inProviderOrder(enabledRuntimes))
      : (project?.helperAgents ?? []),
    skillIds: project?.skillDefaults ?? [],
    workspace: noIsolated ? "project" : "isolated",
  };

  const changed = changedFromProject(settings, defaults);
  const snapshot: TaskDraft = {
    projectId,
    title,
    prompt,
    acceptance,
    attachments,
    selection,
    effortChosen,
    agentId,
    baseRef,
    selectedSkillIds,
    created,
    continueAutomatically,
    permissionLevel: permissionOverride,
    allowLocalSockets: localSocketsOverride,
    workspace,
    ...advanced,
    allowMultipleAgents,
    workerAgentIds,
    workerModels,
    agentFallback: { enabled: fallbackEnabled, order: fallbackSaved },
    helpersEnabled,
    helperAgents: helperRows,
    step,
    linkedIssue,
    linkedPage,
    imported,
    runsAfter,
    runAs,
    workflowName,
  };
  const projectFallback = project?.agentFallback;
  const changedSettings =
    changed.workspace ||
    changed.permission ||
    changed.planCheck ||
    changed.advanced ||
    (branches !== null && changed.baseRef) ||
    changed.skills ||
    effortChosen ||
    (enabledRuntimes !== null && (changed.lead || changed.helpers)) ||
    allowMultipleAgents ||
    Object.keys(workerModels).length > 0 ||
    fallbackEnabled !== (projectFallback?.enabled ?? true) ||
    JSON.stringify(fallbackSaved) !== JSON.stringify(projectFallback?.order ?? []);
  const draftSession = useTaskDraftSession(
    snapshot,
    project,
    trackDraft,
    initialDraft,
    hasDraftContent(snapshot) || (draftEdited && changedSettings),
  );

  const complete = (made: CreatedTasks) => {
    draftSession.clearDraft();
    onCreated(
      createdView(
        made,
        issues.map((issue) => issue.identifier),
        allLinear,
      ),
    );
  };

  /** The task fields; title, objective and criteria vary per task (e.g. per Linear issue). */
  const taskInput = (text: {
    title: string;
    prompt: string;
    acceptanceCriteria: string | null;
  }) => ({
    projectId,
    ...text,
    baseRef: baseRef.trim() || null,
    selection,
    agentId,
    selectedSkillIds,
    selectedSkills: [],
  });
  /** The execution settings from the form, the same for every task created from it. */
  const taskPolicy = () => ({
    workspace,
    maxRepairs: advanced.maxRepairs,
    maxNoProgress: advanced.maxNoProgress,
    maxWallClockMs: advanced.maxWallClockMinutes * 60000,
    leadAgentId: agentId!,
    continueAutomatically,
    permissionLevel,
    allowLocalSockets: localSockets,
    allowMultipleAgents: multipleEnabled,
    workerAgentIds: multipleEnabled ? selectedWorkerIds : [],
    // Its workers' choices only: older choices for fallback-only agents are dropped.
    workerModels: taskWorkerModels(workerModels, modelAgentIds),
    agentFallback,
    helpersEnabled,
    helperAgents: helperRows,
    maxHelperAgents: advanced.maxHelperAgents,
    maxHelperSteps: advanced.maxHelperSteps,
    helperHangMinutes: advanced.helperHangMinutes,
    allowInternalCommits: allowMultipleAgents,
    leadSelection: selection,
    // The lead's effort is this task's own; stored provider/agent efforts are not inherited.
    taskEffort: true,
  });

  const workersValid = !(allowMultipleAgents && workerAgentIds.length === 0);
  // Editing an unstarted task saves by itself shortly after each change.
  const editValid =
    uploads === 0 &&
    Boolean(title) &&
    Boolean(prompt) &&
    Boolean(agentId) &&
    // Any folder takes a task in the folder; isolated is offered only with Git and a commit.
    gitMissing !== "checking" &&
    helper.canSave &&
    workersValid;
  const autosave = useAutosave({
    enabled: Boolean(edit) && !edit?.readOnly,
    ready: enabledRuntimes !== null,
    valid: editValid,
    value: {
      task: {
        title,
        prompt,
        acceptanceCriteria: acceptance || null,
        baseRef: baseRef.trim() || null,
        selectedSkillIds,
      },
      ...attachmentRequest(attachments),
      policy: taskPolicy(),
    },
    save: async (values) => {
      await edit?.onSave(values as Parameters<TaskSettingsEdit["onSave"]>[0]);
    },
  });

  /** The rows Create makes: the imported rows, or the one typed (maybe linked) task. */
  const rows: ImportedTask[] = several
    ? imported
    : [
        {
          id: linkedIssue?.id ?? TYPED_TASK_ID,
          issue: linkedIssue,
          title,
          prompt,
          acceptance,
          attachments,
        },
      ];
  /** Create every row in one request, as one workflow when asked. */
  const make = (): Promise<CreatedTasks> => {
    if (!agentId) throw new Error("Select an enabled lead agent in How it runs.");
    const index = new Map(rows.map((row, at) => [row.id, at]));
    return api.createLeadTasks({
      tasks: rows.map((row) => ({
        task: taskInput({
          title: row.title,
          prompt: row.prompt,
          acceptanceCriteria: row.acceptance || null,
        }),
        ...(row.issue ? { linearIssueId: row.issue.id } : {}),
        ...(!several && linkedPage ? { page: pageCreateInput(linkedPage) } : {}),
        ...attachmentRequest(row.attachments ?? []),
      })),
      policy: taskPolicy(),
      workflow:
        several && runAs === "workflow"
          ? {
              name: workflowName.trim(),
              after: rows.map((row) =>
                (runsAfter[row.id] ?? []).flatMap((id) => {
                  const at = index.get(id);
                  return at === undefined ? [] : [at];
                }),
              ),
            }
          : null,
    });
  };

  /**
   * Create the tasks, then hand them to `start` (which starts them only when asked; otherwise they
   * stay Not started). Tasks that were created but could not start are kept, so Create retries
   * only the start.
   */
  const submit = async (start: (made: CreatedTasks) => Promise<void>) => {
    setBusy(true);
    setError(null);
    const result = await runCreate(created, { make, keep: setCreated, start });
    setBusy(false);
    if (result.error === null) complete(result.made);
    else setError(result.error);
  };

  // A workflow needs a name and an order without loops (Linear's links can make one).
  const orderValid = !several || runAs === "separate" || (!orderLoop && workflowName.trim() !== "");
  // With an allowed model list, "the runtime's default" is refused at Create (Kith won't let the
  // runtime pick freely), so a lead with no model of its own needs the provider's default model.
  const leadNeedsModel =
    Boolean(agentId) &&
    !selection.model &&
    !inherited?.model &&
    modelAccess.entries.some((entry) => entry.runtime === selection.runtime && entry.configured);
  const pageTextProblem = several || !linkedPage ? null : pageTextIssue(prompt, linkedPage.block);
  const pageTextIntact = pageTextProblem === null;
  const canCreate =
    !busy &&
    // The page text in the description must be whole and match the ticks sent with it.
    !ticking &&
    pageTextIntact &&
    !pageLoading &&
    !leadNeedsModel &&
    uploads === 0 &&
    Boolean(projectId) &&
    Boolean(agentId) &&
    // Any folder takes a task in the folder; isolated is offered only with Git and a commit.
    gitMissing !== "checking" &&
    helper.canSave &&
    gate.ok &&
    workersValid &&
    orderValid;

  /** Switch the project; `known` is one just added, before `projects` has it. */
  function switchProject(nextId: string, known?: Project) {
    if (uploads > 0 || nextId === projectId) return;
    setAttachments([]);
    restoredProject.current = null;
    setProjectId(nextId);
    const nextProject = known ?? projects.find((entry) => entry.id === nextId);
    if (nextProject) {
      setSelection(nextProject.defaultSelection);
      setFallbackEnabled(nextProject.agentFallback?.enabled ?? true);
      setFallbackSaved(nextProject.agentFallback?.order ?? []);
    }
  }
  /** "Add <repo> as a project and work there": the existing import, then that project. */
  const addProjectFrom = async (repoRoot: string) => {
    setAddingProject(true);
    setError(null);
    try {
      const { project: added } = await api.importProject({ path: repoRoot });
      setAddedProjects((current) => [...current.filter((entry) => entry.id !== added.id), added]);
      switchProject(added.id, added);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setAddingProject(false);
    }
  };

  return {
    projectProblem,
    canLeaveDescribe,
    gitMissing,
    dirty,
    gitBusy,
    initializeGit,
    edit,
    projects,
    inventory: allowedInventory,
    project,
    projectId,
    /** Pick another project; its defaults replace the current settings. */
    chooseProject: (nextId: string) => switchProject(nextId),
    step,
    setStep,
    gate,
    title,
    setTitle,
    prompt,
    setPrompt,
    attachments,
    setAttachments,
    countUpload,
    uploads,
    changeRowAttachments,
    acceptance,
    setAcceptance,
    criteriaOpen,
    setCriteriaOpen,
    showCriteria,
    linkedIssue,
    setLinkedIssue,
    linkedPage,
    unlinkPage,
    pagePicking,
    setPagePicking,
    pagesReady,
    pageLoading,
    importPage,
    tickSection,
    ticking,
    blockKept,
    pageTextIntact,
    pageTextProblem,
    restorePageText,
    unlinkAsk,
    confirmUnlink,
    cancelUnlink: () => setUnlinkAsk(false),
    pageHint: linkedPage ? descriptionHint(linkedPage, prompt) : false,
    setAllowWrite,
    folderPlaces,
    suggestions,
    foldersInProject,
    keepProject: (key: string) => setDismissed((current) => [...current, key]),
    addProjectFrom,
    addingProject,
    switchProject: (nextId: string) => switchProject(nextId),
    linearReady,
    picking,
    setPicking,
    addIssues,
    imported,
    several,
    allLinear,
    created,
    updateRow,
    removeRow,
    openRow,
    setOpenRow,
    orderNotes,
    runsAfter,
    setRunsAfter,
    runAs,
    setRunAs,
    workflowName,
    setWorkflowName,
    settings,
    defaults,
    changed,
    agents,
    profiles,
    modelAccess: modelAccess.entries,
    agentId,
    setAgentId,
    selection,
    setSelection,
    effortChosen,
    setEffortChosen,
    globalDefaults,
    workspace,
    setWorkspace: (next: typeof workspace) => {
      setWorkspace(next);
    },
    baseRef,
    setBaseRef,
    branches,
    permissionLevel,
    permissionOverride,
    setPermissionOverride,
    localSockets,
    setLocalSockets: (next: boolean) =>
      setLocalSocketsOverride(next === localSocketsDefault ? null : next),
    continueAutomatically,
    setContinueAutomatically,
    setAllowMultipleAgents,
    multipleEnabled,
    workerAgentIds,
    setWorkerAgentIds,
    workerModels,
    setWorkerModels,
    selectedWorkerIds,
    agentFallback,
    setAgentFallback: (value: { enabled: boolean; order: string[] }) => {
      setFallbackEnabled(value.enabled);
      setFallbackSaved(value.order);
    },
    helpersEnabled,
    setHelpersEnabled,
    helperRows,
    setHelperRows,
    enabledRuntimes,
    noGlobalProviders,
    advanced,
    setAdvanced,
    availableSkills,
    selectedSkillIds,
    setSelectedSkillIds,
    skillQuery,
    setSkillQuery,
    busy,
    startNow,
    setStartNow,
    error,
    taskInput,
    taskPolicy,
    complete,
    draftSession,
    markDraftEdited: () => {
      if (trackDraft) markDraftEdited(true);
    },
    submit,
    canCreate,
    leadNeedsModel,
    editValid,
    autosave,
  };
}

export type NewTaskState = ReturnType<typeof useNewTaskState>;
