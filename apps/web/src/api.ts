import type {
  AddPageLibraryFileInput,
  AgentConfigContent,
  AgentConfigListing,
  AgentSession,
  AllowanceChange,
  Attempt,
  BlockerAction,
  BlockerAnswer,
  ChatConnection,
  ChatConnectionInput,
  ChatPlanReply,
  ChatPlatform,
  CommitDetail,
  CreateLeadTasksRequest,
  CreateLeadTasksResult,
  CreatePageInput,
  DiffFilePatch,
  DirectoryListing,
  DiskUsage,
  EnginePolicy,
  EventEnvelope,
  ExecutionSettings,
  GitStatus,
  HelperQuestion,
  HistoryPage,
  InboxRow,
  Interaction,
  InteractionResponse,
  LeadAssignment,
  LeadDecision,
  LeadPhase,
  LeadQuestion,
  LinearConnectInput,
  LinearConnection,
  LinearFilters,
  LinearIssue,
  LinearTeam,
  ListEntry,
  LoginHold,
  MergeConflict,
  MergePreflight,
  ModelOption,
  NeedItem,
  Page,
  PageAccess,
  PageAccessEntry,
  PageAttachment,
  PageChangesView,
  PageDraftResponse,
  PageLibraryInfo,
  PageLibraryUpload,
  PageMessage,
  PagePart,
  PagePartComment,
  PageQuestion,
  PageRendererStatus,
  PageRuntime,
  PageSettings,
  PageVersion,
  PageWebsitesMode,
  PermissionChange,
  PermissionLevel,
  PermissionRecordEntry,
  PermissionRule,
  PermissionRuleKey,
  Project,
  ProjectAgent,
  ProjectWorktrees,
  ProviderAllowances,
  ProviderModelAccess,
  ProviderSettings,
  ProviderUsageSummary,
  RemovePageLibraryResult,
  ResourceSnapshot,
  RightNow,
  RuntimeInstallation,
  RuntimeInventory,
  RuntimeName,
  RuntimeProfile,
  RuntimeSelection,
  Skill,
  SkillDetail,
  SkillList,
  SkillRole,
  Task,
  TaskAttachment,
  TaskAttachmentPages,
  TaskChangeSet,
  TaskIssueLink,
  TaskMessage,
  TaskPageLink,
  TaskPagesList,
  TaskWorkflow,
  TaskWorkflowItem,
  TimelineItem,
  TurnLevel,
  UpdateStatus,
  UsageGroup,
  UsageWait,
  VerificationRun,
  Webhook,
  WebhookDelivery,
  WorktreeFileContent,
  WorktreeFileListing,
  WorktreeReclaimResult,
} from "@kith/contracts";
import type { PageQuery } from "./historyFeed.js";
import type { ProjectSuggestion } from "./newTask/pageImport.js";

/** What "Update from <branch>" brought in, and how each conflicting file ended up. */
export interface BaseUpdate {
  update: {
    destination: string;
    destinationSha: string;
    incoming: string;
    conflicts: MergeConflict[];
    resolvedBy: "git" | "agent";
    at: string;
  };
  /** What Kith knows for certain about the combined code. */
  facts: { included: boolean; markersLeft: string[]; checks: string };
  /** How the agent says it combined the two sides. */
  explanation: string | null;
  files: { path: string; now: string; markersLeft: boolean }[];
}

/** The page version a task started from, and the sections the lead was given. */
export type { TaskPageLink, TaskPagesList };

export interface ApiErrorPayload {
  error: { code: string; message: string; details?: Record<string, unknown>; retryable?: boolean };
}

/** What to show for a failed call or any caught error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ApiError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(payload: ApiErrorPayload | null, status: number, statusText: string) {
    const error = payload?.error;
    super(
      error?.message ||
        `Request failed (${status}${statusText ? ` ${statusText}` : ""}). The server may be restarting.`,
    );
    this.name = "ApiError";
    this.code = error?.code ?? "HTTP_ERROR";
    this.details = error?.details;
  }
}

/** Claude Code's sign-in token for Kith's sessions (macOS); the token itself never comes back. */
export interface ClaudeTokenStatus {
  /** Kith's Claude Code sessions sign in with a token here. */
  used: boolean;
  saved: boolean;
  savedAt: string | null;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const raw = body instanceof Blob;
  const response = await fetch(path, {
    method,
    headers: raw
      ? { "Content-Type": "application/octet-stream" }
      : body !== undefined
        ? { "Content-Type": "application/json" }
        : undefined,
    body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const apiPayload =
      payload &&
      typeof payload === "object" &&
      "error" in payload &&
      payload.error &&
      typeof payload.error === "object"
        ? (payload as ApiErrorPayload)
        : null;
    throw new ApiError(apiPayload, response.status, response.statusText);
  }
  return payload as T;
}

/** What Discard would do to an in-place task's folder now, and whether the folder changed after
 * the task's final checks. */
export interface InPlaceReview {
  changedSinceChecks: boolean;
  discard: { restore: string[]; bringBack: string[]; remove: string[] };
}

/** What Discard removes for a task in its own worktree. */
export interface WorktreeDiscardPreview {
  path: string;
  branch: string;
  commits: number;
  /** Produced files (not tool caches) never placed into the project, removed with the folder;
   * null when Kith couldn't check. */
  unplacedProduced?: number | null;
  unplacedBytes?: number | null;
}

export interface CommitPreview {
  branch: string | null;
  blocked: string | null;
  files: Array<{ path: string; deleted: boolean; mixed: boolean }>;
  conflicts: Array<{ path: string; deleted: boolean }>;
  uncommitted: string[];
  message: string;
}

export interface LeadContext {
  run: {
    taskId: string;
    policy: EnginePolicy;
    phase: LeadPhase;
    revision: number;
    generation: number;
  };
  decisions: Array<{
    decision: LeadDecision;
    approval: string;
    revision: number;
    createdAt?: string;
    /** Its place among all of the task's decisions (server-supplied with paged reads). */
    number?: number;
  }>;
  assignments: LeadAssignment[];
  workflow?: {
    version: 2;
    answeredInChat?: boolean;
    /** The user's request in parts and how the plan covers each (scope by evidence). */
    request?: Array<{ id: string; part: string; steps: string[]; notDoneMessageId?: string }>;
    /** Follow-up requests the lead declined in Chat. */
    declined?: Array<{ messageId: string; text: string; note: string; at: string }>;
    plan: Array<{
      id: string;
      title: string;
      dependsOn: string[];
      status: string;
      outcome: string | null;
      /** The lead's plan for the step: what to change, with which data, and how. */
      details?: string;
      scope?: string[];
      /** For a task that started from a page: the page section the step comes from. */
      pageSection?: string;
    }>;
    /** The lead's questions to the user, asked in its plans. */
    questions?: LeadQuestion[];
    /** Long jobs its steps started (output comes from the job log endpoint). */
    jobs?: Array<Omit<TaskJob, "output">>;
    planRevisions: Array<{
      decisionId: string;
      /** The text of the message that asked for this revision (server-supplied). */
      askedText?: string;
      steps: Array<{
        id: string;
        title: string;
        dependsOn: string[];
        status: string;
        outcome: string | null;
        /** The lead's plan for the step: what to change, with which data, and how. */
        details?: string;
        scope?: string[];
      }>;
      createdAt: string;
      reason?: string;
      messageIds?: string[];
      dropped?: Array<{ id: string; title: string }>;
      /** Its index among all revisions (paged reads). */
      n?: number;
      /** The steps this revision added (server-supplied with paged reads). */
      addedStepIds?: string[];
    }>;
    workspace: {
      kind: "isolated" | "project";
      path: string;
      /** "none" when the project folder is not a Git repository: the task runs without Git. */
      vcs?: "git" | "none";
      baseSha: string;
      branch: string;
    } | null;
    next: string;
    stepId: string | null;
    blocker: string | null;
    blockerAction?: BlockerAction | null;
    /** A stop you answered that continues by itself when the running agents finish. */
    resumeWhenIdle?: { action: BlockerAction; message?: string } | null;
    consumedMs: number;
    repairs: number;
    noProgress: number;
    verification: { status: string; runIds: string[]; fingerprint: string | null };
    criteria: Array<{
      criterion: string;
      outcome: string;
      reason: string;
      evidence: string[];
      warning?: string | null;
      note?: string | null;
    }>;
    reviewReady: boolean;
    completion?:
      | { id: string; kind: "implemented"; status: "review" }
      | {
          id: string;
          kind: "already_satisfied";
          status: "verifying" | "review" | "accepted";
          head: string;
        }
      | null;
    baseUpdate?: BaseUpdate["update"] | null;
  } | null;
  queueReason?: string | null;
  /** The lead or workers waiting on a used-up login (the task's waiting box). */
  usageWaits?: UsageWait[];
  helpers?: HelperQuestion[];
  /** Changes of the task's permission level while it ran, oldest first. */
  permissionChanges: PermissionChange[];
  /** The level each writing session (the lead's own, or a worker's) started under, oldest first. */
  turnLevels: TurnLevel[];
  rightNow?: RightNow | null;
  /** Everything waiting on the user, decided by the server for every screen. */
  needs?: NeedItem[];
  /** Why a paused task is paused: a Kith restart, or you. */
  pausedBy?: "restart" | "you";
  /** An agent session of this task is running right now. */
  active: boolean;
  /**
   * Kith goes on with this task by itself: an agent runs, or it waits for something that ends on
   * its own (a job, a free slot, a held login, the next turn). False: it waits for you.
   */
  moving: boolean;
  /**
   * Set when the lists above are read in pages: totals from the server's counts (headers never
   * depend on what is loaded), and how to load each list's next older page.
   */
  totals?: LeadTotals;
  /** Steps of the current plan a revision added because you asked (server-supplied). */
  askedStepIds?: string[];
  loadOlder?: Partial<Record<"decisions" | "helpers" | "planRevisions", () => void>>;
}

export interface LeadTotals {
  decisions: number;
  planRevisions: number;
  droppedSteps: number;
  helpers: number;
  /** Helper questions with a usable answer (not failed). */
  helperAnswers: number;
  /** Helper questions with any answer recorded. */
  helperAnswered: number;
  helperStatus: Record<HelperQuestion["status"], number>;
}

type Decision = LeadContext["decisions"][number];

/** The task's counts, from the bounded `/context` read. */
export interface TaskCounts {
  decisions: number;
  planRevisions: number;
  helpers: number;
  helperAnswers: number;
  helperAnswered: number;
  helperStatus: Record<HelperQuestion["status"], number>;
  droppedSteps: number;
  interactions: number;
  verification: number;
  verificationPassed: number;
  verificationFailed: number;
  attempts: number;
  sessions: number;
  permissionChanges: number;
  messages: number;
}

/** A Chat message with its per-message inbox row (user messages the lead reads). */
export type ChatMessage = TaskMessage & {
  inbox?: InboxRow;
  /** A permission card's question, as it stands (server-supplied). */
  interaction?: Interaction;
  planReply?: ChatPlanReply;
  /** The lead decision this message replies with (server-supplied link). */
  leadDecisionId?: string;
  leadModel?: Pick<Attempt, "runtime" | "model">;
};

function pageParams(query: PageQuery): string {
  const params = new URLSearchParams();
  if (query.before !== undefined) params.set("before", query.before);
  if (query.after !== undefined) params.set("after", query.after);
  if (query.around !== undefined) params.set("around", query.around);
  if (query.ids?.length) params.set("ids", query.ids.join(","));
  // The routes page only when asked to: an explicit limit marks a first-page read.
  params.set("limit", String(query.limit ?? 100));
  return params.toString();
}

/** The parts of `GET /api/tasks/:id/context?view=summary` the web reads. */
export interface TaskSummary {
  task: Task;
  lead: {
    run: LeadContext["run"];
    workflow: Pick<NonNullable<LeadContext["workflow"]>, "plan"> | null;
    queueReason?: string | null;
    /** Who waits for a used-up login, and on which (the dashboard's "Login used up"). */
    usageWaits?: UsageWait[];
    /** Who runs now: names the step and agent of a waiting request on the dashboard. */
    rightNow?: RightNow | null;
  } | null;
}

/** The lead part of the bounded `/context` read: current entries, no history list. */
export type SummaryLead = Omit<
  LeadContext,
  "decisions" | "helpers" | "totals" | "loadOlder" | "workflow"
> & {
  /** Its plan revisions are the newest two; its helpers the open questions (newest 20). */
  workflow: (NonNullable<LeadContext["workflow"]> & { helpers?: HelperQuestion[] }) | null;
  lastDecision: Decision | null;
  pendingDecision: Decision | null;
  lastPermissionChange: PermissionChange | null;
};

/** `GET /api/tasks/:id/context`: the task page's bounded state (lists are read in pages). */
export interface TaskContext {
  lead: SummaryLead | null;
  worktreeAvailable: boolean;
  worktreeAvailability: "exists" | "removed" | "missing" | "unknown";
  task: Task;
  project: Project;
  worktree: { id: string; path: string; branch: string; baseSha: string; state: string } | null;
  agents: ProjectAgent[];
  /** Questions waiting for an answer now. */
  openInteractions: Interaction[];
  latest: {
    attempt: Attempt | null;
    verification: VerificationRun | null;
    session: AgentSession | null;
  };
  counts: TaskCounts;
}

export type PlanRevision = NonNullable<LeadContext["workflow"]>["planRevisions"][number];

/** The entry type of each paged task list. */
export interface TaskLists {
  decisions: Decision;
  checks: VerificationRun;
  helpers: HelperQuestion;
  "plan-revisions": PlanRevision;
}

export interface ProjectWithGit {
  project: Project;
  gitStatus: GitStatus;
  warnings: string[];
}

/** Where agent config files are read: a project's, or your personal ones (no project). */
function agentConfigBase(projectId: string | null): string {
  return projectId ? `/api/projects/${projectId}/agent-config` : "/api/agent-config";
}

/** A long job a worker started through Kith (phase 2). */
export interface TaskJob {
  id: string;
  workerId: string;
  stepId: string | null;
  name: string;
  command: string;
  startedAt: string;
  state: "running" | "exited" | "stopped" | "lost";
  exitCode?: number | null;
  endedAt?: string;
  /** The end of its output (stdout and stderr). */
  output: string;
}

/** Part of a job's log in whole lines; `start`/`end` are byte offsets, `size` the file's. */
export interface JobLogPart {
  text: string;
  start: number;
  end: number;
  size: number;
}

/** A task's produced files: in its copy (placed on merge), or already in the project folder. */
export interface ProducedList {
  kind: "worktree" | "project" | null;
  /** Files a step made that are still only in its worker's folder (path "." means Kith
   * couldn't list that folder's files); Kith tries again each time the list is read. */
  notCarried: Array<{ path: string; reason: string; folder: string }>;
  files: Array<{
    path: string;
    size: number;
    /** new: not in the project; same: identical there; different: the project has another
     * file at that path; here: made in the project folder itself. */
    destination: "new" | "same" | "different" | "here";
    /** The tool-cache folder holding it (`.godot`, `node_modules`), or null for an output. */
    cache: string | null;
  }>;
  /** The task's folder was cleaned up (files not placed are gone), and when, if known. */
  cleanedUp: boolean;
  cleanedUpAt: string | null;
}

/** Produced files to place: files or whole folders, less `skip`. */
export interface ProducedChoice {
  paths: string[];
  replace: string[];
  skip: string[];
}
/** What a placement did; `failed` didn't arrive and can be placed again. */
export interface ProducedPlacement {
  placed: string[];
  skipped: string[];
  failed: Array<{ path: string; reason: string }>;
}

/** A page in the list, with the number of its newest saved version (null or absent before any). */
export type PageListItem = Page & { latestVersion?: number | null };

/** One page with its saved versions and the folders it may read. */
export interface PageDetail {
  page: Page;
  versions: PageVersion[];
  folders: string[];
  /**
   * The text the last check flagged as a secret, kept for the user's own answer (the only place
   * its value is shown); null when nothing waits.
   */
  pendingSecret: { text: string; section: string | null } | null;
  /** Why the next message has not started (its account is full or held); null when nothing waits. */
  waiting?: string | null;
  /** Which websites and folders its agent may use beyond its project (absent: an older server). */
  access?: PageAccess;
  /** What was chosen when the page was made, as it is now (absent: an older server). */
  settings?: PageSettings;
  /** The project's folder, which the agent always reads (null: no project). */
  projectFolder?: string | null;
  /** The website or folder question its agent waits on; null when none. */
  question?: PageQuestion | null;
}

/** A running task that uses an older version of a page, with what changed since. */
export interface PageTaskBehind {
  taskId: string;
  title: string;
  version: number;
  changedSections: string[];
  /** "approval": the task's plan waits for the user; its lead takes no message until then. */
  waitingFor: "approval" | null;
}

/** A model the page agent can use; `reasoning` lists its levels, none when it has none. */
export interface PageModelOption {
  id: string;
  label: string;
  reasoning?: string[];
  /** The model sees attached images (otherwise it gets them as files). */
  images?: boolean;
  /** The model's context size in tokens, when the runtime lists it (pi does). */
  contextWindow?: number;
}

/**
 * What the create screen offers: Codex and Claude Code when turned on in Settings → Providers,
 * with the models allowed, and where pages are served.
 */
export interface PageOptions {
  pagesOrigin: string;
  agents: {
    runtime: PageRuntime;
    label: string;
    /** The provider's default model in Settings → Providers (else the first one offered). */
    defaultModel?: string | null;
    models: PageModelOption[];
  }[];
}

/** An attached file of a page; `pageId` null: uploaded before the page exists. */
export const pageAttachmentUrl = (pageId: string | null, id: string) =>
  pageId === null
    ? `/api/pages/attachments/${encodeURIComponent(id)}`
    : `/api/pages/${encodeURIComponent(pageId)}/attachments/${encodeURIComponent(id)}`;

/** The interactive HTML of a version, as a download. */
export const pageDownloadUrl = (id: string, n: number) =>
  `/api/pages/${encodeURIComponent(id)}/versions/${n}/download`;

/** The preview picture of a version (a picture of the page, or a text picture), for an `<img>`. */
export const pagePreviewUrl = (id: string, n: number) =>
  `/api/pages/${encodeURIComponent(id)}/versions/${n}/preview`;

/** What creating or updating a skill sends; `roles` null means every role. */
export interface SkillWriteBody {
  name: string;
  description: string;
  body: string;
  roles?: SkillRole[] | null;
}

export const api = {
  /** Pages, newest change first; `projectId` keeps one project's. */
  pages: (projectId?: string) =>
    request<PageListItem[]>(
      "GET",
      `/api/pages${projectId ? `?${new URLSearchParams({ projectId })}` : ""}`,
    ),
  page: (id: string) => request<PageDetail>("GET", `/api/pages/${encodeURIComponent(id)}`),
  /** The task Kith proposes from a version, for the ticked sections ("all": every one). */
  pageDraft: (id: string, n: number, sections: string[] | "all") =>
    request<PageDraftResponse>(
      "GET",
      `/api/pages/${encodeURIComponent(id)}/versions/${n}/draft${
        sections === "all" ? "" : `?${new URLSearchParams({ sections: sections.join(",") })}`
      }`,
    ),
  /** What changed in version `n` since the one before, word by word. */
  pageChanges: (id: string, n: number) =>
    request<PageChangesView>("GET", `/api/pages/${encodeURIComponent(id)}/versions/${n}/changes`),
  /** Running tasks that started from an older version of the page, with the sections that changed. */
  pageTasksBehind: (id: string) =>
    request<{ tasksBehind: PageTaskBehind[] }>(
      "GET",
      `/api/pages/${encodeURIComponent(id)}/tasks-behind`,
    ),
  /** Posts the changes into the task's Chat; the task then uses `toVersion`. */
  sendPageChangesToTask: (id: string, taskId: string, toVersion: number) =>
    request<{ taskId: string; version: number }>(
      "POST",
      `/api/pages/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/send-changes`,
      { toVersion },
    ),
  /** Leave the task on its version: no notice until a newer one. */
  leavePageTask: (id: string, taskId: string, version: number) =>
    request<unknown>(
      "POST",
      `/api/pages/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/leave`,
      { version },
    ),
  createPage: (input: CreatePageInput) => request<Page>("POST", "/api/pages", input),
  deletePage: (id: string) => request<void>("DELETE", `/api/pages/${encodeURIComponent(id)}`),
  /** With a project: the providers and models a page of that project may use. */
  pageOptions: (projectId?: string | null) =>
    request<PageOptions>(
      "GET",
      `/api/pages/options${projectId ? `?${new URLSearchParams({ projectId })}` : ""}`,
    ),
  /** A page's Chat, one page of it: the newest `limit` older than `before`, oldest first. */
  pageMessages: (id: string, query: { before?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.before) params.set("before", query.before);
    if (query.limit) params.set("limit", String(query.limit));
    const search = params.toString();
    return request<PageMessage[]>(
      "GET",
      `/api/pages/${encodeURIComponent(id)}/messages${search ? `?${search}` : ""}`,
    );
  },
  /** A message; `part` is one comment (the text is its comment), `parts` several with a note. */
  sendPageMessage: (
    id: string,
    input: { text: string; part?: PagePart; parts?: PagePartComment[]; attachmentIds?: string[] },
  ) => request<PageMessage>("POST", `/api/pages/${encodeURIComponent(id)}/messages`, input),
  /** Uploads a file for a page's next message (`pageId` null: for a page not made yet). */
  uploadPageAttachment: (pageId: string | null, file: File) =>
    request<PageAttachment>(
      "POST",
      `${pageId === null ? "/api/pages/attachments" : `/api/pages/${encodeURIComponent(pageId)}/attachments`}?${new URLSearchParams({ name: file.name })}`,
      file,
    ),
  discardPageAttachment: (pageId: string | null, id: string) =>
    request<void>("DELETE", pageAttachmentUrl(pageId, id)),
  stopPage: (id: string) => request<void>("POST", `/api/pages/${encodeURIComponent(id)}/stop`),
  /** Continues the page with another agent (e.g. after a usage limit). */
  setPageAgent: (
    id: string,
    input: { runtime: PageRuntime; model: string; reasoning?: string | null },
  ) => request<Page>("POST", `/api/pages/${encodeURIComponent(id)}/agent`, input),
  /** The user's answer about the flagged text: `allow` saves it, otherwise it is removed. */
  /** The page's websites mode (from the agent's next turn). */
  setPageWebsites: (id: string, websitesMode: PageWebsitesMode) =>
    request<PageAccess>("PATCH", `/api/pages/${encodeURIComponent(id)}/access`, { websitesMode }),
  /** Removes one entry of the page's allowed or denied lists. */
  removePageAccess: (id: string, entry: PageAccessEntry) =>
    request<PageAccess>("DELETE", `/api/pages/${encodeURIComponent(id)}/access`, entry),
  /** Page settings: the page's skills and "Look here first" (from the agent's next turn). */
  setPageSkills: (id: string, skillIds: string[]) =>
    request<PageSettings>("PATCH", `/api/pages/${encodeURIComponent(id)}/skills`, { skillIds }),
  setPagePointAt: (id: string, pointAt: string[]) =>
    request<PageSettings>("PATCH", `/api/pages/${encodeURIComponent(id)}/point-at`, { pointAt }),
  /** A folder the page's agent reads besides its project (from its next turn). */
  addPageFolder: (id: string, path: string) =>
    request<string[]>("POST", `/api/pages/${encodeURIComponent(id)}/folders`, { path }),
  removePageFolder: (id: string, path: string) =>
    request<string[]>("DELETE", `/api/pages/${encodeURIComponent(id)}/folders`, { path }),
  /** The user's answer to the website or folder question the page's agent waits on. */
  answerPageQuestion: (id: string, questionId: string, response: string) =>
    request<PageMessage>("POST", `/api/pages/${encodeURIComponent(id)}/question`, {
      id: questionId,
      response,
    }),
  /** Settings → Pages: the "Always" answers of pages with no project. */
  pageRules: () => request<PermissionRule[]>("GET", "/api/pages/rules"),
  addPageRule: (rule: PermissionRule) =>
    request<PermissionRule[]>("POST", "/api/pages/rules", rule),
  removePageRule: (key: PermissionRuleKey) =>
    request<PermissionRule[]>("DELETE", "/api/pages/rules", key),
  pageSecretOverride: (id: string, allow: boolean) =>
    request<PageMessage>("POST", `/api/pages/${encodeURIComponent(id)}/secret-override`, {
      allow,
    }),
  /**
   * Ask Kith to fix: the version and the page's error, sent apart. The server writes the message
   * and adds the error as labelled page text.
   */
  askPageFix: (id: string, n: number, message: string) =>
    request<PageMessage>("POST", `/api/pages/${encodeURIComponent(id)}/versions/${n}/fix`, {
      message,
    }),
  /** The error the page's script hit in the user's browser (stored once per version). */
  reportScriptError: (id: string, n: number, message: string) =>
    request<void>("POST", `/api/pages/${encodeURIComponent(id)}/versions/${n}/script-error`, {
      message,
    }),
  /** Not now, on an agent's library request in a page's Chat. */
  pageLibraryNotNow: (pageId: string, messageId: string) =>
    request<PageMessage>(
      "POST",
      `/api/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}/not-now`,
    ),
  /** Publish, on a card of a draft the agent left unpublished: the next version, or the problems. */
  publishPageDraft: (pageId: string, messageId: string) =>
    request<PageMessage>(
      "POST",
      `/api/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}/draft/publish`,
    ),
  /** Discard, on a draft card: the agent's page file goes back to the latest version. */
  discardPageDraft: (pageId: string, messageId: string) =>
    request<PageMessage>(
      "POST",
      `/api/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}/draft/discard`,
    ),
  /** Settings → Pages: whether Kith has its browser (Chromium). */
  pageRenderer: () => request<PageRendererStatus>("GET", "/api/pages/renderer"),
  /** Settings → Pages → Libraries. */
  pageLibraries: () => request<PageLibraryInfo[]>("GET", "/api/pages/libraries"),
  setPageLibraryEnabled: (id: string, enabled: boolean) =>
    request<PageLibraryInfo>("POST", `/api/pages/libraries/${encodeURIComponent(id)}/enabled`, {
      enabled,
    }),
  /** Add an Available library (or Replace a downloaded one): Kith's server downloads it. */
  downloadPageLibrary: (id: string) =>
    request<PageLibraryInfo>("POST", `/api/pages/libraries/${encodeURIComponent(id)}/download`),
  /** A file for Add from file, staged until the user confirms; returns its size and sha256. */
  uploadPageLibraryFile: (kind: "script" | "style", file: File) =>
    request<PageLibraryUpload>(
      "POST",
      `/api/pages/libraries/uploads?${new URLSearchParams({ kind })}`,
      file,
    ),
  addPageLibraryFromFile: (input: AddPageLibraryFileInput) =>
    request<PageLibraryInfo>("POST", "/api/pages/libraries/from-file", input),
  removePageLibrary: (id: string) =>
    request<RemovePageLibraryResult>("DELETE", `/api/pages/libraries/${encodeURIComponent(id)}`),
  /** A task's long jobs, with their live state and the end of their output. */
  jobs: (taskId: string) => request<TaskJob[]>("GET", `/api/lead/tasks/${taskId}/jobs`),
  /** Part of a job's full log: lines after a byte offset (new), before one (older), or the end. */
  jobLog: (taskId: string, jobId: string, range: { after?: number; before?: number } = {}) =>
    request<JobLogPart>(
      "GET",
      `/api/lead/tasks/${taskId}/jobs/${encodeURIComponent(jobId)}/log${
        range.after !== undefined
          ? `?after=${range.after}`
          : range.before !== undefined
            ? `?before=${range.before}`
            : ""
      }`,
    ),
  stopJob: (taskId: string, jobId: string) =>
    request<TaskJob>("POST", `/api/lead/tasks/${taskId}/jobs/${encodeURIComponent(jobId)}/stop`),
  permissionRecord: (taskId: string) =>
    request<PermissionRecordEntry[]>("GET", `/api/lead/tasks/${taskId}/permission-record`),
  discardAttachment: (projectId: string, id: string) =>
    request<void>("DELETE", `/api/projects/${projectId}/attachments/${id}`),
  uploadAttachment: (projectId: string, file: File) =>
    request<TaskAttachment>(
      "POST",
      `/api/projects/${projectId}/attachments?${new URLSearchParams({ name: file.name })}`,
      file,
    ),
  runtimes: () => request<RuntimeInventory>("GET", "/api/runtimes"),
  refreshRuntimes: () => request<RuntimeInventory>("POST", "/api/runtimes/refresh"),
  refreshRuntime: (runtime: RuntimeName) =>
    request<RuntimeInstallation>("POST", `/api/runtimes/${runtime}/refresh`),
  addOpenCode: (executable: string) =>
    request<RuntimeProfile>("POST", "/api/opencode-installations", { executable }),
  checkOpenCode: (id: string) =>
    request<RuntimeProfile>("POST", `/api/opencode-installations/${id}/check`),
  setOpenCodeDefaultModel: (id: string, model: string | null) =>
    request<RuntimeProfile>("PATCH", `/api/opencode-installations/${id}`, { model }),
  configureProjectOpenCode: (
    projectId: string,
    id: string,
    patch: {
      enabled?: boolean;
      model?: string | null;
      isDefault?: true;
    },
  ) =>
    request<ProjectAgent | null>(
      "PATCH",
      `/api/projects/${projectId}/opencode-installations/${id}`,
      patch,
    ),
  profiles: () => request<RuntimeProfile[]>("GET", "/api/runtime-profiles"),
  createProfile: (body: {
    runtime: RuntimeName;
    label: string;
    nativeConfigRoot?: string | null;
    configProfile?: string | null;
    displayIdentity?: string | null;
  }) => request<RuntimeProfile>("POST", "/api/runtime-profiles", body),
  updateProfile: (
    id: string,
    body: Partial<{
      runtime: RuntimeName;
      label: string;
      nativeConfigRoot: string | null;
      configProfile: string | null;
      displayIdentity: string | null;
      maxSessions: number | null;
    }>,
  ) => request<RuntimeProfile>("PATCH", `/api/runtime-profiles/${id}`, body),
  loginHolds: () => request<LoginHold[]>("GET", "/api/login-holds"),
  clearLoginHold: (accountKey: string) =>
    request<void>("DELETE", `/api/login-holds/${encodeURIComponent(accountKey)}`),
  validateProfile: (id: string) =>
    request<{ ok: boolean; status: string; messages: string[] }>(
      "POST",
      `/api/runtime-profiles/${id}/validate`,
    ),
  setDefaultProfile: (id: string) =>
    request<RuntimeProfile>("POST", `/api/runtime-profiles/${id}/default`),
  browseDirectory: (path?: string | null) =>
    request<DirectoryListing>(
      "GET",
      `/api/filesystem${path ? `?path=${encodeURIComponent(path)}` : ""}`,
    ),
  projects: () => request<Project[]>("GET", "/api/projects"),
  createProject: (body: Record<string, unknown>) =>
    request<ProjectWithGit>("POST", "/api/projects", { mode: "create", ...body }),
  importProject: (body: Record<string, unknown>) =>
    request<ProjectWithGit>("POST", "/api/projects", { mode: "import", ...body }),
  /** The Git repository above a folder and the Kith project there; 400 when the folder is gone. */
  suggestProject: (path: string) =>
    request<ProjectSuggestion>("GET", `/api/projects/suggest?${new URLSearchParams({ path })}`),
  updateProject: (id: string, body: Record<string, unknown>) =>
    request<Project>("PATCH", `/api/projects/${id}`, body),
  removeProject: (id: string) => request<void>("DELETE", `/api/projects/${id}`),
  /** A project's agent config files, or (projectId null) your personal ones. */
  agentConfig: (projectId: string | null) =>
    request<AgentConfigListing>("GET", agentConfigBase(projectId)),
  agentConfigFile: (projectId: string | null, fileId: string) =>
    request<AgentConfigContent>(
      "GET",
      `${agentConfigBase(projectId)}/${encodeURIComponent(fileId)}`,
    ),
  saveAgentConfigFile: (
    projectId: string | null,
    fileId: string,
    body: { content: string; version: string | null },
  ) =>
    request<AgentConfigContent>(
      "PUT",
      `${agentConfigBase(projectId)}/${encodeURIComponent(fileId)}`,
      body,
    ),
  projectAgents: (id: string) => request<ProjectAgent[]>("GET", `/api/projects/${id}/agents`),
  worktrees: (projectId: string) =>
    request<ProjectWorktrees>("GET", `/api/projects/${projectId}/worktrees`),
  reclaimWorktrees: (projectId: string, keep?: number) =>
    request<WorktreeReclaimResult>("POST", `/api/projects/${projectId}/worktrees/reclaim`, {
      ...(keep !== undefined ? { keep } : {}),
    }),
  deleteWorktree: (projectId: string, worktreeId: string, force = false, removeUnplaced = false) =>
    request<{ removed: string }>(
      "POST",
      `/api/projects/${projectId}/worktrees/${encodeURIComponent(worktreeId)}/delete`,
      { force, removeUnplaced },
    ),
  updateAgent: (projectId: string, agentId: string, body: Record<string, unknown>) =>
    request<ProjectAgent>("PATCH", `/api/projects/${projectId}/agents/${agentId}`, body),
  webhooks: (projectId: string) => request<Webhook[]>("GET", `/api/projects/${projectId}/webhooks`),
  createWebhook: (projectId: string, body: Record<string, unknown>) =>
    request<Webhook>("POST", `/api/projects/${projectId}/webhooks`, body),
  updateWebhook: (projectId: string, webhookId: string, body: Record<string, unknown>) =>
    request<Webhook>("PATCH", `/api/projects/${projectId}/webhooks/${webhookId}`, body),
  deleteWebhook: (projectId: string, webhookId: string) =>
    request<void>("DELETE", `/api/projects/${projectId}/webhooks/${webhookId}`),
  testWebhook: (projectId: string, webhookId: string) =>
    request<WebhookDelivery>("POST", `/api/projects/${projectId}/webhooks/${webhookId}/test`),
  webhookDeliveries: (projectId: string, webhookId: string) =>
    request<WebhookDelivery[]>(
      "GET",
      `/api/projects/${projectId}/webhooks/${webhookId}/deliveries`,
    ),
  projectBranches: (id: string) =>
    request<{
      current: string | null;
      baseRef: string | null;
      branches: Array<{ name: string; sha: string }>;
      dirty: boolean;
      changedCount: number;
      untrackedCount: number;
    }>("GET", `/api/projects/${id}/branches`),
  resolveRef: (id: string, ref: string) =>
    request<{ ref: string; sha: string; committedAt: string | null }>(
      "GET",
      `/api/projects/${id}/resolve-ref?ref=${encodeURIComponent(ref)}`,
    ),
  gitStatus: (id: string) =>
    request<{ status: GitStatus; instructions: string | null }>(
      "GET",
      `/api/projects/${id}/git-status`,
    ),
  folderGit: (path: string) =>
    request<GitStatus>("GET", `/api/filesystem/git?path=${encodeURIComponent(path)}`),
  gitInit: (id: string, createInitialCommit: boolean) =>
    request<ProjectWithGit>("POST", `/api/projects/${id}/git-init`, { createInitialCommit }),
  tasks: (projectId?: string, includeArchived = true) => {
    const params = new URLSearchParams();
    if (projectId) params.set("projectId", projectId);
    if (includeArchived) params.set("includeArchived", "1");
    const query = params.toString();
    return request<Task[]>("GET", `/api/tasks${query ? `?${query}` : ""}`);
  },
  /** Edit a task before it starts: its text, skills and execution settings. */
  updateLeadTask: (
    id: string,
    values: { task: Record<string, unknown>; policy: Record<string, unknown> },
  ) => request<Task>("PATCH", `/api/lead/tasks/${id}`, values),
  linear: (projectId: string) =>
    request<LinearConnection>("GET", `/api/projects/${projectId}/linear`),
  connectLinear: (projectId: string, input: LinearConnectInput) =>
    request<{ connection: LinearConnection; teams: LinearTeam[] }>(
      "PUT",
      `/api/projects/${projectId}/linear`,
      input,
    ),
  disconnectLinear: (projectId: string) =>
    request<void>("DELETE", `/api/projects/${projectId}/linear`),
  linearTeams: (projectId: string) =>
    request<LinearTeam[]>("GET", `/api/projects/${projectId}/linear/teams`),
  linearIssues: (
    projectId: string,
    filter: { query?: string; project?: string; cycle?: string } = {},
  ) => {
    const params = new URLSearchParams();
    if (filter.query) params.set("q", filter.query);
    if (filter.project) params.set("project", filter.project);
    if (filter.cycle) params.set("cycle", filter.cycle);
    return request<LinearIssue[]>("GET", `/api/projects/${projectId}/linear/issues?${params}`);
  },
  linearFilters: (projectId: string) =>
    request<LinearFilters>("GET", `/api/projects/${projectId}/linear/filters`),
  createLeadTasks: (input: CreateLeadTasksRequest) =>
    request<CreateLeadTasksResult>("POST", "/api/lead/tasks/batch", input),
  linearIssue: (projectId: string, issue: string) =>
    request<{
      issue: LinearIssue;
      draft: { title: string; prompt: string; acceptanceCriteria: string | null };
    }>("GET", `/api/projects/${projectId}/linear/issues/${encodeURIComponent(issue)}`),
  /** The page a task started from, or null (also from an older server without the route). */
  taskPage: (taskId: string) =>
    request<TaskPageLink | null>("GET", `/api/tasks/${encodeURIComponent(taskId)}/page`).catch(
      (caught: unknown) => {
        if (caught instanceof ApiError && caught.code === "NOT_FOUND") return null;
        throw caught;
      },
    ),
  /** The task's Pages tab: the page it started from and the pages its agents made. */
  taskPages: (taskId: string) =>
    request<TaskPagesList>("GET", `/api/tasks/${encodeURIComponent(taskId)}/pages`),
  /** Comments on a page the task made: they go to the task's Chat (the lead reads them). */
  sendTaskPageComments: (
    taskId: string,
    input: {
      pageId: string;
      version: number;
      text: string;
      parts: PagePartComment[];
      requestId?: string;
    },
  ) => request<unknown>("POST", `/api/tasks/${encodeURIComponent(taskId)}/page-comments`, input),
  taskIssue: (taskId: string) =>
    request<{
      link: TaskIssueLink;
      posts: { key: string; status: string; error: string | null }[];
    } | null>("GET", `/api/tasks/${taskId}/issue`),
  cleanupWorker: (taskId: string, workerId: string, force = false) =>
    request<{ removed: boolean }>(
      "POST",
      `/api/lead/tasks/${taskId}/workers/${encodeURIComponent(workerId)}/cleanup`,
      { force, deleteBranch: false },
    ),
  reviseLead: (
    id: string,
    context: LeadContext,
    text: string,
    files?: { attachmentIds: string[]; attachmentPages: TaskAttachmentPages },
    /** fromChat: typed in the Chat box, so it answers the lead's oldest open question. */
    options?: { fromChat?: boolean },
  ) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/revise`, {
      generation: context.run.generation,
      revision: context.run.revision,
      text,
      ...files,
      ...(options?.fromChat ? { fromChat: true } : {}),
    }),
  keepLead: (
    id: string,
    context: LeadContext,
    commit?: { message: string; choices: Record<string, "include" | "leave"> },
  ) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/keep`, {
      generation: context.run.generation,
      revision: context.run.revision,
      ...(commit ? { commit } : {}),
    }),
  commitPreview: (id: string) =>
    request<CommitPreview>("GET", `/api/lead/tasks/${id}/commit-preview`),
  workerActivity: (id: string, attemptId: string) =>
    request<{ message: TaskMessage | null; events: EventEnvelope[] }>(
      "GET",
      `/api/lead/tasks/${id}/worker-activity/${attemptId}`,
    ),
  toolCall: (id: string, callId: string) =>
    request<EventEnvelope[]>(
      "GET",
      `/api/lead/tasks/${id}/tool-calls/${encodeURIComponent(callId)}`,
    ),
  workerEvents: (id: string) =>
    request<EventEnvelope[]>("GET", `/api/lead/tasks/${id}/worker-events`),
  helperEvents: (id: string, helperId: string) =>
    request<EventEnvelope[]>(
      "GET",
      `/api/lead/tasks/${id}/helpers/${encodeURIComponent(helperId)}/events`,
    ),
  testSuggestion: (id: string) =>
    request<{ configured: boolean; suggestion: { command: string; reason: string } | null }>(
      "GET",
      `/api/lead/tasks/${id}/test-suggestion`,
    ),
  addTestCommand: (id: string, command: string) =>
    request<unknown>("POST", `/api/lead/tasks/${id}/test-command`, { command }),
  startLead: (
    id: string,
    text = "",
    files?: { attachmentIds: string[]; attachmentPages: TaskAttachmentPages },
    requestId: string = crypto.randomUUID(),
    /** fromChat: typed in the Chat box, so it answers the lead's oldest open question. */
    options?: { fromChat?: boolean },
  ) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/start`, {
      text,
      ...files,
      requestId,
      ...(options?.fromChat ? { fromChat: true } : {}),
    }),
  pauseLead: (id: string) => request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/pause`, {}),
  resumeLead: (id: string) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/resume`, {
      requestId: crypto.randomUUID(),
    }),
  /** Answer one item of a task's "needs you" list (the server checks it still waits). */
  answerNeed: (
    taskId: string,
    itemId: string,
    body: { action: string; text?: string; files?: string[]; option?: number },
  ) =>
    request<unknown>("POST", `/api/lead/tasks/${taskId}/needs/${encodeURIComponent(itemId)}`, body),
  answerBlocker: (id: string, answer: BlockerAnswer, files?: string[]) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/blocker-answer`, {
      answer,
      ...(files ? { files } : {}),
    }),
  changeAgentFallback: (id: string, value: { enabled: boolean; order: string[] }) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/agent-fallback`, value),
  switchWaitingAgent: (
    id: string,
    wait: { who: "lead" | "worker"; workerId: string | null },
    agentId: string,
  ) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/switch-agent`, {
      role: wait.who,
      agentId,
      ...(wait.who === "worker" ? { workerId: wait.workerId } : {}),
    }),
  changeLeadPermission: (id: string, permissionLevel: PermissionLevel) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/permission`, { permissionLevel }),
  cancelLead: (id: string) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/cancel`, {}),
  inPlaceReview: (id: string) =>
    request<InPlaceReview>("GET", `/api/lead/tasks/${id}/in-place-review`),
  discardPreview: (id: string) =>
    request<WorktreeDiscardPreview>("GET", `/api/lead/tasks/${id}/discard-preview`),
  discardLead: (id: string) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/discard`, {}),
  requestLeadReview: (id: string, context: LeadContext) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/review`, {
      generation: context.run.generation,
      revision: context.run.revision,
    }),
  closeNoChanges: (id: string, resultId: string) =>
    request<LeadContext["run"]>("POST", `/api/lead/tasks/${id}/close-no-changes`, { resultId }),
  taskContext: (id: string) => request<TaskContext>("GET", `/api/tasks/${id}/context`),
  /** The task's bounded current state: no list that grows with its history. */
  taskSummary: (id: string) => request<TaskSummary>("GET", `/api/tasks/${id}/context?view=summary`),
  archiveTask: (id: string) => request<Task>("POST", `/api/tasks/${id}/archive`),
  unarchiveTask: (id: string) => request<Task>("POST", `/api/tasks/${id}/unarchive`),
  /** Chat, one page: newest first, `before`, `after=<watermark>` (catch-up), `around=<id>`. */
  messagePage: (id: string, query: PageQuery) =>
    request<HistoryPage<ChatMessage>>("GET", `/api/tasks/${id}/messages?${pageParams(query)}`),
  /** "What happened", one page: newest first, `before`, `after=<watermark>` (catch-up). */
  timelinePage: (id: string, query: PageQuery) =>
    request<HistoryPage<TimelineItem>>(
      "GET",
      `/api/lead/tasks/${id}/history?view=timeline${query.before || query.after || query.limit ? `&${pageParams(query)}` : ""}`,
    ),
  /** One page of a task page list: newest first, `before=<cursor>`; `after` re-reads the newest. */
  listPage: <K extends keyof TaskLists>(id: string, name: K, query: PageQuery) =>
    request<HistoryPage<ListEntry<TaskLists[K]>>>(
      "GET",
      `/api/tasks/${id}/lists/${name}?${pageParams(query)}`,
    ),
  interaction: (id: string) => request<Interaction>("GET", `/api/interactions/${id}`),
  diff: (id: string) => request<TaskChangeSet>("GET", `/api/tasks/${id}/diff`),
  /** Commits files the task left out (its change set's `left`) onto its branch. */
  includeLeft: (id: string, paths: string[]) =>
    request<{ commitSha: string; files: string[] }>("POST", `/api/tasks/${id}/left/include`, {
      paths,
    }),
  diffFile: (taskId: string, path: string) =>
    request<DiffFilePatch>(
      "GET",
      `/api/tasks/${taskId}/diff/file?path=${encodeURIComponent(path)}`,
    ),
  commitDetail: (taskId: string, sha: string) =>
    request<CommitDetail>("GET", `/api/tasks/${taskId}/commits/${encodeURIComponent(sha)}`),
  taskFiles: (taskId: string, path = "") =>
    request<WorktreeFileListing>(
      "GET",
      `/api/tasks/${taskId}/files${path ? `?path=${encodeURIComponent(path)}` : ""}`,
    ),
  /** A link that opens a worktree file in the browser (PDFs and images show directly). */
  taskFileRawUrl: (taskId: string, path: string) =>
    `/api/tasks/${taskId}/files/raw?path=${encodeURIComponent(path)}`,
  taskFileContent: (taskId: string, path: string) =>
    request<WorktreeFileContent>(
      "GET",
      `/api/tasks/${taskId}/files/content?path=${encodeURIComponent(path)}`,
    ),
  skills: (query = "") =>
    request<SkillList>("GET", `/api/skills${query ? `?q=${encodeURIComponent(query)}` : ""}`),
  createSkill: (body: SkillWriteBody) => request<Skill>("POST", "/api/skills", body),
  importSkill: (path: string) => request<Skill>("POST", "/api/skills/import", { path }),
  getSkill: (id: string) => request<SkillDetail>("GET", `/api/skills/${id}`),
  updateSkill: (id: string, body: SkillWriteBody) =>
    request<Skill>("PUT", `/api/skills/${id}`, body),
  deleteSkill: (id: string) => request<void>("DELETE", `/api/skills/${id}`),
  projectSkills: (projectId: string, query = "") =>
    request<SkillList>(
      "GET",
      `/api/projects/${projectId}/skills${query ? `?q=${encodeURIComponent(query)}` : ""}`,
    ),
  createProjectSkill: (projectId: string, body: SkillWriteBody) =>
    request<Skill>("POST", `/api/projects/${projectId}/skills`, body),
  importProjectSkill: (projectId: string, path: string) =>
    request<Skill>("POST", `/api/projects/${projectId}/skills/import`, { path }),
  setSkillDefaults: (projectId: string, skillIds: string[]) =>
    request<{ skillDefaults: string[] }>("PUT", `/api/projects/${projectId}/skill-defaults`, {
      skillIds,
    }),
  /** The skills ticked for the project's new pages (separate from the task default). */
  setPageSkillDefaults: (projectId: string, skillIds: string[]) =>
    request<{ pageSkillIds: string[] }>("PUT", `/api/projects/${projectId}/page-skill-defaults`, {
      skillIds,
    }),
  /** The user's copy of a skill: how a built-in skill is edited. */
  duplicateSkill: (id: string) => request<Skill>("POST", `/api/skills/${id}/duplicate`),
  chat: (platform: ChatPlatform) => request<ChatConnection>("GET", `/api/chat/${platform}`),
  configureChat: (platform: ChatPlatform, input: ChatConnectionInput) =>
    request<ChatConnection>("PUT", `/api/chat/${platform}`, input),
  testChat: (platform: ChatPlatform) =>
    request<{ sent: boolean }>("POST", `/api/chat/${platform}/test`),
  allWorkflows: () => request<TaskWorkflow[]>("GET", "/api/workflows"),
  createWorkflow: (projectId: string, name: string) =>
    request<TaskWorkflow>("POST", `/api/projects/${projectId}/workflows`, { name }),
  renameWorkflow: (id: string, name: string) =>
    request<TaskWorkflow>("PATCH", `/api/workflows/${id}`, { name }),
  deleteWorkflow: (id: string) => request<void>("DELETE", `/api/workflows/${id}`),
  setWorkflowItems: (id: string, items: TaskWorkflowItem[]) =>
    request<TaskWorkflow>("PUT", `/api/workflows/${id}/items`, { items }),
  startWorkflow: (id: string) => request<TaskWorkflow>("POST", `/api/workflows/${id}/start`),
  pauseWorkflow: (id: string) => request<TaskWorkflow>("POST", `/api/workflows/${id}/pause`),
  taskWorkflow: (taskId: string) =>
    request<TaskWorkflow | null>("GET", `/api/tasks/${taskId}/workflow`),
  updateFromBase: (id: string, destinationBranch: string) =>
    request<{ updated: boolean; conflicts: MergeConflict[] }>(
      "POST",
      `/api/lead/tasks/${id}/update-from-base`,
      { destinationBranch },
    ),
  baseUpdate: (id: string) =>
    request<BaseUpdate | null>("GET", `/api/lead/tasks/${id}/base-update`),
  preflight: (id: string, destinationBranch: string) =>
    request<MergePreflight>(
      "GET",
      `/api/tasks/${id}/merge/preflight?destinationBranch=${encodeURIComponent(destinationBranch)}`,
    ),
  merge: (
    id: string,
    destinationBranch: string,
    commitMessage?: string,
    produced?: ProducedChoice,
  ) =>
    request<{ task: Task; mergedSha: string; produced?: ProducedPlacement }>(
      "POST",
      `/api/tasks/${id}/merge`,
      {
        destinationBranch,
        ...(commitMessage?.trim() ? { commitMessage: commitMessage.trim() } : {}),
        ...(produced?.paths.length ? { produced } : {}),
      },
    ),
  /** What the task made outside Git (phase 3). */
  produced: (id: string) => request<ProducedList>("GET", `/api/tasks/${id}/produced`),
  /** Places produced files again, after a placement that didn't complete. */
  placeProduced: (id: string, choice: ProducedChoice) =>
    request<ProducedPlacement>("POST", `/api/tasks/${id}/produced/place`, choice),
  /** `removeUnplaced`: remove the folder although produced files were never placed. */
  cleanup: (id: string, deleteBranch: boolean, force = false, removeUnplaced = false) =>
    request<{ removed: boolean; message: string }>("POST", `/api/tasks/${id}/cleanup`, {
      deleteBranch,
      force,
      removeUnplaced,
    }),
  interactions: (state?: string, taskId?: string) => {
    const params = new URLSearchParams();
    if (state) params.set("state", state);
    if (taskId) params.set("taskId", taskId);
    return request<Interaction[]>("GET", `/api/interactions?${params.toString()}`);
  },
  waiting: () => request<Record<string, string>>("GET", "/api/lead/waiting"),
  /** Every open task's "needs you" items, by task id (the server decides them). */
  needs: () => request<Record<string, NeedItem[]>>("GET", "/api/lead/needs"),
  respond: (id: string, response: InteractionResponse) =>
    request<Interaction>("POST", `/api/interactions/${id}/respond`, response),
  permissionRules: (projectId: string) =>
    request<PermissionRule[]>("GET", `/api/projects/${projectId}/permission-rules`),
  addPermissionRule: (projectId: string, rule: PermissionRule) =>
    request<PermissionRule[]>("POST", `/api/projects/${projectId}/permission-rules`, rule),
  removePermissionRule: (projectId: string, key: PermissionRuleKey) =>
    request<PermissionRule[]>("DELETE", `/api/projects/${projectId}/permission-rules`, key),
  allowances: (runtime: string, projectId: string | null) =>
    request<ProviderAllowances>(
      "GET",
      `/api/allowances/${runtime}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
    ),
  changeAllowance: (runtime: string, projectId: string | null, value: AllowanceChange) =>
    request<ProviderAllowances>(
      "PATCH",
      `/api/allowances/${runtime}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
      value,
    ),
  modelAccess: (projectId: string | null) =>
    request<ProviderModelAccess[]>(
      "GET",
      projectId
        ? `/api/model-access?projectId=${encodeURIComponent(projectId)}`
        : "/api/model-access",
    ),
  updateModelAccess: (runtime: string, projectId: string | null, models: string[] | null) =>
    request<ProviderModelAccess[]>(
      "PATCH",
      `/api/model-access/${encodeURIComponent(runtime)}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
      { models },
    ),
  usage: (query: { runtime?: string; group?: UsageGroup; since?: number; taskId?: string }) => {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) params.set(name, String(value));
    }
    return request<ProviderUsageSummary>("GET", `/api/usage?${params}`);
  },
  resources: () => request<ResourceSnapshot>("GET", "/api/resources"),
  /** Kith's disk use; `fresh` measures now instead of returning the last measurement. */
  diskUsage: (fresh = false) =>
    request<DiskUsage>("GET", `/api/resources/disk${fresh ? "?fresh=1" : ""}`),
  settings: () => request<ExecutionSettings>("GET", "/api/settings/execution"),
  updateSettings: (body: Partial<ExecutionSettings>) =>
    request<ExecutionSettings>("PATCH", "/api/settings/execution", body),
  providerSettings: () => request<ProviderSettings>("GET", "/api/settings/providers"),
  updateProviderSettings: (body: Partial<ProviderSettings>) =>
    request<ProviderSettings>("PATCH", "/api/settings/providers", body),
  claudeToken: () => request<ClaudeTokenStatus>("GET", "/api/settings/claude-token"),
  saveClaudeToken: (token: string) =>
    request<ClaudeTokenStatus>("PUT", "/api/settings/claude-token", { token }),
  clearClaudeToken: () => request<ClaudeTokenStatus>("DELETE", "/api/settings/claude-token"),
  diagnostics: () => request<Record<string, unknown>>("GET", "/api/diagnostics"),
  updates: () => request<UpdateStatus>("GET", "/api/settings/updates"),
  setUpdateCheck: (check: boolean) =>
    request<UpdateStatus>("PATCH", "/api/settings/updates", { check }),
};

export function modelOptionsFor(
  inventory: RuntimeInventory | null,
  runtime: string,
): ModelOption[] {
  return inventory?.runtimes.find((entry) => entry.runtime === runtime)?.models ?? [];
}

export function selectionLabel(selection: RuntimeSelection): string {
  if (!selection.model) return `${selection.runtime} (default model)`;
  // OpenCode's model ids already start with their provider ("opencode-go/deepseek-…").
  const provider =
    selection.provider && !selection.model.startsWith(`${selection.provider}/`)
      ? `${selection.provider}/`
      : "";
  return `${selection.runtime} / ${provider}${selection.model}`;
}

export type { EventEnvelope, Interaction, Project, Task, TaskChangeSet };
