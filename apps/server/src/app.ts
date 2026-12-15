import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { AgentRuntimeAdapter } from "@kith/adapter-contract";
import type {
  EventEnvelope,
  RuntimeInstallation,
  RuntimeInventory,
  RuntimeSelection,
  TaskAttachment,
  TaskPageLink,
  TaskPagesList,
} from "@kith/contracts";
import {
  AgentFallbackSchema,
  AllowanceChangeSchema,
  BLOCKER_ANSWERS,
  ChatConnectionInputSchema,
  ChatPlatformSchema,
  CreateLeadTaskInputSchema,
  CreateLeadTasksInputSchema,
  CreateProjectInputSchema,
  EnginePolicySchema,
  ExecutionSettingsSchema,
  HarnessError,
  ImportProjectInputSchema,
  InteractionResponseSchema,
  LinearConnectInputSchema,
  ModelAccessUpdateSchema,
  PermissionLevelSchema,
  PermissionRuleKeySchema,
  PermissionRuleSchema,
  ProjectAgentInputSchema,
  ProjectAgentPatchSchema,
  ProjectPatchSchema,
  ProviderSettingsSchema,
  RuntimeNameSchema,
  SetAgentConfigInputSchema,
  SkillRoleSchema,
  TASK_LISTS,
  TaskAttachmentIdsSchema,
  TaskAttachmentPagesSchema,
  TaskPageCommentsInputSchema,
  TaskWorkflowItemSchema,
  UpdateSettingsPatchSchema,
  UsageGroupSchema,
  VerificationCommandSchema,
  WebhookInputSchema,
  WebhookPatchSchema,
} from "@kith/contracts";
import { z } from "zod";
import { openCodeSignInCommand } from "./adapters/acp/opencode-installation.js";
import { loadConfig } from "./config.js";
import { AgentRepository } from "./db/agent-repository.js";
import { ConversationRepository } from "./db/conversation-repository.js";
import { acquireInstanceLock, Database } from "./db/database.js";
import { decisionBody } from "./db/decision-records.js";
import { BoundedEventQueue, EventStore } from "./db/event-store.js";
import { currentSchemaVersion } from "./db/migrations.js";
import { PageRepository } from "./db/page-repository.js";
import { Repositories } from "./db/repositories.js";
import { SkillRepository } from "./db/skill-repository.js";
import { TaskPageLinks } from "./db/task-page-links.js";
import { VerificationRepository } from "./db/verification-repository.js";
import { WebhookRepository } from "./db/webhook-repository.js";
import { createSseWriter, Router, sendJson, startHttpServer } from "./http/server.js";
import { createLogger } from "./logger.js";
import { TaskCoordinator } from "./orchestration/coordinator.js";
import { normalizeRule } from "./orchestration/permission-gate.js";
import { permissionRecord } from "./orchestration/permission-record.js";
import {
  carryFromWorker,
  chosenFiles,
  ignoredFiles,
  placeProduced,
  sameContent,
  sinceBaseline,
  unplacedOutputs,
} from "./orchestration/produced-files.js";
import { folderContinuesIn } from "./orchestration/rework.js";
import { stopActions } from "./orchestration/right-now.js";
import { createLeadAdapter } from "./orchestration/runtime-factory.js";
import { OrchestrationStore } from "./orchestration/store.js";
import { cacheFolderOf } from "./orchestration/tool-caches.js";
import { taskPageCommentsSummary } from "./pages/page-comments.js";
import type { PageLibraryDownloads } from "./pages/page-library-registry.js";
import { appPageProviders } from "./pages/page-providers.js";
import { ChromiumRenderer, NO_RENDERER, type PageRenderer } from "./pages/page-renderer.js";
import {
  pageModelContext,
  registerPageLibraryRoutes,
  registerPageRoutes,
} from "./pages/page-routes.js";
import { startPageServer } from "./pages/page-server.js";
import { PageService, publicPage } from "./pages/page-service.js";
import { PageSessionService, type PageSessionServiceOptions } from "./pages/page-session.js";
import { versionPath } from "./pages/page-store.js";
import { registerPageTaskChangeRoutes } from "./pages/page-task-changes.js";
import { upgradeStoredPages } from "./pages/page-upgrades.js";
import { TASK_ENDED, TaskPages } from "./pages/task-pages.js";
import type { AgentHome } from "./sandbox/agent-homes.js";
import type { prepareCheckSandbox, prepareSessionSandbox } from "./sandbox/session-preparation.js";
import { AgentConfigService } from "./services/agent-config-service.js";
import { AgentService } from "./services/agent-service.js";
import { ChatBridge, type ConnectorFactory } from "./services/chat/chat-bridge.js";
import { DiscordConnector } from "./services/chat/discord-connector.js";
import { SlackConnector } from "./services/chat/slack-connector.js";
import {
  claudeTokenLogin,
  claudeTokenSavedAt,
  clearClaudeToken,
  readClaudeToken,
  saveClaudeToken,
} from "./services/claude-token.js";
import { DiskUsageService } from "./services/disk-usage.js";
import { FilesystemService } from "./services/filesystem-service.js";
import { GitService } from "./services/git-service.js";
import { readGpus } from "./services/gpu-reader.js";
import { LeadTaskCreation } from "./services/lead-task-creation.js";
import { LinearService } from "./services/linear-service.js";
import { assertFolderPresent, ProjectService } from "./services/project-service.js";
import { ResourceService } from "./services/resource-service.js";
import { ReviewService } from "./services/review-service.js";
import { RuntimeRegistry } from "./services/runtime-registry.js";
import { SecretBox } from "./services/secret-box.js";
import { SettingsService } from "./services/settings-service.js";
import { SkillsService } from "./services/skills-service.js";
import { TaskAttachments } from "./services/task-attachments.js";
import { TaskHistoryService } from "./services/task-history-service.js";
import { TaskService } from "./services/task-service.js";
import { TaskWorkflowService } from "./services/task-workflow-service.js";
import { detectTestCommand } from "./services/test-command-detector.js";
import { TranscriptService } from "./services/transcript-service.js";
import { UpdateCheck } from "./services/update-check.js";
import { VerificationService } from "./services/verification-service.js";
import { WebhookService } from "./services/webhook-service.js";
import { WorktreeManager } from "./services/worktree-manager.js";
import { memoryAvailableMb, memoryWaitReason } from "./util/memory.js";
import { INSTALLED_FROM_NPM, KITH_VERSION } from "./version.js";

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const first = result.error.issues[0];
    const field = first?.path.join(".") || "body";
    const detail = first?.message ?? "invalid value";
    throw new HarnessError(
      "VALIDATION_ERROR",
      `Request validation failed: ${field}: ${detail}`,
      false,
      {
        issues: result.error.issues.slice(0, 10),
      },
    );
  }
  return result.data;
}

/**
 * Parse a partial update, keeping only fields present in the request. Zod's .partial()
 * still fills .default() values for missing keys, which would silently reset them.
 */
function parsePatch<T extends Record<string, unknown>>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = parse(schema, value ?? {});
  const sent = typeof value === "object" && value !== null ? value : {};
  return Object.fromEntries(Object.entries(parsed).filter(([key]) => key in sent)) as T;
}

/** `before`, `after` and `limit` of a paged history read. */
function pageQuery(url: URL): { before?: string; after?: string; limit?: number } {
  const query = url.searchParams;
  return {
    ...(query.has("before") ? { before: query.get("before")! } : {}),
    ...(query.has("after") ? { after: query.get("after")! } : {}),
    ...(query.has("limit") ? { limit: Number(query.get("limit")) } : {}),
  };
}

const RuntimeProfileInputSchema = z.object({
  runtime: RuntimeNameSchema,
  label: z.string().min(1).max(120),
  nativeConfigRoot: z.string().nullable().default(null),
  configProfile: z.string().nullable().default(null),
  displayIdentity: z.string().nullable().default(null),
});
const RuntimeProfilePatchSchema = RuntimeProfileInputSchema.partial().extend({
  /** At most this many sessions at once on this login; null removes the cap. */
  maxSessions: z.number().int().min(1).max(16).nullable().optional(),
});
const SkillInputSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().min(1).max(2000),
  body: z.string().min(1),
  roles: z.array(SkillRoleSchema).min(1).nullable().optional(),
});
const SkillImportSchema = z.object({ path: z.string().min(1) });
/** Produced files to place into the project: files or whole folders (paths from its root), less
 * `skip`; `replace` names those that may replace a different file already there. */
const ProducedChoiceSchema = z.object({
  paths: z.array(z.string().min(1).max(4096)),
  replace: z.array(z.string().min(1).max(4096)).default([]),
  skip: z.array(z.string().min(1).max(4096)).default([]),
});
const MergeSchema = z.object({
  destinationBranch: z.string().min(1),
  /** Message for committing the task's remaining changes; Kith's default when empty. */
  commitMessage: z.string().max(5000).optional(),
  /** Produced files to place into the project (paths from its root), and which may replace a
   * different file already there. */
  produced: ProducedChoiceSchema.optional(),
});
/** The result line of a task whose worktree and branch Discard removed. */
export const TASK_DISCARDED = "Discarded. The task's branch and worktree were removed.";
const CleanupSchema = z.object({
  deleteBranch: z.boolean().default(true),
  force: z.boolean().default(false),
  /** Remove the folder although produced files in it never reached the project. */
  removeUnplaced: z.boolean().default(false),
});
const ProjectCreateSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("create"), ...CreateProjectInputSchema.shape }),
  z.object({ mode: z.literal("import"), ...ImportProjectInputSchema.shape }),
]);

export interface CreateAppOptions {
  adapterFactory?: (selection: RuntimeSelection, agentHome?: AgentHome) => AgentRuntimeAdapter;
  inventory?: RuntimeInventory;
  skipDiscovery?: boolean;
  /** Stand-in for Linear's API in tests. */
  linearFetch?: typeof fetch;
  /** Stand-in for the Discord/Slack connections in tests. */
  chatConnector?: ConnectorFactory;
  /** Stand-in for building each session's sandbox (tests with fake agents). */
  prepareSandbox?: typeof prepareSessionSandbox;
  /** Stand-in for building the check commands' sandbox (tests). */
  prepareCheckSandbox?: typeof prepareCheckSandbox;
  /** Stand-ins for the page agent, its sandbox and the user's provider folder (tests). */
  pageSessions?: Pick<
    PageSessionServiceOptions,
    "createAdapter" | "createSandbox" | "realProviderRoot"
  >;
  /** Stand-in for the npm registry Settings downloads page libraries from (tests). */
  pageLibraryDownloads?: PageLibraryDownloads;
  /** Stand-in for Kith's page renderer (tests). Default: Chromium, unless KITH_PAGE_RENDERER=off. */
  pageRenderer?: PageRenderer;
}

export async function createApp(
  overrides: Parameters<typeof loadConfig>[0] = {},
  options: CreateAppOptions = {},
) {
  const config = loadConfig(overrides);
  const logger = createLogger({ logDir: config.logsDir }, "server");
  const lock = acquireInstanceLock(config.dataDir);
  const db = new Database(config.dbPath, logger);
  const repos = new Repositories(db);
  const events = new EventStore(db);
  const conversations = new ConversationRepository(db);
  const attachments = new TaskAttachments(db, config.dataDir);
  const transcript = new TranscriptService(conversations, repos, events, logger, attachments);
  const git = new GitService();
  const filesystem = new FilesystemService(config);
  const runtimes = new RuntimeRegistry(config, repos, logger);
  const agentRepository = new AgentRepository(db);
  const settings = new SettingsService(config, repos);
  const updates = new UpdateCheck({
    current: KITH_VERSION,
    installedFromNpm: INSTALLED_FROM_NPM,
    envOff: process.env.KITH_NO_UPDATE_CHECK === "1",
    settings: {
      get: (key, fallback) => repos.getSetting(key, fallback),
      set: (key, value) => repos.setSetting(key, value),
    },
  });
  const agentService = new AgentService(agentRepository, repos, runtimes, events, settings);
  const agentConfigService = new AgentConfigService(repos, runtimes);
  const webhookRepository = new WebhookRepository(db);
  const secretBox = new SecretBox(config.dataDir);
  const webhookService = new WebhookService(webhookRepository, repos, events, secretBox);
  const linear = new LinearService(repos, db, events, secretBox, options.linearFetch);
  const verificationRepository = new VerificationRepository(db);
  const verificationService = new VerificationService(
    repos,
    verificationRepository,
    events,
    logger,
    config.logsDir,
  );
  const skillRepository = new SkillRepository(db);
  const skillsService = new SkillsService(config, skillRepository, repos, events, logger);
  // Skills that come with Kith join the library once, unselected.
  skillsService.installBundled();
  const projects = new ProjectService(config, repos, events, git, runtimes, logger, () =>
    skillsService.taskBuiltInIds(),
  );
  const worktrees = new WorktreeManager(config, repos, events, git, logger);
  if (options.inventory) runtimes.prime(options.inventory);
  const tasks = new TaskService(repos, events, runtimes, skillsService, transcript, agentService);
  const resources = new ResourceService(repos);
  const diskUsage = new DiskUsageService(
    config,
    (projectId) => repos.getProject(projectId)?.name ?? null,
  );
  // The coordinator is made below; the check is only called once the app runs.
  const review = new ReviewService(repos, events, git, worktrees, (taskId) =>
    coordinator.requireProtectedFilesDecided(taskId),
  );

  const leadStore = new OrchestrationStore(db);
  const coordinator = new TaskCoordinator(
    config,
    leadStore,
    repos,
    agentService,
    worktrees,
    skillsService,
    conversations,
    transcript,
    events,
    (selection, agentHome) =>
      options.adapterFactory
        ? options.adapterFactory(selection, agentHome)
        : createLeadAdapter(config, repos, logger, selection, undefined, agentHome),
    () => memoryWaitReason(memoryAvailableMb(), settings.get().memoryReserveMb),
    verificationService,
    attachments,
  );
  if (options.prepareSandbox) coordinator.prepareSandbox = options.prepareSandbox;
  if (options.prepareCheckSandbox) coordinator.prepareCheckSandbox = options.prepareCheckSandbox;
  coordinator.slotLimits = () => {
    const holds = repos.listLoginHolds();
    return {
      maxLeadWorkerAgents: settings.maxLeadWorkerAgents(),
      loginCap: (accountKey) =>
        repos.getRuntimeProfile(accountKey.slice(accountKey.indexOf(":") + 1))?.maxSessions ?? null,
      hold: (accountKey) => holds.find((hold) => hold.accountKey === accountKey) ?? null,
      helperCap: (taskId) => coordinator.core.get(taskId)!.policy.maxHelperAgents,
    };
  };
  const workflows = new TaskWorkflowService(
    db,
    repos,
    events,
    (taskId, after) => coordinator.startInWorkflow(taskId, after),
    (taskId) => leadStore.get(taskId)?.phase ?? null,
  );
  coordinator.startGuard = (taskId) => workflows.startBlockReason(taskId);
  const pageRepository = new PageRepository(db);
  const taskPageLinks = new TaskPageLinks(db);
  coordinator.pageLinked = (taskId) => taskPageLinks.taskPageLink(taskId) !== null;
  coordinator.pageQuestions = (taskId) => taskPageLinks.taskPageLink(taskId)?.questions ?? null;
  coordinator.pageWords = (taskId) => taskPageLinks.taskPageLink(taskId)?.pageWords ?? null;
  coordinator.taskPagesMade = (taskId) => {
    const made = pageRepository.listByTask(taskId);
    if (!made.length) return [];
    const latest = pageRepository.latestVersions();
    return made
      .map((record) => ({
        title: record.title,
        pageId: record.id,
        version: latest.get(record.id) ?? 0,
      }))
      .filter((entry) => entry.version > 0)
      .map((entry) => ({
        ...entry,
        file: versionPath(pages.pagesRoot, entry.pageId, entry.version),
      }));
  };
  coordinator.pageSections = (taskId) => {
    const link = taskPageLinks.taskPageLink(taskId);
    // Not started from a page: no step may name a page section.
    if (!link) return [];
    if (link.sections !== "all") return link.sections;
    // "all": every section of the version (unknown once the version is gone).
    return pageRepository.version(link.pageId, link.version)?.summary.sections ?? null;
  };
  const creation = new LeadTaskCreation(
    repos,
    tasks,
    linear,
    git,
    coordinator,
    leadStore,
    workflows,
    attachments,
    pageRepository,
    taskPageLinks,
    config.dataDir,
    // `pages` is made below; this runs only when a task is created.
    (pageId, n) => pages.readVersionHtml(pageId, n),
  );
  /** The branch a task merges into: the project's base, or its checked-out branch. */
  const mergeTarget = async (taskId: string) => {
    const project = projects.getProject(tasks.getTask(taskId).projectId);
    return project.baseRef ?? (await git.currentBranch(project.canonicalPath)) ?? "HEAD";
  };
  const chat = new ChatBridge(
    db,
    repos,
    events,
    secretBox,
    {
      pendingPlan: (taskId) => {
        const run = leadStore.get(taskId);
        if (run?.phase !== "awaiting_approval") return null;
        const pending = leadStore.pendingDecision(taskId, run.generation);
        if (!pending) return null;
        const plan = coordinator.context(taskId)?.plan ?? pending.decision.plan ?? [];
        return { decisionId: pending.decision.id, steps: plan.map((step) => step.title) };
      },
      isActive: (taskId) => coordinator.isActive(taskId),
      phase: (taskId) => leadStore.get(taskId)?.phase ?? null,
      approve: async (taskId, decisionId) => {
        const run = leadStore.get(taskId)!;
        return coordinator.approve(taskId, run.generation, run.revision, decisionId);
      },
      revise: async (taskId, text) => {
        const run = leadStore.get(taskId)!;
        // A reply in the task's chat thread is a Chat message: it answers an open lead question.
        return coordinator.revise(taskId, run.generation, run.revision, text, [], undefined, {
          fromChat: true,
        });
      },
      resume: (taskId, text) => coordinator.start(taskId, text, { fromChat: true }),
      respond: (interactionId, reply) =>
        coordinator.respond(interactionId, InteractionResponseSchema.parse(reply)),
      merge: async (taskId) => review.merge(taskId, await mergeTarget(taskId)),
      resolve: async (taskId) => coordinator.updateFromBase(taskId, await mergeTarget(taskId)),
      canMerge: async (taskId) => {
        const preflight = await review.preflight(taskId, await mergeTarget(taskId));
        return {
          ok: !preflight.destinationDirty && !preflight.conflictPredicted,
          conflict: preflight.conflictPredicted,
          reason: preflight.destinationDirty
            ? "The project folder has uncommitted changes; merge is blocked until they are committed or stashed."
            : preflight.conflictPredicted
              ? "Merging would conflict; Resolve conflicts brings the latest changes in first."
              : null,
        };
      },
      reviewLine: (taskId) => tasks.getTask(taskId).lastResultSummary ?? "",
      stopChoices: (taskId) =>
        stopActions(coordinator.workflows.get(taskId)?.blockerAction ?? null),
      answerStop: (taskId, answer) => coordinator.answerBlocker(taskId, answer),
      needs: (taskId) => coordinator.needsOf(taskId),
      answerNeed: (taskId, itemId, action) => coordinator.answerNeed(taskId, itemId, { action }),
      leadQuestions: (taskId) => {
        const state = coordinator.workflows.get(taskId);
        return { questions: state?.questions ?? [], plan: state?.plan ?? [] };
      },
    },
    options.chatConnector ??
      ((platform, tokens) =>
        platform === "discord"
          ? new DiscordConnector(tokens.botToken)
          : new SlackConnector(tokens.botToken, tokens.appToken ?? "")),
  );
  worktrees.externalTaskActive = (taskId) => coordinator.isActive(taskId);
  worktrees.additionalOwnedPath = (worktree) =>
    coordinator
      .context(worktree.taskId)
      ?.workers.some(
        (worker) => worker.worktreePath === worktree.path && worker.branch === worktree.branch,
      ) === true;
  review.projectWorkspace = (taskId) => {
    const workspace = coordinator.context(taskId)?.workspace;
    return workspace?.kind === "project"
      ? {
          path: workspace.path,
          baseSha: workspace.baselineSha,
          branch: workspace.branch,
          state: "ready",
          inPlace: true,
          vcs: workspace.vcs,
        }
      : null;
  };
  // Pages: not tasks. Their agent runs in the page sandbox; their versions are served by the
  // page server on its own port (started below, after Kith's own server).
  const pages = new PageService({
    config,
    pages: pageRepository,
    repos,
    events,
    skills: skillsService,
    ...(options.pageLibraryDownloads ? { libraryDownloads: options.pageLibraryDownloads } : {}),
    renderer:
      options.pageRenderer ??
      (process.env.KITH_PAGE_RENDERER === "off"
        ? NO_RENDERER
        : new ChromiumRenderer({ dataDir: config.dataDir, logger })),
    logger,
  });
  // Pages and projects an earlier Kith stored move to what Kith has now, once, before any page
  // session is recovered. A move that fails is tried again at the next start; it never stops
  // Kith from starting.
  try {
    upgradeStoredPages({ config, skills: skillsService, pages, repos, logger });
  } catch (error) {
    logger.error("Pages from an earlier Kith could not be moved; tried again at the next start.", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // A task's agents make pages too: rows with the task, no page session of their own.
  coordinator.taskPages = new TaskPages({
    pages,
    skills: skillsService,
    taskState: (taskId) => {
      const task = repos.getTask(taskId);
      return task === null ? "gone" : TASK_ENDED.has(task.status) ? "ended" : "active";
    },
    note: (taskId, text) => {
      coordinator.transcript.addSystem(taskId, "note", text);
    },
    changed: (taskId, kind, payload) => {
      // A task removed meanwhile has no journal to record it in.
      if (coordinator.core.get(taskId)) coordinator.event(taskId, kind, payload);
    },
    logger,
  });
  // Kith's files for a task (skill copies, page drafts) are its own: they go when the task ends
  // (done, cancelled, failed), whatever ended it and wherever it ran.
  db.onTaskStatus((taskId, status) => {
    if (TASK_ENDED.has(status)) coordinator.taskPages?.removeTaskFiles(taskId);
  });
  // A held page version goes with its page, its task or its project.
  events.subscribe((event) => {
    const taskPages = coordinator.taskPages;
    if (!taskPages) return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (
      event.type === "page.updated" &&
      payload.deleted === true &&
      typeof payload.pageId === "string"
    )
      taskPages.dropHeld({ pageId: payload.pageId });
    else if (event.type === "task.removed" && event.taskId) {
      taskPages.dropHeld({ taskId: event.taskId });
      taskPages.removeTaskFiles(event.taskId);
    } else if (event.type === "project.removed" && event.projectId) {
      taskPages.dropHeld({ projectId: event.projectId });
      // Sent before the project's rows go: its tasks are still listed.
      for (const task of repos.listTasks(event.projectId, true)) taskPages.removeTaskFiles(task.id);
    }
  });
  // The files of tasks that ended or were removed while Kith was not running (or that a session
  // made again after its task ended).
  coordinator.taskPages.sweepTaskFiles((taskId) => {
    const task = repos.getTask(taskId);
    return task !== null && !TASK_ENDED.has(task.status);
  });
  // Files of library releases no page version uses any more.
  pages.libraries.collect();
  // Page agents follow Settings → Providers through the code tasks use.
  const pageProviders = appPageProviders({
    config,
    repos,
    agents: agentService,
    workflows: coordinator.workflows,
    slotLimits: () => coordinator.slotLimits(),
    waitingText: (accountKey, decision) => coordinator.waitingText(accountKey, decision),
    providers: () => settings.providers(),
  });
  const pageSessions = new PageSessionService({
    config,
    pages,
    logger,
    providers: pageProviders,
    // The model's context size from the runtime's inventory (pi lists it), for the check before a turn.
    contextWindow: async (runtime, model) =>
      pageModelContext(await runtimes.getInventory(), runtime, model),
    createAdapter: (runtime, configRoot, profileId, home) =>
      createLeadAdapter(
        config,
        repos,
        logger,
        { runtime, profileId, provider: null, model: null, reasoningEffort: null },
        { configRoot, ...(home.opencode ? { opencode: home.opencode } : {}) },
      ),
    ...options.pageSessions,
  });
  const history = new TaskHistoryService({
    database: db,
    inbox: coordinator.workflows.leadInbox,
    verification: verificationRepository,
    workflow: (taskId) => coordinator.workflows.get(taskId),
    agents: (taskId) => agentService.listForProject(tasks.getTask(taskId).projectId),
    interaction: (id) => repos.getInteraction(id) ?? null,
  });
  const router = new Router(({ req, url }) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method ?? "GET")) return;
    const match = /^\/api\/tasks\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
    const leadRun = match ? leadStore.get(decodeURIComponent(match[1]!)) : null;
    const humanReviewAction =
      match &&
      leadRun?.phase === "awaiting_review" &&
      !coordinator.isActive(leadRun.taskId) &&
      coordinator.context(leadRun.taskId)?.completion?.kind !== "already_satisfied" &&
      ["commit", "accept", "merge", "left/include"].includes(match[2] ?? "");
    // Produced files are placed from the task's folder whenever no agent works in it or is about
    // to (a task in line may start one): in review, and after the task is done (merged, kept,
    // already satisfied).
    const placing =
      match?.[2] === "produced/place" && !!leadRun && !coordinator.inMotion(leadRun.taskId);
    if (
      match &&
      leadRun &&
      !humanReviewAction &&
      !placing &&
      // Comments on the task's pages go through the lead's own message path (the route below).
      !["archive", "unarchive", "cleanup", "page-comments"].includes(match[2] ?? "")
    ) {
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "This task belongs to the lead engine. Use its execution controls; legacy mutations are disabled.",
      );
    }
  });
  router.postStream("/api/projects/:id/attachments", async ({ req, res, params, url }) => {
    const project = projects.getProject(params.id!);
    try {
      const attachment = await attachments.stage(
        project.id,
        url.searchParams.get("name") ?? "",
        req.iterator({ destroyOnReturn: false }),
      );
      sendJson(res, 201, attachment);
    } finally {
      req.resume();
    }
  });
  router.delete("/api/projects/:id/attachments/:attachmentId", async ({ res, params }) => {
    await attachments.discardStaged(params.id!, params.attachmentId!);
    res.writeHead(204).end();
  });
  router.get("/api/tasks/:id/attachments/:attachmentId", async ({ req, res, params, url }) => {
    let attachment = attachments.forTask(params.id!, params.attachmentId!);
    if (!attachment && url.searchParams.get("staged") === "1") {
      const task = tasks.getTask(params.id!);
      if (task.status === "draft")
        attachment = attachments.forProject(task.projectId, params.attachmentId!);
    }
    await sendAttachment(req, res, url, attachment);
  });
  router.get("/api/projects/:id/attachments/:attachmentId", async ({ req, res, params, url }) => {
    const attachment = attachments.forProject(params.id!, params.attachmentId!);
    await sendAttachment(req, res, url, attachment);
  });
  router.post("/api/lead/tasks", async ({ res, body }) => {
    sendJson(res, 201, await creation.create(parse(CreateLeadTaskInputSchema, body)));
  });
  router.post("/api/lead/tasks/batch", async ({ res, body }) => {
    sendJson(res, 201, await creation.createMany(parse(CreateLeadTasksInputSchema, body)));
  });
  router.post("/api/lead/tasks/:id/update-from-base", async ({ res, params, body }) => {
    const input = parse(MergeSchema.pick({ destinationBranch: true }), body);
    sendJson(res, 200, await coordinator.updateFromBase(params.id!, input.destinationBranch));
  });
  /** What the latest update brought in, and how each conflicting file ended up. */
  router.get("/api/lead/tasks/:id/base-update", async ({ res, params }) => {
    const state = coordinator.context(params.id!);
    const update = state?.baseUpdate ?? null;
    if (!update || !state?.workspace) {
      sendJson(res, 200, null);
      return;
    }
    const git = coordinator.workspace.git;
    const cwd = state.workspace.path;
    // Facts Kith knows for certain; whether both sides' intent survived is for people to judge.
    const included =
      (await git.run(cwd, ["merge-base", "--is-ancestor", update.destinationSha, "HEAD"])).code ===
      0;
    const files = await Promise.all(
      update.conflicts.map(async (conflict) => {
        const file = await git.run(cwd, ["show", `HEAD:${conflict.path}`]);
        const now = file.code === 0 ? file.stdout : "";
        return {
          path: conflict.path,
          now: now.slice(0, 100000),
          markersLeft: /^(<<<<<<<|>>>>>>>) /m.test(now),
        };
      }),
    );
    const step = state.plan.findLast((entry) => entry.id.startsWith("update-from-"));
    const worker = step
      ? state.workers.findLast((entry) => entry.input.stepIds?.includes(step.id) && entry.report)
      : undefined;
    const explanation = worker?.report?.summary ?? step?.outcome ?? null;
    const facts = {
      included,
      markersLeft: files.filter((file) => file.markersLeft).map((file) => file.path),
      checks: state.verification.status,
    };
    sendJson(res, 200, { update, facts, explanation, files });
  });
  /**
   * Edit a task before it starts: its text, skills and execution settings, checked with the
   * same rules as when it was created. Once it starts, its settings are fixed.
   */
  router.patch("/api/lead/tasks/:id", async ({ res, params, body }) => {
    const input = parse(
      z.object({
        task: z
          .object({
            title: z.string().min(1).max(200).optional(),
            prompt: z.string().min(1).optional(),
            acceptanceCriteria: z.string().nullable().optional(),
            baseRef: z.string().nullable().optional(),
            selectedSkillIds: z.array(z.string()).optional(),
          })
          .default({}),
        attachmentIds: TaskAttachmentIdsSchema.optional(),
        attachmentPages: TaskAttachmentPagesSchema.optional(),
        policy: EnginePolicySchema,
      }),
      body,
    );
    const id = params.id!;
    const task = tasks.getTask(id);
    if (task.status !== "draft" || !leadStore.get(id))
      throw new HarnessError("INVALID_STATE_TRANSITION", "Settings are fixed once a task starts.");
    const project = projects.getProject(task.projectId);
    assertFolderPresent(project);
    const checked = await coordinator.checkDraftPolicy(id, input.policy);
    const ref = input.task.baseRef ?? project.baseRef;
    if (ref) await git.resolveCommit(project.canonicalPath, ref);
    db.transaction(() => {
      if (tasks.getTask(id).status !== "draft")
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "Settings are fixed once a task starts.",
        );
      tasks.updateTask(id, { ...input.task, agentId: checked.policy.leadAgentId });
      coordinator.saveDraftPolicy(id, checked.policy, checked.selection);
      if (input.attachmentIds !== undefined)
        transcript.replaceDraftAttachments(id, input.attachmentIds, input.attachmentPages);
    });
    sendJson(res, 200, tasks.getTask(id));
  });
  /**
   * Change a started task's permission level: the one setting that can change while it runs.
   * It applies to the agents' next action; refused before the task starts and once it finished.
   */
  router.post("/api/lead/tasks/:id/permission", ({ res, params, body }) => {
    const input = parse(z.object({ permissionLevel: PermissionLevelSchema }), body);
    coordinator.changePermission(params.id!, input.permissionLevel);
    sendJson(res, 200, leadStore.get(params.id!));
  });
  router.post("/api/lead/tasks/:id/agent-fallback", ({ res, params, body }) => {
    coordinator.changeWorkerFallback(params.id!, parse(AgentFallbackSchema, body));
    sendJson(res, 200, leadStore.get(params.id!));
  });
  router.post("/api/lead/tasks/:id/switch-agent", ({ res, params, body }) => {
    const input = parse(
      z.discriminatedUnion("role", [
        z.strictObject({ role: z.literal("lead"), agentId: z.string().min(1) }),
        z.strictObject({
          role: z.literal("worker"),
          workerId: z.string().min(1),
          agentId: z.string().min(1),
        }),
      ]),
      body,
    );
    coordinator.switchWaitingAgent(
      params.id!,
      input.role === "worker" ? input.workerId : null,
      input.agentId,
    );
    sendJson(res, 200, leadStore.get(params.id!));
  });
  // Tasks Kith is holding back right now, and why (e.g. waiting for a free provider session).
  /** What the user allowed or denied in a task, oldest first. */
  router.get("/api/lead/tasks/:id/permission-record", ({ res, params }) => {
    tasks.getTask(params.id!);
    sendJson(
      res,
      200,
      permissionRecord(
        repos.listInteractions({ taskId: params.id! }),
        coordinator.workflows.get(params.id!)?.accessAnswers ?? [],
        leadStore.needAnswers(params.id!),
      ),
    );
  });
  router.post("/api/lead/tasks/:id/blocker-answer", async ({ res, params, body }) => {
    const input = parse(
      z.object({
        answer: z.enum(BLOCKER_ANSWERS),
        files: z.array(z.string().min(1).max(4096)).max(1000).optional(),
      }),
      body,
    );
    sendJson(res, 200, await coordinator.answerBlocker(params.id!, input.answer, input.files));
  });
  /** Answer one item of a task's "needs you" list (any screen; the server checks it). */
  router.post("/api/lead/tasks/:id/needs/:itemId", async ({ res, params, body }) => {
    const input = parse(
      z.object({
        action: z.string().min(1).max(100),
        text: z.string().max(100000).optional(),
        files: z.array(z.string().min(1).max(4096)).max(1000).optional(),
        option: z.number().int().min(0).max(3).optional(),
      }),
      body,
    );
    sendJson(res, 200, await coordinator.answerNeed(params.id!, params.itemId!, input));
  });
  /** Every open task's "needs you" items, by task id: one source for lists and the Dashboard. */
  router.get("/api/lead/needs", ({ res }) => {
    sendJson(res, 200, coordinator.allNeeds());
  });
  /** A task's long jobs, with their live state and the end of their output. */
  router.get("/api/lead/tasks/:id/jobs", ({ res, params }) => {
    sendJson(res, 200, coordinator.jobs(params.id!));
  });
  /** Part of a job's full log: ?after=<byte> for new lines, ?before=<byte> for older ones. */
  router.get("/api/lead/tasks/:id/jobs/:jobId/log", ({ res, params, url }) => {
    const offset = (name: string) => {
      const value = url.searchParams.get(name);
      return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
    };
    const after = offset("after");
    const before = offset("before");
    sendJson(
      res,
      200,
      coordinator.jobLog(params.id!, params.jobId!, {
        ...(after !== undefined ? { after } : {}),
        ...(before !== undefined ? { before } : {}),
      }),
    );
  });
  router.post("/api/lead/tasks/:id/jobs/:jobId/stop", ({ res, params }) => {
    sendJson(res, 200, coordinator.stopJob(params.id!, params.jobId!));
  });
  router.get("/api/lead/waiting", ({ res }) => {
    sendJson(res, 200, coordinator.waitingTasks());
  });
  /** A lead task's execution as the task page shows it; null for a task without one. */
  const leadContext = (taskId: string) => {
    const run = leadStore.get(taskId);
    if (!run) return null;
    const workflow = coordinator.context(taskId);
    return {
      run,
      decisions: leadStore.decisions(taskId),
      assignments: workflow?.workers ?? leadStore.listAssignments(taskId),
      workflow: workflow
        ? {
            ...workflow,
            planRevisions: history.planRevisionsWithAsked(taskId, workflow.planRevisions),
          }
        : workflow,
      queueReason: coordinator.waitingReason(taskId),
      usageWaits: coordinator.usageWaits(taskId),
      helpers: workflow?.helpers ?? [],
      permissionChanges: leadStore.permissionChanges(taskId),
      turnLevels: repos.turnLevels(taskId),
      ...coordinator.taskNow(taskId),
      active: coordinator.isActive(taskId),
      moving: coordinator.inMotion(taskId),
    };
  };
  /** The level each current worker's session and the lead's latest session started under. */
  const turnLevelsNow = (
    taskId: string,
    workers: Array<{ attemptId?: string | null }>,
  ): ReturnType<typeof repos.turnLevels> => {
    const ids = workers.flatMap((worker) => (worker.attemptId ? [worker.attemptId] : []));
    const rows = db.raw
      .prepare(
        `SELECT id, subtask_id, permission_level FROM attempts WHERE task_id = ? AND permission_level IS NOT NULL
           AND (id IN (SELECT value FROM json_each(?))
             OR id = (SELECT id FROM attempts WHERE task_id = ? AND subtask_id IS NULL AND permission_level IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1))
         ORDER BY started_at, rowid`,
      )
      .all(taskId, JSON.stringify(ids), taskId) as Array<{
      id: string;
      subtask_id: string | null;
      permission_level: string;
    }>;
    return rows.map((row) => ({
      attemptId: row.id,
      workerId: row.subtask_id,
      level: PermissionLevelSchema.catch("ask").parse(row.permission_level),
    }));
  };
  /** Steps of the current plan first added by a revision you asked for. */
  const askedSteps = (
    workflow:
      | {
          plan: Array<{ id: string }>;
          planRevisions: Array<{ steps: Array<{ id: string }>; messageIds?: string[] }>;
        }
      | null
      | undefined,
  ): string[] => {
    if (!workflow) return [];
    const first = new Map<string, boolean>();
    for (const revision of workflow.planRevisions)
      for (const step of revision.steps)
        if (!first.has(step.id)) first.set(step.id, Boolean(revision.messageIds?.length));
    return workflow.plan.flatMap((step) => (first.get(step.id) ? [step.id] : []));
  };
  /**
   * The task page's current state with no list that grows with the task's history: each history
   * list becomes its newest entry (or the open ones) plus a count. Chat and What happened are
   * read in pages. `GET /api/tasks/:id/context?view=summary`.
   */
  const boundedContext = (taskId: string) => {
    const task = tasks.getTask(taskId);
    const one = <T>(sql: string): T | undefined => db.raw.prepare(sql).get(taskId) as T | undefined;
    const count = (sql: string) => Number(one<{ n: number }>(sql)?.n ?? 0);
    const run = leadStore.get(taskId);
    const workflow = run ? coordinator.workflows.get(taskId) : null;
    // The plan's revisions, from their facts (bounded by the revision cap).
    const revisions = workflow ? coordinator.workflows.planRevisions(taskId) : [];
    const lastDecision = one<{
      decision_id: string;
      approval: string;
      revision: number;
      created_at: string;
    }>(
      "SELECT decision_id, approval, revision, created_at FROM orchestration_decisions WHERE task_id = ? ORDER BY revision DESC LIMIT 1",
    );
    const lastChange = leadStore.lastPermissionChange(taskId);
    const worktree = repos.getWorktreeByTask(taskId);
    const availability = worktrees.availability(worktree ?? review.projectWorkspace(taskId));
    const pendingDecision = one<{
      decision_id: string;
      approval: string;
      revision: number;
      created_at: string;
    }>(
      "SELECT decision_id, approval, revision, created_at FROM orchestration_decisions WHERE task_id = ? AND approval = 'pending' ORDER BY revision DESC LIMIT 1",
    );
    // A decision's content is its decision_accepted fact's body.
    const asDecision = (row: typeof lastDecision) =>
      row
        ? {
            decision: decisionBody(db.raw, taskId, row.decision_id),
            approval: row.approval,
            revision: row.revision,
            createdAt: row.created_at,
          }
        : null;
    // Each "latest" is one bounded read (same order as the whole-list reads it replaces).
    const latestId = (sql: string) => one<{ id: string }>(sql)?.id;
    const attemptId = latestId(
      "SELECT id FROM attempts WHERE task_id = ? ORDER BY started_at DESC LIMIT 1",
    );
    const lastAttempt = attemptId ? repos.getAttempt(attemptId) : null;
    const runId = latestId(
      "SELECT id FROM verification_runs WHERE parent_task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    );
    const sessionId = latestId(
      "SELECT id FROM agent_sessions WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    );
    const openInteractions = (
      db.raw
        .prepare(
          "SELECT id FROM interactions WHERE task_id = ? AND status IN ('pending', 'responding') ORDER BY created_at ASC",
        )
        .all(taskId) as Array<{ id: string }>
    ).flatMap(({ id }) => repos.getInteraction(id) ?? []);
    return {
      task,
      project: projects.getProject(task.projectId),
      worktree,
      worktreeAvailable: availability === "exists",
      worktreeAvailability: availability,
      agents: agentService.listForProject(task.projectId),
      lead: run
        ? {
            run,
            workflow: workflow
              ? (() => {
                  const { latestRevision: _latest, helpers, ...current } = workflow;
                  return {
                    ...current,
                    planRevisions: history.planRevisionsWithAsked(taskId, revisions.slice(-2)),
                    // Open questions only, newest 20 (counts.helpers has them all).
                    helpers: helpers.filter((question) => !question.endedAt).slice(-20),
                    reviewReady: workflow.completion?.status === "review",
                  };
                })()
              : null,
            assignments: workflow?.workers ?? [],
            // The starting level and the newest changes (live rows' level tags).
            permissionChanges: leadStore.boundedPermissionChanges(taskId),
            // The level each current worker's session and the lead's latest session started
            // under (bounded by the workers on the plan).
            turnLevels: turnLevelsNow(taskId, workflow?.workers ?? []),
            // Steps of the current plan a revision added because you asked.
            askedStepIds: askedSteps(workflow && { plan: workflow.plan, planRevisions: revisions }),
            lastDecision: asDecision(lastDecision),
            pendingDecision: asDecision(pendingDecision),
            lastPermissionChange: lastChange ?? null,
            queueReason: coordinator.waitingReason(taskId),
            usageWaits: coordinator.usageWaits(taskId),
            ...coordinator.taskNow(taskId),
            active: coordinator.isActive(taskId),
            moving: coordinator.inMotion(taskId),
          }
        : null,
      latest: {
        attempt: lastAttempt,
        verification: runId ? verificationRepository.getVerification(runId) : null,
        session: sessionId ? conversations.getSession(sessionId) : null,
      },
      openInteractions,
      counts: {
        decisions: count("SELECT COUNT(*) AS n FROM orchestration_decisions WHERE task_id = ?"),
        verificationPassed: count(
          "SELECT COUNT(*) AS n FROM verification_runs WHERE parent_task_id = ? AND result = 'passed'",
        ),
        verificationFailed: count(
          "SELECT COUNT(*) AS n FROM verification_runs WHERE parent_task_id = ? AND result = 'failed'",
        ),
        droppedSteps: revisions.reduce((sum, revision) => sum + (revision.dropped?.length ?? 0), 0),
        helperAnswers: (workflow?.helpers ?? []).filter(
          (question) => question.answer !== null && question.status !== "failed",
        ).length,
        helperAnswered: (workflow?.helpers ?? []).filter((question) => question.answer !== null)
          .length,
        helperStatus: Object.fromEntries(
          (["waiting", "running", "answered", "partial", "failed"] as const).map((status) => [
            status,
            (workflow?.helpers ?? []).filter((question) => question.status === status).length,
          ]),
        ),
        planRevisions: revisions.length,
        helpers: workflow?.helpers.length ?? 0,
        interactions: count("SELECT COUNT(*) AS n FROM interactions WHERE task_id = ?"),
        verification: count("SELECT COUNT(*) AS n FROM verification_runs WHERE parent_task_id = ?"),
        attempts: count("SELECT COUNT(*) AS n FROM attempts WHERE task_id = ?"),
        sessions: count("SELECT COUNT(*) AS n FROM agent_sessions WHERE task_id = ?"),
        permissionChanges: count(
          "SELECT COUNT(*) AS n FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' AND schema_version > 0",
        ),
        messages: count("SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ?"),
      },
    };
  };
  router.get("/api/lead/tasks/:id", ({ res, params }) => {
    const lead = leadContext(params.id!);
    if (!lead) throw new HarnessError("NOT_FOUND", "Lead execution not found.");
    sendJson(res, 200, lead);
  });
  // One helper question's session activity (Watch ›).
  router.get("/api/lead/tasks/:id/helpers/:helperId/events", ({ res, params }) => {
    const question = coordinator
      .context(params.id!)
      ?.helpers.find((entry) => entry.id === params.helperId);
    if (!question) throw new HarnessError("NOT_FOUND", "Helper question not found.");
    if (!question.attemptId) return sendJson(res, 200, []);
    sendJson(
      res,
      200,
      leadStore.runtimeActivity(params.id!, { role: "helper", attemptId: question.attemptId }),
    );
  });
  /**
   * Files a worker made that didn't reach the task's copy when its step was accepted: tried
   * again now. The worker's copy is kept (cleanup refuses) while any are left.
   */
  const carryLeftovers = async (taskId: string, to: string) => {
    const state = coordinator.workflows.get(taskId);
    for (const worker of state?.workers ?? []) {
      if (!worker.produced?.notCarried?.length || !worker.worktreePath) continue;
      if (!existsSync(worker.worktreePath)) continue;
      const carried = await carryFromWorker(coordinator.workspace.git, worker.worktreePath, to);
      const latest = coordinator.workflows.get(taskId)!;
      const entry = latest.workers.find((item) => item.input.id === worker.input.id)!;
      entry.produced = {
        files: (entry.produced?.files ?? 0) + carried.moved.length,
        replaced: [...(entry.produced?.replaced ?? []), ...carried.replaced],
        ...(carried.failed.length ? { notCarried: carried.failed } : {}),
      };
      coordinator.workflows.save(taskId, latest);
    }
  };
  /**
   * A task's produced files: in its copy (kept on merge), or in the project folder already.
   * `carry: false` only reads: a worker's leftovers stay where they are and nothing is saved.
   */
  const producedFiles = async (taskId: string, { carry = true } = {}) => {
    const task = tasks.getTask(taskId);
    const project = projects.getProject(task.projectId);
    const workspace = coordinator.context(taskId)?.workspace;
    if (!workspace?.path || !existsSync(workspace.path)) return null;
    // No VCS: there is no Git ignore listing to read produced files from, and workers' files
    // are in the project folder already.
    if (workspace.vcs === "none") return null;
    if (carry) await carryLeftovers(taskId, workspace.path);
    const git = coordinator.workspace.git;
    const found = await ignoredFiles(git, workspace.path);
    const inPlace = workspace.kind === "project";
    const files = inPlace
      ? sinceBaseline(coordinator.workspace.producedBaselineFile(taskId), found.files)
      : found.files;
    // Still only in a worker's copy: listed with where it is, never dropped from view.
    const notCarried = (coordinator.workflows.get(taskId)?.workers ?? []).flatMap((worker) =>
      (worker.produced?.notCarried ?? []).map((entry) => ({
        ...entry,
        folder: worker.worktreePath ?? "",
      })),
    );
    return {
      kind: inPlace ? ("project" as const) : ("worktree" as const),
      folder: workspace.path,
      notCarried,
      all: files,
      files: files.map((file) => {
        const target = join(project.canonicalPath, file.path);
        const destination = inPlace
          ? ("here" as const)
          : !existsSync(target)
            ? ("new" as const)
            : sameContent(join(workspace.path, file.path), target)
              ? ("same" as const)
              : ("different" as const);
        return { path: file.path, size: file.size, destination, cache: cacheFolderOf(file.path) };
      }),
    };
  };
  const cleanupWorker = async (
    taskId: string,
    workerId: string,
    force = false,
    deleteBranch = false,
  ) => {
    const task = tasks.getTask(taskId);
    const project = projects.getProject(task.projectId);
    const state = coordinator.context(task.id);
    const worker = state?.workers.find((entry) => entry.input.id === workerId);
    if (!state || !worker?.worktreePath || !worker.branch || !worker.inputSha)
      throw new HarnessError("NOT_FOUND", "Owned worker workspace not found.");
    // A later attempt adopted this folder: only that attempt's record cleans it up.
    const successor = folderContinuesIn(state.workers, worker);
    if (successor)
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        `This folder continues in assignment "${successor.input.id}"; clean it up there.`,
      );
    const sharers = new Set(
      state.workers
        .filter((entry) => entry.worktreePath === worker.worktreePath)
        .map((entry) => entry.input.id),
    );
    // A job still runs in it (of this attempt or one before it in the same folder): its files
    // must stay.
    if (state.jobs?.some((job) => sharers.has(job.workerId) && job.state === "running"))
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "A job of this worker is still running in its workspace. Stop it first.",
      );
    // Files of its result that haven't reached the task's copy: this copy is the only one.
    const notCarried = worker.produced?.notCarried ?? [];
    if (notCarried.length && !force)
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        `This worker's folder still holds ${notCarried[0]!.path === "." ? "files" : notCarried.length === 1 ? "1 file" : `${notCarried.length} files`} of its result that haven't reached the task. Open the task's Review to bring them over.`,
      );
    await worktrees.remove(
      project,
      {
        id: worker.input.id,
        taskId: task.id,
        projectId: project.id,
        path: worker.worktreePath,
        branch: worker.branch,
        baseSha: worker.inputSha,
        state: "ready",
        createdAt: worker.startedAt ?? task.createdAt,
        verifiedAt: null,
      },
      deleteBranch,
      {
        force: force,
        managed: {
          capture: async () => {
            await coordinator.workspace.capture(worker);
            const latest = coordinator.workflows.get(task.id)!;
            latest.workers.find((entry) => entry.input.id === worker.input.id)!.snapshot =
              worker.snapshot;
            coordinator.workflows.save(task.id, latest);
          },
          removed: () =>
            leadStore.recordEvent(
              task.id,
              leadStore.get(task.id)!.generation,
              "worker_workspace_removed",
              { assignmentId: worker.input.id },
            ),
        },
      },
    );
  };
  worktrees.cleanupChildren = async (taskId) => {
    const workers = coordinator.context(taskId)?.workers ?? [];
    for (const worker of workers) {
      // A folder a later attempt adopted is cleaned once, through that attempt's record.
      if (!worker.worktreePath || folderContinuesIn(workers, worker)) continue;
      try {
        await cleanupWorker(taskId, worker.input.id);
      } catch (error) {
        leadStore.recordEvent(taskId, leadStore.get(taskId)!.generation, "worker_cleanup_skipped", {
          assignmentId: worker.input.id,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  /**
   * The produced files (not tool caches) in a task's folder: how many, and how many never reached
   * the project (missing there or different). Only reads, unless `carry` (the user is asked
   * before removing it): then a worker's leftovers are brought over first, so the question counts
   * them. Discard and automatic cleanup never carry: leftovers stay in the worker's folder, which
   * its own cleanup keeps. Throws when the folder can't be read.
   */
  worktrees.producedIn = async (taskId, folder, carry) => {
    if (carry && coordinator.context(taskId)?.workspace?.path === folder)
      await carryLeftovers(taskId, folder);
    return outputsIn(taskId, folder);
  };
  const outputsIn = async (taskId: string, folder: string) => {
    const project = projects.getProject(tasks.getTask(taskId).projectId);
    const git = coordinator.workspace.git;
    // Produced files (ignored), and new files nobody committed (never merged): both go with the
    // folder, so both are asked about. Tool caches never count.
    const files = [
      ...(await ignoredFiles(git, folder)).files,
      ...(await ignoredFiles(git, folder, true)).files,
    ];
    const outputs = files.filter((file) => !cacheFolderOf(file.path));
    const unplaced = outputs.filter((file) => {
      const target = join(project.canonicalPath, file.path);
      return !existsSync(target) || !sameContent(join(folder, file.path), target);
    });
    return {
      outputs: outputs.length,
      unplaced: unplaced.length,
      unplacedBytes: unplaced.reduce((sum, file) => sum + file.size, 0),
    };
  };
  /**
   * Before an old task folder is removed automatically: results only in an agent's folder keep
   * it, and so do produced files that never reached the project, also after the task is done
   * (merged or kept). Tool caches (`.godot/`, `node_modules/`) don't count: tools recreate them.
   */
  worktrees.holdsResults = async (taskId, folder) => {
    const waiting = (coordinator.workflows.get(taskId)?.workers ?? []).reduce(
      (sum, worker) => sum + (worker.produced?.notCarried?.length ?? 0),
      0,
    );
    if (waiting) return `${waiting} result file(s) are still only in an agent's folder.`;
    if (!repos.getTask(taskId)) return null;
    const { unplaced } = await outputsIn(taskId, folder);
    return unplaced ? `${unplaced} result file(s) haven't reached your project.` : null;
  };
  worktrees.keepFor = (project) => project.worktreeRetention ?? settings.get().worktreeRetention;
  router.post("/api/lead/tasks/:id/workers/:workerId/cleanup", async ({ res, params, body }) => {
    const input = parse(
      z.object({ force: z.boolean().default(false), deleteBranch: z.boolean().default(false) }),
      body ?? {},
    );
    await cleanupWorker(params.id!, params.workerId!, input.force, input.deleteBranch);
    sendJson(res, 200, { removed: true, historyPreserved: true });
  });
  router.get("/api/lead/tasks/:id/history", ({ res, params, url }) => {
    if (!leadStore.get(params.id!))
      throw new HarnessError("NOT_FOUND", "Lead execution not found.");
    // "What happened", paged: newest first, `before=<cursor>`, `after=<watermark>` catch-up.
    if (url.searchParams.get("view") === "timeline")
      return sendJson(res, 200, history.timeline(params.id!, pageQuery(url)));
    const after = parse(z.coerce.number().int().nonnegative(), url.searchParams.get("after") ?? 0);
    sendJson(res, 200, leadStore.history(params.id!, after));
  });
  // Worker tool and error events from the journal, bounded for the browser.
  /** Long strings in an event (a command's output) keep their last 4000 characters. */
  const trimEvent = (value: unknown): unknown =>
    typeof value === "string"
      ? value.slice(-4000)
      : Array.isArray(value)
        ? value.map(trimEvent)
        : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, trimEvent(entry)]))
          : value;
  function workerEvents(taskId: string, attemptId?: string) {
    const trim = trimEvent;
    return leadStore
      .runtimeActivity(taskId, {
        role: "worker",
        ...(attemptId ? { attemptId } : {}),
        types: ["tool.started", "tool.completed", "error", "turn.failed"],
      })
      .map((event) => ({ ...event, payload: trim(event.payload) as typeof event.payload }));
  }
  router.get("/api/lead/tasks/:id/worker-events", ({ res, params }) => {
    sendJson(res, 200, workerEvents(params.id!));
  });
  router.get("/api/lead/tasks/:id/worker-activity/:attemptId", ({ res, params }) => {
    const attempt = repos.getAttempt(params.attemptId!);
    if (!attempt?.subtaskId || attempt.taskId !== params.id! || !leadStore.get(attempt.taskId))
      throw new HarnessError("NOT_FOUND", "Worker attempt not found.");
    sendJson(res, 200, {
      message: conversations.findMessageByDedupe(attempt.taskId, `workflow:${attempt.id}`),
      events: workerEvents(attempt.taskId, attempt.id),
    });
  });
  // One tool call of any agent of the task (a Chat activity row): its start and its end.
  router.get("/api/lead/tasks/:id/tool-calls/:callId", ({ res, params }) => {
    if (!leadStore.get(params.id!)) throw new HarnessError("NOT_FOUND", "Task not found.");
    sendJson(
      res,
      200,
      leadStore
        .runtimeActivity(params.id!, {
          callId: params.callId!,
          types: ["tool.started", "tool.completed"],
        })
        .map((event) => ({ ...event, payload: trimEvent(event.payload) as typeof event.payload })),
    );
  });
  // Suggest a test command for a task's project; never stores or runs anything.
  router.get("/api/lead/tasks/:id/test-suggestion", ({ res, params }) => {
    const task = repos.getTask(params.id!);
    if (!task) throw new HarnessError("NOT_FOUND", `Task ${params.id} not found`);
    const project = repos.getProject(task.projectId)!;
    const root = coordinator.context(task.id)?.workspace?.path ?? project.canonicalPath;
    sendJson(res, 200, {
      configured: project.verificationCommands.some((command) => command.enabled),
      suggestion: detectTestCommand(root),
    });
  });
  // Store a test command the user accepted from a suggestion (appended, enabled).
  router.post("/api/lead/tasks/:id/test-command", ({ res, params, body }) => {
    const task = repos.getTask(params.id!);
    if (!task) throw new HarnessError("NOT_FOUND", `Task ${params.id} not found`);
    const { command } = parse(z.object({ command: z.string().trim().min(1).max(500) }), body);
    const project = repos.getProject(task.projectId)!;
    const updated = repos.updateProject(project.id, {
      verificationCommands: [
        ...project.verificationCommands,
        VerificationCommandSchema.parse({
          name: command.slice(0, 80),
          argv: ["/bin/bash", "-lc", command],
          kind: "test",
        }),
      ],
    });
    sendJson(res, 200, { verificationCommands: updated.verificationCommands });
  });
  for (const action of ["start", "messages", "resume"]) {
    router.post(`/api/lead/tasks/:id/${action}`, async ({ res, params, body }) => {
      const input = parse(
        z.object({
          text: z.string().max(100000).default(""),
          attachmentIds: TaskAttachmentIdsSchema.optional(),
          attachmentPages: TaskAttachmentPagesSchema.optional(),
          requestId: z.string().min(1).max(128).optional(),
          expectedRevision: z.number().int().nonnegative().optional(),
          /** Typed in the task's Chat box: a message with text answers an open lead question. */
          fromChat: z.boolean().optional(),
        }),
        body ?? {},
      );
      sendJson(res, 200, await coordinator.start(params.id!, input.text, input));
    });
  }
  router.post("/api/lead/tasks/:id/approve", async ({ res, params, body }) => {
    const input = parse(
      z.object({
        generation: z.number().int().positive(),
        revision: z.number().int().nonnegative(),
        decisionId: z.string().min(1),
      }),
      body,
    );
    sendJson(
      res,
      200,
      await coordinator.approve(params.id!, input.generation, input.revision, input.decisionId),
    );
  });
  router.post("/api/lead/tasks/:id/revise", async ({ res, params, body }) => {
    const input = parse(
      z.object({
        generation: z.number().int().positive(),
        revision: z.number().int().nonnegative(),
        text: z.string().max(100000).default(""),
        attachmentIds: TaskAttachmentIdsSchema.optional(),
        attachmentPages: TaskAttachmentPagesSchema.optional(),
        /** Typed in the task's Chat box: a message with text answers an open lead question. */
        fromChat: z.boolean().optional(),
      }),
      body,
    );
    if (!leadStore.get(params.id!))
      throw new HarnessError("NOT_FOUND", "Supervisor workflow not found.");
    sendJson(
      res,
      200,
      await coordinator.revise(
        params.id!,
        input.generation,
        input.revision,
        input.text,
        input.attachmentIds,
        input.attachmentPages,
        { fromChat: input.fromChat === true },
      ),
    );
  });
  router.post("/api/lead/tasks/:id/keep", async ({ res, params, body }) => {
    const input = parse(
      z.object({
        generation: z.number().int().positive(),
        revision: z.number().int().nonnegative(),
        commit: z
          .object({
            message: z.string().trim().min(1).max(10000),
            choices: z.record(z.string(), z.enum(["include", "leave"])).default({}),
          })
          .optional(),
      }),
      body,
    );
    if (!leadStore.get(params.id!))
      throw new HarnessError("NOT_FOUND", "Supervisor workflow not found.");
    sendJson(
      res,
      200,
      await coordinator.keep(params.id!, input.generation, input.revision, input.commit),
    );
  });
  router.get("/api/lead/tasks/:id/commit-preview", async ({ res, params }) => {
    sendJson(res, 200, await coordinator.commitPreview(params.id!));
  });
  router.post("/api/lead/tasks/:id/close-no-changes", async ({ res, params, body }) => {
    const input = parse(z.strictObject({ resultId: z.string().min(1).max(128) }), body);
    sendJson(res, 200, await coordinator.closeNoChanges(params.id!, input.resultId));
  });
  router.post("/api/lead/tasks/:id/review", async ({ res, params, body }) => {
    const input = parse(
      z.object({
        generation: z.number().int().positive(),
        revision: z.number().int().nonnegative(),
      }),
      body,
    );
    sendJson(
      res,
      200,
      await coordinator.requestReview(params.id!, input.generation, input.revision),
    );
  });
  router.post("/api/lead/tasks/:id/pause", async ({ res, params }) => {
    sendJson(res, 200, await coordinator.stop(params.id!));
  });
  router.post("/api/lead/tasks/:id/cancel", async ({ res, params }) => {
    sendJson(res, 200, await coordinator.stop(params.id!, true));
  });
  router.get("/api/lead/tasks/:id/in-place-review", async ({ res, params }) => {
    sendJson(res, 200, await coordinator.inPlaceReview(params.id!));
  });
  /** What Discard removes: the folder, the branch and its commits, and produced files (not tool
   * caches) that never reached the project. */
  router.get("/api/lead/tasks/:id/discard-preview", async ({ res, params }) => {
    const preview = await review.discardPreview(params.id!);
    // The preview still shows when the folder can't be read: Discard must stay possible.
    // A GET only reads: nothing is moved from a worker's folder.
    // When they can't be read, `null`: the dialog says Kith couldn't check.
    const produced = await producedFiles(params.id!, { carry: false }).catch(() => undefined);
    const unplaced =
      produced === undefined
        ? { count: null, bytes: null }
        : produced?.kind === "worktree"
          ? unplacedOutputs(produced.files)
          : { count: 0, bytes: 0 };
    sendJson(res, 200, {
      ...preview,
      unplacedProduced: unplaced.count,
      unplacedBytes: unplaced.bytes,
    });
  });
  /** In place: restore the project folder. In a worktree: cancel, then remove the task's
   * worktree and delete its branch. */
  router.post("/api/lead/tasks/:id/discard", async ({ res, params }) => {
    const taskId = params.id!;
    if (coordinator.context(taskId)?.workspace?.kind !== "isolated")
      return sendJson(res, 200, await coordinator.discard(taskId));
    await review.discardPreview(taskId);
    const run = await coordinator.stop(taskId, true);
    await review.discardWorktree(taskId);
    repos.transitionTask(taskId, ["cancelled"], "cancelled", {
      lastResultSummary: TASK_DISCARDED,
    });
    sendJson(res, 200, run);
  });

  const agentForProject = (projectId: string, agentId: string) => {
    const agent = agentService.get(agentId);
    if (agent.projectId !== projectId) throw new HarnessError("NOT_FOUND", "Agent not found.");
    return agent;
  };

  router.get("/api/health", ({ res }) => {
    sendJson(res, 200, {
      status: "ok",
      version: KITH_VERSION,
      schemaVersion: currentSchemaVersion(db.raw),
      now: new Date().toISOString(),
    });
  });

  const withOpenCodeSignIn = (installation: RuntimeInstallation): RuntimeInstallation =>
    installation.runtime === "opencode" && installation.executablePath
      ? {
          ...installation,
          signInCommand: openCodeSignInCommand(installation.executablePath, installation.version),
        }
      : installation;

  router.get("/api/runtimes", async ({ res }) => {
    const inventory = await runtimes.getInventory();
    sendJson(res, 200, { ...inventory, runtimes: inventory.runtimes.map(withOpenCodeSignIn) });
  });
  router.post("/api/runtimes/refresh", async ({ res }) => {
    const inventory = await runtimes.refresh();
    events.append("runtime.discovered", {
      payload: {
        runtimes: inventory.runtimes.map((entry) => ({
          runtime: entry.runtime,
          version: entry.version,
          status: entry.status,
          models: entry.models.length,
        })),
      },
    });
    sendJson(res, 200, { ...inventory, runtimes: inventory.runtimes.map(withOpenCodeSignIn) });
  });

  router.post("/api/runtimes/:runtime/refresh", async ({ res, params }) => {
    const runtime = RuntimeNameSchema.safeParse(params.runtime);
    if (!runtime.success) throw new HarnessError("NOT_FOUND", "Unknown provider.");
    sendJson(res, 200, withOpenCodeSignIn(await runtimes.refreshRuntime(runtime.data)));
  });

  router.post("/api/opencode-installations", async ({ res, body }) => {
    const input = parse(z.object({ executable: z.string().min(1).max(4096) }), body);
    sendJson(res, 201, await runtimes.addOpenCode(input.executable));
  });
  router.patch("/api/opencode-installations/:id", ({ res, params, body }) => {
    const input = parse(z.object({ model: z.string().min(1).max(512).nullable() }), body);
    sendJson(res, 200, agentService.setOpenCodeDefaultModel(params.id!, input.model));
  });
  router.post("/api/opencode-installations/:id/check", async ({ res, params }) => {
    sendJson(res, 200, await runtimes.checkOpenCode(params.id!));
  });

  router.get("/api/runtime-profiles", ({ res }) => {
    sendJson(res, 200, runtimes.listProfiles());
  });
  router.post("/api/runtime-profiles", ({ res, body }) => {
    const input = parse(RuntimeProfileInputSchema, body);
    const profile = runtimes.createProfile({
      ...input,
      validationStatus: "configured-but-unverified",
    });
    sendJson(res, 201, profile);
  });
  router.patch("/api/runtime-profiles/:id", ({ res, params, body }) => {
    const input = parsePatch(RuntimeProfilePatchSchema, body);
    sendJson(res, 200, runtimes.updateProfile(params.id!, input));
  });
  router.post("/api/runtime-profiles/:id/default", ({ res, params }) => {
    sendJson(res, 200, runtimes.setDefaultProfile(params.id!));
  });
  router.post("/api/runtime-profiles/:id/validate", async ({ res, params }) => {
    const profile = repos.getRuntimeProfile(params.id!);
    if (!profile) throw new HarnessError("NOT_FOUND", "Profile not found.");
    // Ask the provider again so Check reflects a login made since the last refresh.
    if (profile.openCode) await runtimes.checkOpenCode(profile.id);
    else await runtimes.refreshRuntime(profile.runtime);
    const result = await runtimes.validateSelection({
      runtime: profile.runtime,
      profileId: profile.id,
      provider: null,
      model: null,
      reasoningEffort: null,
    });
    runtimes.updateProfile(profile.id, { validationStatus: result.status });
    sendJson(res, 200, result);
  });

  router.get("/api/filesystem", ({ res, url }) => {
    sendJson(res, 200, filesystem.list(url.searchParams.get("path")));
  });

  // Git state of a folder before it is imported, so the form can offer to initialize it.
  router.get("/api/filesystem/git", async ({ res, url }) => {
    const path = url.searchParams.get("path")?.trim();
    if (!path) throw new HarnessError("VALIDATION_ERROR", "path is required", false);
    sendJson(res, 200, await git.inspect(path));
  });

  // Before the page routes: `/api/pages/:id` would match `/api/pages/libraries` too.
  registerPageLibraryRoutes(router, pages);
  registerPageRoutes(router, {
    config,
    pages,
    sessions: pageSessions,
    inventory: () => runtimes.getInventory(),
    providers: pageProviders,
    suggest: { git, projects: () => projects.listProjects() },
  });
  registerPageTaskChangeRoutes(router, {
    pages,
    links: taskPageLinks,
    task: (taskId) => {
      const task = repos.getTask(taskId);
      return task ? { ...task, phase: leadStore.get(taskId)?.phase ?? null } : null;
    },
    // The same path a message typed in the task's Chat takes.
    send: (taskId, text, requestId) => coordinator.start(taskId, text, { requestId }),
    sentBefore: (taskId, requestId) =>
      (
        db.raw
          .prepare(
            "SELECT payload FROM orchestration_requests WHERE task_id = ? AND request_id = ? AND action = 'start'",
          )
          .get(taskId, requestId) as { payload: string } | undefined
      )?.payload ?? null,
  });
  router.get("/api/projects", ({ res }) => {
    sendJson(res, 200, projects.listProjects());
  });
  router.post("/api/projects", async ({ res, body }) => {
    const input = parse(ProjectCreateSchema, body);
    if (input.defaultSelection) agentService.modelAccess.resolve(input.defaultSelection, null);
    if (input.mode === "create") {
      const result = await projects.createProject(CreateProjectInputSchema.parse(input));
      agentService.initializeProject(result.project.id, settings.providers());
      sendJson(res, 201, result);
    } else {
      const result = await projects.importProject(ImportProjectInputSchema.parse(input));
      agentService.initializeProject(result.project.id, settings.providers());
      sendJson(res, 201, result);
    }
  });
  router.get("/api/projects/:id", ({ res, params }) => {
    sendJson(res, 200, projects.getProject(params.id!));
  });
  router.patch("/api/projects/:id", async ({ res, params, body }) => {
    const patch = parse(ProjectPatchSchema, body);
    if (patch.defaultSelection)
      agentService.modelAccess.resolve(patch.defaultSelection, params.id!);
    if (patch.helperAgents) agentService.assertHelperAgentsAllowed(params.id!, patch.helperAgents);
    const project = await projects.updateProject(params.id!, patch);
    if (patch.enabledRuntimes) agentService.syncProjectProviders(project.id);
    sendJson(res, 200, project);
  });
  router.delete("/api/projects/:id", ({ res, params }) => {
    projects.removeProject(params.id!);
    res.writeHead(204);
    res.end();
  });
  router.get("/api/projects/:id/git-status", async ({ res, params }) => {
    sendJson(res, 200, await projects.gitStatus(params.id!));
  });
  router.get("/api/projects/:id/branches", async ({ res, params }) => {
    const project = projects.getProject(params.id!);
    const listing = await git.listBranches(project.canonicalPath);
    const status = await git.inspect(project.canonicalPath);
    sendJson(res, 200, {
      ...listing,
      baseRef: project.baseRef,
      dirty: status.dirty,
      changedCount: status.changedCount,
      untrackedCount: status.untrackedCount,
    });
  });
  router.get("/api/projects/:id/resolve-ref", async ({ res, params, url }) => {
    const project = projects.getProject(params.id!);
    const ref = url.searchParams.get("ref");
    if (!ref) throw new HarnessError("VALIDATION_ERROR", "ref is required.");
    const sha = await git.resolveCommit(project.canonicalPath, ref);
    const date = await git.run(project.canonicalPath, ["show", "-s", "--format=%cI", sha]);
    sendJson(res, 200, {
      ref,
      sha,
      committedAt: date.code === 0 ? date.stdout.trim() : null,
    });
  });

  router.post("/api/projects/:id/git-init", async ({ res, params, body }) => {
    const input = parse(z.object({ createInitialCommit: z.boolean().default(false) }), body ?? {});
    sendJson(res, 200, await projects.initializeGit(params.id!, input.createInitialCommit));
  });

  router.get("/api/tasks", ({ res, url }) => {
    sendJson(
      res,
      200,
      tasks.listTasks(
        url.searchParams.get("projectId") ?? undefined,
        url.searchParams.get("includeArchived") === "1",
      ),
    );
  });
  router.get("/api/chat/:platform", ({ res, params }) => {
    sendJson(res, 200, chat.connection(parse(ChatPlatformSchema, params.platform)));
  });
  router.put("/api/chat/:platform", async ({ res, params, body }) => {
    const platform = parse(ChatPlatformSchema, params.platform);
    sendJson(res, 200, await chat.configure(platform, parse(ChatConnectionInputSchema, body)));
  });
  router.post("/api/chat/:platform/test", async ({ res, params }) => {
    await chat.test(parse(ChatPlatformSchema, params.platform));
    sendJson(res, 200, { sent: true });
  });
  router.get("/api/workflows", ({ res }) => {
    sendJson(res, 200, workflows.listAll());
  });
  router.get("/api/projects/:id/workflows", ({ res, params }) => {
    sendJson(res, 200, workflows.list(projects.getProject(params.id!).id));
  });
  router.post("/api/projects/:id/workflows", ({ res, params, body }) => {
    const input = parse(z.object({ name: z.string().max(200).default("") }), body ?? {});
    sendJson(res, 201, workflows.create(projects.getProject(params.id!).id, input.name));
  });
  router.get("/api/workflows/:id", ({ res, params }) => {
    sendJson(res, 200, workflows.get(params.id!));
  });
  router.patch("/api/workflows/:id", ({ res, params, body }) => {
    sendJson(
      res,
      200,
      workflows.rename(params.id!, parse(z.object({ name: z.string().max(200) }), body).name),
    );
  });
  router.delete("/api/workflows/:id", ({ res, params }) => {
    workflows.delete(params.id!);
    res.writeHead(204);
    res.end();
  });
  router.get("/api/login-holds", ({ res }) => {
    sendJson(res, 200, repos.listLoginHolds());
  });
  // "Resume now": the login may start sessions again. The key is accountKeyOf (e.g.
  // "codex:prf_…") and arrives URL-encoded.
  router.delete("/api/login-holds/:accountKey", ({ res, params }) => {
    coordinator.resumeLogin(params.accountKey!);
    res.writeHead(204);
    res.end();
  });
  router.put("/api/workflows/:id/items", ({ res, params, body }) => {
    const input = parse(z.object({ items: z.array(TaskWorkflowItemSchema).max(200) }), body);
    sendJson(res, 200, workflows.setItems(params.id!, input.items));
  });
  router.post("/api/workflows/:id/start", async ({ res, params }) => {
    sendJson(res, 200, await workflows.start(params.id!));
  });
  router.post("/api/workflows/:id/pause", ({ res, params }) => {
    sendJson(res, 200, workflows.pause(params.id!));
  });
  router.get("/api/tasks/:id/workflow", ({ res, params }) => {
    sendJson(res, 200, workflows.ofTask(params.id!));
  });
  router.get("/api/projects/:id/linear", ({ res, params }) => {
    sendJson(res, 200, linear.connection(projects.getProject(params.id!).id));
  });
  router.put("/api/projects/:id/linear", async ({ res, params, body }) => {
    const projectId = projects.getProject(params.id!).id;
    sendJson(res, 200, await linear.connect(projectId, parse(LinearConnectInputSchema, body)));
  });
  router.delete("/api/projects/:id/linear", ({ res, params }) => {
    linear.disconnect(projects.getProject(params.id!).id);
    res.writeHead(204);
    res.end();
  });
  router.get("/api/projects/:id/linear/teams", async ({ res, params }) => {
    sendJson(res, 200, await linear.teams(projects.getProject(params.id!).id));
  });
  router.get("/api/projects/:id/linear/issues", async ({ res, params, url }) => {
    const projectId = projects.getProject(params.id!).id;
    const param = (name: string) => url.searchParams.get(name) || undefined;
    sendJson(
      res,
      200,
      await linear.issues(projectId, {
        query: param("q"),
        project: param("project"),
        cycle: param("cycle"),
      }),
    );
  });
  router.get("/api/projects/:id/linear/filters", async ({ res, params }) => {
    sendJson(res, 200, await linear.filters(projects.getProject(params.id!).id));
  });
  router.get("/api/projects/:id/linear/issues/:issue", async ({ res, params }) => {
    sendJson(res, 200, await linear.issue(projects.getProject(params.id!).id, params.issue!));
  });
  router.get("/api/tasks/:id/issue", ({ res, params }) => {
    const link = linear.getLink(params.id!);
    sendJson(res, 200, link ? { link, posts: linear.posts(params.id!) } : null);
  });
  // The page version a task started from; the link outlives the page.
  router.get("/api/tasks/:id/page", ({ res, params }) => {
    const link = taskPageLinks.taskPageLink(tasks.getTask(params.id!).id);
    const page = link ? pageRepository.get(link.pageId) : null;
    const body: TaskPageLink | null = link
      ? {
          pageId: link.pageId,
          title: page?.title ?? null,
          version: link.version,
          sections: link.sections,
          ...(page ? {} : { deleted: true as const }),
        }
      : null;
    sendJson(res, 200, body);
  });
  // The task's Pages tab: the page it started from and the pages its agents made (they outlive it).
  router.get("/api/tasks/:id/pages", ({ res, params }) => {
    const taskId = tasks.getTask(params.id!).id;
    const link = taskPageLinks.taskPageLink(taskId);
    const source = link ? pageRepository.get(link.pageId) : null;
    const latest = pageRepository.latestVersions();
    const body: TaskPagesList = {
      startedFrom: link
        ? {
            pageId: link.pageId,
            title: source?.title ?? null,
            version: link.version,
            sections: link.sections,
            ...(source ? {} : { deleted: true as const }),
          }
        : null,
      made: pageRepository.listByTask(taskId).map((record) => ({
        ...publicPage(record),
        stepId: record.stepId,
        latestVersion: latest.get(record.id) ?? null,
      })),
    };
    sendJson(res, 200, body);
  });
  // Comments on a page the task made (its Pages tab): the task's Chat, through the same path as a
  // typed message (queued for the lead, or resuming a paused task, exactly as typing would).
  router.post("/api/tasks/:id/page-comments", async ({ res, params, body }) => {
    const taskId = tasks.getTask(params.id!).id;
    const input = parse(TaskPageCommentsInputSchema, body ?? {});
    const page = pageRepository.get(input.pageId);
    if (!page || page.taskId !== taskId)
      throw new HarnessError("NOT_FOUND", "This page is not one this task made.");
    // The version shown, and each comment's own: versions of this page.
    for (const n of new Set([input.version, ...input.parts.map(({ part }) => part.version)]))
      if (!pageRepository.version(page.id, n))
        throw new HarnessError("NOT_FOUND", `The page has no version ${n}.`);
    const pageComments = {
      pageId: page.id,
      version: input.version,
      title: page.title,
      parts: input.parts,
      note: input.text.trim(),
    };
    sendJson(
      res,
      200,
      await coordinator.start(taskId, taskPageCommentsSummary(pageComments), {
        pageComments,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      }),
    );
  });
  // The project's saved "Always…" answers (sites, folders, commands).
  router.get("/api/projects/:id/permission-rules", ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, repos.getPermissionRules(params.id!));
  });
  router.post("/api/projects/:id/permission-rules", ({ res, params, body }) => {
    projects.getProject(params.id!);
    const rule = normalizeRule(parse(PermissionRuleSchema, body), config.dataDir);
    sendJson(res, 201, repos.addPermissionRule(params.id!, rule));
  });
  router.delete("/api/projects/:id/permission-rules", ({ res, params, body }) => {
    projects.getProject(params.id!);
    sendJson(
      res,
      200,
      repos.removePermissionRule(params.id!, parse(PermissionRuleKeySchema, body)),
    );
  });
  router.patch("/api/projects/:id/opencode-installations/:profileId", ({ res, params, body }) => {
    const patch = parsePatch(
      z.object({
        enabled: z.boolean().optional(),
        model: z.string().min(1).max(512).nullable().optional(),
        isDefault: z.literal(true).optional(),
      }),
      body,
    );
    sendJson(res, 200, agentService.configureOpenCode(params.id!, params.profileId!, patch));
  });
  router.get("/api/projects/:id/agents", ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, agentService.listForProject(params.id!));
  });
  router.post("/api/projects/:id/agents", async ({ res, params, body }) => {
    projects.getProject(params.id!);
    const input = parse(ProjectAgentInputSchema, body);
    sendJson(res, 201, await agentService.create(params.id!, input));
  });
  router.patch("/api/projects/:id/agents/:agentId", ({ res, params, body }) => {
    projects.getProject(params.id!);
    agentForProject(params.id!, params.agentId!);
    const input = parsePatch(ProjectAgentPatchSchema, body);
    sendJson(res, 200, agentService.update(params.agentId!, input));
  });
  router.delete("/api/projects/:id/agents/:agentId", ({ res, params }) => {
    projects.getProject(params.id!);
    agentForProject(params.id!, params.agentId!);
    agentService.delete(params.agentId!);
    res.writeHead(204);
    res.end();
  });
  router.post("/api/projects/:id/agents/:agentId/validate", async ({ res, params }) => {
    projects.getProject(params.id!);
    agentForProject(params.id!, params.agentId!);
    sendJson(res, 200, await agentService.validate(params.agentId!));
  });

  // Your personal agent config files (home folder), for Settings → Providers.
  router.get("/api/agent-config", async ({ res }) => {
    sendJson(res, 200, await agentConfigService.listPersonal());
  });
  router.get("/api/agent-config/:fileId", async ({ res, params }) => {
    sendJson(res, 200, await agentConfigService.readPersonal(params.fileId!));
  });
  router.put("/api/agent-config/:fileId", async ({ res, params, body }) => {
    const input = parse(SetAgentConfigInputSchema, body);
    sendJson(res, 200, await agentConfigService.writePersonal(params.fileId!, input));
  });
  router.get("/api/projects/:id/agent-config", async ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, await agentConfigService.list(params.id!));
  });
  router.get("/api/projects/:id/agent-config/:fileId", async ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, await agentConfigService.read(params.id!, params.fileId!));
  });
  router.put("/api/projects/:id/agent-config/:fileId", async ({ res, params, body }) => {
    projects.getProject(params.id!);
    const input = parse(SetAgentConfigInputSchema, body);
    sendJson(res, 200, await agentConfigService.write(params.id!, params.fileId!, input));
  });

  router.get("/api/projects/:id/webhooks", ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, webhookService.list(params.id!));
  });

  router.get("/api/projects/:id/worktrees", async ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, await worktrees.listDetails(params.id!));
  });
  router.post("/api/projects/:id/worktrees/reclaim", async ({ res, params, body }) => {
    const project = projects.getProject(params.id!);
    const input = parse(
      z.object({ keep: z.number().int().min(0).max(100).optional() }),
      body ?? {},
    );
    sendJson(res, 200, await worktrees.reclaim(project.id, input.keep));
  });
  router.post("/api/projects/:id/worktrees/:worktreeId/delete", async ({ res, params, body }) => {
    const project = projects.getProject(params.id!);
    const input = parse(
      z.object({
        force: z.boolean().default(false),
        removeUnplaced: z.boolean().default(false),
      }),
      body ?? {},
    );
    const worktree = repos.getWorktree(params.worktreeId!);
    if (!worktree || worktree.projectId !== project.id) {
      throw new HarnessError("NOT_FOUND", "Worktree not found.");
    }
    const detail = (await worktrees.listDetails(project.id)).worktrees.find(
      (entry) => entry.id === worktree.id,
    );
    if (detail?.protected) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Running and in-review worktrees are protected from cleanup.",
      );
    }
    // Produced files never placed are gone with the folder: asked first (after the active check).
    await worktrees.remove(project, worktree, false, {
      force: input.force,
      askUnplaced: !input.removeUnplaced,
    });
    sendJson(res, 200, { removed: worktree.id });
  });

  router.get("/api/projects/:id/webhook-events", ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, webhookService.defaultEvents());
  });
  router.post("/api/projects/:id/webhooks", ({ res, params, body }) => {
    const input = parse(WebhookInputSchema, body);
    sendJson(res, 201, webhookService.create(params.id!, input));
  });
  router.patch("/api/projects/:id/webhooks/:webhookId", ({ res, params, body }) => {
    projects.getProject(params.id!);
    const input = parse(WebhookPatchSchema, body);
    sendJson(res, 200, webhookService.update(params.id!, params.webhookId!, input));
  });
  router.delete("/api/projects/:id/webhooks/:webhookId", ({ res, params }) => {
    projects.getProject(params.id!);
    webhookService.delete(params.id!, params.webhookId!);
    res.writeHead(204);
    res.end();
  });
  router.post("/api/projects/:id/webhooks/:webhookId/test", async ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, await webhookService.test(params.id!, params.webhookId!));
  });
  router.get("/api/projects/:id/webhooks/:webhookId/deliveries", ({ res, params }) => {
    projects.getProject(params.id!);
    sendJson(res, 200, webhookService.deliveries(params.id!, params.webhookId!));
  });

  router.get("/api/tasks/:id", ({ res, params }) => {
    sendJson(res, 200, tasks.getTask(params.id!));
  });
  router.post("/api/tasks/:id/archive", async ({ res, params }) => {
    const archived = tasks.archiveTask(params.id!);
    const workspace = coordinator.context(params.id!)?.workspace;
    if (workspace) await coordinator.workspace.forgetBaseline(params.id!, workspace);
    sendJson(res, 200, archived);
  });
  router.post("/api/tasks/:id/unarchive", ({ res, params }) => {
    sendJson(res, 200, tasks.unarchiveTask(params.id!));
  });
  router.get("/api/tasks/:id/messages", ({ res, params, url }) => {
    const query = url.searchParams;
    const paged =
      query.has("before") ||
      query.has("around") ||
      query.has("limit") ||
      (query.get("after") ?? "").includes(".");
    transcript.ensureInitial(params.id!);
    // Chat, paged: newest first, `before=<cursor>`, `after=<watermark>`, `around=<messageId>`.
    if (paged)
      return sendJson(
        res,
        200,
        history.chat(params.id!, {
          ...pageQuery(url),
          ...(query.has("around") ? { around: query.get("around")! } : {}),
        }),
      );
    // Legacy whole-list read (the page still uses it until it switches to pages).
    const after = Number(query.get("after") ?? 0) || 0;
    sendJson(res, 200, transcript.list(params.id!, after));
  });
  router.get("/api/tasks/:id/sessions", ({ res, params }) => {
    sendJson(res, 200, conversations.listSessions(params.id!));
  });
  // The task page's state: bounded (current entries and counts). Its lists are read in pages
  // (`/messages`, `/history?view=timeline`, `/lists/:name`). `?view=summary` is the same read.
  router.get("/api/tasks/:id/context", ({ res, params }) => {
    sendJson(res, 200, boundedContext(tasks.getTask(params.id!).id));
  });
  router.get("/api/tasks/:id/lists/:name", ({ res, params, url }) => {
    const name = parse(z.enum(TASK_LISTS), params.name);
    const task = tasks.getTask(params.id!);
    const ids = url.searchParams.get("ids");
    sendJson(
      res,
      200,
      history.list(task.id, name, { ...pageQuery(url), ...(ids ? { ids: ids.split(",") } : {}) }),
    );
  });
  router.get("/api/tasks/:id/verification", ({ res, params, url }) => {
    sendJson(res, 200, verificationService.listRuns(params.id!, url.searchParams.get("subtaskId")));
  });
  router.get("/api/skills", ({ res, url }) => {
    sendJson(res, 200, skillsService.listGlobal(url.searchParams.get("q") ?? ""));
  });
  router.post("/api/skills", ({ res, body }) => {
    const input = parse(SkillInputSchema, body);
    sendJson(res, 201, skillsService.create(null, input));
  });
  router.post("/api/skills/import", ({ res, body }) => {
    const input = parse(SkillImportSchema, body);
    sendJson(res, 201, skillsService.importPackage(null, input.path));
  });
  router.get("/api/skills/:id", ({ res, params }) => {
    sendJson(res, 200, skillsService.get(params.id!));
  });
  router.put("/api/skills/:id", ({ res, params, body }) => {
    const input = parse(SkillInputSchema, body);
    sendJson(res, 200, skillsService.update(params.id!, input));
  });
  router.delete("/api/skills/:id", ({ res, params }) => {
    skillsService.delete(params.id!);
    res.writeHead(204);
    res.end();
  });
  router.get("/api/projects/:id/skills", ({ res, params, url }) => {
    sendJson(res, 200, skillsService.listForProject(params.id!, url.searchParams.get("q") ?? ""));
  });
  router.post("/api/projects/:id/skills", ({ res, params, body }) => {
    const input = parse(SkillInputSchema, body);
    sendJson(res, 201, skillsService.create(params.id!, input));
  });
  router.post("/api/projects/:id/skills/import", ({ res, params, body }) => {
    const input = parse(SkillImportSchema, body);
    sendJson(res, 201, skillsService.importPackage(params.id!, input.path));
  });
  router.post("/api/skills/:id/duplicate", ({ res, params }) => {
    sendJson(res, 201, skillsService.duplicate(params.id!));
  });
  router.put("/api/projects/:id/page-skill-defaults", ({ res, params, body }) => {
    const input = parse(z.object({ skillIds: z.array(z.string()) }), body);
    sendJson(res, 200, {
      pageSkillIds: skillsService.setProjectPageDefaults(params.id!, input.skillIds),
    });
  });
  router.put("/api/projects/:id/skill-defaults", ({ res, params, body }) => {
    const input = parse(z.object({ skillIds: z.array(z.string()) }), body);
    sendJson(res, 200, {
      skillDefaults: skillsService.setProjectDefaults(params.id!, input.skillIds),
    });
  });
  router.get("/api/tasks/:id/diff", async ({ res, params }) => {
    sendJson(res, 200, await review.getChangeSet(params.id!));
  });
  router.get("/api/tasks/:id/diff/file", async ({ res, params, url }) => {
    const path = url.searchParams.get("path");
    if (!path) throw new HarnessError("VALIDATION_ERROR", "path is required.");
    sendJson(res, 200, await review.getFilePatch(params.id!, path));
  });
  router.get("/api/tasks/:id/commits/:sha", async ({ res, params }) => {
    sendJson(res, 200, await review.getCommitDetail(params.id!, params.sha!));
  });
  router.get("/api/tasks/:id/files", async ({ res, params, url }) => {
    sendJson(
      res,
      200,
      await review.listWorktreeFiles(params.id!, url.searchParams.get("path") ?? ""),
    );
  });
  router.get("/api/tasks/:id/files/content", async ({ res, params, url }) => {
    const path = url.searchParams.get("path");
    if (!path) throw new HarnessError("VALIDATION_ERROR", "path is required.");
    sendJson(res, 200, await review.readWorktreeFile(params.id!, path));
  });
  // Opens a worktree file in the browser. Only types browsers show safely are inline; the
  // sandbox policy stops anything in the file (e.g. an SVG script) from running as Kith.
  router.get("/api/tasks/:id/files/raw", ({ res, params, url }) => {
    const path = url.searchParams.get("path");
    if (!path) throw new HarnessError("VALIDATION_ERROR", "path is required.");
    const file = review.readWorktreeFileBytes(params.id!, path);
    const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
    const inline: Record<string, string> = {
      pdf: "application/pdf",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
      txt: "text/plain; charset=utf-8",
    };
    const type = inline[extension];
    res.writeHead(200, {
      "content-type": type ?? "application/octet-stream",
      "content-length": file.bytes.length,
      "content-disposition": `${type ? "inline" : "attachment"}; filename="${file.name.replace(/["\\\r\n]/g, "_")}"`,
      // PDFs and photos cannot run code (and Chrome will not show a sandboxed PDF); every
      // other type is sandboxed so nothing in it runs as Kith.
      ...(["pdf", "png", "jpg", "jpeg", "gif", "webp"].includes(extension)
        ? {}
        : { "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" }),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    res.end(file.bytes);
  });
  router.post("/api/tasks/:id/commit", async ({ res, params, body }) => {
    const input = parse(z.object({ message: z.string().default("") }), body ?? {});
    sendJson(res, 200, await review.commit(params.id!, input.message));
  });
  /** Commits files the task left out (listed as `left` in its changes) onto its branch. */
  router.post("/api/tasks/:id/left/include", async ({ res, params, body }) => {
    const input = parse(z.object({ paths: z.array(z.string().min(1)).min(1).max(200) }), body);
    sendJson(res, 200, await review.includeLeft(params.id!, input.paths));
  });
  router.get("/api/tasks/:id/merge/preflight", async ({ res, params, url }) => {
    const destination = url.searchParams.get("destinationBranch");
    if (!destination) throw new HarnessError("VALIDATION_ERROR", "destinationBranch is required.");
    sendJson(res, 200, await review.preflight(params.id!, destination));
  });
  /** Places the chosen produced files into the project; what didn't arrive is returned. */
  const placeChosen = (
    taskId: string,
    produced: NonNullable<Awaited<ReturnType<typeof producedFiles>>>,
    choice: z.infer<typeof ProducedChoiceSchema>,
  ) => {
    const task = tasks.getTask(taskId);
    const project = projects.getProject(task.projectId);
    const result = placeProduced(
      produced.folder,
      project.canonicalPath,
      chosenFiles(produced.all, choice.paths, choice.skip),
      choice.replace,
    );
    events.append("task.updated", {
      taskId: task.id,
      payload: {
        producedPlaced: result.placed.length,
        producedSkipped: result.skipped,
        producedFailed: result.failed,
      },
    });
    return result;
  };
  router.post("/api/tasks/:id/merge", async ({ res, params, body }) => {
    const input = parse(MergeSchema, body);
    // The produced files to keep are read from the task's copy before the merge.
    const produced = input.produced?.paths.length ? await producedFiles(params.id!) : null;
    const merged = await review.merge(params.id!, input.destinationBranch, input.commitMessage);
    const placed =
      produced && input.produced ? placeChosen(params.id!, produced, input.produced) : null;
    sendJson(res, 200, placed ? { ...merged, produced: placed } : merged);
  });
  /** Places produced files again (after a placement that didn't complete). */
  router.post("/api/tasks/:id/produced/place", async ({ res, params, body }) => {
    const input = parse(ProducedChoiceSchema, body);
    const produced = await producedFiles(params.id!);
    if (produced?.kind !== "worktree")
      throw new HarnessError("NOT_FOUND", "This task has no copy to place files from.");
    sendJson(res, 200, placeChosen(params.id!, produced, input));
  });
  /** What the task made outside Git (phase 3): each file with its size and how it compares with
   * the project's file at the same path. */
  router.get("/api/tasks/:id/produced", async ({ res, params }) => {
    const result = await producedFiles(params.id!);
    if (result)
      return sendJson(res, 200, {
        ...result,
        folder: undefined,
        all: undefined,
        cleanedUp: false,
        cleanedUpAt: null,
      });
    // The folder is gone: say whether it was cleaned up, and when, only when it held produced
    // files (not caches). Unknown (removed before Kith recorded them) or none: nothing to say.
    const worktree = repos.getWorktreeByTask(params.id!);
    const cleanedUp = worktree?.state === "removed" && (worktree.removedOutputs ?? 0) > 0;
    sendJson(res, 200, {
      kind: null,
      files: [],
      notCarried: [],
      cleanedUp,
      cleanedUpAt: cleanedUp ? (worktree?.removedAt ?? null) : null,
    });
  });
  router.post("/api/tasks/:id/cleanup", async ({ res, params, body }) => {
    const input = parse(CleanupSchema, body ?? {});
    sendJson(
      res,
      200,
      await review.cleanup(params.id!, input.deleteBranch, input.force, !input.removeUnplaced),
    );
  });

  router.get("/api/interactions", ({ res, url }) => {
    const status = url.searchParams.get("state") ?? undefined;
    const taskId = url.searchParams.get("taskId") ?? undefined;
    sendJson(
      res,
      200,
      repos.listInteractions({
        ...(status ? { status: status as never } : {}),
        ...(taskId ? { taskId } : {}),
      }),
    );
  });
  router.get("/api/interactions/:id", ({ res, params }) => {
    const interaction = repos.getInteraction(params.id!);
    if (!interaction) throw new HarnessError("NOT_FOUND", "Interaction not found.");
    sendJson(res, 200, interaction);
  });
  router.post("/api/interactions/:id/respond", async ({ res, params, body }) => {
    const input = parse(InteractionResponseSchema, body);
    sendJson(res, 200, coordinator.respond(params.id!, input));
  });

  router.get("/api/model-access", ({ res, url }) => {
    sendJson(res, 200, agentService.modelAccess.snapshot(url.searchParams.get("projectId")));
  });
  router.patch("/api/model-access/:runtime", ({ res, url, params, body }) => {
    const runtime = parse(RuntimeNameSchema, params.runtime);
    const input = parse(ModelAccessUpdateSchema, body);
    sendJson(
      res,
      200,
      agentService.modelAccess.update(runtime, url.searchParams.get("projectId"), input.models),
    );
  });

  router.get("/api/allowances/:runtime", ({ res, params, url }) => {
    const runtime = parse(RuntimeNameSchema, params.runtime);
    const projectId = url.searchParams.get("projectId") ?? "";
    if (projectId && !repos.getProject(projectId))
      throw new HarnessError("NOT_FOUND", "Project not found.");
    sendJson(res, 200, coordinator.usage.allowances(runtime, projectId));
  });
  router.patch("/api/allowances/:runtime", ({ res, params, url, body }) => {
    const runtime = parse(RuntimeNameSchema, params.runtime);
    const projectId = url.searchParams.get("projectId") ?? "";
    if (projectId && !repos.getProject(projectId))
      throw new HarnessError("NOT_FOUND", "Project not found.");
    const input = parse(AllowanceChangeSchema, body);
    if (
      input.action === "set" &&
      input.model &&
      input.limit !== null &&
      !agentService.modelAccess
        .snapshot(null)
        .find((entry) => entry.runtime === runtime)
        ?.available.some((model) => model.id === input.model)
    )
      throw new HarnessError(
        "MODEL_NOT_AVAILABLE",
        "Choose a model from the provider's available models.",
      );
    sendJson(res, 200, coordinator.usage.changeAllowance(runtime, projectId, input));
  });

  router.get("/api/usage", ({ res, url }) => {
    const query = url.searchParams;
    const runtime = parse(RuntimeNameSchema.nullable(), query.get("runtime"));
    const group = parse(UsageGroupSchema, query.get("group") ?? "project");
    const since = parse(z.coerce.number().int().nonnegative(), query.get("since") ?? 0);
    sendJson(res, 200, coordinator.usage.summary(runtime, group, since, query.get("taskId")));
  });

  router.get("/api/resources", async ({ res }) => {
    sendJson(res, 200, { ...resources.sample(), gpus: await readGpus() });
  });
  /** Kith's disk use from the last background measurement; `?fresh=1` measures now. */
  router.get("/api/resources/disk", async ({ res, url }) => {
    sendJson(
      res,
      200,
      url.searchParams.get("fresh") ? await diskUsage.measure() : diskUsage.current(),
    );
  });

  router.get("/api/settings/execution", ({ res }) => {
    sendJson(res, 200, settings.get());
  });
  router.patch("/api/settings/execution", ({ res, body }) => {
    const input = parsePatch(ExecutionSettingsSchema.partial(), body);
    sendJson(res, 200, settings.update(input));
  });
  router.get("/api/settings/updates", ({ res }) => {
    sendJson(res, 200, updates.status());
  });
  router.patch("/api/settings/updates", ({ res, body }) => {
    sendJson(res, 200, updates.setEnabled(parsePatch(UpdateSettingsPatchSchema, body).check));
  });
  router.get("/api/settings/providers", ({ res }) => {
    sendJson(res, 200, settings.providers());
  });
  router.patch("/api/settings/providers", ({ res, body }) => {
    const input = parsePatch(ProviderSettingsSchema.partial(), body);
    const before = settings.providers();
    for (const item of input.defaultModels ?? []) {
      if (item.model)
        agentService.modelAccess.validateWorkspaceDefault({ ...item, profileId: null });
    }
    const updated = settings.updateProviders(input);
    const newlyEnabled = updated.enabled.filter((runtime) => !before.enabled.includes(runtime));
    if (newlyEnabled.length > 0) {
      for (const project of projects.listProjects()) {
        const enabledRuntimes = [...new Set([...project.enabledRuntimes, ...newlyEnabled])];
        projects.updateProject(project.id, { enabledRuntimes });
        agentService.syncProjectProviders(project.id);
      }
    }
    sendJson(res, 200, updated);
  });

  // Claude Code's sign-in token for Kith's sessions, where Kith uses one (macOS). The token
  // itself is never sent back.
  const claudeTokenStatus = () => ({
    used: claudeTokenLogin(config),
    saved: readClaudeToken(config) !== null,
    savedAt: claudeTokenSavedAt(config),
  });
  router.get("/api/settings/claude-token", ({ res }) => {
    sendJson(res, 200, claudeTokenStatus());
  });
  router.put("/api/settings/claude-token", async ({ res, body }) => {
    const input = parse(z.object({ token: z.string().max(4000) }), body);
    if (!claudeTokenLogin(config))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Kith's Claude Code agents use Claude Code's own login here.",
      );
    const previous = readClaudeToken(config);
    saveClaudeToken(config, input.token);
    // Kept only once Claude Code accepts it.
    const checked = await runtimes.refreshRuntime("claude");
    if (checked.account.state !== "signed-in") {
      if (previous) saveClaudeToken(config, previous);
      else clearClaudeToken(config);
      await runtimes.refreshRuntime("claude");
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Claude Code didn't accept this token. Run claude setup-token again and paste the token it prints.",
      );
    }
    sendJson(res, 200, claudeTokenStatus());
  });
  router.delete("/api/settings/claude-token", async ({ res }) => {
    clearClaudeToken(config);
    await runtimes.refreshRuntime("claude");
    sendJson(res, 200, claudeTokenStatus());
  });

  router.get("/api/diagnostics", ({ res }) => {
    const inventory = runtimes;
    sendJson(res, 200, {
      version: KITH_VERSION,
      schemaVersion: currentSchemaVersion(db.raw),
      dataDir: config.dataDir,
      dbPath: config.dbPath,
      logsDir: config.logsDir,
      worktreesDir: config.worktreesDir,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      inventoryLoaded: Boolean(inventory),
      // Live updates for open screens, replayed after a reconnect; trimmed to a fixed limit.
      eventStream: (() => {
        const kinds = events.countByKind();
        const n = (value: number) => value.toLocaleString("en-US");
        const total = kinds.agentOutput + kinds.questions + kinds.tasks + kinds.other;
        return `${n(total)} kept, up to ${n(config.eventRetention)} (agent output ${n(kinds.agentOutput)} · questions & answers ${n(kinds.questions)} · task updates ${n(kinds.tasks)} · other ${n(kinds.other)})`;
      })(),
      counts: {
        projects: projects.listProjects().length,
        tasks: repos.listTasks().length,
        interactions: repos.listInteractions({ status: "pending" }).length,
      },
    });
  });

  router.get("/api/events", ({ req, res, url }) => {
    const since = Number(url.searchParams.get("since") ?? req.headers["last-event-id"] ?? 0) || 0;
    const taskId = url.searchParams.get("taskId");
    const projectId = url.searchParams.get("projectId");
    const writer = createSseWriter(res);
    const queue = new BoundedEventQueue(1000, (count) =>
      writer.send("warning", { message: `${count} events dropped due to slow consumer` }),
    );
    const seen = new Set<number>();
    const deliver = (event: EventEnvelope) => {
      if (event.id <= since || seen.has(event.id)) return;
      seen.add(event.id);
      writer.send("message", event, event.id);
    };
    for (const event of events.listSince(since, { taskId, projectId }, 2000)) {
      if ((!taskId || event.taskId === taskId) && (!projectId || event.projectId === projectId)) {
        deliver(event);
      }
    }
    const unsubscribe = events.subscribe((event) => {
      if (taskId && event.taskId !== taskId) return;
      if (projectId && event.projectId !== projectId) return;
      queue.push(event);
    });
    const drain = setInterval(() => {
      for (const event of queue.drain()) deliver(event);
    }, 100);
    const heartbeat = setInterval(() => writer.comment("keepalive"), 15000);
    const cleanup = () => {
      unsubscribe();
      clearInterval(drain);
      clearInterval(heartbeat);
      writer.close();
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  });

  agentService.ensureDefaults();
  webhookService.start();
  void chat.start();
  linear.start();
  workflows.startWatching();
  const startup = (async () => {
    if (!options.skipDiscovery) {
      await runtimes
        .refresh()
        .catch((error) => logger.warn("Runtime discovery failed", { error: String(error) }));
    }
    try {
      coordinator.recover();
      coordinator.watchJobs();
    } catch (error) {
      logger.error("Startup reconciliation failed", { error: String(error) });
    }
    // Pages recover on their own: a failure above must not leave a page working.
    try {
      pageSessions.recover();
    } catch (error) {
      logger.error("Page recovery at start-up failed", { error: String(error) });
    }
  })();
  await startup;

  const server = await startHttpServer({
    config,
    logger,
    router,
    staticDir: config.webDistDir,
  });
  let pageServer: Awaited<ReturnType<typeof startPageServer>> | null = null;
  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  // Also the teardown when the start fails part way: it stops only what was started.
  async function shutdown(): Promise<void> {
    webhookService.stop();
    await chat.stop();
    linear.stop();
    workflows.stopWatching();
    if (retentionTimer) clearInterval(retentionTimer);
    diskUsage.stop();
    await server.close();
    await pageServer?.close();
    await pageSessions.shutdown();
    await coordinator.shutdown();
    await pages.renderer.close();
    await startup.catch(() => {});
    // An old-folder removal may still be running: it uses the database and the repository.
    await worktrees.settle();
    db.close();
    lock.release();
  }
  // With port 0 (tests) the pages port is picked here too, and read back into the config (the
  // app's frame-src and the API's origin check read it from there).
  try {
    pageServer = await startPageServer({
      host: config.host,
      port: config.pagesPort,
      pagesRoot: pages.pagesRoot,
      appPort: server.port,
      published: (pageId, n) => pages.repository.version(pageId, n) !== null,
      libraries: (pageId, n) => pages.libraries.forVersion(pageId, n),
      draft: (pageId, sha256) => pages.draftPreview(pageId, sha256),
    });
  } catch (error) {
    await shutdown().catch((teardown) =>
      logger.warn("Teardown after a failed start failed", { error: String(teardown) }),
    );
    if ((error as NodeJS.ErrnoException | null)?.code === "EADDRINUSE")
      throw new Error(
        `Kith's pages port ${config.pagesPort} is in use. Set KITH_PAGES_PORT to a free port.`,
        { cause: error },
      );
    throw error;
  }
  config.pagesPort = pageServer.port;

  // Keep stored events near the retention limit: trim when Kith starts (it is often
  // restarted, so an hourly first run rarely happened) and then every few minutes.
  const trimEvents = () => {
    try {
      events.trim(config.eventRetention);
    } catch (error) {
      logger.warn("Event retention trim failed", { error: String(error) });
    }
  };
  const retention = () => {
    trimEvents();
    void attachments
      .clean()
      .catch((error) => logger.warn("Attachment cleanup failed", { error: String(error) }));
    void pages.attachments
      .clean()
      .catch((error) => logger.warn("Page attachment cleanup failed", { error: String(error) }));
  };
  retention();
  retentionTimer = setInterval(retention, 5 * 60 * 1000);
  retentionTimer.unref();
  diskUsage.start();
  // The update notice: npm package only, once a day, never in the way of starting.
  void updates.run();

  return {
    chat,
    config,
    logger,
    server,
    lock,
    db,
    repos,
    events,
    runtimes,
    settings,
    agents: agentService,
    projects,
    worktrees,
    coordinator,
    workflows,
    tasks,
    resources,
    review,
    pages,
    pageSessions,
    pageServer,
    startup,
    shutdown,
  };
}

async function sendAttachment(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  attachment: (TaskAttachment & { path: string }) | undefined,
): Promise<void> {
  if (!attachment) throw new HarnessError("NOT_FOUND", "Attachment not found.");
  const file = await open(attachment.path, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new HarnessError("NOT_FOUND", "Attachment file is missing.");
    throw error;
  });
  try {
    const preview =
      url.searchParams.get("preview") === "image" && attachment.mediaType.startsWith("image/");
    const encodedName = encodeURIComponent(attachment.name).replace(
      /['()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16)}`,
    );
    res.writeHead(200, {
      "Content-Type": preview ? attachment.mediaType : "application/octet-stream",
      "Content-Length": attachment.bytes,
      "Content-Disposition": `${preview ? "inline" : "attachment"}; filename*=UTF-8''${encodedName}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    if (req.method === "HEAD") res.end();
    else await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}
