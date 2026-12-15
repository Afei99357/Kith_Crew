import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentRuntimeAdapter, SandboxBinding, UsageIdentity } from "@kith/adapter-contract";
import type {
  AccessSubject,
  AssignmentInput,
  BlockerAction,
  BlockerAnswer,
  DocumentReadCoverage,
  HelperQuestion,
  MergeConflict,
  NeedItem,
  PageOpenQuestion,
  PermissionChange,
  PermissionLevel,
  PermissionRule,
  TaskAttachmentPages,
  TaskPageComments,
} from "@kith/contracts";
import {
  canonicalHost,
  DEFAULT_AGENT_FALLBACK,
  type EnginePolicy,
  EnginePolicySchema,
  formatHoldTime,
  HarnessError,
  type InteractionResponse,
  isLocalService,
  type LeadDecision,
  loosens,
  MAX_WORK_SESSIONS_LABEL,
  OFFERED_PROVIDERS,
  type ProjectAgent,
  permissionsChangeable,
  type RuntimeSelection,
  runtimeProviderInfo,
  siteLabel,
  type UsageWait,
  usableHelperRows,
  withWorkerModel,
} from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import { commitWithEvents, type TxContext } from "../db/commit.js";
import type { ConversationRepository } from "../db/conversation-repository.js";
import type { EventStore } from "../db/event-store.js";
import { workerFallbackExhausted, workerStartFailed, workerSwitched } from "../db/history-facts.js";
import type { Repositories } from "../db/repositories.js";
import type { TaskPages } from "../pages/task-pages.js";
import {
  type AgentHome,
  keepAgentHomeInSync,
  modelProvider,
  sessionAgentHome,
  syncAgentHome,
} from "../sandbox/agent-homes.js";
import { type JobNetwork, jobSiteDecision } from "../sandbox/host-rules.js";
import {
  readJob,
  readJobAsks,
  readJobLog,
  stopJob as stopJobProcess,
  writeJobNetwork,
} from "../sandbox/jobs.js";
import { isSandboxedRuntime } from "../sandbox/provider-homes.js";
import {
  INTERNET,
  internetOpen,
  isLoopback,
  prepareCheckSandbox,
  prepareSessionSandbox,
  SESSION_ENDED,
  siteAnswer,
  taskAccess,
} from "../sandbox/session-preparation.js";
import type { AgentService } from "../services/agent-service.js";
import { predictConflicts } from "../services/merge-conflicts.js";
import { ProviderUsage } from "../services/provider-usage.js";
import type { SkillsService } from "../services/skills-service.js";
import type { TaskAttachments } from "../services/task-attachments.js";
import type { TranscriptActivity, TranscriptService } from "../services/transcript-service.js";
import type { VerificationService } from "../services/verification-service.js";
import type { WorktreeManager } from "../services/worktree-manager.js";
import { kithGitWrite } from "../util/git-hooks.js";
import { isProcessAlive, processStartTimeMs } from "../util/process.js";
import { parseCriteria } from "./acceptance-criteria.js";
import { latestThought } from "./activity.js";
import {
  failHelper,
  HELPER_RESTARTED,
  helperHangMs,
  helperStoppedText,
  nextQueuedHelper,
} from "./helpers.js";
import { type LeadTurn, openRequests, takeForTurn } from "./lead-inbox.js";
import {
  answerQuestion,
  answerSaid,
  answerText,
  checkAnswer,
  closeQuestions,
  type LeadQuestionReply,
  openQuestions,
} from "./lead-questions.js";
import { commitTracked } from "./merge-conflicts.js";
import { buildNeeds } from "./needs.js";
import { displayNext, type Job, nextJobs, workersUnsettled } from "./next-jobs.js";
import { folderAnswer, normalizeRule, taskFileRules } from "./permission-gate.js";
import { JOB_ASK_ANSWERS } from "./permission-record.js";
import { taskChecks } from "./project-checks.js";
import {
  NO_CHANGES,
  needsProtectedDecision,
  type ProtectedChanges,
  protectedFilesMessage,
} from "./protected-files.js";
import { buildRightNow, type RightNow, type RightNowExecution } from "./right-now.js";
import { removeSessionGit, takeIn } from "./session-git.js";
import { type SessionHandle, SessionRunner } from "./session-runner.js";
import {
  accountKeyOf,
  type SessionKind,
  type SlotDecision,
  type SlotLimits,
} from "./session-slots.js";
import { describeAccess, grantableAccess } from "./step-blockers.js";
import type { OrchestrationStore } from "./store.js";
import { applyDecision, enterReview, supervisorPrompt } from "./supervisor-protocol.js";
import { inside } from "./task-paths.js";
import type { UsageLimit } from "./usage-limit.js";
import { chooseFallback, type FallbackRefusal } from "./worker-fallback.js";
import {
  DIRTY_WORKSPACE_SHORT,
  integrateWorker,
  verifyCompletion,
} from "./workflow-integration.js";
import { performSession } from "./workflow-session.js";
import {
  emptyWorkflow,
  isNoVcs,
  type WorkerRecord,
  type WorkflowState,
  WorkflowStore,
} from "./workflow-store.js";
import { type WorkflowPrerequisites, WorkflowWorkspace } from "./workflow-workspace.js";
import {
  addIgnoreLines,
  unchangedSincePreview,
  workspaceChangedAction,
} from "./workspace-changes.js";

/** A question waiting for the user, and how Kith would decide it itself at a permission level. */
interface PendingQuestion {
  resolve: (response: InteractionResponse) => void;
  /** Null when the level still needs the user; absent when the level never decides it. */
  decide?: (level: PermissionLevel) => InteractionResponse | null;
}

export interface Execution {
  leadTurn?: LeadTurn;
  id: string;
  taskId: string;
  generation: number;
  role:
    | "supervisor"
    | "implementation"
    | "worker"
    | "integration"
    | "verification"
    | "preparation"
    | "helper";
  workerId: string | null;
  /** Set once the agent session itself begins; a worker failing before that could not start. */
  sessionBegan?: boolean;
  /** Secret-file visibility captured when this sandbox session starts. */
  hideSecretFiles?: boolean;
  /** The attempt this worker session created, once it has (a start can fail before that). */
  workerAttemptId?: string;
  workerTools?: Map<string, string>;
  /** The helper question this session answers (role "helper"), else null. */
  helperId: string | null;
  handle: SessionHandle | null;
  job: Promise<void> | null;
  controller: AbortController;
  started: number;
  text: string;
  messageId: string | null;
  /** Live lead activity stays with the execution until an accepted decision publishes a reply. */
  leadChat?: {
    attemptId: string;
    activity: TranscriptActivity[];
    documentCoverage?: DocumentReadCoverage[];
    reasoning: string;
    narration: string;
    accepted: boolean;
  };
  sessionId: string | null;
  /** Questions waiting for the user's answer. */
  pending: Map<string, PendingQuestion>;
  /**
   * A writing session's restart to take up a changed permission level (its sandbox and the
   * agent's approval mode are fixed for the running process); absent for every other session.
   */
  restartForPermission?: () => void;
  /** Since when nothing came from the provider while the session waited on it (agent turns). */
  silentSince?: number;
  /** Whether the session waits on its provider now (no tool running, no question waiting). */
  waitingOnProvider?: () => boolean;
  /** Agent working time so far; time spent waiting for the user's answer is not counted. */
  worked: number;
}

/** Version-two coordinator: durable intent, bounded sessions, one writer per workspace. */
export class TaskCoordinator {
  readonly usage: ProviderUsage;
  /** How long a running session may finish its command after its permissions were tightened. */
  permissionRestartMs = 45_000;
  /** How long an agent turn may get nothing from its provider before Kith resumes it. */
  turnSilenceMs = 5 * 60_000;
  readonly workflows: WorkflowStore;
  readonly workspace: WorkflowWorkspace;
  readonly runner = new SessionRunner();
  private readonly executions = new Map<string, Execution>();
  private pumping = false;
  private closed = false;
  private recovered = false;
  private timer: ReturnType<typeof setInterval>;
  private readonly ownerId = `coordinator:${randomUUID()}`;
  /** The session limits in force right now (work session limit, login caps, holds). */
  slotLimits: () => SlotLimits = () => ({
    maxLeadWorkerAgents: 1,
    loginCap: () => null,
    hold: () => null,
    helperCap: (taskId) => this.core.get(taskId)!.policy.maxHelperAgents,
  });
  /** Builds each session's sandbox (Ask and Workspace); replaceable in tests. */
  prepareSandbox: typeof prepareSessionSandbox = prepareSessionSandbox;
  /** Builds the sandbox for the project's check commands; replaceable in tests. */
  prepareCheckSandbox: typeof prepareCheckSandbox = prepareCheckSandbox;
  /**
   * The agent home a session's CLI runs in (below Full access, see agent-homes), made ready;
   * replaceable in tests.
   */
  agentHome = (selection: RuntimeSelection, level: PermissionLevel): AgentHome | undefined => {
    const home = sessionAgentHome(
      this.config,
      selection.runtime,
      level,
      selection.profileId ? this.repos.getRuntimeProfile(selection.profileId) : null,
      modelProvider(selection),
    );
    // Synced while the session runs too; the session's final sync (syncAgentHome) stops it.
    if (home)
      this.agentHomeSyncs.set(
        home,
        keepAgentHomeInSync(home, (held) => this.syncLogin(held)),
      );
    return home;
  };
  private readonly agentHomeSyncs = new Map<AgentHome, () => void>();
  /** After a session in an agent home: a login the CLI refreshed goes back; replaceable in tests. */
  syncAgentHome = (home: AgentHome): void => {
    this.agentHomeSyncs.get(home)?.();
    this.agentHomeSyncs.delete(home);
    this.syncLogin(home);
  };
  private syncLogin(home: AgentHome): void {
    try {
      syncAgentHome(home);
    } catch {
      // The user signed out meanwhile: the next session says so.
    }
  }
  constructor(
    readonly config: HarnessConfig,
    readonly core: OrchestrationStore,
    readonly repos: Repositories,
    readonly agents: AgentService,
    worktrees: WorktreeManager,
    readonly skills: SkillsService,
    readonly conversations: ConversationRepository,
    readonly transcript: TranscriptService,
    readonly events: EventStore,
    readonly adapter: (selection: RuntimeSelection, agentHome?: AgentHome) => AgentRuntimeAdapter,
    /** Why new agents wait for free memory (the user's "Memory to keep free"), or null. */
    private readonly memoryWait: () => string | null,
    readonly verification: VerificationService,
    readonly attachments: TaskAttachments,
  ) {
    this.usage = new ProviderUsage(core.database);
    this.workflows = new WorkflowStore(core.database);
    if (!this.workflows.acquire("coordinator", "coordinator", this.ownerId))
      throw new HarnessError(
        "RESOURCE_LIMIT_UNAVAILABLE",
        "Another coordinator owns this database. Stop it before starting a second server.",
      );
    this.workspace = new WorkflowWorkspace(config, this.workflows, repos, worktrees);
    this.timer = setInterval(() => {
      void this.pump();
    }, 75);
    this.timer.unref();
  }
  private requireRun(taskId: string) {
    const run = this.core.get(taskId);
    if (!run) throw new HarnessError("NOT_FOUND", "Lead execution not found.");
    return run;
  }
  /**
   * Why a not-started task may not be started on its own (its workflow starts it), or null.
   * The workflow's own starts pass viaWorkflow.
   */
  startGuard: (taskId: string) => string | null = () => null;
  /**
   * Whether the task started from a page (the lead gets the page planning rule and may name a
   * step's page section). The app connects it to the task's page link.
   */
  pageLinked: (taskId: string) => boolean = () => false;
  /**
   * The page's open questions the task's prompt carried, which the lead's first plan must ask or
   * settle; null when not recorded (no page link, or a task made before). The app connects it.
   */
  pageQuestions: (taskId: string) => PageOpenQuestion[] | null = () => null;
  /**
   * The page's words (normalized) that a settled page question's because may not quote; null
   * when not recorded. The app connects it to the task's page link.
   */
  pageWords: (taskId: string) => string | null = () => null;
  /** The pages this task's agents made (title, pageId, latest version and its saved file). */
  taskPagesMade: (
    taskId: string,
  ) => Array<{ title: string; pageId: string; version: number; file: string }> = () => [];
  /**
   * The page sections a task was given: none without a page link; null only when it was given
   * "all" and the version is gone (then a section id is checked only for its form).
   */
  pageSections: (taskId: string) => string[] | null = () => [];
  /** Pages the task's agents make (`page_instructions`, `submit_page`); set by the app. */
  taskPages: TaskPages | null = null;
  /** Whether a lead, worker, integration or check session of the task runs (not a helper). */
  private agentsActive(taskId: string): boolean {
    return this.taskExecutions(taskId).length > 0;
  }
  /** How long a plan decision waits for the lead turn that proposed the plan to end. */
  leadFinishWaitMs = 10_000;
  /** Settles when the execution is unregistered (its job's bookkeeping is done). */
  private readonly executionEnds = new Map<string, { ended: Promise<void>; end: () => void }>();
  private register(execution: Execution): void {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    this.executions.set(execution.id, execution);
    this.executionEnds.set(execution.id, { ended, end });
  }
  /**
   * One step of the bookkeeping after an agent run ends. A step that fails is logged and the
   * next ones still run, so the run always lets go of its slot and the task. When Kith shuts down
   * the database closes after the runs it waited for: a step failing then is expected.
   */
  private afterRun(taskId: string, executionId: string, step: () => void): void {
    try {
      step();
    } catch (error) {
      if (!this.core.database.isOpen) return;
      this.core.database.log.error("Ending an agent run failed", {
        taskId,
        executionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  private unregister(executionId: string): void {
    const taskId = this.executions.get(executionId)?.taskId;
    this.executions.delete(executionId);
    const entry = this.executionEnds.get(executionId);
    this.executionEnds.delete(executionId);
    entry?.end();
    if (taskId && this.workflows.get(taskId)?.resumeWhenIdle)
      queueMicrotask(() => this.resumeDeferred(taskId));
  }
  /**
   * A plan decision can arrive while the lead's turn that proposed the plan is still ending.
   * When only lead turns run, waits (bounded) until they are unregistered; other running
   * sessions are left for the caller's own checks.
   */
  private async awaitLeadTurnEnd(taskId: string): Promise<void> {
    const running = [...this.executions.values()].filter(
      (entry) => entry.taskId === taskId && entry.role !== "helper",
    );
    if (!running.length || running.some((entry) => entry.role !== "supervisor")) return;
    const ends = running.map((entry) => this.executionEnds.get(entry.id)?.ended);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.leadFinishWaitMs);
    });
    try {
      const outcome = await Promise.race([
        Promise.all(ends).then(() => "ended" as const),
        timedOut,
      ]);
      if (outcome === "timeout")
        throw new HarnessError(
          "TASK_ALREADY_RUNNING",
          "The lead is still finishing — try again in a moment.",
        );
    } finally {
      clearTimeout(timer);
    }
  }
  isActive(taskId: string): boolean {
    return [...this.executions.values()].some((entry) => entry.taskId === taskId);
  }
  /**
   * Kith goes on with this task by itself: an agent runs, or the task is in line, where the
   * scheduler keeps it while anything is to start or to wait for (a job, a free slot, a held
   * login, the next turn) and takes it out once nothing happens until the user acts. A stopped,
   * paused or interrupted task is out of line, so only then is Resume the next step.
   */
  inMotion(taskId: string): boolean {
    const phase = this.core.get(taskId)?.phase;
    if (!phase || ["paused", "needs_attention", "cancelled", "failed", "done"].includes(phase))
      return this.isActive(taskId);
    return this.isActive(taskId) || this.workflows.queued(taskId) || this.helperWaiting.has(taskId);
  }
  /** Why each waiting part of a task (its lead, a worker, its folder) could not start yet. */
  private held = new Map<string, Map<string, string>>();
  /** The login behind each waiting part held by a usage limit (same keys as `held`). */
  private heldUsage = new Map<string, Map<string, { accountKey: string; until: string | null }>>();
  /** When you last clicked Resume now for a login, to tell "still used up" apart. */
  private resumedAt = new Map<string, string>();
  /** Tasks waiting on their project folder are looked at again only after this time. */
  private checkoutRetryAt = new Map<string, number>();

  // The waiting reason lives only here, so a change to it is announced to the task page itself:
  // nothing else may happen while a task waits (a lead held by a usage limit has no other events).
  private hold(
    taskId: string,
    key: string,
    reason: string,
    usage?: { accountKey: string; until: string | null },
  ): void {
    const before = this.waitingReason(taskId);
    const beforeUsage = JSON.stringify(this.heldUsage.get(taskId)?.get(key) ?? null);
    const reasons = this.held.get(taskId) ?? new Map<string, string>();
    // Each worker's own reason shows on its step row: a change to any part is announced.
    const partChanged = reasons.get(key) !== reason;
    reasons.set(key, reason);
    this.held.set(taskId, reasons);
    const usages = this.heldUsage.get(taskId) ?? new Map();
    if (usage) usages.set(key, usage);
    else usages.delete(key);
    this.heldUsage.set(taskId, usages);
    if (
      partChanged ||
      this.waitingReason(taskId) !== before ||
      JSON.stringify(usage ?? null) !== beforeUsage
    )
      this.changed(taskId, "waiting_changed");
  }
  private unhold(taskId: string, keep: (key: string) => boolean): void {
    const reasons = this.held.get(taskId);
    if (!reasons) return;
    const before = this.waitingReason(taskId);
    let removed = false;
    for (const key of [...reasons.keys()])
      if (!keep(key)) {
        reasons.delete(key);
        this.heldUsage.get(taskId)?.delete(key);
        removed = true;
      }
    if (!reasons.size) this.held.delete(taskId);
    if (removed || this.waitingReason(taskId) !== before) this.changed(taskId, "waiting_changed");
  }

  /** Why part of a task waits, in plain words, even while its other sessions run. */
  waitingReason(taskId: string): string | null {
    // A task with running sessions may be out of the queue while another of its sessions waits.
    if (!this.workflows.queue().includes(taskId) && !this.isActive(taskId)) return null;
    const reasons = this.held.get(taskId);
    return reasons ? ([...reasons.values()][0] ?? null) : null;
  }

  /** Each waiting worker of a task with its own reason, for the step rows. */
  private workerHolds(
    taskId: string,
  ): Array<{ workerId: string; reason: string; accountKey: string | null; usage: boolean }> {
    if (this.waitingReason(taskId) === null) return [];
    const usages = this.heldUsage.get(taskId);
    return [...(this.held.get(taskId) ?? new Map<string, string>())]
      .filter(([key]) => key.startsWith("worker:"))
      .map(([key, reason]) => {
        const workerId = key.slice("worker:".length);
        let accountKey: string | null = null;
        try {
          accountKey = accountKeyOf(this.selection(taskId, workerId));
        } catch {
          accountKey = null;
        }
        return { workerId, reason, accountKey, usage: !!usages?.has(key) };
      });
  }

  /** "Resume now": the login may start sessions again; a refusal after this reads "still used up". */
  resumeLogin(accountKey: string): void {
    this.repos.clearLoginHold(accountKey);
    this.resumedAt.set(accountKey, new Date().toISOString());
  }

  /** The parts of a task waiting on a used-up login, for the task page's waiting box. */
  private fallbackCandidates(taskId: string, workerId: string | null) {
    const run = this.core.get(taskId)!;
    const projectId = this.repos.getTask(taskId)!.projectId;
    const workers = new Set(run.policy.workerAgentIds);
    const held = new Map(
      this.repos
        .listLoginHolds()
        .filter((hold) => hold.until === null || hold.until > new Date().toISOString())
        .map((hold) => [hold.accountKey, hold]),
    );
    return this.agents
      .enabled(projectId)
      .filter((agent) => !workerId || workers.has(agent.id))
      .flatMap((agent) => {
        try {
          // The agent as this task runs it (its model chosen in the task), for a worker's step
          // and for the lead alike.
          const selection = this.workerSelectionOf(taskId, agent);
          if (
            !runtimeProviderInfo(selection.runtime).executionReady ||
            (run.policy.permissionLevel !== "full" && !isSandboxedRuntime(selection.runtime)) ||
            !this.agents.cachedSelectionAvailable(selection)
          )
            return [];
          const accountKey = accountKeyOf(selection);
          return [
            {
              agentId: agent.id,
              accountKey,
              label: [agent.name, selection.model].filter(Boolean).join(" · "),
              selection,
              hold: held.get(accountKey),
            },
          ];
        } catch {
          return [];
        }
      });
  }

  private switchLeadAgent(taskId: string, toId?: string, interrupted?: Execution): boolean {
    if (
      this.taskExecutions(taskId).some(
        (execution) =>
          execution.id !== interrupted?.id &&
          (execution.role === "implementation" || execution.role === "supervisor"),
      )
    )
      return false;
    const run = this.core.get(taskId)!;
    const fallback = run.policy.agentFallback ?? run.policy.workerFallback;
    if (!toId && !fallback.enabled) return false;
    const candidates = this.fallbackCandidates(taskId, null);
    const order = toId
      ? [toId]
      : fallback.order.length
        ? fallback.order
        : candidates.map((candidate) => candidate.agentId);
    for (const agentId of order) {
      const candidate = candidates.find((entry) => entry.agentId === agentId);
      if (!candidate || candidate.hold || agentId === run.policy.leadAgentId) continue;
      if (
        !this.core.switchLeadAgent(
          taskId,
          run.policy.leadAgentId,
          candidate,
          this.agentLabel(run.policy.leadAgentId),
          toId ? "user" : "fallback",
        )
      )
        return false;
      this.transcript.addSystem(
        taskId,
        "note",
        toId
          ? `${this.agentLabel(run.policy.leadAgentId)}'s login reached its usage limit. You switched the lead to ${candidate.label}.`
          : `${this.agentLabel(run.policy.leadAgentId)}'s login reached its usage limit. Agent fallback switched the lead to ${candidate.label}.`,
      );
      this.unhold(taskId, (key) => key !== "lead" && key !== "lead:decision");
      this.changed(taskId, "lead_agent_changed");
      return true;
    }
    return false;
  }

  switchWaitingAgent(taskId: string, workerId: string | null, agentId: string): void {
    const run = this.requireRun(taskId);
    const task = this.repos.getTask(taskId)!;
    const waiting = this.usageWaits(taskId).find((wait) => wait.workerId === workerId);
    if (
      !waiting ||
      !permissionsChangeable(task) ||
      this.taskExecutions(taskId).some((execution) =>
        workerId
          ? execution.workerId === workerId
          : execution.role === "supervisor" || execution.role === "implementation",
      )
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "This agent is no longer waiting on a used-up login.",
      );
    const held = this.repos
      .listLoginHolds()
      .some(
        (hold) =>
          hold.accountKey === waiting.accountKey &&
          (hold.until === null || hold.until > new Date().toISOString()),
      );
    if (!held)
      throw new HarnessError("INVALID_STATE_TRANSITION", "The current login is no longer held.");
    if (!waiting.alternatives?.some((entry) => entry.agentId === agentId && entry.available))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Choose an enabled agent whose login is available.",
      );
    if (!workerId) {
      if (!this.switchLeadAgent(taskId, agentId))
        throw new HarnessError("INVALID_STATE_TRANSITION", "The lead changed before this request.");
    } else {
      this.workflows.mutate(taskId, run.generation, (state) => {
        const worker = state.workers.find((entry) => entry.input.id === workerId)!;
        this.switchWorkerAgent(taskId, worker, { resetsAt: waiting.until }, false, agentId);
      });
      this.unhold(taskId, (key) => key !== `worker:${workerId}`);
      this.changed(taskId, "worker_switched");
    }
    this.workflows.enqueue(taskId);
    queueMicrotask(() => void this.pump());
  }

  usageWaits(taskId: string): UsageWait[] {
    if (this.waitingReason(taskId) === null) return [];
    const keys = this.held.get(taskId);
    const usages = this.heldUsage.get(taskId);
    if (!keys || !usages) return [];
    const holds = new Map(this.repos.listLoginHolds().map((hold) => [hold.accountKey, hold]));
    const state = this.workflows.get(taskId);
    const waits: UsageWait[] = [];
    const parts = new Set<string | null>();
    for (const key of keys.keys()) {
      const usage = usages.get(key);
      if (!usage) continue;
      const workerId = key.startsWith("worker:") ? key.slice("worker:".length) : null;
      if (parts.has(workerId)) continue;
      parts.add(workerId);
      const worker = workerId
        ? state?.workers.find((entry) => entry.input.id === workerId)
        : undefined;
      const stepId = worker?.input.stepIds?.[0];
      const stepIndex = stepId ? (state?.plan.findIndex((step) => step.id === stepId) ?? -1) : -1;
      let selection: RuntimeSelection | null = null;
      try {
        selection = this.selection(taskId, workerId);
      } catch {
        selection = null;
      }
      const { label, profile } = this.loginName(usage.accountKey);
      const hold = holds.get(usage.accountKey);
      const resumed = this.resumedAt.get(usage.accountKey);
      const policy = this.core.get(taskId)!.policy;
      const from = worker?.input.agentId ?? policy.leadAgentId;
      const order = (policy.agentFallback ?? policy.workerFallback).order;
      const candidates = this.fallbackCandidates(taskId, workerId);
      const alternatives = [
        ...new Set([...order, ...candidates.map((entry) => entry.agentId)]),
      ].flatMap((id) => {
        const entry = candidates.find((candidate) => candidate.agentId === id);
        return !entry || id === from
          ? []
          : [
              {
                agentId: id,
                label: entry.label,
                available: !entry.hold,
                until: entry.hold?.until ?? null,
              },
            ];
      });
      waits.push({
        who: workerId ? "worker" : "lead",
        workerId,
        stepNumber: stepIndex >= 0 ? stepIndex + 1 : null,
        stepTitle: stepIndex >= 0 ? state!.plan[stepIndex]!.title : null,
        agent: selection
          ? [runtimeProviderInfo(selection.runtime).label, selection.model]
              .filter(Boolean)
              .join(" ")
          : label,
        accountKey: usage.accountKey,
        provider: label,
        login: profile,
        until: hold?.until ?? usage.until,
        checkedAt: hold && resumed && hold.createdAt > resumed ? hold.createdAt : null,
        ...(alternatives.length ? { alternatives } : {}),
        ...(worker?.fallbackExhausted
          ? {
              tried: worker.fallbackExhausted.tried.map(({ agentId, why, label }) => ({
                agent: label ?? this.agentLabel(agentId),
                why,
              })),
            }
          : {}),
      });
    }
    return waits;
  }

  /** An agent by its provider, e.g. "Claude Code"; its id when it no longer exists. */
  private agentLabel(agentId: string): string {
    try {
      return runtimeProviderInfo(this.agents.get(agentId).runtime).label;
    } catch {
      return agentId;
    }
  }

  /** Every task held back right now, with the reason in plain words. */
  waitingTasks(): Record<string, string> {
    const waiting: Record<string, string> = {};
    for (const taskId of new Set([...this.workflows.queue(), ...this.held.keys()])) {
      const reason = this.waitingReason(taskId);
      if (reason) waiting[taskId] = reason;
    }
    return waiting;
  }

  /** Everything waiting on the user for one task (needs-you design); [] without a lead run. */
  needsOf(taskId: string): NeedItem[] {
    const run = this.core.get(taskId);
    const state = this.workflows.get(taskId);
    if (!run || !state) return [];
    const task = this.repos.getTask(taskId);
    const pending =
      run.phase === "awaiting_approval" ? this.core.pendingDecision(taskId, run.generation) : null;
    return buildNeeds({
      state,
      run,
      taskStatus: task?.status ?? "running",
      interactions: [
        ...this.repos.listInteractions({ taskId, status: "pending" }),
        ...this.repos.listInteractions({ taskId, status: "responding" }),
      ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      pendingPlan: pending
        ? { decisionId: pending.decision.id, at: task?.updatedAt ?? new Date().toISOString() }
        : null,
      workspaceAvailable: !state.workspace?.path || existsSync(state.workspace.path),
      stopSince: task?.updatedAt ?? null,
      reviewSince: task?.updatedAt ?? null,
      pageSecrets:
        this.taskPages?.needs(taskId, (stepId) => {
          const index = stepId ? state.plan.findIndex((step) => step.id === stepId) : -1;
          return index >= 0 ? `Step ${index + 1}'s agent` : "The lead";
        }) ?? [],
    });
  }
  /** The "needs you" items of every task that still has any, by task id (lists, Dashboard). */
  allNeeds(): Record<string, NeedItem[]> {
    const all: Record<string, NeedItem[]> = {};
    for (const task of this.repos.listTasks()) {
      if (["done", "cancelled", "failed"].includes(task.status) || task.archivedAt) continue;
      const needs = this.needsOf(task.id);
      if (needs.length) all[task.id] = needs;
    }
    return all;
  }
  /** What the task is doing and what waits on the user, for the task page (Kith's state only). */
  taskNow(taskId: string): {
    rightNow: RightNow | null;
    /** Everything waiting on the user, for every screen (needs-you design). */
    needs: NeedItem[];
    /** Why a paused task is paused: a Kith restart, or you. */
    pausedBy?: "restart" | "you";
  } {
    const run = this.core.get(taskId);
    const state = this.workflows.get(taskId);
    if (!run || !state) return { rightNow: null, needs: [] };
    const needs = this.needsOf(taskId);
    const executions: RightNowExecution[] = [];
    for (const execution of this.executions.values()) {
      if (
        execution.taskId !== taskId ||
        execution.controller.signal.aborted ||
        execution.generation !== run.generation
      )
        continue;
      const selection = this.executionSelection(taskId, state, execution);
      if (!selection) continue;
      executions.push({
        role: execution.role,
        workerId: execution.workerId,
        helperId: execution.helperId,
        workerAttemptId: execution.workerAttemptId,
        workerActivity: execution.workerTools
          ? [...execution.workerTools.values()].at(-1)
          : undefined,
        selection,
        started: execution.started,
        ...(execution.leadTurn
          ? {
              leadStage: execution.leadTurn.stage.kind,
              handlingMessages: execution.leadTurn.messageIds.length > 0,
            }
          : {}),
        ...(execution.pending.size ? { waitingForUser: true } : {}),
        ...(execution.leadChat
          ? {
              leadDecisionAccepted: execution.leadChat.accepted,
              currentActivity: execution.leadChat.activity.at(-1)?.text,
              narration: execution.leadChat.narration,
              thinking: latestThought(execution.leadChat.reasoning),
            }
          : {}),
        ...(execution.silentSince ? { silentSince: execution.silentSince } : {}),
        // A tool or a question holds the silence clock; it starts again with an event.
        ...(execution.waitingOnProvider && !execution.waitingOnProvider()
          ? { silenceHeld: true }
          : {}),
      });
    }
    const rightNow = buildRightNow({
      state,
      messages: this.workflows.leadInbox.list(taskId),
      run,
      executions,
      running: this.workflows.runningSessions(),
      limits: this.slotLimits(),
      accountLabels: (key) =>
        runtimeProviderInfo(key.slice(0, key.indexOf(":")) as RuntimeSelection["runtime"]).label,
      now: new Date(),
      waitingReason: this.waitingReason(taskId),
      workerHolds: this.workerHolds(taskId),
      needs,
      silenceLimitMs: this.turnSilenceMs,
    });
    const pausedBy =
      run.phase !== "paused"
        ? undefined
        : this.workflows.lastLifecycle(taskId) === "interrupted"
          ? ("restart" as const)
          : ("you" as const);
    return { rightNow, needs, ...(pausedBy ? { pausedBy } : {}) };
  }
  /**
   * Answer one item of the task's "needs you" list, whichever screen it was chosen on: the item
   * must still wait and the answer be available now. Each answer is recorded once in the
   * task's journal.
   */
  async answerNeed(
    taskId: string,
    itemId: string,
    answer: { action: string; text?: string; files?: string[]; option?: number },
  ) {
    if (itemId.startsWith("leadq:")) {
      if (answer.action !== "answer")
        throw new HarnessError("VALIDATION_ERROR", "That answer doesn't fit this request.");
      if (answer.files?.length)
        throw new HarnessError(
          "VALIDATION_ERROR",
          "An answer to the lead's question takes no files.",
        );
      return this.answerLeadQuestion(taskId, itemId.slice("leadq:".length), answer);
    }
    const item = this.taskNow(taskId).needs.find((entry) => entry.id === itemId);
    if (!item)
      throw new HarnessError("INTERACTION_ALREADY_RESOLVED", "This is no longer waiting for you.");
    const action = item.actions.find((entry) => entry.id === answer.action);
    if (!action)
      throw new HarnessError("VALIDATION_ERROR", "That answer doesn't fit this request.");
    if (action.unavailable) throw new HarnessError("VALIDATION_ERROR", action.unavailable);
    const text = answer.text?.trim() ?? "";
    if (action.needsText && !text && item.kind === "question")
      throw new HarnessError("VALIDATION_ERROR", "Write your answer first.");
    const run = this.requireRun(taskId);
    let result: unknown;
    switch (item.kind) {
      case "question":
      case "permission":
        if (item.id.startsWith("pagesecret:")) {
          if (!this.taskPages) throw new HarnessError("NOT_FOUND", "Pages are not available.");
          result = await this.taskPages.answer(
            taskId,
            item.id.slice("pagesecret:".length),
            answer.action === "publish",
          );
          break;
        }
        if (item.id.startsWith("jobask:")) {
          const [, jobId, askId] = item.id.split(":");
          result = this.answerJobAsk(taskId, jobId!, askId!, answer.action);
          break;
        }
        result = this.respond(
          item.id,
          answer.action === "answer"
            ? { response: "answer", answers: [[text]] }
            : ["reject", "deny"].includes(answer.action)
              ? { response: answer.action as "reject" | "deny", message: "Denied in Kith Crew" }
              : { response: answer.action as InteractionResponse["response"] },
        );
        break;
      case "plan":
        result =
          answer.action === "approve"
            ? await this.approve(
                taskId,
                run.generation,
                run.revision,
                item.id.slice("plan:".length),
              )
            : await this.revise(taskId, run.generation, run.revision, text);
        break;
      case "stop":
        result =
          answer.action === "resume"
            ? await this.start(taskId, text)
            : await this.answerBlocker(taskId, answer.action as BlockerAnswer, answer.files);
        break;
      case "review":
        throw new HarnessError("VALIDATION_ERROR", "Open the review to answer this.");
    }
    this.event(taskId, "need_answered", {
      itemId: item.id,
      kind: item.kind,
      who: item.who,
      title: item.title,
      detail: item.detail,
      answer: action.label,
      at: new Date().toISOString(),
    });
    return result;
  }
  /**
   * The user answers one of the lead's questions (its card): an option, their own text, or both.
   * The answer is the user's message to the lead: a revision request while the plan waits for
   * approval, otherwise a Chat message (which resumes a paused task, like any message).
   */
  async answerLeadQuestion(
    taskId: string,
    questionId: string,
    input: { option?: number; text?: string },
  ) {
    const run = this.requireRun(taskId);
    const question = this.workflows
      .get(taskId)
      ?.questions?.find((entry) => entry.id === questionId);
    if (!question)
      throw new HarnessError("INTERACTION_ALREADY_RESOLVED", "This question was already answered.");
    const text = input.text?.trim() ?? "";
    const reply = { questionId, option: input.option ?? null };
    // Checked here for a clear refusal; checked again where the answer is recorded.
    checkAnswer(question, { option: reply.option, text });
    const result =
      run.phase === "awaiting_approval"
        ? await this.revise(taskId, run.generation, run.revision, text, [], undefined, {
            answer: reply,
          })
        : await this.start(taskId, text, { answer: reply });
    this.event(taskId, "need_answered", {
      itemId: `leadq:${questionId}`,
      kind: "question",
      who: "The lead",
      title: "The lead asks",
      detail: question.text,
      // The option's label, the user's own words, or both.
      answer: answerSaid(question, { option: reply.option, text }),
      at: new Date().toISOString(),
    });
    return result;
  }
  private executionSelection(
    taskId: string,
    state: WorkflowState,
    execution: Execution,
  ): RuntimeSelection | null {
    if (execution.helperId)
      return state.helpers.find((entry) => entry.id === execution.helperId)?.selection ?? null;
    if (execution.workerId)
      return (
        state.workers.find((entry) => entry.input.id === execution.workerId)?.selection ?? null
      );
    try {
      return this.selection(taskId, null);
    } catch (error) {
      // The lead agent may have been turned off since it started; show the policy's selection.
      if (!(error instanceof HarnessError)) throw error;
      return this.core.get(taskId)?.policy.leadSelection ?? null;
    }
  }

  private loginName(accountKey: string): { label: string; profile: string } {
    const split = accountKey.indexOf(":");
    const runtime = accountKey.slice(0, split) as RuntimeSelection["runtime"];
    const profileId = accountKey.slice(split + 1);
    const profile = this.repos.getRuntimeProfile(profileId);
    return {
      label: runtimeProviderInfo(runtime).label,
      profile: profile?.label ?? "default",
    };
  }

  /** The plain-words reason a slot decision says no; shared with what the lead is told. */
  waitingText(
    accountKey: string,
    slot: Exclude<SlotDecision, { ok: true }>,
    kind: SessionKind = "agent",
  ): string {
    if (slot.reason === "usage-hold" && kind === "helper") {
      const when = slot.until ? formatHoldTime(slot.until) : null;
      return when
        ? `Waiting: usage limit until ${when}`
        : "Waiting: usage limit until you click Resume now";
    }
    if (slot.reason === "usage-hold") {
      const { label, profile } = this.loginName(accountKey);
      const when = slot.until ? formatHoldTime(slot.until) : null;
      return when
        ? `Waiting: ${label} login "${profile}" reached its usage limit; resumes at ${when}`
        : `Waiting: ${label} login "${profile}" reached its usage limit; resumes when you click Resume now`;
    }
    if (slot.reason === "global")
      return `Waiting: ${slot.running} of ${slot.limit} work sessions in use (${MAX_WORK_SESSIONS_LABEL})`;
    if (slot.reason === "task-helper")
      return `Waiting: ${slot.running} of ${slot.limit} helper agents of this task are running (Max helper agents)`;
    const { label, profile } = this.loginName(accountKey);
    return `Waiting: account full — ${label} "${profile}" (${slot.running} of ${slot.limit}; Max agents per account)`;
  }
  /**
   * The workflow as the task page reads it. `inbox` keeps the shape the web reads (Phase 1's
   * `workflow.inbox`), from the inbox table (migration 45 removed the saved JSON copy).
   */
  context(taskId: string) {
    const state = this.workflows.get(taskId);
    if (!state) return null;
    // The plan's revision history comes from its facts; the current-revision marker stays inside.
    const { latestRevision: _latest, ...saved } = state;
    return {
      ...saved,
      // What the task page says Kith does next, from current facts (no longer saved).
      next: displayNext(state, this.taskExecutions(taskId)),
      planRevisions: this.workflows.planRevisions(taskId),
      inbox: this.workflows.leadInbox
        .list(taskId)
        .map(({ seq: _seq, claimAttemptId: _claim, ...message }) => message),
      reviewReady: state.completion?.status === "review",
    };
  }
  /**
   * A session's login reached its usage limit: nothing new starts on that login until the reset
   * time (or the user clears the hold). Sessions already running on it are left alone. The
   * interrupted work goes back in line as it was: same worktree, no failed attempt counted.
   */
  pauseLogin(
    execution: Execution,
    selection: RuntimeSelection,
    limit: UsageLimit,
    reason: string,
  ): void {
    const accountKey = accountKeyOf(selection);
    this.repos.setLoginHold({
      accountKey,
      until: limit.resetsAt,
      reason: reason.slice(0, 2000),
      createdAt: new Date().toISOString(),
    });
    this.event(execution.taskId, "login_usage_limit", {
      accountKey,
      resetsAt: limit.resetsAt,
      role: execution.role,
      workerId: execution.workerId,
    });
    const workerId = execution.workerId;
    if (workerId)
      this.workflows.mutate(execution.taskId, execution.generation, (value) => {
        const record = value.workers.find((entry) => entry.input.id === workerId)!;
        // The attempt the usage limit stopped, before the requeue's next attempt replaces it.
        this.workflows.reportAttempt(execution.taskId, record, "interrupted");
        record.dispatchState = "queued";
        // This try does not count against the agent when Kith looks for a replacement.
        const last = record.attemptedAgentIds.lastIndexOf(record.input.agentId);
        if (last >= 0) record.attemptedAgentIds.splice(last, 1);
        this.switchWorkerAgent(execution.taskId, record, limit, true);
      });
    else if (execution.role === "supervisor" || execution.role === "implementation")
      this.switchLeadAgent(execution.taskId, undefined, execution);
  }
  /**
   * With "switch agents when a worker's login runs out" on, hands the requeued step to the next
   * agent whose login is free: same worktree, no failed attempt or repair counted. Runs inside
   * the caller's `mutate`, so the switch and its fact commit together. No choice: the step waits.
   * `started`: the agent that ran out had begun the step (false: its login was used up before).
   */
  private switchWorkerAgent(
    taskId: string,
    record: WorkerRecord,
    limit: UsageLimit,
    started: boolean,
    manualAgentId?: string,
  ): void {
    const policy = this.core.get(taskId)!.policy;
    const fallback = policy.agentFallback ?? policy.workerFallback;
    if (!fallback.enabled && !manualAgentId) return;
    const projectId = this.repos.getTask(taskId)!.projectId;
    const enabled = this.agents.enabled(projectId);
    const candidates = policy.workerAgentIds.map((agentId) => {
      const agent = enabled.find((entry) => entry.id === agentId);
      let selection: RuntimeSelection | null = null;
      try {
        selection = agent ? this.workerSelectionOf(taskId, agent) : null;
      } catch {
        selection = null;
      }
      return {
        agentId,
        accountKey: selection ? accountKeyOf(selection) : "",
        enabled: !!agent,
        configured: !!selection,
        selection,
      };
    });
    const from = record.input.agentId;
    record.fallbackTried ??= [];
    if (!record.fallbackTried.includes(from)) record.fallbackTried.push(from);
    const heldAccounts = new Set(
      this.repos
        .listLoginHolds()
        .filter((hold) => hold.until === null || hold.until > new Date().toISOString())
        .map((hold) => hold.accountKey),
    );
    const effectiveOrder = fallback.order.filter((id) => policy.workerAgentIds.includes(id));
    const choice = chooseFallback({
      order: manualAgentId ? [manualAgentId] : fallback.order,
      candidates,
      fromAgentId: from,
      tried: manualAgentId ? [] : record.fallbackTried,
      heldAccounts,
    });
    const chosen = candidates.find((entry) => entry.agentId === choice.agentId);
    if (!chosen?.selection) {
      // Nobody can take the step: it waits for its login, and the lead is asked once.
      const order = effectiveOrder.length ? [from, ...effectiveOrder] : policy.workerAgentIds;
      const tried = [...new Set(order)].flatMap((agentId) => {
        const candidate = candidates.find((entry) => entry.agentId === agentId);
        if (!candidate) return [];
        const why: FallbackRefusal | undefined =
          candidate.configured && heldAccounts.has(candidate.accountKey)
            ? "login used up"
            : (choice.refused.find((entry) => entry.agentId === agentId)?.why ??
              (record.fallbackTried!.includes(agentId) ? "already tried" : undefined));
        return why ? [{ agentId, why, label: this.agentLabel(agentId) }] : [];
      });
      record.fallbackExhausted = {
        at: new Date().toISOString(),
        agent: this.agentLabel(from),
        tried,
        answered: false,
      };
      const fact = workerFallbackExhausted(record, {
        at: record.fallbackExhausted.at,
        agentId: from,
        agentLabel: record.fallbackExhausted.agent,
        started,
        tried,
      });
      if (fact) this.workflows.fact(taskId, fact);
      return;
    }
    const change = {
      from,
      to: chosen.agentId,
      at: new Date().toISOString(),
      resetsAt: limit.resetsAt,
      started,
    };
    record.fallbackExhausted = null;
    record.input.agentId = chosen.agentId;
    record.selection = chosen.selection;
    record.fallbackTried.push(chosen.agentId);
    record.agentSwitches ??= [];
    record.agentSwitches.push(change);
    const fact = workerSwitched(record, {
      ...change,
      fromLabel: this.agentLabel(from),
      by: manualAgentId ? "user" : "fallback",
      toLabel:
        enabled.find((agent) => agent.id === chosen.agentId)?.name ??
        this.agentLabel(chosen.agentId),
    });
    if (fact) this.workflows.fact(taskId, fact);
  }
  current(execution: Execution): boolean {
    return (
      !execution.controller.signal.aborted &&
      this.core.get(execution.taskId)?.generation === execution.generation
    );
  }
  /**
   * A workflow journal entry and its change notification. With `tx` both are written in that
   * transaction and the notification is published after it commits.
   */
  event(taskId: string, kind: string, payload: unknown, tx?: Pick<TxContext, "record">): void {
    const run = this.core.get(taskId)!;
    this.core.recordEvent(taskId, run.generation, kind, payload);
    this.changed(taskId, kind, tx);
  }
  /** Runs `fn` in one transaction; the events it records are published after COMMIT. */
  commit<T>(fn: (tx: TxContext) => T): T {
    return commitWithEvents(this.core.database, this.events, fn);
  }
  /**
   * One event of an agent session: kept in the task's journal (its lasting history) and sent on
   * the live stream with the journal id, so a screen merges both into one list without doubles.
   */
  recordRuntimeEvent(
    taskId: string,
    generation: number,
    source: {
      attemptId: string;
      role: string;
      workerId?: string | null;
      helperId?: string;
      agentName: string;
    },
    event: unknown,
  ): void {
    // The attempt id is the envelope's own field in both; the rest is the payload.
    const { agentName, attemptId, ...fields } = source;
    const journalId = this.core.recordEvent(taskId, generation, "runtime_event", {
      attemptId,
      ...fields,
      event,
    });
    this.events.append("process.output", {
      taskId,
      attemptId,
      payload: { ...fields, agentName, event, journalId },
    });
  }
  private changed(taskId: string, kind: string, tx?: Pick<TxContext, "record">): void {
    (tx ? tx.record : this.events.append.bind(this.events))("process.output", {
      taskId,
      payload: { role: "supervisor", kind, workflowChanged: true },
    });
  }
  /**
   * Change a started task's permission level. Every action Kith decides from now on uses it, and
   * questions waiting for you that a looser level decides are answered at once. A running writing
   * session (its sandbox and the agent's own approval mode are fixed for its process) restarts
   * under the new level: a loosened level at its next safe point; a tightened one at its next
   * safe point too, but after `permissionRestartMs` (45 s) it restarts even with a command running.
   */
  changePermission(taskId: string, level: PermissionLevel): PermissionChange | null {
    const running = [...this.executions.values()].filter(
      (execution) => execution.taskId === taskId && this.current(execution),
    );
    // Questions waiting for you that a looser level decides are answered now, as the change's:
    // recorded in the change's transaction, so its fact counts them; resolved after it commits.
    const answered: Array<{
      execution: (typeof running)[number];
      interactionId: string;
      question: PendingQuestion;
      reply: InteractionResponse;
    }> = [];
    const change = this.core.changePermission(taskId, level, (change) => {
      if (loosens(change.from, change.to))
        for (const execution of running)
          for (const [interactionId, question] of execution.pending) {
            const reply = question.decide?.(level);
            if (reply) answered.push({ execution, interactionId, question, reply });
          }
      return {
        allowed: answered.length,
        record: (changeId) => {
          for (const { interactionId, reply } of answered)
            this.repos.resolveInteraction(interactionId, {
              ...reply,
              automatic: level,
              permissionChange: changeId,
            });
        },
      };
    });
    if (!change) return null;
    for (const { execution, interactionId, question, reply } of answered) {
      execution.pending.delete(interactionId);
      question.resolve(reply);
      this.events.append("interaction.responded", {
        taskId,
        attemptId: this.repos.getInteraction(interactionId)?.attemptId ?? null,
        payload: { interactionId, automatic: level },
      });
    }
    // What the running processes were started with (sandbox, the agent's own approval mode)
    // changes only with a new process: each writing session restarts at its next safe point.
    for (const execution of running) execution.restartForPermission?.();
    this.changed(taskId, "permission_changed");
    return this.core.permissionChanges(taskId).at(-1)!;
  }
  /**
   * Change a started task's worker fallback setting. It applies from Kith's next check: a step
   * already waiting on a used-up login goes to the next agent then, without waiting for another
   * usage limit. Running work is not restarted.
   */
  changeWorkerFallback(taskId: string, value: { enabled: boolean; order: string[] }): void {
    const task = this.repos.getTask(taskId);
    if (
      task &&
      value.order.some(
        (id) => !this.agents.enabled(task.projectId).some((agent) => agent.id === id),
      )
    )
      throw new HarnessError("VALIDATION_ERROR", "Switch order must use enabled project agents.");
    if (this.core.changeWorkerFallback(taskId, value))
      this.changed(taskId, "worker_fallback_changed");
  }
  /**
   * Check execution settings and pin the lead's model: the same rules when a task is created
   * and when its settings are edited before it starts.
   */
  private async resolvePolicy(taskId: string, raw: unknown, inheritFallback = false) {
    const parsed = EnginePolicySchema.safeParse(raw);
    if (!parsed.success)
      throw new HarnessError(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid execution policy.",
      );
    const policy = parsed.data;
    const task = this.repos.getTask(taskId);
    if (!task) throw new HarnessError("NOT_FOUND", "Task not found.");
    if (
      inheritFallback &&
      raw &&
      typeof raw === "object" &&
      !("agentFallback" in raw) &&
      !("workerFallback" in raw)
    )
      policy.agentFallback =
        this.repos.getProject(task.projectId)?.agentFallback ?? DEFAULT_AGENT_FALLBACK;
    const allowed = this.agents.enabled(task.projectId);
    const lead = allowed.find((agent) => agent.id === policy.leadAgentId);
    if (!lead || policy.workerAgentIds.some((id) => !allowed.some((agent) => agent.id === id)))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Lead and workers must be enabled project agents.",
      );
    // Saved rows of a task with helpers off are kept as they are, unchecked. With helpers on, a
    // row whose provider is off gives way to the ones that are on, or to the next provider on.
    if (policy.helpersEnabled) {
      const project = this.repos.getProject(task.projectId);
      // In Kith's provider order, as a new project's default lead.
      const on = OFFERED_PROVIDERS.map((provider) => provider.id).filter(
        (runtime) =>
          (project?.enabledRuntimes ?? []).includes(runtime) &&
          this.agents.runtimeEnabled(task.projectId, runtime),
      );
      // A row on a model the project no longer allows gives way the same way.
      const rows = usableHelperRows(policy.helperAgents, on).flatMap((row) => {
        try {
          // "Runtime default" is checked on the provider's default model and keeps following it.
          this.agents.modelAccess.resolve(this.agents.resolveSelection(row), task.projectId);
          return [row.model ? this.agents.modelAccess.resolve(row, task.projectId) : row];
        } catch (error) {
          if (error instanceof HarnessError && error.code === "MODEL_NOT_AVAILABLE") return [];
          throw error;
        }
      });
      if (!rows.length)
        throw new HarnessError(
          "VALIDATION_ERROR",
          "No helper agent is usable: their providers are off or their models aren't allowed in this project. Choose another helper, or turn helpers off.",
        );
      policy.helperAgents = rows;
    }
    const selection = this.agents.modelAccess.resolve(
      this.agents.leadSelectionOf(policy, lead),
      task.projectId,
    );
    for (const agent of allowed) {
      // Every agent with a model chosen in the task (a worker or a fallback agent) must be able
      // to run it here.
      if (!policy.workerAgentIds.includes(agent.id) && !policy.workerModels[agent.id]) continue;
      this.agents.modelAccess.resolve(
        withWorkerModel(
          agent.id === lead.id ? selection : this.agents.selectionOf(agent),
          policy.workerModels[agent.id],
        ),
        task.projectId,
      );
    }
    if (selection.runtime !== lead.runtime)
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Lead selection must match its configured runtime.",
      );
    const validation = await this.agents.validateSelection(selection);
    if (!validation.ok)
      throw new HarnessError("MODEL_NOT_AVAILABLE", validation.messages.join(" "));
    return { policy: { ...policy, leadSelection: selection }, selection };
  }
  async initialize(taskId: string, raw: unknown, inheritFallback = false) {
    const { policy, selection } = await this.resolvePolicy(taskId, raw, inheritFallback);
    const run = this.core.initialize(taskId, policy, () =>
      this.workflows.save(taskId, emptyWorkflow()),
    );
    if (!this.workflows.get(taskId))
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Workflow metadata is missing. Existing history was preserved; reinitialization cannot replace it.",
      );
    this.repos.updateTaskFields(taskId, { selection });
    this.transcript.ensureInitial(taskId);
    return run;
  }
  /** Check new execution settings for a not-started task without saving them. */
  async checkDraftPolicy(taskId: string, raw: unknown) {
    if (this.isActive(taskId) || this.workflows.get(taskId)?.startedAt)
      throw new HarnessError("INVALID_STATE_TRANSITION", "Settings are fixed once a task starts.");
    return this.resolvePolicy(taskId, raw);
  }
  /** Save checked execution settings for a not-started task. */
  saveDraftPolicy(taskId: string, policy: unknown, selection: RuntimeSelection) {
    const run = this.core.replaceDraftPolicy(taskId, policy);
    this.repos.updateTaskFields(taskId, { selection });
    return run;
  }
  async start(
    taskId: string,
    message = "",
    mutation?: {
      requestId?: string;
      attachmentIds?: readonly string[];
      attachmentPages?: TaskAttachmentPages;
      expectedRevision?: number;
      viaWorkflow?: boolean;
      preparedWorkspace?: WorkflowState["workspace"];
      /** Comments on one of the task's pages (its Pages tab): posted as the user's message. */
      pageComments?: TaskPageComments;
      /** The message answers this lead question (the card); `message` is the user's own text. */
      answer?: LeadQuestionReply;
      /** Typed in the task's Chat box (or a chat thread): it answers the oldest open question. */
      fromChat?: boolean;
    },
  ) {
    const attachmentIds = mutation?.attachmentIds ?? [];
    const pageComments = mutation?.pageComments;
    const answer = mutation?.answer;
    const hasMessage =
      message.trim().length > 0 || attachmentIds.length > 0 || !!pageComments || !!answer;
    const attachmentPages = mutation?.attachmentPages;
    const identity = startRequest(message, attachmentIds, attachmentPages, pageComments);
    const run = this.requireRun(taskId);
    const task = this.repos.getTask(taskId)!;
    if (!mutation?.viaWorkflow && task.status === "draft") {
      const reason = this.startGuard(taskId);
      if (reason) throw new HarnessError("VALIDATION_ERROR", reason);
    }
    if (!this.workflows.get(taskId))
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Workflow state is unavailable; history was preserved and execution cannot resume.",
      );
    if (mutation?.requestId) {
      const row = this.core.database.raw
        .prepare(
          "SELECT action, payload, result_json FROM orchestration_requests WHERE task_id = ? AND request_id = ?",
        )
        .get(taskId, mutation.requestId) as
        | { action: string; payload: string; result_json: string | null }
        | undefined;
      if (row) {
        if (row.action !== identity.action || row.payload !== identity.payload)
          throw new HarnessError(
            "VALIDATION_ERROR",
            "Request ID was reused with different content.",
          );
        // A replay (e.g. the response was lost) answers with the message the first call posted.
        const result = row.result_json
          ? (JSON.parse(row.result_json) as { messageId?: string })
          : null;
        return result?.messageId ? { ...run, messageId: result.messageId } : run;
      }
    }
    const reopeningAnswer =
      hasMessage &&
      run.phase === "done" &&
      this.workflows.get(taskId)?.answeredInChat === true &&
      !task.archivedAt;
    if (reopeningAnswer) await this.awaitLeadTurnEnd(taskId);
    if (
      (!reopeningAnswer && ["cancelled", "failed", "done"].includes(task.status)) ||
      run.phase === "awaiting_approval"
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Task is closed or requires approval of its pending proposal.",
      );
    if (mutation?.expectedRevision !== undefined && mutation.expectedRevision !== run.revision)
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Start request has a stale workflow revision.",
      );
    if (
      this.agentsActive(taskId) ||
      (hasMessage &&
        this.workflows.get(taskId)?.completion?.kind === "already_satisfied" &&
        !["needs_attention", "paused"].includes(run.phase))
    ) {
      if (!hasMessage)
        throw new HarnessError("TASK_ALREADY_RUNNING", "Execution is already active.");
      // An already-satisfied result stays in review (reviewReady) while the message, an answer
      // included, waits: the lead resolves it against that result (a satisfied or declined
      // outcome clears it; confirm_no_changes closes the task).
      // The message, its inbox row and fact, the journal entry and the notification commit
      // together; the notification is published after COMMIT.
      const messageId = this.commit((tx) => {
        let messageId = "";
        this.workflows.mutate(taskId, run.generation, (state) => {
          messageId = this.postMessage(
            taskId,
            state,
            message,
            mutation?.requestId,
            attachmentIds,
            attachmentPages,
            pageComments,
            answer,
            mutation?.fromChat,
          ).id;
          state.repairs = 0;
          state.noProgress = 0;
          state.corrections = 0;
        });
        this.event(taskId, "message_queued", { messageId }, tx);
        return messageId;
      });
      this.workflows.enqueue(taskId);
      void this.pump();
      return { ...this.core.get(taskId)!, messageId };
    }
    for (const attempt of this.repos.listAttempts(taskId)) {
      if (
        attempt.pid &&
        isProcessAlive(attempt.pid) &&
        (!attempt.processStartedAtMs ||
          processStartTimeMs(attempt.pid) === null ||
          Math.abs(processStartTimeMs(attempt.pid)! - attempt.processStartedAtMs) < 1000)
      )
        throw new HarnessError(
          "RECOVERY_REQUIRES_ATTENTION",
          "A previous native process may still own this workspace.",
        );
    }
    let messageId: string | undefined;
    // Resuming a paused or interrupted task is a lifecycle transition, recorded with the change.
    const resuming = task.status === "interrupted";
    this.workflows.transaction(() => {
      if (reopeningAnswer && this.core.get(taskId)?.phase === "done")
        this.workflows.phase(taskId, "queued");
      this.workflows.mutate(
        taskId,
        run.generation,
        (state) => {
          if (hasMessage)
            messageId = this.postMessage(
              taskId,
              state,
              message,
              mutation?.requestId,
              attachmentIds,
              attachmentPages,
              pageComments,
              answer,
              mutation?.fromChat,
            ).id;
          else if (mutation?.requestId)
            this.workflows.request(taskId, mutation.requestId, "start", message);
          if (mutation?.preparedWorkspace) state.workspace = mutation.preparedWorkspace;
          if (hasMessage || state.completion?.status === "review") {
            state.stepId = null;
            state.completion = null;
            state.criteria = [];
            state.verification.status = "not_run";
          }
          // The limits stop unattended loops. Guidance means the user is steering again,
          // so it gives a fresh allowance of retries, no-progress rounds and corrections.
          if (hasMessage) {
            state.repairs = 0;
            state.noProgress = 0;
            state.corrections = 0;
            state.lastStepOutcome = {};
          }
          // Resuming a task the time limit stopped is the user choosing to give it more time.
          if (stoppedByTimeLimit(state.blocker)) state.consumedMs = 0;
          state.blocker = null;
          state.blockerAction = null;
          state.startedAt ??= new Date().toISOString();
          // Conflict steps made before Kith owned the merge told the agent to run Git; give
          // them the same form as new ones, so resuming them works under any agent.
          for (const step of state.plan)
            if (
              step.id.startsWith("update-from-") &&
              !step.mergeFrom &&
              step.status !== "completed" &&
              state.baseUpdate?.destinationSha &&
              step.details?.includes("Run: git merge")
            ) {
              step.mergeFrom = state.baseUpdate.destinationSha;
              step.details = step.details
                .replace(/Run: git merge[^\n]*\n/, "")
                .replace(
                  /It conflicts in: (.+?)\. Resolve every conflict[^\n]*/,
                  "Kith has already started merging them into your working copy. Edit the files with conflict marks ($1) so both this task's changes and the incoming changes are kept, remove every conflict mark, and do not run Git commands; Kith finishes the merge.",
                );
            }
        },
        // The phase the task's state implies, by the same rule as approving a plan: workers in
        // progress (running, queued, or waiting for their job) mean it waits for them; a message
        // or nothing in progress means the lead has the next turn.
        !hasMessage && workersUnsettled(this.workflows.get(taskId)!) ? "waiting_workers" : "queued",
      );
      if (resuming) {
        const resumed = this.core.get(taskId)!;
        this.workflows.fact(taskId, {
          kind: "task_lifecycle",
          v: 1,
          transitionId: `resumed:${resumed.generation}:${resumed.revision}`,
          transition: "resumed",
        });
      }
    });
    this.taskStatus(taskId, "queued", null);
    this.workflows.enqueue(taskId);
    void this.pump();
    const started = this.core.get(taskId)!;
    return messageId ? { ...started, messageId } : started;
  }
  async startInWorkflow(taskId: string, after: string[]) {
    if (!after.length) return this.start(taskId, "", { viaWorkflow: true });
    const task = this.repos.getTask(taskId)!;
    const project = this.repos.getProject(task.projectId)!;
    const run = this.requireRun(taskId);
    const current = this.workflows.get(taskId)!;
    if (!(await this.workspace.git.inspect(project.canonicalPath)).isGitRepo)
      // No VCS: the workflow's own ordering (every prerequisite is done) is the whole
      // guarantee; there is no Git evidence of their results to check against.
      return this.start(taskId, "", { viaWorkflow: true });
    const prerequisite: WorkflowPrerequisites = { heads: [] };
    const requireTree = (tree: NonNullable<WorkflowPrerequisites["tree"]>) => {
      const existing = prerequisite.tree;
      if (
        existing &&
        (existing.repository !== tree.repository ||
          existing.tree !== tree.tree ||
          (existing.path && tree.path && existing.path !== tree.path))
      )
        throw new HarnessError(
          "VALIDATION_ERROR",
          "The prerequisite results require different starting workspaces.",
        );
      prerequisite.tree = { ...tree, path: tree.path ?? existing?.path };
    };
    for (const id of after) {
      const before = this.repos.getTask(id);
      const completion = before?.completion;
      if (before?.status !== "done" || !completion)
        throw new HarnessError(
          "VALIDATION_ERROR",
          "The prerequisite has no saved completion evidence.",
        );
      switch (completion.kind) {
        case "merged":
          prerequisite.heads.push(completion.head);
          break;
        case "kept":
          if (completion.tree && completion.repository) {
            if (!completion.committed && run.policy.workspace !== "project")
              throw new HarnessError(
                "VALIDATION_ERROR",
                "The prerequisite's uncommitted changes are only available in the project folder.",
              );
            requireTree({
              repository: completion.repository,
              tree: completion.tree,
              ...(completion.committed ? {} : { path: completion.path }),
            });
          } else if (completion.commit) {
            prerequisite.heads.push(completion.commit);
          } else
            throw new HarnessError(
              "VALIDATION_ERROR",
              "The prerequisite has no saved snapshot of its kept changes.",
            );
          break;
        case "already_satisfied": {
          const result = this.workflows.get(id)?.completion;
          if (
            result?.kind !== "already_satisfied" ||
            result.status !== "accepted" ||
            !result.committedTree
          )
            throw new HarnessError(
              "VALIDATION_ERROR",
              "The prerequisite has no verified committed tree.",
            );
          requireTree({ repository: result.repository, tree: result.committedTree });
          break;
        }
      }
    }
    await this.workspace.root(task, project, current, run.policy.workspace, prerequisite);
    try {
      return await this.start(taskId, "", {
        viaWorkflow: true,
        preparedWorkspace: current.workspace,
      });
    } catch (error) {
      this.workflows.release(`checkout:${taskId}`);
      throw error;
    }
  }

  private postMessage(
    taskId: string,
    state: WorkflowState,
    text: string,
    requestId?: string,
    attachmentIds: readonly string[] = [],
    attachmentPages?: TaskAttachmentPages,
    pageComments?: TaskPageComments,
    answer?: LeadQuestionReply,
    fromChat = false,
  ): { id: string; text: string } {
    // Called in the posting transaction; the caller rejected replays before it began.
    if (requestId) {
      const identity = startRequest(text, attachmentIds, attachmentPages, pageComments);
      this.workflows.request(taskId, requestId, identity.action, identity.payload);
    }
    // The message answers a lead question: the one the card named, or else (a message typed in
    // the Chat box, with text) the oldest open one. Text Kith writes itself (a stop's answer, a
    // plan revision from Needs you) leaves the questions alone. The posted text names the
    // question, so the lead sees which it answers.
    const own = text.trim();
    const question = answer
      ? state.questions?.find((entry) => entry.id === answer.questionId)
      : own && fromChat && !pageComments
        ? openQuestions(state)[0]
        : undefined;
    if (answer && !question)
      throw new HarnessError("INTERACTION_ALREADY_RESOLVED", "This question was already answered.");
    const reply = question ? { option: answer?.option ?? null, text: own || null } : null;
    if (question && reply) checkAnswer(question, reply);
    this.transcript.ensureInitial(taskId);
    const posted = question && reply ? answerText(question, reply) : own;
    const message = this.transcript.addUserMessage(taskId, posted, {
      attachmentIds,
      ...(attachmentPages ? { attachmentPages } : {}),
      ...(pageComments ? { pageComments } : {}),
    });
    const result = state.completion;
    this.workflows.leadInbox.post(taskId, {
      messageId: message.id,
      seq: message.seq,
      at: message.createdAt,
      ...(requestId ? { requestId } : {}),
      ...(result?.kind === "already_satisfied" && result.status === "review"
        ? { reviewResultId: result.id }
        : {}),
    });
    if (requestId) this.workflows.recordRequestResult(taskId, requestId, { messageId: message.id });
    if (question && reply) answerQuestion(state, question.id, reply, message.id, message.createdAt);
    return { id: message.id, text: posted };
  }
  async revise(
    taskId: string,
    generation: number,
    revision: number,
    text: string,
    attachmentIds: readonly string[] = [],
    attachmentPages?: TaskAttachmentPages,
    options: {
      /** The message answers this lead question (the card); `text` is the user's own text. */
      answer?: LeadQuestionReply;
      /** Typed in the task's Chat box (or a chat thread): it answers the oldest open question. */
      fromChat?: boolean;
    } = {},
  ) {
    const { answer, fromChat } = options;
    if (text.length === 0 && attachmentIds.length === 0 && !answer)
      throw new HarnessError("VALIDATION_ERROR", "Write a message or add an attachment.");
    await this.awaitLeadTurnEnd(taskId);
    const run = this.core.get(taskId)!;
    if (
      run.generation !== generation ||
      run.revision !== revision ||
      run.phase !== "awaiting_approval" ||
      this.agentsActive(taskId)
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Revision request does not match the current pending proposal.",
      );
    this.stopTaskHelper(taskId, "Helper agent stopped: the proposal is being revised.");
    this.commit((tx) => {
      let posted = text;
      this.workflows.mutate(taskId, generation, (state) => {
        posted = this.postMessage(
          taskId,
          state,
          text,
          undefined,
          attachmentIds,
          attachmentPages,
          undefined,
          answer,
          fromChat,
        ).text;
      });
      // The text the lead reads (an answer names its question).
      this.event(taskId, "proposal_revision_requested", { text: posted }, tx);
    });
    this.workflows.enqueue(taskId);
    void this.pump();
    return this.core.get(taskId)!;
  }
  async approve(taskId: string, generation: number, revision: number, decisionId: string) {
    this.requireRun(taskId);
    await this.awaitLeadTurnEnd(taskId);
    this.workflows.approve(taskId, generation, revision, decisionId);
    this.event(taskId, "work_approved", { decisionId });
    this.workflows.enqueue(taskId);
    void this.pump();
    return this.core.get(taskId)!;
  }
  taskStatus(
    taskId: string,
    target:
      | "queued"
      | "preparing"
      | "running"
      | "needs_attention"
      | "interrupted"
      | "awaiting_review",
    summary: string | null,
  ) {
    const task = this.repos.getTask(taskId)!;
    if (task.status !== target || task.lastResultSummary !== summary) {
      this.repos.transitionTask(taskId, [task.status], target, {
        lastResultSummary: summary,
      });
      this.events.append("task.updated", {
        taskId,
        projectId: task.projectId,
        payload: { status: target, summary },
      });
    }
  }
  blockOnError(taskId: string, error: unknown): void {
    this.block(taskId, error instanceof Error ? error.message : String(error));
  }
  block(taskId: string, message: string, action: BlockerAction | null = null): void {
    const run = this.core.get(taskId);
    if (!run || ["cancelled", "paused"].includes(run.phase)) return;
    // A permission stop for access the task has by now (allowed after the refusal it reports):
    // nothing to ask; the step goes back to work and is told it may retry.
    const access = action?.kind === "permission" ? (action.access ?? []) : [];
    if (access.length && access.every((entry) => this.hasAccessNow(taskId, entry))) {
      if (action!.workerId)
        this.workflows.mutate(taskId, run.generation, (state) => {
          state.grantedOnResume = {
            ...state.grantedOnResume,
            [action!.workerId!]: describeAccess(access),
          };
        });
      this.event(taskId, "stop_already_allowed", { access, stepId: action!.stepId ?? null });
      void this.resumeOrDefer(taskId, action!);
      return;
    }
    this.workflows.mutate(
      taskId,
      run.generation,
      (state) => {
        state.blocker = message;
        state.blockerAction = action;
      },
      "needs_attention",
    );
    this.taskStatus(taskId, "needs_attention", message);
    this.workflows.dequeue(taskId);
    this.held.delete(taskId);
    this.event(taskId, "workflow_blocked", { reason: message });
  }
  /**
   * The user's answer to a stop (a step's or the lead's own). `check_again`
   * and `allow_task` / `allow_always` (which grant exactly the denied sites and
   * folders, through the same code as the sandbox questions' answers) resume where it stopped,
   * which is not a retry; `continue_without` asks the lead to go on without that access.
   */
  async answerBlocker(taskId: string, answer: BlockerAnswer, files: string[] = []) {
    const run = this.requireRun(taskId);
    const action = this.workflows.get(taskId)?.blockerAction;
    // A stop survives a pause or a restart (the task shows Interrupted): answering it resumes.
    if (!["needs_attention", "paused"].includes(run.phase) || !action)
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "The task is not stopped waiting for this answer.",
      );
    // Answers that change files wait for a quiet task; the others apply now and resume later.
    if (
      this.agentsActive(taskId) &&
      (action.kind === "protected_files_changed" || action.kind === "workspace_changed")
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Other agents of this task are still finishing their work. Answer again when they are done.",
      );
    if (
      action.kind === "protected_files_changed" &&
      (answer === "approve_protected_files" || answer === "discard_protected_files")
    )
      return this.answerProtectedFiles(taskId, action, answer === "approve_protected_files");
    if (action.kind === "workspace_changed")
      return this.answerWorkspaceChanged(taskId, action, answer, files);
    const access = action.kind === "permission" ? (action.access ?? []) : [];
    if (answer === "check_again") return this.resumeOrDefer(taskId, action);
    const scope = ({ allow_once: "once", allow_task: "task", allow_always: "always" } as const)[
      answer as "allow_once" | "allow_task" | "allow_always"
    ];
    // Allow once is offered for secret files only (a site or folder is allowed once when asked).
    if (scope && access.length && (scope !== "once" || access.every((e) => e.kind === "file"))) {
      // Only real places outside the task and secret files in it are granted (a stop recorded
      // before folders were checked may name one inside it, or none): the rest is allowed.
      const task = this.repos.getTask(taskId)!;
      const hideSecretFiles = this.repos.getProject(task.projectId)!.hideSecretFiles;
      const grantable = grantableAccess(
        access.filter(({ kind }) => kind !== "file" || hideSecretFiles),
        this.workflows.get(taskId)?.workspace?.path ?? null,
      );
      if (grantable.length) {
        this.grantAccess(taskId, grantable, scope);
        this.recordAccessAnswer(taskId, grantable, answer);
        if (action.workerId)
          this.workflows.mutate(taskId, this.core.get(taskId)!.generation, (state) => {
            state.grantedOnResume = {
              ...state.grantedOnResume,
              [action.workerId!]: describeAccess(grantable),
            };
          });
      }
      return this.resumeOrDefer(taskId, action);
    }
    if (answer === "continue_without" && access.length) {
      this.recordAccessAnswer(taskId, access, answer);
      return this.resumeOrDefer(
        taskId,
        action,
        `Continue without access to ${describeAccess(access)}${action.stepId ? `: accept step "${action.stepId}" without what needs it` : ""}.`,
      );
    }
    throw new HarnessError("VALIDATION_ERROR", "This answer does not fit the task's stop.");
  }
  /** Keep a stop's access answer on the task for its permission record. */
  private recordAccessAnswer(taskId: string, access: AccessSubject[], answer: string) {
    this.workflows.mutate(taskId, this.core.get(taskId)!.generation, (state) => {
      state.accessAnswers = [
        ...(state.accessAnswers ?? []),
        { at: new Date().toISOString(), access, answer },
      ];
    });
  }
  /**
   * Allow sites, folders and secret files from the stop panel: "task" grants them for this task,
   * "always" saves project allow rules, "once" (secret files only) lets the resumed work read them
   * until its next writing session has. Sites go through siteAnswer, folders and files through folderAnswer, the code that
   * applies the same answers to the sandbox's questions.
   */
  private grantAccess(taskId: string, access: AccessSubject[], scope: "once" | "task" | "always") {
    const run = this.core.get(taskId)!;
    const projectId = this.repos.getTask(taskId)!.projectId;
    const saveRule = (rule: PermissionRule) =>
      this.repos.addPermissionRule(projectId, normalizeRule(rule, this.config.dataDir));
    const sites = access.filter((entry) => entry.kind === "site").map((entry) => entry.value);
    const folders = access.filter((entry) => entry.kind === "folder").map((entry) => entry.value);
    const taskFolder = this.workflows.get(taskId)!.workspace!.path;
    const files = access
      .filter((entry) => entry.kind === "file")
      .map((entry) => resolve(taskFolder, entry.value));
    if (files.length) {
      const result = folderAnswer(
        files,
        { response: scope },
        {
          dataDir: this.config.dataDir,
          taskFolder,
          // Only secret files in the task are asked here: each by its path in the task.
          grantForTask: (_file, path) =>
            this.workflows.mutate(taskId, run.generation, (state) => {
              state.fileReadGrants = [...new Set([...(state.fileReadGrants ?? []), path!])];
            }),
          saveRule,
        },
        "read",
      );
      if (!result.allowed)
        throw new HarnessError(
          "VALIDATION_ERROR",
          result.reply.message ?? `Kith couldn't allow ${files.join(", ")}.`,
        );
      if (scope === "once")
        this.workflows.mutate(taskId, run.generation, (state) => {
          state.readOnceNext = access
            .filter((entry) => entry.kind === "file")
            .map((entry) => entry.value);
        });
    }
    const local = sites.find((site) => isLoopback(site));
    if (local)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `${local} is a local address: it can only be allowed once, when the agent asks.`,
      );
    if (folders.length) {
      const result = folderAnswer(
        folders,
        { response: scope },
        {
          dataDir: this.config.dataDir,
          grantForTask: (folder) =>
            this.workflows.mutate(taskId, run.generation, (state) => {
              state.folderGrants = [...new Set([...(state.folderGrants ?? []), folder])];
            }),
          saveRule,
        },
      );
      if (!result.allowed)
        throw new HarnessError(
          "VALIDATION_ERROR",
          result.reply.message ?? `Kith couldn't allow ${folders.join(", ")}.`,
        );
    }
    for (const site of sites)
      siteAnswer(site, scope, {
        grantForTask: (host) =>
          this.workflows.mutate(taskId, run.generation, (state) => {
            state.sandboxGrants = [...new Set([...(state.sandboxGrants ?? []), host])];
          }),
        saveRule,
      });
    this.event(taskId, "access_allowed", { access, scope });
  }
  /**
   * Approve keeps the protected files (Kith then commits them like the rest of the work);
   * Discard reverts them (a worker's in its own branch, with a commit). Either way the task goes
   * on from where it stopped: the worker's integration, the stopped step, or review.
   */
  private async answerProtectedFiles(taskId: string, action: BlockerAction, approve: boolean) {
    const run = this.core.get(taskId)!;
    const files = [...new Set(action.files ?? [])];
    const state = this.workflows.get(taskId)!;
    const worker = action.workerId
      ? state.workers.find((entry) => entry.input.id === action.workerId)
      : undefined;
    if (approve)
      // Exactly the content shown is approved: a later change to a file asks again.
      this.workflows.mutate(taskId, run.generation, (value) => {
        value.protectedApproved = { ...value.protectedApproved, ...action.contents };
        // Going on without the scan that stopped early holds for the rest of the task.
        if (action.unchecked) value.protectedScanAccepted = true;
      });
    else if (worker) {
      if (isNoVcs(state.workspace))
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Kith can't revert ${files.join(", ")} without Git: this project folder is not a Git repository, so the worker's starting state was not snapshotted. Approve the changes, or cancel the task (its other changes stay in the folder).`,
          false,
        );
      if (!worker.worktreePath || !worker.inputSha)
        throw new HarnessError(
          "RECOVERY_REQUIRES_ATTENTION",
          `Kith can't discard ${files.join(", ")}: the worker's folder or starting commit is no longer recorded. Approve them, or cancel the task.`,
        );
      const git = this.workspace.git;
      await git.restoreSnapshot(worker.worktreePath, worker.inputSha, files);
      // The worker's worktree started with no ignored files.
      await this.workspace.discardIgnoredProtected(worker.worktreePath, {}, files);
      // Restored or removed: changes to tracked files (a new file that was never committed is
      // simply gone from the folder).
      await commitTracked(
        git,
        worker.worktreePath,
        this.repos.gitWriteLevel(taskId),
        `Discard ${files.join(", ")}`,
      );
      worker.sourceSha = (await git.runOrThrow(worker.worktreePath, ["rev-parse", "HEAD"])).trim();
      await this.workspace.capture(worker);
      this.workflows.mutate(taskId, run.generation, (value) => {
        const entry = value.workers.find((item) => item.input.id === worker.input.id)!;
        entry.sourceSha = worker.sourceSha;
        entry.snapshot = worker.snapshot;
      });
    } else await this.workspace.discardProtectedFiles(taskId, state, files);
    this.event(taskId, approve ? "protected_files_approved" : "protected_files_discarded", {
      files,
    });
    if (worker) {
      this.workflows.mutate(taskId, run.generation, (value) => {
        value.stepId = null;
      });
      return this.start(taskId, "");
    }
    if (action.stepId) {
      // The step finished before the stop: Kith makes the commit it held back, and the lead goes on.
      const left = await this.commitStepWork(taskId, action.stepId);
      if (needsProtectedDecision(left))
        throw new HarnessError("VALIDATION_ERROR", protectedFilesMessage(left));
      const fingerprint = await this.workspace.fingerprint(
        state.workspace!.path,
        state.workspace!.vcs,
      );
      this.workflows.mutate(taskId, run.generation, (value) => {
        value.workspace!.fingerprint = fingerprint;
      });
      return this.start(taskId, "");
    }
    this.workflows.mutate(taskId, run.generation, (value) => {
      value.blocker = null;
      value.blockerAction = null;
    });
    if (approve) {
      await enterReview(this, taskId);
      return this.core.get(taskId)!;
    }
    // The folder changed after the checks ran: they run again before review.
    this.workflows.mutate(taskId, run.generation, (value) => {
      value.completion = null;
      value.verification.status = "not_run";
      value.stepId = null;
    });
    return this.start(taskId, "");
  }
  /**
   * Unexpected changes in the task's workspace stopped a worker's integration. Untrack or restore
   * exactly the files the user chose, as they saw them (a later change shows a fresh list), then
   * go on; Resume just checks again. Anything left keeps the task stopped.
   */
  private async answerWorkspaceChanged(
    taskId: string,
    action: BlockerAction,
    answer: BlockerAnswer,
    files: string[],
  ) {
    const run = this.core.get(taskId)!;
    const path = this.workflows.get(taskId)!.workspace!.path;
    const git = this.workspace.git;
    // Show the stop again with the workspace as it is now; false when nothing fixable is left.
    const refreshStop = async () => {
      const fresh = await workspaceChangedAction(git, path, action.stepId, action.workerId);
      if (!fresh) return false;
      // Same reason as before, with the current files.
      this.block(taskId, this.workflows.get(taskId)!.blocker ?? DIRTY_WORKSPACE_SHORT, fresh);
      return true;
    };
    if (answer === "untrack_files" || answer === "restore_files") {
      const chosen = [...new Set(files)];
      if (!chosen.length || chosen.some((file) => !action.files?.includes(file)))
        throw new HarnessError("VALIDATION_ERROR", "Choose files from the stop's list.");
      const untrack = answer === "untrack_files";
      if (!(await unchangedSincePreview(git, path, action, chosen, untrack))) {
        await refreshStop();
        throw new HarnessError(
          "VALIDATION_ERROR",
          "These files changed since you looked. Check the updated list and choose again.",
        );
      }
      if ((await git.run(path, ["diff", "--cached", "--quiet"])).code !== 0)
        throw new HarnessError(
          "VALIDATION_ERROR",
          "The task's workspace has staged changes: Kith won't commit around them.",
        );
      if (untrack) {
        const added = addIgnoreLines(path, chosen);
        await git.runOrThrow(path, ["rm", "--cached", "-q", "--", ...chosen]);
        if (added.length) await git.runOrThrow(path, ["add", "--", ".gitignore"]);
        await git.runOrThrow(
          path,
          kithGitWrite(this.repos.gitWriteLevel(taskId), [
            "commit",
            "-m",
            `Stop tracking ${chosen.length === 1 ? chosen[0] : `${chosen.length} generated files`}`,
          ]),
        );
      } else
        await git.runOrThrow(path, ["restore", "--source=HEAD", "--worktree", "--", ...chosen]);
      if (untrack)
        this.workflows.mutate(taskId, run.generation, (value) => {
          value.untrackedFiles = [...new Set([...(value.untrackedFiles ?? []), ...chosen])];
        });
      this.event(taskId, untrack ? "workspace_files_untracked" : "workspace_files_restored", {
        files: chosen,
      });
    } else if (answer !== "check_again")
      throw new HarnessError("VALIDATION_ERROR", "This answer does not fit the task's stop.");
    // Fixable changes left: the stop stays, with the current list.
    if (await refreshStop()) return this.core.get(taskId)!;
    this.workflows.mutate(taskId, run.generation, (value) => {
      value.blocker = null;
      value.blockerAction = null;
      value.stepId = null;
    });
    // Integration checks the workspace again: other changes stop it as before.
    return this.start(taskId, "");
  }
  /**
   * A finished lead step's work in the task's workspace: the commits the lead made (taken in from
   * its own Git folder), its changes to files Git already tracks if it left any uncommitted (and
   * a merge Kith started for the step). New files it did not commit stay in the folder, not
   * committed. With a protected file the user has not approved nothing moves and those files are
   * returned.
   */
  async commitStepWork(taskId: string, stepId: string | null): Promise<ProtectedChanges> {
    const state = this.workflows.get(taskId)!;
    const cwd = state.workspace!.path;
    const git = this.workspace.git;
    const merging = (await git.run(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
    const level = this.repos.gitWriteLevel(taskId);
    const own = state.leadSessionGit;
    let taken: Awaited<ReturnType<typeof takeIn>> = { kind: "none" };
    if (own && !merging && state.workspace!.kind === "isolated")
      taken = await takeIn(git, { ...own, worktree: cwd }, `${taskId}-lead`, level);
    if (taken.kind === "refused") throw new Error(taken.reason);
    const tracked =
      state.workspace!.kind === "isolated" &&
      !!(await git.runOrThrow(cwd, ["status", "--porcelain=v1", "--untracked-files=no"])).trim();
    if (!merging && !tracked && taken.kind !== "commits") return this.endLeadSessionGit(taskId);
    const never = await this.workspace.protectedFiles(taskId, state);
    if (needsProtectedDecision(never)) return never;
    if (taken.kind === "commits") await git.runOrThrow(cwd, ["reset", "-q", "--mixed", taken.head]);
    await commitTracked(
      git,
      cwd,
      level,
      merging ? `Merge for step ${stepId}` : `Kith task checkpoint ${stepId}`,
    );
    return this.endLeadSessionGit(taskId);
  }
  /** The lead's step is settled: its own Git folder goes (its commits are in the repository). */
  private endLeadSessionGit(taskId: string): ProtectedChanges {
    const own = this.workflows.get(taskId)?.leadSessionGit;
    if (own) {
      removeSessionGit(own);
      this.workflows.mutate(taskId, this.core.get(taskId)!.generation, (value) => {
        value.leadSessionGit = null;
      });
    }
    return NO_CHANGES;
  }
  /** Refuses a Kith commit or merge of the task's work while it holds a protected file the user
   * has not approved (see `enterReview`); below Full only (`checksProtectedFiles`). */
  async requireProtectedFilesDecided(taskId: string): Promise<void> {
    const state = this.workflows.get(taskId);
    if (!state?.workspace) return;
    const { files, unchecked } = await this.workspace.protectedFiles(taskId, state);
    if (unchecked)
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Kith won't commit: it couldn't check every folder for files that make Git or an agent run code (some couldn't be read). Commit the work yourself.",
      );
    if (files.length)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `Kith won't commit ${files.join(", ")}: these files make Git or an agent run code, and this content of them was never approved (it is new, or changed since you approved it). Revert them, or commit them yourself.`,
        false,
        { files },
      );
  }
  /**
   * Resume a stop the user answered, now or, while other agents of the task still run, as soon
   * as the last one finishes (the answer itself is already applied). `message` continues the
   * lead with it instead of resuming the step.
   */
  private async resumeOrDefer(taskId: string, action: BlockerAction, message?: string) {
    if (!this.agentsActive(taskId))
      return message === undefined ? this.resumeStep(taskId, action) : this.start(taskId, message);
    const run = this.core.get(taskId)!;
    // A worker's step goes back to work now, beside the agents still running: the task is
    // working again, not stopped while it waits for them.
    if (message === undefined && action.workerId && action.stepId) {
      this.requeueStep(taskId, action);
      this.workflows.mutate(
        taskId,
        run.generation,
        (state) => {
          state.blocker = null;
          state.blockerAction = null;
        },
        "working",
      );
      this.taskStatus(taskId, "running", null);
      this.event(taskId, "stop_answer_resumed", { stepId: action.stepId });
      this.workflows.enqueue(taskId);
      void this.pump();
      return this.requireRun(taskId);
    }
    this.workflows.mutate(taskId, run.generation, (state) => {
      state.resumeWhenIdle = { action, ...(message === undefined ? {} : { message }) };
      state.blockerAction = null;
      state.blocker = "Answered. This continues by itself when the task's running agents finish.";
    });
    this.event(taskId, "stop_answer_deferred", { stepId: action.stepId });
    return this.requireRun(taskId);
  }
  /** The last running agent finished: carry out a stop answered meanwhile. */
  private resumeDeferred(taskId: string) {
    const pending = this.workflows.get(taskId)?.resumeWhenIdle;
    const run = this.core.get(taskId);
    if (!pending || !run || this.agentsActive(taskId)) return;
    this.workflows.mutate(taskId, run.generation, (state) => {
      state.resumeWhenIdle = null;
    });
    if (run.phase !== "needs_attention") return;
    // Another stop came while waiting: the answered step is queued again and runs once that
    // newer stop is answered (a "continue without" message is lost only if the lead stopped).
    if (this.workflows.get(taskId)?.blockerAction) {
      if (pending.message === undefined) this.requeueStep(taskId, pending.action);
      return;
    }
    const resumed =
      pending.message === undefined
        ? this.resumeStep(taskId, pending.action)
        : this.start(taskId, pending.message);
    resumed.catch((error: unknown) =>
      this.block(
        taskId,
        `Kith couldn't continue after your answer: ${error instanceof Error ? error.message : String(error)}. Resume the task.`,
        null,
      ),
    );
  }
  /** Start the stopped step again where it was, without counting a retry. */
  private async resumeStep(taskId: string, action: BlockerAction) {
    this.requeueStep(taskId, action);
    return this.start(taskId, "");
  }
  /** Put a stopped step back to run (its stopped attempt does not count against the agent). */
  private requeueStep(taskId: string, action: BlockerAction) {
    const run = this.core.get(taskId)!;
    this.workflows.mutate(taskId, run.generation, (state) => {
      // The lead's own stop: it resumes the lead (start() moves it on from idle).
      if (action.stepId === null) return;
      if (state.lastStepOutcome) delete state.lastStepOutcome[action.stepId];
      const record = action.workerId
        ? state.workers.find((entry) => entry.input.id === action.workerId)
        : undefined;
      if (record) {
        // The stopped attempt's recorded report, before resuming clears it.
        if (record.report)
          this.workflows.reportAttempt(
            taskId,
            record,
            record.report.outcome ?? record.report.status,
          );
        record.dispatchState = "queued";
        record.report = null;
        // The stopped try does not count against the agent.
        const last = record.attemptedAgentIds.lastIndexOf(record.input.agentId);
        if (last >= 0) record.attemptedAgentIds.splice(last, 1);
        for (const step of state.plan)
          if (record.input.stepIds?.includes(step.id) && step.status !== "completed")
            step.status = "pending";
        state.stepId = null;
        return;
      }
      const step = state.plan.find((entry) => entry.id === action.stepId);
      if (!step) return;
      step.status = "running";
      state.stepId = step.id;
    });
    this.event(taskId, "step_resumed", {
      stepId: action.stepId,
      workerId: action.workerId,
    });
  }
  /** Agent working time used by the task: finished sessions plus the ones still running. */
  usedMs(taskId: string): number {
    let used = this.workflows.get(taskId)?.consumedMs ?? 0;
    for (const execution of this.executions.values())
      if (execution.taskId === taskId) used += execution.worked;
    return used;
  }
  /**
   * Agent working time left. The limit stops agents that run on unattended, so it counts
   * only time agents spend working, never time a task waits for the user.
   */
  budget(taskId: string): number {
    const policy = this.core.get(taskId)!.policy;
    const remaining = policy.maxWallClockMs - this.usedMs(taskId);
    if (remaining <= 0)
      throw new HarnessError("RESOURCE_LIMIT_UNAVAILABLE", timeLimitMessage(policy.maxWallClockMs));
    return remaining;
  }
  private async pump(): Promise<void> {
    if (this.closed || this.pumping || !this.recovered) return;
    this.pumping = true;
    try {
      this.repos.clearExpiredLoginHolds(new Date().toISOString());
      // Each question's own errors are handled inside startHelper; anything else is recorded
      // and the task stays queued, so the next tick retries it and scheduling below still runs.
      for (const taskId of [...this.helperWaiting])
        await this.startHelper(taskId).catch((error) => {
          try {
            this.event(taskId, "helper_start_failed", {
              helperId: null,
              message: error instanceof Error ? error.message : String(error),
            });
          } catch {
            /* the run is gone; startHelper drops it next tick */
          }
        });
      for (const taskId of this.workflows.queue()) {
        try {
          await this.schedule(taskId);
        } catch (error) {
          this.blockOnError(taskId, error);
        }
      }
    } finally {
      this.pumping = false;
    }
  }
  /**
   * Run what `nextJobs` says can start, in its order. Each job goes through the existing claims
   * and admission paths; after one changes the facts, the decision is made again from the
   * current state, so a stale candidate never starts. A job tried once in this call is not tried
   * again (a held login or a full slot leaves it waiting for a later tick).
   */
  private async schedule(taskId: string): Promise<void> {
    const run = this.core.get(taskId);
    if (!run) return;
    const tried = new Set<string>();
    let checksFresh: boolean | undefined;
    let leadUnavailable = false;
    let slotsFull = false;
    let budgeted = false;
    for (;;) {
      const current = this.core.get(taskId);
      if (current?.generation !== run.generation) return;
      const state = this.workflows.get(taskId)!;
      const active = this.taskExecutions(taskId);
      const plan = nextJobs({
        phase: current.phase,
        state,
        policy: current.policy,
        queuedMessages: this.workflows.leadInbox.queued(taskId).length,
        leadRestart: state.sessionRestarts?.supervisor?.generation === current.generation,
        active,
        checksFresh,
        leadUnavailable,
      });
      if (plan.outcome === "idle") {
        this.workflows.dequeue(taskId);
        return;
      }
      const awaiting = ["awaiting_approval", "awaiting_review"].includes(current.phase);
      if (!budgeted && !awaiting && plan.jobs[0]?.kind !== "review") {
        this.budget(taskId);
        budgeted = true;
      }
      if (plan.outcome === "stuck") {
        this.block(taskId, plan.reason);
        return;
      }
      // Holds of workers that cannot start now are stale: say only why ready work waits.
      if (workersUnsettled(state) || active.some(({ role }) => role === "worker")) {
        const ready = new Set(
          plan.jobs.flatMap((job) =>
            job.kind === "start_worker" ? [`worker:${job.workerId}`] : [],
          ),
        );
        this.unhold(
          taskId,
          (key) => key !== "lead" && (!key.startsWith("worker:") || ready.has(key)),
        );
      }
      const job = plan.jobs.find(
        (entry) => !tried.has(jobKey(entry)) && !(slotsFull && entry.kind === "start_worker"),
      );
      if (!job) return;
      tried.add(jobKey(job));
      switch (job.kind) {
        case "review":
          await enterReview(this, taskId);
          return;
        case "prepare_workspace":
          if (!(await this.prepareWorkspace(taskId, run.generation))) return;
          break;
        case "lead_turn":
          // A held lead login keeps Chat waiting, not the checks or the lead's own step.
          if ((await this.launch(taskId, "supervisor", null)) !== "started") leadUnavailable = true;
          break;
        case "check_freshness":
          checksFresh = await this.checksFresh(taskId);
          break;
        case "integrate":
          await this.launch(taskId, "integration", job.workerId);
          return;
        case "assign_steps":
          await this.assignSteps(taskId, job.stepIds);
          break;
        case "start_worker":
          if ((await this.launch(taskId, "worker", job.workerId)) === "global-limit")
            slotsFull = true;
          break;
        case "implement":
          await this.implementStep(taskId, job.stepId, job.begin);
          break;
        case "verify":
          if (job.stale) {
            // The earlier result no longer applies: the checks are pending until they run again,
            // also across a pause or restart.
            this.workflows.mutate(taskId, run.generation, (value) => {
              value.verification.status = "not_run";
            });
            this.event(taskId, "completion_checks_started", {});
          }
          await this.launch(taskId, "verification", null);
          break;
      }
    }
  }

  /** Prepares the task's workspace; false while it waits for the project folder. */
  private async prepareWorkspace(taskId: string, generation: number): Promise<boolean> {
    if ((this.checkoutRetryAt.get(taskId) ?? 0) > Date.now()) {
      this.workflows.rotate(taskId);
      return false;
    }
    const state = this.workflows.get(taskId)!;
    const task = this.repos.getTask(taskId)!;
    const project = this.repos.getProject(task.projectId)!;
    try {
      const preparation: Execution = {
        id: randomUUID(),
        taskId,
        generation,
        role: "preparation",
        workerId: null,
        helperId: null,
        handle: null,
        job: null,
        controller: new AbortController(),
        started: Date.now(),
        text: "",
        messageId: null,
        sessionId: null,
        pending: new Map(),
        worked: 0,
      };
      this.register(preparation);
      const job = this.workspace.root(
        task,
        project,
        state,
        this.core.get(taskId)!.policy.workspace,
      );
      preparation.job = job;
      try {
        await job;
      } finally {
        this.unregister(preparation.id);
      }
    } catch (error) {
      if (error instanceof HarnessError && error.code === "RESOURCE_LIMIT_UNAVAILABLE") {
        // Waiting on the project folder: say why, and look again in a moment.
        this.hold(taskId, "workspace", error.message);
        this.checkoutRetryAt.set(taskId, Date.now() + 2000);
        this.workflows.rotate(taskId);
        return false;
      }
      throw error;
    }
    if (this.core.get(taskId)?.generation !== generation) return false;
    this.unhold(taskId, (key) => key !== "workspace");
    this.checkoutRetryAt.delete(taskId);
    this.workflows.mutate(taskId, generation, (current) => {
      current.workspace = state.workspace;
    });
    this.event(taskId, "workspace_acquired", { workspace: state.workspace });
    return true;
  }

  private taskExecutions(taskId: string): Execution[] {
    return [...this.executions.values()].filter(
      (entry) => entry.taskId === taskId && entry.role !== "helper",
    );
  }

  /**
   * The lead implements a step itself (delegation off). A new choice of a step that already
   * failed is a retry; resuming the selected step is not.
   */
  private async implementStep(taskId: string, stepId: string, begin: boolean): Promise<void> {
    const run = this.core.get(taskId)!;
    const policy = run.policy;
    let problem: string | null = null;
    this.workflows.mutate(taskId, run.generation, (state) => {
      const step = state.plan.find((entry) => entry.id === stepId)!;
      if (begin) {
        if (step.status !== "pending" && ++state.repairs > policy.maxRepairs) {
          problem = `Max retries reached (${policy.maxRepairs}): step "${step.id}" cannot be retried again. Send a message in Chat for a fresh allowance, then resume.`;
          return;
        }
        step.status = "running";
      }
      state.stepId = step.id;
    });
    if (problem) this.block(taskId, problem);
    else await this.launch(taskId, "implementation", null);
  }
  /**
   * Bring the latest destination branch (e.g. master) into a task waiting for review. Without
   * conflicts Kith merges it itself; with conflicts nothing is merged: Kith adds a step for an
   * agent to do the merge and resolve them, with both sides' context. Either way the task then
   * runs its checks again and returns to review.
   */
  async updateFromBase(taskId: string, destination: string) {
    const task = this.repos.getTask(taskId)!;
    const state = this.workflows.get(taskId);
    if (this.isActive(taskId))
      throw new HarnessError("TASK_ALREADY_RUNNING", "The task is still running.");
    if (
      state?.workspace?.kind !== "isolated" ||
      state.completion?.kind === "already_satisfied" ||
      !["awaiting_review", "merge_conflict"].includes(task.status)
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Only a task waiting for review in its own workspace can be updated.",
      );
    const git = this.workspace.git;
    const path = state.workspace!.path;
    const destinationSha = (
      await git.runOrThrow(path, ["rev-parse", "--verify", `${destination}^{commit}`])
    ).trim();
    // Changes to tracked files nobody committed go first, so the update lands on top of them.
    // New files nobody committed are not the task's work: they stay in the folder, uncommitted.
    if ((await git.runOrThrow(path, ["status", "--porcelain", "--untracked-files=no"])).trim()) {
      await this.requireProtectedFilesDecided(taskId);
      await commitTracked(git, path, this.repos.gitWriteLevel(taskId), `Kith task ${task.title}`);
    }
    const head = (await git.runOrThrow(path, ["rev-parse", "HEAD"])).trim();
    if ((await git.run(path, ["merge-base", "--is-ancestor", destinationSha, head])).code === 0)
      return { updated: false, conflicts: [] as MergeConflict[] };
    const incoming = (
      await git.runOrThrow(path, ["log", "--format=%h %s", `${head}..${destinationSha}`])
    ).trim();
    const conflicts = await predictConflicts(git, path, destinationSha, head);
    const run = this.core.get(taskId)!;
    const record = {
      destination,
      destinationSha,
      incoming,
      conflicts,
      at: new Date().toISOString(),
    };
    if (!conflicts.length) {
      await git.runOrThrow(
        path,
        kithGitWrite(this.repos.gitWriteLevel(taskId), [
          "merge",
          "--no-ff",
          "--no-edit",
          "-m",
          `Update from ${destination}`,
          destinationSha,
        ]),
      );
      this.workflows.mutate(taskId, run.generation, (value) => {
        value.baseUpdate = { ...record, resolvedBy: "git" };
      });
    } else {
      const paths = conflicts.map((conflict) => conflict.path);
      const incomingDiff = (
        await git.run(path, ["diff", `${head}...${destinationSha}`, "--", ...paths])
      ).stdout.slice(0, 20000);
      this.workflows.mutate(taskId, run.generation, (value) => {
        const n = value.plan.filter((step) => step.id.startsWith("update-from-")).length + 1;
        value.plan.push({
          id: `update-from-${destination.replace(/[^\w.-]/g, "-")}-${n}`,
          title: `Bring in the latest ${destination} and resolve the conflicts in ${paths.join(", ")}`,
          dependsOn: [],
          status: "pending",
          outcome: null,
          scope: ["."],
          // Kith does the Git work (starting and finishing the merge); the agent only combines
          // the two sides in the files, which every agent can do inside its own folder.
          mergeFrom: destinationSha,
          details: [
            `This task's branch is behind ${destination}. These commits reached ${destination} after the task started:`,
            incoming,
            "",
            `Kith has already started merging them into your working copy. The conflicting files (${paths.join(", ")}) contain conflict marks (<<<<<<<, =======, >>>>>>>). Edit them so both this task's changes and the incoming changes are kept: combine them, and drop a side only if the two truly contradict (then explain it in your report). Remove every conflict mark. Do not run Git commands; Kith finishes the merge.`,
            "Then run the project's tests. Change nothing else.",
            "In your report's summary, say for each conflicting place how you combined the two sides (what you kept, moved or changed, and why), so the user can check it.",
            "",
            "The incoming changes to the conflicting files:",
            incomingDiff,
          ].join("\n"),
        });
        value.approved = true;
        value.baseUpdate = { ...record, resolvedBy: "agent" };
      });
    }
    this.event(taskId, "base_update_started", {
      destination,
      conflicts: conflicts.length,
    });
    await this.start(taskId, "");
    return { updated: true, conflicts };
  }

  /** Agents a step may run on: the allowed workers, and the lead itself when delegating. */
  allowedSelections(taskId: string): Map<string, RuntimeSelection> {
    const policy = this.core.get(taskId)!.policy;
    const task = this.repos.getTask(taskId)!;
    const selections = new Map<string, RuntimeSelection>();
    for (const agent of this.agents.enabled(task.projectId))
      if (policy.workerAgentIds.includes(agent.id))
        selections.set(agent.id, this.workerSelectionOf(taskId, agent));
    if (policy.allowMultipleAgents)
      selections.set(policy.leadAgentId, this.leadWorkerSelection(taskId));
    return selections;
  }

  /**
   * A worker agent's selection in this task: the agent's default (the lead's task selection when
   * the lead takes a step itself), with the model and thinking chosen for it in the task on top.
   */
  workerSelectionOf(taskId: string, agent: ProjectAgent): RuntimeSelection {
    const policy = this.core.get(taskId)!.policy;
    if (agent.id === policy.leadAgentId) return this.leadWorkerSelection(taskId);
    return withWorkerModel(this.agents.selectionOf(agent), policy.workerModels?.[agent.id]);
  }

  private leadWorkerSelection(taskId: string): RuntimeSelection {
    const policy = this.core.get(taskId)!.policy;
    return withWorkerModel(this.selection(taskId, null), policy.workerModels?.[policy.leadAgentId]);
  }

  /**
   * Make an assignment for every ready step (delegation on): on the step's suggested agent if
   * it is allowed, otherwise on the allowed agent with the least work in this task (workers
   * before the lead).
   */
  private async assignSteps(taskId: string, stepIds: string[]): Promise<void> {
    const run = this.core.get(taskId)!;
    const policy = run.policy;
    const task = this.repos.getTask(taskId)!;
    let problem: string | null = null;
    const selections = this.allowedSelections(taskId);
    const agents = [...selections.keys()].sort(
      (a, b) => Number(a === policy.leadAgentId) - Number(b === policy.leadAgentId),
    );
    if (!agents.length) {
      this.block(taskId, "No allowed agent is enabled to run the plan's steps.");
      return;
    }
    const criteria = parseCriteria(task.acceptanceCriteria).map(
      (criterion) => `${criterion.id}: ${criterion.text}`,
    );
    this.workflows.mutate(taskId, run.generation, (state) => {
      const load = (agentId: string) =>
        state.workers.filter(
          (worker) =>
            worker.input.agentId === agentId &&
            ["queued", "running", "proposed"].includes(worker.dispatchState),
        ).length;
      const assignments: AssignmentInput[] = [];
      for (const stepId of stepIds) {
        const step = state.plan.find((entry) => entry.id === stepId)!;
        if (step.status !== "pending" && ++state.repairs > policy.maxRepairs) {
          problem = `Max retries reached (${policy.maxRepairs}): step "${step.id}" cannot be retried again. Send a message in Chat for a fresh allowance, then resume.`;
          return;
        }
        const pending = (agentId: string) =>
          load(agentId) + assignments.filter((entry) => entry.agentId === agentId).length;
        const earlier = state.workers.filter((worker) => worker.input.stepIds?.includes(step.id));
        // A new attempt replaces the latest one that did not land, and so receives its
        // changes and what went wrong.
        const replaces = earlier.findLast(
          (worker) =>
            worker.reviewState !== "superseded" &&
            (["failed", "blocked", "cancelled"].includes(worker.dispatchState) ||
              ["conflicted", "checks_failed", "failed"].includes(worker.integrationState)),
        );
        // A conflict is best resolved by the agent that made the change: it knows what it meant.
        const resolver =
          replaces?.integrationState === "conflicted" && selections.has(replaces.input.agentId)
            ? replaces.input.agentId
            : null;
        // A rework goes back to the agent that did the attempt (it continues in its own folder
        // and conversation), unless the plan names another or the lead chose to start over.
        const previousAgent =
          replaces && !replaces.startOver && selections.has(replaces.input.agentId)
            ? replaces.input.agentId
            : null;
        const agentId =
          resolver ??
          (step.agent && selections.has(step.agent)
            ? step.agent
            : (previousAgent ??
              agents.reduce((best, agentId) =>
                pending(agentId) < pending(best) ? agentId : best,
              )));
        assignments.push({
          id: replaces
            ? `${step.id}-repair-${earlier.length + 1}`
            : earlier.length
              ? `${step.id}-attempt-${earlier.length + 1}`
              : `${step.id}-work`,
          ...(replaces ? { supersedesAssignmentId: replaces.input.id } : {}),
          objective: [
            `Do this step of the task: ${step.title}`,
            step.details ?? "",
            step.outcome ? `Earlier attempt and feedback: ${step.outcome}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          stepIds: [step.id],
          agentId,
          scope: step.scope?.length ? step.scope : ["."],
          successCriteria: criteria.length ? criteria : [`The step is done: ${step.title}`],
        });
      }
      this.workflows.addWorkers(state, assignments, selections);
      state.stepId = null;
    });
    if (problem) {
      this.block(taskId, problem);
      return;
    }
    this.event(taskId, "steps_scheduled", { stepIds });
    this.workflows.enqueue(taskId);
  }
  private async checksFresh(taskId: string): Promise<boolean> {
    const state = this.workflows.get(taskId)!;
    if (state.verification.status === "not_run" || !state.workspace) return false;
    const current = await this.workspace.contentFingerprint(
      state.workspace.path,
      state.workspace.vcs,
    );
    return state.verification.contentFingerprint === current;
  }
  /**
   * The sandbox the task's check commands run in (Ask and Workspace; none at Full). A site
   * question during checks becomes an interaction on the task like an agent's, answered the same
   * way. `finish` closes the record those questions hang on.
   */
  async checkSandbox(
    execution: Execution,
    cwd: string,
  ): Promise<{ sandbox: SandboxBinding | undefined; finish(): void }> {
    const { taskId, generation } = execution;
    const task = this.repos.getTask(taskId)!;
    let attemptId: string | null = null;
    const sandbox = await this.prepareCheckSandbox({
      config: this.config,
      level: this.core.get(taskId)!.policy.permissionLevel,
      worktree: cwd,
      hideSecretFiles: this.repos.getProject(task.projectId)!.hideSecretFiles,
      taskGrants: this.workflows.get(taskId)!.sandboxGrants ?? [],
      folderGrants: this.workflows.get(taskId)!.folderGrants ?? [],
      folderReadGrants: this.workflows.get(taskId)!.folderReadGrants ?? [],
      projectFolder: this.repos.getProject(task.projectId)!.canonicalPath,
      agentAccess: taskAccess(
        this.repos.getProject(task.projectId)!.agentAccess,
        this.core.get(taskId)!.policy,
      ),
      rules: [
        ...this.repos.getPermissionRules(task.projectId),
        ...taskFileRules(this.workflows.get(taskId)!.fileReadGrants),
      ],
      requestInteraction: (request) => {
        if (!this.current(execution))
          return Promise.resolve({ response: "deny", message: SESSION_ENDED });
        // Questions belong to an attempt: the checks get one when they first ask.
        if (!attemptId) {
          const selection = this.selection(taskId, null);
          attemptId = this.repos.createAttempt({
            taskId,
            subtaskId: null,
            runtime: selection.runtime,
            model: selection.model,
            profileId: selection.profileId,
            state: "running",
          }).id;
        }
        const interaction = this.repos.createInteraction({
          taskId,
          attemptId,
          ...request,
        });
        this.events.append("interaction.requested", {
          taskId,
          attemptId,
          payload: {
            interactionId: interaction.id,
            kind: interaction.kind,
            displaySummary: interaction.displaySummary,
          },
        });
        return new Promise((resolve) =>
          execution.pending.set(interaction.id, {
            resolve,
            // A site the checks need: Full has no sandbox, so it is allowed there.
            decide: (level) => (level === "full" ? { response: "once" } : null),
          }),
        );
      },
      internetAllowed: () => internetOpen(this.workflows.get(taskId)!.sandboxGrants),
      siteNow: (target) => {
        const network = this.taskNetwork(taskId);
        return network
          ? jobSiteDecision(network, {
              ...target,
              site: target.local ? siteLabel(target.host, target.port) : target.host,
            })
          : "ask";
      },
      grantForTask: (site) =>
        this.workflows.mutate(taskId, generation, (value) => {
          value.sandboxGrants = [...new Set([...(value.sandboxGrants ?? []), site])];
        }),
      saveRule: (rule) =>
        this.repos.addPermissionRule(task.projectId, normalizeRule(rule, this.config.dataDir)),
      onDenied: (denial) =>
        this.event(taskId, "sandbox_denied", {
          ...denial,
          runtime: null,
          source: "checks",
        }),
    });
    return {
      sandbox,
      finish: () => {
        for (const question of execution.pending.values())
          question.resolve({ response: "deny", message: SESSION_ENDED });
        execution.pending.clear();
        if (!attemptId) return;
        this.repos.markInteractionsStale(attemptId);
        this.repos.updateAttempt(attemptId, {
          state: "completed",
          endedAt: new Date().toISOString(),
        });
      },
    };
  }

  selection(taskId: string, workerId: string | null): RuntimeSelection {
    const task = this.repos.getTask(taskId)!;
    const policy = this.core.get(taskId)!.policy;
    // Workers and fallback agents on "Runtime default" run a concrete allowed model.
    if (workerId)
      return this.agents.modelAccess.pin(
        this.agents.resolveSelection(
          this.workflows.get(taskId)!.workers.find((worker) => worker.input.id === workerId)!
            .selection,
        ),
        task.projectId,
      );
    const lead = this.agents
      .enabled(task.projectId)
      .find((agent) => agent.id === policy.leadAgentId);
    if (!lead)
      throw new HarnessError(
        "MODEL_NOT_AVAILABLE",
        "Selected lead is no longer enabled. No silent fallback was applied.",
      );
    if (policy.leadSelection && lead.runtime !== policy.leadSelection.runtime)
      throw new HarnessError(
        "MODEL_NOT_AVAILABLE",
        "Selected lead runtime changed; the pinned selection cannot be silently reassigned.",
      );
    return this.agents.modelAccess.pin(this.agents.leadSelectionOf(policy, lead), task.projectId);
  }
  allowanceWait(
    taskId: string,
    selection: RuntimeSelection,
    identity?: UsageIdentity | null,
  ): string | null {
    const projectId = this.repos.getTask(taskId)?.projectId;
    if (!projectId) return null;
    return this.usage.hold(
      selection.runtime,
      projectId,
      runtimeProviderInfo(selection.runtime).label,
      accountKeyOf(selection),
      identity,
    );
  }

  /** Before each turn of every session (lead, worker, helper, resumed, fallback). */
  checkTurnAllowed(
    taskId: string,
    selection: RuntimeSelection,
    identity: UsageIdentity | null = null,
  ): void {
    const projectId = this.repos.getTask(taskId)!.projectId;
    this.agents.modelAccess.resolve(selection, projectId);
    const wait = this.allowanceWait(taskId, selection, identity);
    if (wait)
      throw new HarnessError("RESOURCE_LIMIT_UNAVAILABLE", wait, true, { allowanceHold: true });
  }

  /** Admit a session or report which limit is holding it. */
  private async launch(
    taskId: string,
    role: Execution["role"],
    workerId: string | null,
  ): Promise<"started" | "blocked" | "global-limit"> {
    if (this.closed) return "blocked";
    const active = this.taskExecutions(taskId);
    if (role !== "worker" && active.some((entry) => entry.role !== "worker")) return "blocked";
    const run = this.core.get(taskId);
    if (
      !run ||
      ["cancelled", "paused", "needs_attention", "failed", "done"].includes(run.phase) ||
      (role !== "supervisor" && ["awaiting_approval", "awaiting_review"].includes(run.phase))
    )
      return "blocked";
    const state = this.workflows.get(taskId);
    if (!state?.workspace) return "blocked";
    const remainingBudget = this.budget(taskId);
    const execution: Execution = {
      id: randomUUID(),
      taskId,
      generation: run.generation,
      role,
      workerId,
      helperId: null,
      handle: null,
      job: null,
      controller: new AbortController(),
      started: Date.now(),
      text: "",
      messageId: null,
      sessionId: null,
      pending: new Map(),
      worked: 0,
    };
    const selection = this.selection(taskId, workerId);
    if (!["integration", "verification"].includes(role)) {
      const key = workerId
        ? `worker:${workerId}`
        : role === "supervisor"
          ? "lead:decision"
          : "lead";
      try {
        this.agents.modelAccess.resolve(selection, this.repos.getTask(taskId)!.projectId);
      } catch (error) {
        if (!(error instanceof HarnessError) || error.code !== "MODEL_NOT_AVAILABLE") throw error;
        this.hold(taskId, key, `Waiting: ${error.message}`);
        return "blocked";
      }
      const allowanceWait = this.allowanceWait(taskId, selection);
      if (allowanceWait) {
        this.hold(taskId, key, allowanceWait);
        return "blocked";
      }
      const memoryWait = this.memoryWait();
      if (memoryWait) {
        this.hold(taskId, key, memoryWait);
        return "blocked";
      }
      const accountKey = accountKeyOf(selection);
      const slot = this.workflows.claimSlot(
        taskId,
        execution.id,
        { accountKey, kind: role === "supervisor" ? "lead" : "agent" },
        this.slotLimits(),
      );
      if (!slot.ok) {
        // A worker queued on a login that is already used up: with the setting on, its step
        // goes to the next agent now instead of waiting (once per episode: an exhausted step
        // waits until its worker reports).
        if (
          slot.reason === "usage-hold" &&
          workerId &&
          (run.policy.agentFallback ?? run.policy.workerFallback).enabled
        ) {
          let switched = false;
          this.workflows.mutate(taskId, execution.generation, (value) => {
            const record = value.workers.find((entry) => entry.input.id === workerId);
            if (!record || record.fallbackExhausted) return;
            const before = record.input.agentId;
            this.switchWorkerAgent(taskId, record, { resetsAt: slot.until }, false);
            switched = record.input.agentId !== before;
          });
          if (switched) return "blocked";
        }
        if (slot.reason === "usage-hold" && !workerId && this.switchLeadAgent(taskId))
          return "blocked";
        this.hold(
          taskId,
          key,
          this.waitingText(accountKey, slot),
          slot.reason === "usage-hold" ? { accountKey, until: slot.until } : undefined,
        );
        return slot.reason === "global" ? "global-limit" : "blocked";
      }
      this.unhold(taskId, (other) => other !== key);
    }
    // A no-VCS task's workers run in the project folder itself (their folder is set when the
    // session starts): the writer lock on it is what keeps them one at a time, so it is taken
    // here, like every other writing session's.
    const path =
      role === "worker"
        ? isNoVcs(state.workspace!)
          ? state.workspace!.path
          : state.workers.find((worker) => worker.input.id === workerId)?.worktreePath
        : state.workspace!.path;
    if (
      role !== "supervisor" &&
      path &&
      !this.workflows.acquire(`writer:${path}`, taskId, execution.id)
    ) {
      this.workflows.release(execution.id);
      return "blocked";
    }
    if (role === "supervisor") {
      // The claim and the attempt that holds it are recorded together. A session restarted
      // for permissions or a stall takes over its predecessor's claim: the same messages, while
      // newer ones wait for the next turn.
      this.workflows.mutate(taskId, run.generation, (value) => {
        const suspended = value.sessionRestarts?.supervisor;
        execution.leadTurn = this.workflows.leadInbox.turnFor(
          taskId,
          execution.id,
          run.generation,
          suspended?.generation === run.generation ? suspended : null,
          (queued) =>
            takeForTurn(
              value,
              queued,
              run.policy,
              parseCriteria(this.repos.getTask(taskId)?.acceptanceCriteria).length > 0,
            ),
        );
      });
    }
    this.register(execution);
    this.workflows.rotate(taskId);
    const waitingForUser = ["awaiting_approval", "awaiting_review"].includes(run.phase);
    if (!waitingForUser) this.taskStatus(taskId, "running", null);
    if (
      !waitingForUser &&
      (role !== "worker" ||
        (active.every(({ role }) => role !== "supervisor") &&
          state.workers.every((worker) => worker.dispatchState !== "running")))
    )
      this.workflows.phase(
        taskId,
        role === "supervisor"
          ? "inspecting"
          : role === "verification"
            ? "verifying"
            : role === "integration"
              ? "integrating"
              : role === "worker"
                ? "waiting_workers"
                : "working",
      );
    // Count working time in small steps, skipping time spent waiting for the user's answer.
    let last = Date.now();
    let timedOut = false;
    const tick = () => {
      const now = Date.now();
      if (execution.pending.size === 0) execution.worked += now - last;
      last = now;
    };
    const deadlineTimer = setInterval(
      () => {
        tick();
        if (this.usedMs(taskId) < run.policy.maxWallClockMs) return;
        clearInterval(deadlineTimer);
        timedOut = true;
        execution.controller.abort();
        if (execution.handle) void this.runner.close(execution.handle);
      },
      Math.min(1000, remainingBudget),
    );
    const job = performSession(this, execution)
      .catch((error) => {
        if (timedOut || !this.current(execution)) return;
        // An allowance reached before this turn: wait like any other held turn, not a failure.
        if (error instanceof HarnessError && error.details?.allowanceHold) {
          this.hold(
            taskId,
            execution.workerId
              ? `worker:${execution.workerId}`
              : role === "supervisor"
                ? "lead:decision"
                : "lead",
            error.message,
          );
          return;
        }
        const workerId = execution.workerId;
        if (!workerId || execution.sessionBegan) {
          this.blockOnError(taskId, error);
          return;
        }
        // Record the failed dispatch even when the phase already prevents another stop.
        // If this failure does stop the task, both records share a transaction.
        this.workflows.transaction(() => {
          const worker = this.workflows
            .get(taskId)
            ?.workers.find((entry) => entry.input.id === workerId);
          const fact = worker
            ? workerStartFailed(
                worker,
                {
                  error: error instanceof Error ? error.message : String(error),
                  at: new Date().toISOString(),
                },
                execution.workerAttemptId,
              )
            : null;
          if (fact) this.workflows.fact(taskId, fact);
          this.blockOnError(taskId, error);
        });
      })
      .finally(() => {
        clearInterval(deadlineTimer);
        tick();
        // Setup errors and fenced executions can bypass the session's normal finish.
        this.afterRun(taskId, execution.id, () => {
          if (execution.messageId)
            this.transcript.finishAssistant(execution.messageId, "interrupted");
        });
        this.afterRun(taskId, execution.id, () => {
          const current = this.workflows.get(taskId);
          this.workflows.transaction(() => {
            if (current) {
              if (
                role === "supervisor" &&
                this.core.get(taskId)?.generation === execution.generation &&
                current.sessionRestarts?.supervisor?.generation !== execution.generation
              )
                this.workflows.leadInbox.release(taskId, execution.id, "turn_ended_uncommitted");
              current.consumedMs += execution.worked;
              execution.worked = 0;
              this.workflows.save(taskId, current);
            }
            if (timedOut) this.block(taskId, timeLimitMessage(run.policy.maxWallClockMs));
          });
        });
        this.afterRun(taskId, execution.id, () => this.workflows.release(execution.id));
        this.afterRun(taskId, execution.id, () => this.unregister(execution.id));
        this.afterRun(taskId, execution.id, () => {
          const current = this.workflows.get(taskId);
          const phase = this.core.get(taskId)!.phase;
          const hasMail =
            current &&
            (this.workflows.leadInbox.queued(taskId).length ||
              current.sessionRestarts?.supervisor?.generation === execution.generation);
          if (
            !["paused", "cancelled", "needs_attention", "failed", "done"].includes(phase) &&
            (hasMail || !["awaiting_approval", "awaiting_review"].includes(phase))
          ) {
            this.workflows.enqueue(taskId);
            queueMicrotask(() => void this.pump());
          }
        });
      });
    execution.job = job;
    return "started";
  }
  /** Tasks with helper questions that could not start yet; the pump tries them again. */
  private readonly helperWaiting = new Set<string>();
  /** How long a helper question may run before it counts as hung; replaceable in tests. */
  helperHangMs = helperHangMs;
  /** How long helper_answers waits for answers; under the command bridge's 30 s timeout. */
  helperAnswersWaitMs = 20_000;
  /** Have the pump try this task's waiting helper questions again. */
  queueHelper(taskId: string): void {
    this.helperWaiting.add(taskId);
  }
  /** Lead questions carried from a refused output-schema answer to the correction turn. */
  private readonly leadHelper = new Map<string, string[]>();
  keepLeadHelper(taskId: string, ids: string[]): void {
    this.leadHelper.set(taskId, [...ids]);
  }
  takeLeadHelper(taskId: string): string[] {
    const ids = this.leadHelper.get(taskId) ?? [];
    this.leadHelper.delete(taskId);
    return ids;
  }
  /** Records that a question ended, with the attempt that ran it (if one started). */
  helperFinished(taskId: string, helperId: string, status: HelperQuestion["status"]): void {
    const attemptId =
      this.workflows.get(taskId)?.helpers.find((entry) => entry.id === helperId)?.attemptId ?? null;
    this.event(taskId, "helper_finished", { helperId, attemptId, status });
  }
  /**
   * Stops the task's helper sessions and fails their unfinished questions with `reason`: all
   * of them (the generation ended or the task left running), or only `ids` (an asker's turn
   * ended without collecting them).
   */
  stopTaskHelper(taskId: string, reason: string, ids?: readonly string[]): void {
    const only = ids ? new Set(ids) : null;
    if (!only) this.leadHelper.delete(taskId);
    const state = this.workflows.get(taskId);
    const stopped: string[] = [];
    if (state) {
      const at = new Date().toISOString();
      this.workflows.transaction(() => {
        for (const question of state.helpers)
          if (
            (!only || only.has(question.id)) &&
            ["waiting", "running"].includes(question.status)
          ) {
            failHelper(state, question.id, reason, at, this.workflows.helperEnded(taskId));
            stopped.push(question.id);
          }
        if (stopped.length) this.workflows.save(taskId, state);
      });
    }
    for (const execution of this.executions.values()) {
      if (execution.taskId !== taskId || execution.role !== "helper") continue;
      if (only && !only.has(execution.helperId!)) continue;
      this.closeHelper(execution);
    }
    if (this.core.get(taskId))
      for (const helperId of stopped) this.helperFinished(taskId, helperId, "failed");
  }
  /** Ends one helper session now; its own cleanup frees the slot. */
  private closeHelper(execution: Execution): void {
    execution.controller.abort();
    for (const question of execution.pending.values())
      question.resolve({ response: "reject", message: SESSION_ENDED });
    execution.pending.clear();
    if (execution.handle) void this.runner.close(execution.handle);
  }
  /** Starts every waiting helper question of the task that the session slots allow. */
  async startHelper(taskId: string): Promise<void> {
    if (this.closed) return;
    const run = this.core.get(taskId);
    const state = this.workflows.get(taskId);
    if (!run || !state?.workspace || ["cancelled", "failed", "done"].includes(run.phase)) {
      this.helperWaiting.delete(taskId);
      return;
    }
    let waiting = false;
    for (const question of nextQueuedHelper(state)) {
      if ([...this.executions.values()].some((entry) => entry.helperId === question.id)) {
        // A requeued helper still holds its old slot until the session closes.
        waiting = true;
        continue;
      }
      const execution: Execution = {
        id: randomUUID(),
        taskId,
        generation: run.generation,
        role: "helper",
        workerId: null,
        helperId: question.id,
        handle: null,
        job: null,
        controller: new AbortController(),
        started: Date.now(),
        text: "",
        messageId: null,
        sessionId: null,
        pending: new Map(),
        worked: 0,
      };
      let outcome: "started" | "waiting";
      try {
        const projectId = this.repos.getTask(taskId)!.projectId;
        try {
          this.agents.modelAccess.resolve(question.selection, projectId);
        } catch (error) {
          if (!(error instanceof HarnessError) || error.code !== "MODEL_NOT_AVAILABLE") throw error;
          const reason = `Waiting: ${error.message}`;
          if (question.waitingReason !== reason)
            this.workflows.mutateQuietly(taskId, run.generation, (value) => {
              const entry = value.helpers.find((item) => item.id === question.id);
              if (entry) entry.waitingReason = reason;
            });
          waiting = true;
          continue;
        }
        outcome = (() => {
          const allowance = this.allowanceWait(taskId, question.selection);
          const memoryWait = allowance ? null : this.memoryWait();
          const accountKey = accountKeyOf(question.selection);
          const slot =
            !allowance && !memoryWait
              ? this.workflows.claimSlot(
                  taskId,
                  execution.id,
                  { accountKey, kind: "helper" },
                  this.slotLimits(),
                )
              : null;
          if (!slot?.ok) {
            const reason =
              allowance ?? (slot ? this.waitingText(accountKey, slot, "helper") : memoryWait);
            if (question.waitingReason !== reason)
              this.workflows.mutateQuietly(taskId, run.generation, (value) => {
                const entry = value.helpers.find((item) => item.id === question.id);
                if (entry) entry.waitingReason = reason;
              });
            return "waiting";
          }
          this.workflows.mutateQuietly(taskId, run.generation, (value) => {
            const entry = value.helpers.find((item) => item.id === question.id)!;
            entry.status = "running";
            entry.waitingReason = null;
            entry.startedAt = new Date().toISOString();
          });
          this.register(execution);
          this.runHelper(execution, run.policy);
          return "started";
        })();
      } catch (error) {
        this.workflows.release(execution.id);
        this.unregister(execution.id);
        // The run moved on (paused, cancelled, restarted): nothing to start for it now.
        if (error instanceof HarnessError && error.code === "INVALID_STATE_TRANSITION") {
          this.helperWaiting.delete(taskId);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.event(taskId, "helper_start_failed", {
          helperId: question.id,
          message,
        });
        try {
          this.workflows.mutateQuietly(taskId, run.generation, (value) =>
            failHelper(
              value,
              question.id,
              `Helper could not start: ${message}`,
              new Date().toISOString(),
              this.workflows.helperEnded(taskId),
            ),
          );
          this.helperFinished(taskId, question.id, "failed");
        } catch {
          /* the run moved on */
        }
        continue;
      }
      if (outcome === "waiting") waiting = true;
    }
    if (waiting) this.helperWaiting.add(taskId);
    else this.helperWaiting.delete(taskId);
  }
  /**
   * Runs one helper session. Its hang clock runs only while it holds a session slot and is
   * not waiting for the user; its working time counts toward the task's agent work limit.
   */
  private runHelper(execution: Execution, policy: EnginePolicy): void {
    const { taskId, helperId } = execution;
    const hangMs = this.helperHangMs(policy);
    let last = Date.now();
    let running = 0;
    const tick = () => {
      const now = Date.now();
      const elapsed = now - last;
      last = now;
      if (execution.pending.size) return;
      execution.worked += elapsed;
      if (this.workflows.holdsSlot(execution.id)) running += elapsed;
    };
    const hangTimer = setInterval(
      () => {
        tick();
        // A session of an ended generation (or one already stopped) is closed, never left to run.
        if (!this.current(execution)) {
          clearInterval(hangTimer);
          this.closeHelper(execution);
          return;
        }
        if (running < hangMs) return;
        clearInterval(hangTimer);
        execution.controller.abort();
        try {
          this.workflows.mutateQuietly(taskId, execution.generation, (value) =>
            failHelper(
              value,
              helperId!,
              helperStoppedText(hangMs),
              new Date().toISOString(),
              this.workflows.helperEnded(taskId),
            ),
          );
          this.helperFinished(taskId, helperId!, "failed");
        } catch {
          /* the run moved on; its own cleanup records the question */
        }
        if (execution.handle) void this.runner.close(execution.handle);
      },
      Math.max(10, Math.min(1000, hangMs / 10)),
    );
    execution.job = performSession(this, execution)
      .catch((error) => {
        if (!this.current(execution)) return;
        try {
          this.workflows.mutateQuietly(taskId, execution.generation, (value) =>
            failHelper(
              value,
              helperId!,
              error instanceof Error ? error.message : String(error),
              new Date().toISOString(),
              this.workflows.helperEnded(taskId),
            ),
          );
        } catch {
          /* recorded below */
        }
      })
      .finally(() => {
        clearInterval(hangTimer);
        tick();
        this.afterRun(taskId, execution.id, () => {
          const current = this.workflows.get(taskId);
          if (current)
            this.workflows.transaction(() => {
              current.consumedMs += execution.worked;
              execution.worked = 0;
              // Stopped before it answered (the task was paused or cancelled): say so.
              if (current.helpers.find((item) => item.id === helperId)?.status === "running")
                failHelper(
                  current,
                  helperId!,
                  "Helper agent stopped before it finished.",
                  new Date().toISOString(),
                  this.workflows.helperEnded(taskId),
                );
              this.workflows.save(taskId, current);
            });
        });
        this.afterRun(taskId, execution.id, () => this.workflows.release(execution.id));
        this.afterRun(taskId, execution.id, () => this.unregister(execution.id));
        if (this.helperWaiting.size) queueMicrotask(() => void this.pump());
      });
  }
  supervisorPrompt(taskId: string, turn?: LeadTurn) {
    return supervisorPrompt(this, taskId, turn);
  }
  applyDecision(execution: Execution, decision: LeadDecision) {
    return applyDecision(this, execution, decision);
  }
  integrate(execution: Execution) {
    return integrateWorker(this, execution);
  }
  verify(execution: Execution) {
    return verifyCompletion(this, execution);
  }
  /** Finishes an in-place task: its changes are
   * already in the project folder. With `commit`, exactly what the task changed is committed
   * to the current branch first (see `GitService.commitPlan`); `choices` settles every path
   * whose task edits could not be separated from the user's own. A failed commit changes
   * nothing and the task stays in review. Then the baseline snapshot is dropped and the folder
   * is free for the next in-place task. */
  async keep(
    taskId: string,
    generation: number,
    revision: number,
    commit?: { message: string; choices: Record<string, "include" | "leave"> },
  ) {
    const run = this.requireRun(taskId);
    const state = this.workflows.get(taskId);
    if (state?.workspace?.kind !== "project" || state.completion?.kind === "already_satisfied")
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Keeping changes is available only for implemented work in the project folder.",
      );
    if (this.repos.getTask(taskId)!.status === "done") return run;
    if (
      run.phase !== "awaiting_review" ||
      run.generation !== generation ||
      run.revision !== revision ||
      state.completion?.status !== "review" ||
      this.isActive(taskId)
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Approving requires the current settled review revision.",
      );
    // Checked first: a detached HEAD would otherwise surface as an unexplained folder change.
    const plan = commit ? await this.workspace.commitPlan(state.workspace) : null;
    if (plan?.blocked) throw new HarnessError("VALIDATION_ERROR", plan.blocked);
    if (commit) await this.requireProtectedFilesDecided(taskId);
    await this.workspace.verify(state);
    let committed: {
      sha: string;
      paths: string[];
      branch: string | null;
    } | null = null;
    if (commit && plan) {
      const undecided = plan.conflicts.filter((file) => !commit.choices[file.path]);
      if (undecided.length)
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Choose whether to include your own edits for: ${undecided.map((file) => file.path).join(", ")}.`,
          false,
          { conflicts: undecided.map((file) => file.path) },
        );
      const files = [
        ...plan.files,
        ...plan.conflicts.filter((file) => commit.choices[file.path] === "include"),
      ];
      if (files.length)
        committed = {
          sha: await this.workspace.git.commitEntries(plan.root, files, commit.message),
          paths: files.map((file) => file.path),
          branch: plan.branch,
        };
    }
    const snapshot = await this.workspace.baselineSnapshot(state.workspace);
    const task = this.repos.completeTask(
      taskId,
      ["awaiting_review"],
      {
        kind: "kept",
        commit: committed?.sha ?? null,
        repository: state.workspace.commonDir,
        path: state.workspace.path,
        tree: snapshot.tree,
        committed: snapshot.committedTree !== null,
      },
      committed
        ? `Committed ${committed.sha.slice(0, 7)}: ${committed.paths.length === 1 ? "1 file" : `${committed.paths.length} files`}`
        : commit
          ? "Nothing new to commit: the task's changes were already committed"
          : "Changes left uncommitted in your folder",
    );
    await this.workspace.forgetBaseline(taskId, state.workspace);
    this.workflows.releaseTask(taskId);
    this.event(taskId, "in_place_changes_kept", {
      workspace: state.workspace.kind,
      committed,
    });
    this.events.append("task.changes_kept", {
      taskId,
      projectId: task.projectId,
      payload: { commitSha: committed?.sha ?? null },
    });
    void this.pump();
    return this.core.get(taskId)!;
  }
  async checkNoChangesApproval(taskId: string, resultId: string, executionId: string) {
    const state = this.workflows.get(taskId);
    const run = this.requireRun(taskId);
    const result = state?.completion;
    if (
      result?.id !== resultId ||
      result.kind !== "already_satisfied" ||
      result.status !== "review" ||
      run.phase !== "awaiting_review" ||
      !state?.workspace
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "This no-change result is no longer awaiting review.",
      );
    if (
      state.workspace.kind === "project" &&
      !this.workflows.acquire(`workspace:${state.workspace.path}`, taskId, executionId)
    )
      throw new HarnessError(
        "RESOURCE_LIMIT_UNAVAILABLE",
        "The project folder is in use. Try again when that task finishes.",
      );
    const task = this.repos.getTask(taskId)!;
    await this.workspace.verify(state);
    const snapshot = await this.workspace.baselineSnapshot(state.workspace);
    const checks = JSON.stringify(
      taskChecks(this.repos.getProject(task.projectId)!.verificationCommands ?? []),
    );
    const protectedChanges = await this.workspace.protectedFiles(taskId, state);
    if (
      needsProtectedDecision(protectedChanges) ||
      !snapshot.unchanged ||
      snapshot.head !== result.head ||
      snapshot.tree !== result.tree ||
      checks !== result.checks ||
      run.policy.permissionLevel !== result.permissionLevel
    ) {
      const current = this.workflows.get(taskId);
      if (current?.completion?.id === resultId && current.completion.status === "review") {
        this.workflows.mutate(
          taskId,
          run.generation,
          (value) => {
            value.completion = null;
            value.criteria = [];
            value.verification.status = "not_run";
            value.stepId = null;
          },
          "reviewing",
        );
        this.taskStatus(
          taskId,
          "running",
          "The reviewed workspace or its check settings changed. Reassessing.",
        );
        this.workflows.enqueue(taskId);
        void this.pump();
      }
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "The reviewed workspace or its check settings changed.",
      );
    }
    return run.generation;
  }

  /** Called under the transaction that persists the action and its message, if any. */
  acceptNoChanges(
    taskId: string,
    state: WorkflowState,
    resultId: string,
    generation: number,
    confirmation?: { messageId: string; turnMessageIds: string[] },
  ) {
    const run = this.requireRun(taskId);
    const task = this.repos.getTask(taskId)!;
    const result = state.completion;
    const checks = JSON.stringify(
      taskChecks(this.repos.getProject(task.projectId)!.verificationCommands ?? []),
    );
    const inbox = this.workflows.leadInbox.list(taskId);
    const message = inbox.find(({ id }) => id === confirmation?.messageId);
    if (
      run.generation !== generation ||
      run.phase !== "awaiting_review" ||
      task.status !== "awaiting_review" ||
      result?.kind !== "already_satisfied" ||
      result.status !== "review" ||
      result.id !== resultId ||
      result.checks !== checks ||
      run.policy.permissionLevel !== result.permissionLevel ||
      !["passed", "skipped"].includes(state.verification.status) ||
      inbox.some(
        ({ status, id }) =>
          status === "queued" ||
          (status === "reading" && !confirmation?.turnMessageIds.includes(id)),
      ) ||
      openRequests(state, inbox).length ||
      JSON.stringify(result.requestIds) !==
        JSON.stringify(
          inbox.filter(({ outcome }) => outcome?.kind === "satisfied").map(({ id }) => id),
        ) ||
      (confirmation &&
        (message?.status !== "reading" ||
          message.reviewResultId !== resultId ||
          !confirmation.turnMessageIds.includes(message.id)))
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Only the current settled result can be closed. Handle any pending requests first.",
      );
    const approval = {
      at: new Date().toISOString(),
      source: confirmation ? ("chat" as const) : ("review" as const),
      ...(confirmation && { messageId: confirmation.messageId }),
    };
    state.completion = { ...result, status: "accepted", approval };
    // The task ends here: its questions still waiting are closed (the caller saves this state).
    closeQuestions(state, approval.at);
    this.repos.completeTask(
      taskId,
      ["awaiting_review"],
      { kind: "already_satisfied" },
      "Closed with no changes.",
    );
    this.workflows.dequeue(taskId);
    this.workflows.releaseTask(taskId);
    // In the caller's transaction: recorded now, published after the outermost COMMIT.
    this.events.append("task.completed_no_changes", {
      taskId,
      projectId: task.projectId,
      payload: { resultId, inspectedSha: result.head, approval },
    });
  }

  async closeNoChanges(taskId: string, resultId: string) {
    const existing = this.workflows.get(taskId)?.completion;
    if (existing?.id === resultId && existing.status === "accepted") return this.requireRun(taskId);
    if (this.agentsActive(taskId))
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Wait for the lead to finish handling the current messages.",
      );
    const executionId = randomUUID();
    try {
      const generation = await this.checkNoChangesApproval(taskId, resultId, executionId);
      this.commit(() => {
        const state = this.workflows.get(taskId)!;
        if (state.completion?.id === resultId && state.completion.status === "accepted") return;
        if (this.agentsActive(taskId))
          throw new HarnessError(
            "INVALID_STATE_TRANSITION",
            "The lead is handling a newer message.",
          );
        this.acceptNoChanges(taskId, state, resultId, generation);
        this.workflows.save(taskId, state);
        this.conversations.createMessage({
          taskId,
          role: "system",
          kind: "note",
          text: "Closed with no changes.",
          payload: { resultId },
        });
      });
      return this.requireRun(taskId);
    } finally {
      this.workflows.release(executionId);
    }
  }

  /** For "Approve & commit": what would be committed and to which branch, read-only. */
  async commitPreview(taskId: string) {
    const state = this.workflows.get(taskId);
    if (state?.workspace?.kind !== "project")
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Only a task working directly in your project folder commits from here.",
      );
    const plan = await this.workspace.commitPlan(state.workspace);
    const describe = (file: { path: string; entry: unknown }) => ({
      path: file.path,
      deleted: file.entry === null,
    });
    return {
      branch: plan.branch,
      blocked: plan.blocked,
      files: plan.files.map((file) => ({
        ...describe(file),
        mixed: file.mixed,
      })),
      conflicts: plan.conflicts.map(describe),
      uncommitted: plan.uncommitted,
      message: `Kith task: ${this.repos.getTask(taskId)!.title}`,
    };
  }
  /** Whether the folder's content differs from what the task's final checks saw. A record from
   * before content fingerprints existed counts as different. */
  private async changedSinceChecks(state: WorkflowState): Promise<boolean> {
    const recorded = state.verification.contentFingerprint;
    if (!recorded || !state.workspace) return true;
    return (
      (await this.workspace.contentFingerprint(state.workspace.path, state.workspace.vcs)) !==
      recorded
    );
  }
  /** For the review of an in-place task: whether the folder changed after the checks, and exactly
   * what Discard would do to it now. Read-only. */
  async inPlaceReview(taskId: string) {
    const state = this.workflows.get(taskId);
    if (state?.workspace?.kind !== "project")
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Only a task working directly in your project folder has an in-place review.",
      );
    await this.workspace.verify(state);
    const [changedSinceChecks, discard] = await Promise.all([
      this.changedSinceChecks(state),
      this.workspace.discardPreview(state.workspace),
    ]);
    return { changedSinceChecks, discard };
  }
  respond(interactionId: string, reply: InteractionResponse) {
    const interaction = this.repos.getInteraction(interactionId);
    const execution = [...this.executions.values()].find((entry) =>
      entry.pending.has(interactionId),
    );
    if (
      !interaction ||
      !execution ||
      !this.current(execution) ||
      !interaction.allowedResponses.includes(reply.response)
    )
      throw new HarnessError(
        "INTERACTION_ALREADY_RESOLVED",
        "No current execution owns this interaction.",
      );
    this.repos.markInteractionResponding(interactionId);
    const result = this.repos.resolveInteraction(interactionId, reply);
    execution.pending.get(interactionId)!.resolve(reply);
    execution.pending.delete(interactionId);
    this.events.append("interaction.responded", {
      taskId: execution.taskId,
      attemptId: interaction.attemptId,
      payload: { interactionId },
    });
    // "The internet for this task" answers every other agent's waiting internet question too.
    if (reply.response === "task" && interaction.details.internet === true)
      for (const other of this.repos.listInteractions({
        taskId: execution.taskId,
        status: "pending",
      }))
        if (
          other.id !== interactionId &&
          other.details.internet === true &&
          other.allowedResponses.includes("task")
        )
          try {
            this.respond(other.id, { response: "task" });
          } catch {
            // Its agent has ended meanwhile: nothing waits on it.
          }
    return result;
  }
  /** Cancels an in-place task and puts the project folder back exactly as it was when the task
   * started; the user's own uncommitted work and ignored files are kept. */
  async discard(taskId: string) {
    const state = this.workflows.get(taskId);
    if (state?.workspace?.kind !== "project")
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Only a task working directly in your project folder can be discarded here.",
      );
    if (isNoVcs(state.workspace))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Discarding needs Git: this project folder is not a Git repository, so Kith kept no snapshot to restore. Cancel the task instead; its changes stay in the folder.",
        false,
      );
    await this.workspace.verify(state);
    return this.stop(taskId, true, true);
  }
  private jobWatch: NodeJS.Timeout | undefined;
  /** Follow the long jobs workers started (phase 2), also those that outlived a restart. */
  watchJobs(intervalMs = 3000) {
    this.jobWatch ??= setInterval(() => this.checkJobs(), intervalMs);
    this.jobWatch.unref();
  }
  /**
   * A job that ended (or whose host died) is recorded, and a worker waiting for it is woken once
   * with its exit code and the end of its output.
   */
  checkJobs() {
    if (this.closed) return;
    for (const task of this.repos.listTasks(undefined, true)) {
      const state = this.workflows.get(task.id);
      const run = this.core.get(task.id);
      if (!state?.jobs?.some((job) => job.state === "running") || !run) continue;
      if (["cancelled", "done"].includes(run.phase)) continue;
      // Runs on a timer: one task's error is recorded on it and never reaches the process.
      try {
        for (const job of state.jobs.filter((entry) => entry.state === "running")) {
          this.syncJobAccess(task.id, job.id);
          const files = readJob(job.folder, 3000);
          if (!files.lost && files.status?.state !== "exited") {
            this.checkIn(task.id, job.id, files.output);
            continue;
          }
          this.endJob(task.id, job.id, files.lost ? "lost" : "exited", files);
        }
      } catch (error) {
        try {
          this.event(task.id, "job_check_failed", {
            message: error instanceof Error ? error.message : String(error),
          });
        } catch {
          /* the run is gone */
        }
      }
    }
  }
  /**
   * What the task allows on the network now: its grants ("for this task", the internet) and the
   * project's rules. The one source for jobs, agent sessions and stops (null: no such task).
   */
  taskNetwork(taskId: string): JobNetwork | null {
    const task = this.repos.getTask(taskId);
    const state = this.workflows.get(taskId);
    const project = task ? this.repos.getProject(task.projectId) : null;
    if (!task || !state || !project) return null;
    const grants = state.sandboxGrants ?? [];
    const sites = this.repos.getPermissionRules(project.id).filter((rule) => rule.kind === "site");
    return {
      internet: internetOpen(grants),
      allowed: [
        ...sites.filter((rule) => rule.action === "allow").map((rule) => rule.value),
        ...grants.filter((grant) => grant !== INTERNET),
      ],
      denied: sites.filter((rule) => rule.action === "deny").map((rule) => rule.value),
      noLocalServices: project.agentAccess?.noLocalServices === true,
    };
  }
  /** A job's network permissions now: the task's, plus the user's answers about this job alone. */
  jobNetwork(taskId: string, jobId: string): JobNetwork | null {
    const network = this.taskNetwork(taskId);
    const job = this.workflows.get(taskId)?.jobs?.find((entry) => entry.id === jobId);
    if (!network || !job) return null;
    return {
      ...network,
      // "Allow for this job" (a local service).
      allowed: [
        ...network.allowed,
        ...(job.asks ?? [])
          .filter((ask) => ask.answer === "allow" && ask.local)
          .map((ask) => ask.site),
      ],
      refused: (job.asks ?? []).filter((ask) => ask.answer === "deny").map((ask) => ask.site),
    };
  }
  /**
   * Whether the task already has this access now (a site, a folder to write, a secret file): a
   * blocker about it reports a refusal from before it was allowed, not something still missing.
   */
  hasAccessNow(taskId: string, entry: AccessSubject): boolean {
    const state = this.workflows.get(taskId);
    const task = this.repos.getTask(taskId);
    if (!state || !task) return false;
    if (entry.kind === "site") {
      const network = this.taskNetwork(taskId);
      const host = canonicalHost(entry.value);
      const local = isLocalService(host);
      return Boolean(
        network &&
          jobSiteDecision(network, { host, port: null, local, site: entry.value }) === "allow",
      );
    }
    const rules = this.repos.getPermissionRules(task.projectId);
    if (entry.kind === "folder") {
      const writable = [
        ...(state.folderGrants ?? []),
        ...rules
          .filter(
            (rule) => rule.kind === "folder" && rule.action === "allow" && rule.access !== "read",
          )
          .map((rule) => rule.value),
      ];
      return writable.some((folder) => inside(resolve(folder), resolve(entry.value)));
    }
    const taskFolder = state.workspace?.path;
    const file = taskFolder ? resolve(taskFolder, entry.value) : entry.value;
    return (state.fileReadGrants ?? []).some(
      (granted) => granted === entry.value || (taskFolder && resolve(taskFolder, granted) === file),
    );
  }
  /**
   * Keep a running job and Kith in step: the sites its host asked about are kept with the job
   * (for "Needs you"), a question the task's permissions now answer is closed, and the job's host
   * gets the permissions as they are now.
   */
  private syncJobAccess(taskId: string, jobId: string) {
    const run = this.core.get(taskId);
    const job = this.workflows.get(taskId)?.jobs?.find((entry) => entry.id === jobId);
    if (!run || !job) return;
    const known = new Set((job.asks ?? []).map((ask) => ask.id));
    const fresh = readJobAsks(job.folder).filter((ask) => !known.has(ask.id));
    const network = this.jobNetwork(taskId, jobId);
    if (!network) return;
    const settled = (job.asks ?? []).filter(
      (ask) => !ask.answer && jobSiteDecision(network, ask) !== "ask",
    );
    if (fresh.length || settled.length) {
      this.workflows.mutate(taskId, run.generation, (value) => {
        const record = value.jobs?.find((entry) => entry.id === jobId);
        if (!record) return;
        record.asks = [...(record.asks ?? []), ...fresh];
        // Decided another way (an agent's own question, a project rule): no longer asked.
        for (const ask of record.asks)
          if (!ask.answer) {
            const decision = jobSiteDecision(network, ask);
            if (decision !== "ask") ask.answer = decision === "allow" ? "allow" : "deny";
          }
      });
      for (const ask of fresh)
        this.event(taskId, "job_permission_asked", { jobId, askId: ask.id, site: ask.site });
    }
    writeJobNetwork(job.folder, this.jobNetwork(taskId, jobId) ?? network);
  }
  /** The user's answer to a job's question in "Needs you" (see needs.ts, jobAskItems). */
  answerJobAsk(taskId: string, jobId: string, askId: string, action: string) {
    const run = this.requireRun(taskId);
    const task = this.repos.getTask(taskId)!;
    const ask = this.workflows
      .get(taskId)
      ?.jobs?.find((entry) => entry.id === jobId)
      ?.asks?.find((entry) => entry.id === askId);
    if (!ask || ask.answer)
      throw new HarnessError("INTERACTION_ALREADY_RESOLVED", "This is no longer waiting for you.");
    // The same meanings as an agent's site question (siteAnswer): the task, the project, or no.
    const allow = ["once", "task", "always"].includes(action);
    if (action === "always" || action === "always_deny")
      this.repos.addPermissionRule(
        task.projectId,
        normalizeRule(
          { kind: "site", value: ask.site, action: action === "always" ? "allow" : "deny" },
          this.config.dataDir,
        ),
      );
    this.workflows.mutate(taskId, run.generation, (value) => {
      const record = value.jobs
        ?.find((entry) => entry.id === jobId)
        ?.asks?.find((entry) => entry.id === askId);
      if (record) record.answer = allow ? "allow" : "deny";
      if (action === "task")
        value.sandboxGrants = [
          ...new Set([...(value.sandboxGrants ?? []), ask.local ? ask.site : INTERNET]),
        ];
      value.accessAnswers = [
        ...(value.accessAnswers ?? []),
        {
          at: new Date().toISOString(),
          access: [{ kind: "site", value: ask.site }],
          answer: JOB_ASK_ANSWERS[action] ?? action,
        },
      ];
    });
    this.event(taskId, "job_permission_answered", { jobId, askId, site: ask.site, action });
    // The running job gets the answer now, not at the next look.
    this.syncJobAccess(taskId, jobId);
    return this.core.get(taskId)!;
  }
  /**
   * When the next check-in on a running job is due, counted from its start: after 15 and 30
   * minutes, an hour, then every hour (`count` check-ins were done before).
   */
  jobCheckInMs = (count: number): number => {
    // For trying it out: KITH_JOB_CHECK_IN_MINUTES="2,4" checks in after 2 and 4 minutes, then
    // every 4.
    const own = (process.env.KITH_JOB_CHECK_IN_MINUTES ?? "")
      .split(",")
      .map(Number)
      .filter((minutes) => minutes > 0);
    if (own.length) return (own[count] ?? own.at(-1)! * (count - own.length + 2)) * 60_000;
    return ([15, 30, 60][count] ?? 60 * (count - 1)) * 60_000;
  };
  /**
   * A job that hangs never ends, so its owner would never be woken. At each check-in time the
   * waiting owner (the worker, or the lead's own step) is woken with the end of the log and how
   * much it grew; it judges: progressing (it ends its turn and waits again), or stuck (it stops
   * the job and starts it again). Kith never stops a job itself.
   */
  private checkIn(taskId: string, jobId: string, output: string) {
    const run = this.core.get(taskId);
    const state = this.workflows.get(taskId);
    const job = state?.jobs?.find((entry) => entry.id === jobId);
    if (!run || !state || !job || !["waiting_workers", "working"].includes(run.phase)) return;
    const count = job.checkIns ?? 0;
    const running = Date.now() - Date.parse(job.startedAt);
    if (running < this.jobCheckInMs(count)) return;
    const worker = state.workers.find((entry) => entry.input.id === job.workerId);
    // Only an owner that waits is woken; one in its turn is looking at the job already.
    if (worker ? worker.waitingJob !== jobId : state.leadWaitingJob !== jobId) return;
    const logFile = join(job.folder, "output.log");
    const size = existsSync(logFile) ? statSync(logFile).size : 0;
    const grew = Math.max(0, size - (job.checkedSize ?? 0));
    const minutes = Math.max(1, Math.round(running / 60_000));
    const end = output.trim();
    const note = `Kith note: check-in on your job ${job.id} ("${job.name}"), running for about ${minutes} minute${minutes === 1 ? "" : "s"}. Its log grew by ${grew} bytes since ${count ? "the last check-in" : "it started"}.${end ? ` The end of its log:\n${end.slice(-3000)}` : " It has printed nothing."}\nIts full log is ${logFile}. If it is progressing, end your turn (say you are waiting for the job): Kith wakes you when it ends. If it is stuck, stop it with {"kind":"job_stop","id":"${job.id}"} and start it again, from its latest save if it has one.`;
    this.workflows.mutate(taskId, run.generation, (value) => {
      const record = value.jobs?.find((entry) => entry.id === jobId);
      if (!record) return;
      record.checkIns = count + 1;
      record.checkedAt = new Date().toISOString();
      record.checkedSize = size;
      const owner = value.workers.find((entry) => entry.input.id === record.workerId);
      if (owner) {
        owner.waitingJob = null;
        value.resumeNotes = { ...value.resumeNotes, [owner.input.id]: note };
      } else {
        value.leadWaitingJob = null;
        value.resumeNotes = { ...value.resumeNotes, [record.workerId]: note };
      }
    });
    this.event(taskId, "job_check_in", { jobId, count: count + 1, minutes, grew });
    this.workflows.enqueue(taskId);
    void this.pump();
  }
  private endJob(
    taskId: string,
    jobId: string,
    state: "exited" | "stopped" | "lost",
    files = readJob(""),
    /** The owner stopped it itself in its turn: it needs no note about that. */
    byOwner = false,
  ) {
    const run = this.core.get(taskId);
    const current = this.workflows.get(taskId);
    const job = current?.jobs?.find((entry) => entry.id === jobId);
    if (!run || !job || job.state !== "running") return;
    const exitCode = files.status?.exitCode ?? null;
    const minutes = Math.max(1, Math.round((Date.now() - Date.parse(job.startedAt)) / 60_000));
    const how =
      state === "stopped"
        ? "was stopped by the user"
        : state === "lost"
          ? "stopped unexpectedly (Kith could not see it end; the machine may have restarted)"
          : `finished with exit code ${exitCode}`;
    const output = files.output.trim();
    const note = `Kith note: your job ${job.id} ("${job.name}") ${how} after about ${minutes} minute${minutes === 1 ? "" : "s"}.${output ? ` The end of its output:\n${output.slice(-3000)}` : ""}\nIts full log is ${join(job.folder, "output.log")}: read it with a command (for example grep or tail) when the end above isn't enough. Files it wrote are in your folder. Check the result and send your report, or start the job again if it needs another run.`;
    let woke = false;
    this.workflows.mutate(taskId, run.generation, (value) => {
      const record = value.jobs?.find((entry) => entry.id === jobId);
      if (!record) return;
      record.state = state;
      record.exitCode = exitCode;
      record.endedAt = new Date().toISOString();
      const worker = value.workers.find((entry) => entry.input.id === record.workerId);
      const stillRunning = value.jobs?.some(
        (entry) => entry.workerId === record.workerId && entry.state === "running",
      );
      if (byOwner) return;
      if (worker?.waitingJob && !stillRunning) {
        worker.waitingJob = null;
        value.resumeNotes = { ...value.resumeNotes, [worker.input.id]: note };
        woke = true;
      } else if (worker && !stillRunning)
        // Ended while its worker is still in its turn: told at its next session.
        value.resumeNotes = { ...value.resumeNotes, [worker.input.id]: note };
      else if (!worker && !stillRunning) {
        // The lead's own step (an implementation turn started it): told when that turn resumes.
        value.resumeNotes = { ...value.resumeNotes, [record.workerId]: note };
        if (value.leadWaitingJob === jobId) {
          value.leadWaitingJob = null;
          woke = true;
        }
      }
    });
    this.event(taskId, "job_ended", { jobId, state, exitCode, woke });
    if (woke) {
      this.workflows.enqueue(taskId);
      void this.pump();
    }
  }
  /** Stop one job (the user's Stop): its worker, if waiting, is woken and told. */
  stopJob(taskId: string, jobId: string, byOwner = false) {
    const job = this.workflows.get(taskId)?.jobs?.find((entry) => entry.id === jobId);
    if (!job) throw new HarnessError("NOT_FOUND", "Job not found.");
    if (job.state !== "running") return job;
    stopJobProcess(job.folder);
    this.endJob(taskId, jobId, "stopped", readJob(job.folder, 3000), byOwner);
    return this.workflows.get(taskId)!.jobs!.find((entry) => entry.id === jobId)!;
  }
  /** A task's jobs with their live state and the end of their output (the worker card). */
  jobs(taskId: string) {
    return (this.workflows.get(taskId)?.jobs ?? []).map((job) => {
      const files = readJob(job.folder, 6000);
      return {
        ...job,
        output: files.output,
        live: files.status ?? null,
      };
    });
  }
  /** Part of one job's full log, for the page's Jobs list (see readJobLog). */
  jobLog(taskId: string, jobId: string, range: { before?: number; after?: number }) {
    const job = this.workflows.get(taskId)?.jobs?.find((entry) => entry.id === jobId);
    if (!job) throw new HarnessError("NOT_FOUND", "Job not found.");
    return readJobLog(job.folder, { ...range, complete: job.state !== "running" });
  }
  async stop(taskId: string, cancel = false, discard = false) {
    const run = this.requireRun(taskId);
    if (run.phase === "done")
      throw new HarnessError("INVALID_STATE_TRANSITION", "This task is already closed.");
    const result = cancel
      ? this.core.cancelExecution(taskId, run.generation, run.revision)
      : this.core.fenceForRecovery(
          taskId,
          run.generation,
          run.revision,
          run.phase === "paused" ? undefined : "paused",
        );
    this.workflows.dequeue(taskId);
    this.held.delete(taskId);
    // Cancelling ends the task's jobs; pausing leaves them running (a training run goes on).
    const endedJobs = cancel
      ? (this.workflows.get(taskId)?.jobs ?? []).filter((job) => job.state === "running")
      : [];
    for (const job of endedJobs) stopJobProcess(job.folder);
    this.stopTaskHelper(
      taskId,
      cancel
        ? "Helper agent stopped: the task was cancelled."
        : "Helper agent stopped: the task was paused.",
    );
    const executions = [...this.executions.values()].filter((entry) => entry.taskId === taskId);
    for (const execution of executions) {
      execution.controller.abort();
      for (const question of execution.pending.values())
        question.resolve({ response: "reject", message: SESSION_ENDED });
      if (execution.handle) await this.runner.close(execution.handle);
    }
    await Promise.all(executions.map((execution) => execution.job));
    const state = this.workflows.get(taskId)!;
    const stopped = state.workers.filter((worker) => worker.dispatchState === "running");
    for (const worker of stopped) worker.dispatchState = cancel ? "cancelled" : "blocked";
    for (const step of state.plan)
      if (step.status === "running") step.status = cancel ? "blocked" : "pending";
    if (cancel) delete state.sessionRestarts;
    else delete state.sessionRestarts?.supervisor;
    // The jobs cancelling ended are recorded as stopped with the task: nothing watches them now.
    const endedAt = new Date().toISOString();
    for (const job of state.jobs ?? [])
      if (endedJobs.some((ended) => ended.id === job.id) && job.state === "running") {
        job.state = "stopped";
        job.endedAt = endedAt;
      }
    if (state.workspace && existsSync(state.workspace.path))
      state.workspace.fingerprint = await this.workspace
        .fingerprint(state.workspace.path, state.workspace.vcs)
        .catch(() => state.workspace!.fingerprint);
    this.workflows.transaction(() => {
      // Running attempts end here; the next start replaces them.
      for (const worker of stopped)
        this.workflows.reportAttempt(taskId, worker, cancel ? "cancelled" : "interrupted");
      if (cancel) this.workflows.leadInbox.dropOpen(taskId);
      else this.workflows.leadInbox.releaseAll(taskId, "pause");
      // Cancelling closes the lead's questions; pausing keeps them (an answer resumes the task).
      if (cancel) closeQuestions(state, new Date().toISOString());
      this.workflows.save(taskId, state);
    });
    if (discard) {
      // Restore while the folder is still this task's, so no other task starts on it meanwhile.
      const paths = await this.workspace.discard(taskId, state.workspace!);
      this.repos.transitionTask(taskId, ["cancelled"], "cancelled", {
        lastResultSummary:
          "Folder restored. Your project folder is back to how it was before this task started.",
      });
      this.event(taskId, "in_place_changes_discarded", {
        paths: paths.slice(0, 200),
      });
    }
    if (cancel) this.workflows.releaseTask(taskId);
    else
      this.taskStatus(
        taskId,
        "interrupted",
        "Paused. Work, approvals, and execution evidence are preserved.",
      );
    this.event(taskId, cancel ? "workflow_cancelled" : "workflow_paused", {
      workspacePreserved: true,
    });
    return result;
  }
  async requestReview(taskId: string, generation: number, revision: number) {
    const run = this.requireRun(taskId);
    if (
      run.generation !== generation ||
      run.revision !== revision ||
      this.workflows.get(taskId)?.completion?.status !== "review" ||
      this.isActive(taskId)
    )
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Independent verification and completion assessment must settle before review.",
      );
    return run;
  }
  recover(): void {
    if (this.executions.size)
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Cannot reconcile while this coordinator owns live execution.",
      );
    this.recovered = false;
    this.workflows.clearDeadSlots();
    for (const run of this.core.list()) {
      for (const message of this.conversations.listStreaming(run.taskId))
        this.transcript.finishAssistant(message.id, "interrupted");
      if (["cancelled", "failed", "done"].includes(run.phase)) continue;
      const state = this.workflows.get(run.taskId);
      if (!state) continue;
      // Phase 1 startup rule: a turn that was being read when Kith stopped is read again.
      this.workflows.transaction(() => {
        this.workflows.leadInbox.releaseAll(run.taskId, "restart_recovery");
        if (state.sessionRestarts?.supervisor) {
          delete state.sessionRestarts.supervisor;
          this.workflows.save(run.taskId, state);
        }
      });
      if (run.phase === "awaiting_review") {
        if (this.workflows.leadInbox.queued(run.taskId).length) this.workflows.enqueue(run.taskId);
        continue;
      }
      if (state.completion?.kind === "already_satisfied" && state.completion.status === "review") {
        this.workflows.enqueue(run.taskId);
        continue;
      }
      // A helper session does not survive a restart; questions still waiting stay in line.
      if (state.helpers.some((question) => question.status === "running")) {
        const at = new Date().toISOString();
        this.workflows.transaction(() => {
          for (const question of state.helpers)
            if (question.status === "running")
              failHelper(
                state,
                question.id,
                HELPER_RESTARTED,
                at,
                this.workflows.helperEnded(run.taskId),
              );
          this.workflows.save(run.taskId, state);
        });
      }
      // Questions still in line start again when slots allow.
      if (state.helpers.some((question) => question.status === "waiting"))
        this.queueHelper(run.taskId);
      if (!state.startedAt && this.repos.getTask(run.taskId)?.status === "draft") continue;
      if (
        run.phase === "awaiting_approval" &&
        !this.repos
          .listAttempts(run.taskId)
          .some((attempt) => ["starting", "running"].includes(attempt.state))
      )
        continue;
      // A task the user had paused stays paused: the restart does not interrupt it again.
      this.core.fenceForRecovery(
        run.taskId,
        run.generation,
        run.revision,
        run.phase === "paused" ? undefined : "interrupted",
      );
      this.workflows.dequeue(run.taskId);
      const interrupted = state.workers.filter((worker) => worker.dispatchState === "running");
      for (const worker of interrupted) worker.dispatchState = "blocked";
      for (const step of state.plan) if (step.status === "running") step.status = "pending";
      this.workflows.transaction(() => {
        for (const worker of interrupted)
          this.workflows.reportAttempt(run.taskId, worker, "interrupted");
        this.workflows.save(run.taskId, state);
      });
      this.taskStatus(
        run.taskId,
        "interrupted",
        "Paused because Kith restarted. Resume to continue.",
      );
      for (const attempt of this.repos.listAttempts(run.taskId)) {
        this.repos.markInteractionsStale(attempt.id);
        if (["starting", "running"].includes(attempt.state))
          this.repos.updateAttempt(attempt.id, {
            state: "interrupted",
            endedAt: new Date().toISOString(),
          });
      }
      for (const session of this.conversations.listSessions(run.taskId))
        if (session.state === "active")
          this.conversations.updateSession(session.id, {
            state: "interrupted",
            closedAt: new Date().toISOString(),
          });
    }
    this.recovered = true;
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    clearInterval(this.jobWatch);
    this.jobWatch = undefined;
    while (this.pumping) await new Promise((resolve) => setTimeout(resolve, 10));
    for (const taskId of new Set([...this.executions.values()].map((entry) => entry.taskId))) {
      if (this.core.get(taskId)?.phase !== "done") await this.stop(taskId);
    }
    const finishing = [...this.executions.values()];
    for (const execution of finishing) execution.controller.abort();
    await this.runner.shutdown();
    await Promise.all(finishing.map((execution) => execution.job));
    this.workflows.release(this.ownerId);
  }
}

function timeLimitMessage(limitMs: number): string {
  const seconds = Math.max(1, Math.round(limitMs / 1000));
  const minutes = Math.round(limitMs / 60000);
  const amount =
    limitMs < 60000
      ? `${seconds} second${seconds === 1 ? "" : "s"}`
      : minutes >= 60 && minutes % 60 === 0
        ? `${minutes / 60} hour${minutes === 60 ? "" : "s"}`
        : `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `${TIME_LIMIT_PREFIX} agents worked on this task for ${amount}. Your work is kept. Resume to give it another ${amount}.`;
}

const TIME_LIMIT_PREFIX = "Time limit reached:";
/** Whether the task was stopped by its time limit (including the wording before this release). */
function stoppedByTimeLimit(blocker: string | null | undefined): boolean {
  return (
    !!blocker &&
    (blocker.startsWith(TIME_LIMIT_PREFIX) ||
      blocker.startsWith("Task execution deadline exhausted"))
  );
}

/** One job's identity within a scheduling pass. */
function jobKey(job: Job): string {
  return `${job.kind}:${"workerId" in job ? job.workerId : "stepId" in job ? job.stepId : ""}`;
}

function startRequest(
  text: string,
  attachmentIds: readonly string[],
  pages?: TaskAttachmentPages,
  pageComments?: TaskPageComments,
) {
  // Comments on a task's page: their own action, so a reused request id with other content fails.
  if (pageComments)
    return { action: "page_comments", payload: JSON.stringify([text, pageComments]) };
  return attachmentIds.length
    ? {
        action: "start_with_attachments",
        payload: JSON.stringify([text, attachmentIds.map((id) => [id, pages?.[id] ?? null])]),
      }
    : { action: "start", payload: text };
}
