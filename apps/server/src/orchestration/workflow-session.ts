import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RuntimeAdapterContext } from "@kith/adapter-contract";
import {
  type AccessSubject,
  HarnessError,
  type InteractionResponse,
  LeadCommandSchema,
  loosens,
  type PermissionCommand,
  type PermissionLevel,
  type PermissionRule,
  piModelArg,
  runtimeProviderInfo,
  StructuredWorkerReportSchema,
  siteLabel,
} from "@kith/contracts";
import { TASK_PAGE_NOTE, type TaskPageCaller } from "../pages/task-pages.js";
import { hostMatches, jobSiteDecision } from "../sandbox/host-rules.js";
import { readJob, startJob } from "../sandbox/jobs.js";
import { wallReads } from "../sandbox/sandbox-manager.js";
import {
  type CheckSandboxRequest,
  checkSandboxOptions,
  internetOpen,
  SESSION_ENDED,
  taskAccess,
} from "../sandbox/session-preparation.js";
import { cleanLegacyTaskFiles } from "../services/legacy-task-files.js";
import {
  attachmentVision,
  type DocumentImage,
  readAttachmentCommand,
  SessionAttachments,
} from "../services/session-attachments.js";
import { SkillsService } from "../services/skills-service.js";
import { taskPageDraftsDir } from "../services/task-files.js";
import { recordActivity } from "../services/transcript-service.js";
import { separatedText } from "../util/separated-text.js";
import { criteriaPrompt, parseCriteria } from "./acceptance-criteria.js";
import { describeTool, isKithControlTool, toolCommand } from "./activity.js";
import {
  type CommandBridge,
  CommandError,
  isBridgeApproval,
  isOwnedReadRequest,
  openCommandBridge,
} from "./command-bridge.js";
import {
  availableRequests,
  classifyCommand,
  listedRequests,
  NOT_UNDERSTOOD_LIMIT,
  notUnderstood,
  request,
  requestsForTool,
  requestsSection,
} from "./command-requests.js";
import type { Execution, TaskCoordinator } from "./coordinator.js";
import {
  HELPER_COLLECT_FIRST,
  HELPER_NOT_COLLECTED,
  type HelperCaller,
  helperCommand,
  helperInstructions,
  helperOutstanding,
  knownAnswers,
  leadAsker,
  performHelper,
  workerHelper,
} from "./helpers.js";
import { dropInapplicable, leadAnswerSchema, parseLeadAnswer } from "./lead-answer-schema.js";
import { leadTurnLabel } from "./lead-inbox.js";
import {
  conflictedPredecessor,
  finishKithMerge,
  inMerge,
  startKithMerge,
} from "./merge-conflicts.js";
import {
  autoDecision,
  FOLDER_RESPONSES,
  fileGrants,
  folderAnswer,
  foldersOfRequest,
  hiddenTaskSecrets,
  liveReadGrants,
  normalizeRule,
  readRefusal,
  sessionWall,
  taskFileRules,
} from "./permission-gate.js";
import { ignoredFiles } from "./produced-files.js";
import { projectChecksText } from "./project-checks.js";
import { needsProtectedDecision, protectedFilesMessage } from "./protected-files.js";
import { createSessionGit, removeSessionGit, takeIn } from "./session-git.js";
import { levelChangeNote, limitsNote, readOnlyGate, sessionLimits } from "./session-limits.js";
import {
  BLOCKER_FORMAT,
  BLOCKER_KINDS_TEXT,
  neverOpenedNote,
  noProgressStop,
  type StepStop,
  stepStop,
} from "./step-blockers.js";
import {
  commandPaths,
  commandSecretFiles,
  commandText,
  EDITS,
  folderOf,
  hiddenSecret,
  inSecretScan,
  inTask,
  requestPaths,
  resolveFrom,
  type WallReads,
  wallHides,
} from "./task-paths.js";
import { type UsageLimit, usageLimitOf } from "./usage-limit.js";
import {
  isPlain,
  leadJobOwner,
  taskFolders,
  type WorkerRecord,
  type WorkflowState,
} from "./workflow-store.js";
import { type KeptResult, WorkspaceSafetyError } from "./workflow-workspace.js";
import { trackedChanges } from "./workspace-changes.js";

/** Turns a worker may continue without reporting, each only after one that ran something. */
const WORKER_CONTINUATIONS = 20;
const WORKER_CONTINUE_NOTE =
  "Kith note: your turn ended, but you have not sent your report, so the step is still open. If a job you started is still running, check on it and wait for it to finish. Continue the step, and send your report when it is done.\n";
/** Invalid lead answers in a row before Kith stops and asks the user. */
const LEAD_ANSWER_LIMIT = 5;
const LEAD_ANSWER_RETRIES = LEAD_ANSWER_LIMIT - 1;
/** In-turn corrections of a rejected command; separate from Max retries (real rework). */
const LEAD_FORMAT_RETRIES = 3;
const MISSING_TOOL_RECOVERY =
  "If a tool is missing, set it up the way the project expects (its documented or local setup), within your folder and permissions and never with admin rights, then rerun what needed it. If you still can't, report missing_tool with the error.";

/** The worker report format, with what each blocker kind means. */
const REPORT_FORMAT = `{"outcome":"done|partial|failed|blocked","summary":"what changed","checks":[{"command":"actual command","result":"passed|failed|skipped"}],"blockers":[${BLOCKER_FORMAT}]}. Blockers say what stopped you: ${BLOCKER_KINDS_TEXT} Leave blockers empty when nothing stopped you.`;

// How a Kith job works, as facts the agent can act on (one place: jobs.ts and job-host.ts do it).
const JOB_NOTE =
  'Long commands run as Kith jobs. For a command that may take longer than a few minutes (training, a long build or download), send {"kind":"job","command":"<shell command>","name":"<short name>"} the same way as your report, then end your turn. Kith runs it in your sandbox for as long as it takes, with the task\'s permissions as they are at each moment. The user watches what it prints, live, and Kith keeps it as the job\'s log. A new website it reaches is asked of the user while it runs; a folder or file it may not use fails as in your own commands. Kith wakes you when it ends, with its exit code, the end of the log and the log\'s path; then check the result and report. A job can be stopped by the user, a crash or a restart, so a long job should be able to continue from where it was. While it runs, Kith wakes you now and then to check it: if it is stuck, stop it with {"kind":"job_stop","id":"<id>"} and start it again; if it is fine, end your turn.';
/**
 * The key of an agent's page drafts folder: "lead" for every session in the task's own folder,
 * and one per worker assignment (its id is the lead's text, so a hash of it).
 */
function draftsAgent(workerId: string | undefined): string {
  return workerId
    ? `w-${createHash("sha256").update(workerId).digest("hex").slice(0, 16)}`
    : "lead";
}

export async function performSession(host: TaskCoordinator, execution: Execution): Promise<void> {
  const { taskId, generation, role, workerId } = execution;
  if (role === "integration") {
    await host.integrate(execution);
    return;
  }
  if (role === "verification") {
    await host.verify(execution);
    return;
  }
  // A helper agent is read-only and answers one question; it never touches the task's plan.
  if (role === "helper") {
    await performHelper(host, execution);
    return;
  }
  const task = host.repos.getTask(taskId)!;
  const project = host.repos.getProject(task.projectId)!;
  const hideSecretFiles = project.hideSecretFiles;
  execution.hideSecretFiles = hideSecretFiles;
  let state = host.workflows.get(taskId)!;
  const policy = host.core.get(taskId)!.policy;
  await host.workspace.verify(state);
  if (!host.current(execution)) return;
  let cwd = state.workspace!.path;
  if (state.workspace!.kind === "project") {
    if (!host.workflows.acquire(`workspace:${cwd}`, taskId, `checkout:${taskId}`))
      throw new Error("Project checkout is owned by another task.");
    if (
      (await host.workspace.fingerprint(cwd, isPlain(state.workspace!))) !==
      state.workspace!.fingerprint
    )
      throw new Error(
        "Project checkout changed outside this task. Automation stopped; changes were preserved.",
      );
  }
  let worker: WorkerRecord | null = null;
  /** The agent whose login ran out right before this attempt, when Kith handed the step over. */
  let switchedFrom: string | null = null;
  if (workerId) {
    worker = state.workers.find((entry) => entry.input.id === workerId)!;
    if (!host.agents.enabled(task.projectId).some((agent) => agent.id === worker!.input.agentId))
      throw new Error("Assigned worker is no longer enabled.");
    // Before a new attempt takes over the replaced attempt's folder or keeps its leftovers: that
    // attempt's jobs stop, so nothing it started writes into work another attempt now owns.
    const creating = !worker.worktreePath;
    const replaced = state.workers.find(
      (entry) => entry.input.id === worker!.input.supersedesAssignmentId,
    );
    // A merge-conflict replacement keeps today's behaviour: the replaced attempt's jobs go on.
    const stops =
      creating && replaced && replaced.integration?.state !== "conflicted"
        ? await stopJobsOf(host, taskId, replaced.input.id)
        : { stopped: [], running: [] };
    if (stops.stopped.length) worker.stoppedJobs = stops.stopped;
    await host.workspace.worker(task, project, state, worker, stops.running);
    if (creating && worker.leftoversNotKept)
      host.event(taskId, "rework_leftovers_not_kept", {
        workerId: worker.input.id,
        from: worker.input.supersedesAssignmentId,
        ...worker.leftoversNotKept,
      });
    if (!host.current(execution)) return;
    // The step was handed to this agent after its previous attempt began: tell it so below.
    const handoff = worker.agentSwitches?.at(-1);
    // A switch before the first agent ever started leaves nothing to continue: no note.
    if (
      handoff &&
      handoff.started !== false &&
      (!worker.startedAt || handoff.at > worker.startedAt)
    )
      switchedFrom = handoff.from;
    // Root preparation cannot run concurrently with another state mutation; merge only this worker's intent.
    host.workflows.mutate(taskId, generation, (value) => {
      const index = value.workers.findIndex((entry) => entry.input.id === workerId);
      value.workers[index] = worker!;
      value.workers[index]!.dispatchState = "running";
      value.workers[index]!.startedAt = new Date().toISOString();
      for (const step of value.plan)
        if (worker!.input.stepIds?.includes(step.id)) step.status = "running";
    });
    cwd = worker.worktreePath!;
    if (!host.workflows.acquire(`writer:${cwd}`, taskId, execution.id))
      throw new Error("Worker workspace already has a writer.");
  }
  // The user's own checkout (an in-place task): its Git config is never changed.
  const inPlace = state.workspace!.kind === "project" && cwd === state.workspace!.path;
  // The lead plans and reviews with its skills; the lead doing a step, and workers, work with
  // the worker skills. Kith's copies are in its data folder, never in the task's folder: the
  // session reads its role's folder and its prompt lists just those skills, by full path.
  const skillRole = role === "supervisor" ? "lead" : "worker";
  const roleSkills = host.skills.provisionTask(taskId, skillRole);
  const skills = SkillsService.promptSection(
    roleSkills,
    skillRole === "lead" ? "planning" : "doing",
  );
  // Where this agent writes its page drafts, in Kith's data folder: the lead (and a step done in
  // the task's own folder) shares one, each worker has its own, as each had its own folder.
  const drafts = taskPageDraftsDir(host.config.dataDir, taskId, draftsAgent(workerId ?? undefined));
  mkdirSync(drafts, { recursive: true, mode: 0o700 });
  // What an earlier Kith wrote into this folder (skill copies, `.kith/`, exclude lines) goes.
  try {
    await cleanLegacyTaskFiles(cwd, { inPlace, drafts });
  } catch (error) {
    host.core.database.log.warn("Could not take an earlier Kith's files out of the task's folder", {
      taskId,
      folder: cwd,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // A step that brings in another branch: Kith starts the merge itself, so the agent never
  // needs Git permissions (a sandboxed agent cannot write the repository's Git metadata).
  const mergeStep =
    role === "supervisor"
      ? undefined
      : state.plan.find(
          (step) =>
            step.mergeFrom &&
            (worker ? worker.input.stepIds?.includes(step.id) : step.id === state.stepId),
        );
  // An attempt that resolves a merge conflict starts with the conflicted result merged in.
  const conflicted = worker ? resolvableConflict(state, worker) : undefined;
  // Another agent's attempt on a kept result built on older task code: merged in the same way.
  const mergeFrom =
    mergeStep?.mergeFrom ??
    conflicted?.sourceSha ??
    (worker?.rework?.merge ? (worker.rework.sha ?? undefined) : undefined);
  // A no-VCS task has no Git to merge anything with: the merge a step named simply does not
  // happen (the plan should not name one).
  const mergeNote =
    mergeFrom && !isPlain(state.workspace!)
      ? await startKithMerge(host.workspace.git, cwd, mergeFrom, host.repos.gitWriteLevel(taskId))
      : "";
  const selection = host.agents.modelAccess.resolve(
    host.selection(taskId, workerId),
    task.projectId,
  );
  const validation = await host.agents.validateSelection(selection);
  if (!validation.ok) throw new Error(validation.messages.join(" "));
  if (!host.current(execution)) return;
  const contextKey = workerId ? `worker:${workerId}` : role;
  // This session continues one that Kith ended (folders allowed, or the permission level
  // changed): its uncommitted changes are its own in-progress work, not a dirty start.
  const restartedFor = sessionRestartFor(state, contextKey, workerId, generation);
  /** Secret files the user allowed once from a stop: readable until a writing session used them. */
  const readOnceFromStop = (state.readOnceNext ?? []).map((file) => resolve(cwd, file));
  /** The project's saved rules and the secret files allowed for this task. */
  const projectRules = () => [
    ...host.repos.getPermissionRules(project.id),
    ...taskFileRules(host.workflows.get(taskId)!.fileReadGrants),
  ];
  if (
    !restartedFor &&
    role === "implementation" &&
    policy.allowMultipleAgents &&
    // In the project folder the user's own changes are there by design (phase 3).
    host.workflows.get(taskId)!.workspace?.kind !== "project" &&
    (await trackedChanges(host.workspace.git, cwd))
  )
    throw new Error(
      "Lead implementation requires a clean integration workspace before an internal checkpoint. Existing changes were preserved.",
    );
  const baseline = await host.workspace.fingerprint(cwd, isPlain(state.workspace!));
  if (!host.current(execution)) return;
  // A writing session records the level it starts under (the lead's planning turns are always
  // read-only): Kith's git writes and the timeline use it, and the agent hears of a change.
  const writes = role !== "supervisor";
  const previousLevel = writes
    ? host.repos.turnLevels(taskId).findLast((turn) => turn.workerId === (workerId ?? null))?.level
    : undefined;
  const attempt = host.repos.createAttempt({
    taskId,
    subtaskId: workerId,
    runtime: selection.runtime,
    model: selection.model,
    profileId: selection.profileId,
    state: "starting",
    permissionLevel: writes ? policy.permissionLevel : null,
  });
  // Execution identity is the native attempt ID for persisted permissions and tool events.
  const attemptId = attempt.id;
  if (workerId) execution.workerAttemptId = attemptId;
  if (workerId)
    host.workflows.mutate(taskId, generation, (value) => {
      const entry = value.workers.find((candidate) => candidate.input.id === workerId)!;
      entry.attemptId = attemptId;
      entry.attemptedAgentIds.push(entry.input.agentId);
      host.workflows.recordWorkerStarted(taskId, entry);
    });
  const turnLevel = policy.permissionLevel;
  const kind = role === "supervisor" ? "planning" : "writing";
  /** The session's limits under the task's level now: what Kith enforces and tells the agent. */
  const limitsNow = () => sessionLimits(host.core.get(taskId)!.policy.permissionLevel, kind);
  const limits = sessionLimits(turnLevel, kind);
  /**
   * Whether this session commits its own work (design 2026-12-06): a writing session in Kith's
   * own folder (a worker's, or the task's for the lead's own step). Not in the user's checkout,
   * not for a step that finishes a merge Kith started (Kith commits that merge), and never in a
   * no-VCS task: there is no repository to commit to.
   */
  const commitsOwnWork =
    !limits.readOnly &&
    !mergeFrom &&
    !isPlain(state.workspace!) &&
    (workerId !== null || state.workspace!.kind === "isolated");
  // An earlier session of this step that never ended normally (Kith restarted, the session
  // crashed) may have committed in its own Git folder: those commits are the step's, taken in
  // before this session starts, so a restart loses nothing.
  if (commitsOwnWork) {
    const latest = host.workflows.get(taskId)!;
    const earlier = workerId
      ? latest.workers.find((entry) => entry.input.id === workerId)?.sessionGit
      : latest.leadSessionGit;
    if (earlier && existsSync(earlier.dir) && !(await inMerge(host.workspace.git, cwd))) {
      const taken = await takeIn(
        host.workspace.git,
        { ...earlier, worktree: cwd },
        `${taskId}-${workerId ?? "lead"}-earlier`,
        limits.taskLevel,
      );
      if (taken.kind === "commits")
        await host.workspace.git.runOrThrow(cwd, ["reset", "-q", "--mixed", taken.head]);
      if (taken.kind === "refused")
        host.event(taskId, "session_commits_refused", {
          attemptId,
          workerId,
          reason: taken.reason,
        });
      removeSessionGit(earlier);
    }
  }
  /** The commit the session started from, when it commits its own work. */
  const sessionStart = commitsOwnWork
    ? (await host.workspace.git.runOrThrow(cwd, ["rev-parse", "HEAD"])).trim()
    : null;
  /** New files already there when it started (left by an earlier step or a check): not its own. */
  const untrackedAtStart = new Set(
    sessionStart ? (await host.workspace.git.uncommittedSince(cwd, sessionStart)).untracked : [],
  );
  /** Below Full its Git is a folder of its own (the sandbox may not write the repository's). */
  let sessionGitDir: string | undefined;
  if (commitsOwnWork && limits.taskLevel !== "full") {
    const dir = join(host.config.dataDir, "session-git", taskId, attemptId);
    const own = await createSessionGit(host.workspace.git, { dir, worktree: cwd });
    const record = { dir, start: own.start };
    host.workflows.mutate(taskId, generation, (value) => {
      if (workerId) value.workers.find((entry) => entry.input.id === workerId)!.sessionGit = record;
      else value.leadSessionGit = record;
    });
    if (worker) worker.sessionGit = record;
    sessionGitDir = dir;
  } else if (worker) {
    worker.sessionGit = null;
    host.workflows.mutate(taskId, generation, (value) => {
      value.workers.find((entry) => entry.input.id === workerId)!.sessionGit = null;
    });
  }
  /** Whether this session was already told it reported without committing (once only). */
  let uncommittedAsked = false;
  /**
   * New files left uncommitted when the session made no commit at all (its own Git folder, or the
   * folder's at Full); empty when it committed anything.
   */
  const forgottenFiles = async (): Promise<string[]> => {
    try {
      const git = host.workspace.git;
      if (!sessionStart) return [];
      // Committed in the folder's own Git (at Full, where there is no sandbox).
      if ((await git.runOrThrow(cwd, ["rev-parse", "HEAD"])).trim() !== sessionStart) return [];
      if (sessionGitDir) {
        const taken = await takeIn(
          git,
          { dir: sessionGitDir, worktree: cwd, start: sessionStart },
          `${taskId}-${attemptId}-check`,
          limits.taskLevel,
        );
        if (taken.kind !== "none") return [];
      }
      return (await git.uncommittedSince(cwd, sessionStart)).untracked.filter(
        (path) => !untrackedAtStart.has(path),
      );
    } catch {
      return [];
    }
  };
  const permissionChangeNote = previousLevel ? levelChangeNote(previousLevel, limits) : "";
  const agentName = (id: string) =>
    host.agents.enabled(task.projectId).find((agent) => agent.id === id)?.name ?? id;
  const name = workerId
    ? worker!.input.agentId === policy.leadAgentId
      ? `${agentName(worker!.input.agentId)} (lead) · ${workerId}`
      : `${agentName(worker!.input.agentId)} · ${workerId}`
    : role === "supervisor"
      ? "Lead · Supervisor"
      : "Lead";
  const writingMessageId =
    role === "supervisor"
      ? null
      : host.transcript.startAssistant(
          taskId,
          null,
          attemptId,
          `workflow:${attemptId}`,
          workerId ? worker!.input.agentId : policy.leadAgentId,
          name,
        ).id;
  execution.messageId = writingMessageId;
  if (role === "supervisor")
    execution.leadChat = { attemptId, activity: [], reasoning: "", narration: "", accepted: false };
  const developerInstructions = [
    project.harnessInstructions,
    "Kith owns orchestration. Do not spawn subagents, create external tasks, push, merge, reset, clean, stash, or switch branches. Work in the supplied workspace.",
    isPlain(state.workspace!)
      ? "You work directly in the user's folder. Where there is a Git repository (this folder or a folder inside it) you may use Git to look: status, diff, log. Do not commit, push, reset, stash or switch branches unless the task asks for it. Kith keeps no copy: your changes are the result as they are."
      : commitsOwnWork
        ? "Commit your work with git, as a developer would: `git add` only the files that are part of it (not caches, build output or logs), then `git commit` with a short message saying what you did. Commit before you report: what you leave uncommitted is not part of your result. Do not push, merge, reset, stash or switch branches."
        : mergeFrom
          ? "Kith commits this merge when you report; do not commit yourself."
          : "Kith creates internal worker commits; do not commit yourself.",
  ]
    .filter(Boolean)
    .join("\n");
  // Codex gets the command channel as a native tool (its sandbox blocks the socket). The tool
  // is registered when a thread starts, so threads from before it existed start fresh.
  // Below Full access the CLI runs in Kith's agent home, not the user's own folder.
  const agentHome = host.agentHome(selection, limits.taskLevel);
  let adapter: ReturnType<typeof host.adapter>;
  try {
    adapter = host.adapter(selection, agentHome);
  } catch (error) {
    if (agentHome) host.syncAgentHome(agentHome);
    throw error;
  }
  const nativeTool = adapter.supportsCommandTool === true;
  // A schema-constrained final message is a decision. applyDecision writes its readable
  // reply in the same transaction as the accepted command.
  const schemaAnswer = role === "supervisor" && adapter.supportsOutputSchema === true;
  const publishProgress = (text: string) => {
    if (writingMessageId) host.transcript.appendAssistant(writingMessageId, text);
    else if (execution.leadChat && !schemaAnswer && !commandApplied)
      execution.leadChat.narration = (execution.leadChat.narration + text).slice(-4000);
  };
  const contextIdentity = createHash("sha256")
    .update(
      JSON.stringify({
        taskId,
        role,
        cwd,
        selection,
        developerInstructions,
        ...(nativeTool ? { commandTool: "kith_command.v1" } : {}),
      }),
    )
    .digest("hex");
  const savedContext = state.nativeContexts?.[contextKey];
  const resumeSession =
    savedContext?.identity === contextIdentity && savedContext.session.cwd === cwd
      ? savedContext.session
      : undefined;
  let failed: string | null = null;
  let usageLimit: UsageLimit | null = null;
  let bridge: CommandBridge | null = null;
  let attachmentView: SessionAttachments | undefined;
  const controlCalls = new Set<string>();
  const pendingDocumentImages = new Map<string, DocumentImage>();
  const deliveredDocumentImages = new Set<string>();
  let commandApplied = false;
  /**
   * The lead's "ask the user" (request_human) waits here until its turn ends: a later decision
   * in the same turn replaces it (the lead corrected itself), so the user never sees a question
   * that is withdrawn. Applied once, when the turn ends (also when it ends early or fails).
   */
  let heldAsk: { object: Record<string, unknown>; input: unknown } | null = null;
  let applyHeldAsk = async () => {};
  let report: ReturnType<typeof StructuredWorkerReportSchema.parse> | null = null;
  /**
   * Why this session ends early so the same step resumes in a new one: folders the user just
   * allowed (its sandbox opens them), or a changed permission level (its sandbox and the
   * agent's approval mode are fixed for the running process).
   */
  let restart: { folders: string[]; stalls: number; readOnce: string[] } | null = null;
  /** Questions to the user still unanswered: a turn that fails meanwhile waits for them. */
  const unanswered = new Set<Promise<InteractionResponse>>();
  /** The task's level differs from this session's: restart at the next safe point. */
  let restartWanted = false;
  /** A tightened level does not wait for a safe point beyond this (a security change). */
  let restartDeadline: NodeJS.Timeout | undefined;
  /** Tool calls the agent has running now, by call id: a restart waits for them to finish. */
  const toolsRunning = new Map<string, string>();
  /** Tool calls the agent started in its current turn (a worker turn without them made no progress). */
  let toolCallsThisTurn = 0;
  const runningCommands = new Map<string, string | null>();
  const waitingForCommand = new Set<() => void>();
  const networkCommand = async () => {
    const known = () => [...runningCommands.values()].filter((entry): entry is string => !!entry);
    // The sandbox can ask before the provider says which command runs (or that one started).
    if (known().length === 0)
      await new Promise<void>((resolve) => {
        const ready = () => {
          clearTimeout(timeout);
          waitingForCommand.delete(ready);
          resolve();
        };
        const timeout = setTimeout(ready, 1000);
        waitingForCommand.add(ready);
      });
    // Several at once: the latest one started is the likeliest to have asked.
    return known().at(-1);
  };
  let deniedCommand: PermissionCommand | undefined;
  const withDeniedCommand = (stop: StepStop | null) => {
    if (stop && deniedCommand && ["permission", "missing_tool", "input"].includes(stop.action.kind))
      stop.action.permissionCommand = deniedCommand;
    return stop;
  };
  if (role === "worker") execution.workerTools = toolsRunning;
  /** The tightening deadline passed: the next chance restarts, running commands or not. */
  let deadlinePassed = false;
  /** The session was closed after its report was accepted (tightened level, or silence). */
  let endedEarly = false;
  /** End the turn here, keeping the accepted report, instead of restarting the step. */
  const endEarly = () => {
    endedEarly = true;
    setImmediate(() => {
      if (execution.handle) void host.runner.close(execution.handle);
    });
  };
  /** Restart now whatever runs (a tightened level past its deadline). */
  const forceRestart = () => {
    if (!restartWanted || restart || endedEarly) return;
    // Not open yet: restartIfSafe calls this again once it is.
    if (!execution.handle) return;
    if (commandApplied || heldAsk) return endEarly();
    restartWanted = false;
    restartNow();
  };
  /**
   * The session waits on the provider: no command of the agent runs and no question waits for
   * the user. A restart happens only then; silence counts only then.
   */
  const waitingOnProvider = () => toolsRunning.size === 0 && execution.pending.size === 0;
  execution.waitingOnProvider = waitingOnProvider;
  const restartIfSafe = () => {
    if (deadlinePassed) return forceRestart();
    if (!restartWanted || restart || commandApplied || !execution.handle || !waitingOnProvider())
      return;
    restartWanted = false;
    restartNow();
  };
  /** The provider sent something since this session (or its resume) began. */
  let heardFromProvider = false;
  /** Silent twice in a row: the task stops for the user. */
  let stalledOut = false;
  const providerLabel = runtimeProviderInfo(selection.runtime).label;
  /**
   * Nothing came from the provider for `turnSilenceMs` while the session waited on it: resume
   * the same conversation once; silent again with nothing in between, stop the task.
   */
  const stalled = () => {
    if (restart || stalledOut || endedEarly || !execution.handle) return;
    if (commandApplied || heldAsk) return endEarly();
    const stalls = heardFromProvider ? 1 : (restartedFor?.stalls ?? 0) + 1;
    host.event(taskId, "session_stalled", { attemptId, role, workerId, stalls });
    if (stalls >= 2) {
      stalledOut = true;
      setImmediate(() => {
        if (execution.handle) void host.runner.close(execution.handle);
      });
      return;
    }
    restartNow([], stalls);
  };
  /** Watches for provider silence while the session is open (started once it is). */
  let silenceWatch: NodeJS.Timeout | undefined;
  const watchSilence = () => {
    execution.silentSince = Date.now();
    silenceWatch = setInterval(
      () => {
        if (!execution.handle || restart || stalledOut || endedEarly) return;
        if (!waitingOnProvider()) execution.silentSince = Date.now();
        else if (Date.now() - (execution.silentSince ?? Date.now()) >= host.turnSilenceMs)
          stalled();
      },
      Math.max(20, Math.min(5000, host.turnSilenceMs / 10)),
    );
  };
  /**
   * The task's level changed (or changed back): restart when it differs from the level this
   * session started under. Loosening waits for a safe point; tightening waits at most
   * `permissionRestartMs` from the first tightening, then restarts even with a command running.
   */
  const followPermission = () => {
    const level = host.core.get(taskId)!.policy.permissionLevel;
    restartWanted = level !== turnLevel;
    if (!restartWanted || !loosens(level, turnLevel)) {
      clearTimeout(restartDeadline);
      restartDeadline = undefined;
      deadlinePassed = false;
    } else if (!restartDeadline && !deadlinePassed)
      restartDeadline = setTimeout(() => {
        restartDeadline = undefined;
        deadlinePassed = true;
        forceRestart();
      }, host.permissionRestartMs);
    restartIfSafe();
  };
  // Every session (writing or planning) takes up a changed permission level by restarting; a
  // change since this session read the level is taken up at once.
  execution.restartForPermission = followPermission;
  followPermission();
  const restartNow = (folders: string[] = [], stalls = 0, readOnce: string[] = []) => {
    restart = {
      folders: [...(restart?.folders ?? []), ...folders],
      stalls,
      readOnce: [...(restart?.readOnce ?? []), ...readOnce],
    };
    setImmediate(() => {
      if (execution.handle) void host.runner.close(execution.handle);
    });
  };
  /** Sites the sandbox denied during this attempt (from the sandbox host, not from text). */
  const deniedHosts: string[] = [];
  /**
   * Folders the user answered Deny in this session: not asked again until the session ends (a
   * resume or a new session asks again).
   */
  const deniedFolders = new Set<string>();
  /**
   * What the user denied that stops the step: sites denied during this attempt (answered Deny,
   * or refused without a question later in the same session) and folders answered Deny. A site
   * the project always denies is the user's standing choice: the agent's report decides then.
   */
  const stopDenials = (): AccessSubject[] => {
    const rules = projectRules()
      .filter((rule) => rule.kind === "site" && rule.action === "deny")
      .map((rule) => rule.value);
    return [
      ...deniedHosts
        .filter((site) => !hostMatches(site, null, rules))
        .map((value) => ({ kind: "site" as const, value })),
      ...[...deniedFolders].map((value) => ({
        kind: "folder" as const,
        value,
      })),
    ];
  };
  /** The step this attempt works on, and its files before it, to spot a retry that changed nothing. */
  const stepId = workerId ? (worker!.input.stepIds?.[0] ?? workerId) : state.stepId;
  const contentBefore = await host.workspace.contentFingerprint(cwd, isPlain(state.workspace!));
  /** Whether this unfinished attempt needs the user, and records how it ended otherwise. */
  /** The step as the user sees it in the plan ("step 2"). */
  const stepLabel = (): string | undefined => {
    const index = host.workflows.get(taskId)?.plan.findIndex((step) => step.id === stepId) ?? -1;
    return index >= 0 ? `step ${index + 1}` : undefined;
  };
  /** Kith's answer to a refusal no approval can help (see neverOpenedNote), for the step's review. */
  let kithNote: string | null = null;
  const stopFor = async (
    outcome: string,
    blockers: Parameters<typeof stepStop>[2],
  ): Promise<StepStop | null> => {
    if (!stepId) return null;
    const toolDenied =
      blockers.some(({ kind }) => kind === "permission") &&
      host.repos
        .listInteractions({ taskId, status: "resolved" })
        .some(
          (interaction) =>
            interaction.attemptId === attemptId &&
            interaction.kind === "permission" &&
            ["deny", "reject"].includes(String(interaction.reply?.response)),
        );
    const stop = stepStop(
      stepId,
      workerId,
      blockers,
      stopDenials(),
      cwd,
      limits.sandbox &&
        hideSecretFiles &&
        blockers.some(
          (blocker) =>
            blocker.kind === "permission" && blocker.access?.some(({ kind }) => kind === "file"),
        )
        ? hiddenTaskSecrets(cwd, projectRules(), [
            ...(host.workflows.get(taskId)!.folderReadGrants ?? []),
            ...readOnceFromStop,
          ])
        : [],
      toolDenied,
      stepLabel(),
    );
    if (stop) return withDeniedCommand(stop);
    kithNote = neverOpenedNote(blockers, stopDenials(), cwd, toolDenied);
    if (kithNote) host.event(taskId, "refusal_returned", { stepId, workerId, note: kithNote });
    const previous = host.workflows.get(taskId)!.lastStepOutcome?.[stepId];
    // What this try changed; a new assignment starting from the same task code that writes the
    // same files gets the same result.
    const result = await host.workspace.contentFingerprint(cwd, isPlain(state.workspace!));
    if (previous?.outcome === outcome && (result === contentBefore || result === previous.result))
      // Sent back for a place Kith never opens and refused it again: the stop names that place.
      return kithNote
        ? withDeniedCommand(
            stepStop(
              stepId,
              workerId,
              blockers,
              stopDenials(),
              cwd,
              [],
              toolDenied,
              stepLabel(),
              false,
            )!,
          )
        : noProgressStop(stepId, workerId, outcome, stepLabel());
    host.workflows.mutate(taskId, generation, (value) => {
      value.lastStepOutcome = {
        ...value.lastStepOutcome,
        [stepId]: { outcome, result },
      };
    });
    return null;
  };
  let lastCommandError: string | null = null;
  // Every answer Kith cannot use is recorded, so fixes come from what actually fails.
  const rejected = (problem: string, raw: unknown) =>
    host.event(taskId, "answer_rejected", {
      role,
      stage: role === "supervisor" ? leadTurnLabel(execution.leadTurn!) : null,
      problem,
      raw: JSON.stringify(raw ?? null).slice(0, 4000),
    });
  let commandAttempts = 0;
  /** Objects this turn that Kith did not understand (not counted against the answer). */
  let notUnderstoodCount = 0;
  let acceptedInput: string | null = null;
  /** Helper questions this session asks and reads during its turn; its questions run in its workspace. */
  const helperCaller: HelperCaller = {
    askedBy: worker
      ? {
          role: "worker",
          workerId: worker.input.id,
          stepIds: worker.input.stepIds ?? [],
        }
      : leadAsker(state, role === "implementation" ? "implementation" : "supervisor"),
    cwd,
    // A lead's questions kept from its refused output-schema answer: this turn collects them.
    asked: worker ? [] : host.takeLeadHelper(taskId),
    received: new Set(),
  };
  /** The final answer was refused only because helper runs: the questions stay the lead's. */
  let keepHelper = false;
  /** A correction turn follows this one; only then can kept questions be collected. */
  let correctionComing = false;
  let finalMessage = "";
  /** Where the last text came from, to start a new paragraph for the agent's next message. */
  let textSource: { itemId: string | null; toolSince: boolean } | null = null;
  // From here the agent session runs: a failure is the attempt's, not a failure to start.
  execution.sessionBegan = true;
  try {
    const since = new Set(execution.leadTurn?.messageIds ?? []);
    if (!resumeSession && !worker) {
      const opening = host.conversations.findMessageByDedupe(taskId, "task-prompt");
      if (opening) since.add(opening.id);
    }
    const workerFiles = new Set(worker?.input.attachmentIds ?? []);
    const files = host.attachments
      .list(taskId)
      .filter((file) => !worker || workerFiles.has(file.id));
    const vision = attachmentVision(host.repos, selection);
    attachmentView = await SessionAttachments.project(host.config.dataDir, files);
    if (attachmentView)
      attachmentView.onRead = (detail, coverage) => {
        if (!host.current(execution)) return;
        if (writingMessageId) host.transcript.noteActivity(writingMessageId, null, detail);
        else if (execution.leadChat && !execution.leadChat.accepted) {
          execution.leadChat.activity = recordActivity(execution.leadChat.activity, null, detail);
          execution.leadChat.documentCoverage = coverage;
        }
      };
    const attachmentInput = await attachmentView?.input(since, vision, Boolean(worker));
    for (const image of attachmentInput?.images ?? []) deliveredDocumentImages.add(image.path);
    const continueWithImages = schemaAnswer && selection.runtime === "codex";
    // Who owns a job this session starts: its worker, or the lead's step it implements.
    const leadStepId = role === "implementation" ? (state.stepId ?? null) : null;
    const jobOwner = workerId ?? (leadStepId ? leadJobOwner(leadStepId) : null);
    /** Start a long job for this session's step in a sandbox with its own rules (phase 2). */
    const startWorkerJob = async (command: string, name: string) => {
      const running = (host.workflows.get(taskId)!.jobs ?? []).filter(
        (entry) => entry.workerId === jobOwner && entry.state === "running",
      );
      if (running.length >= 2)
        throw new CommandError(
          "NOT_READY",
          "This step already runs two jobs; wait for one to end.",
        );
      const id = `job-${randomBytes(4).toString("hex")}`;
      const folder = join(host.config.dataDir, "jobs", taskId, id);
      const state = host.workflows.get(taskId)!;
      const level = host.core.get(taskId)!.policy.permissionLevel;
      const request = {
        config: host.config,
        level,
        worktree: cwd,
        hideSecretFiles,
        taskGrants: state.sandboxGrants ?? [],
        folderGrants: state.folderGrants ?? [],
        // The same reads as its session: the task's own folders.
        folderReadGrants: [
          ...(state.folderReadGrants ?? []),
          ...taskFolders(state).filter((folder) => folder !== cwd),
        ],
        projectFolder: project.canonicalPath,
        agentAccess: taskAccess(project.agentAccess, host.core.get(taskId)!.policy),
        rules: projectRules(),
        requestInteraction: async () => ({ response: "deny" as const, message: SESSION_ENDED }),
        internetAllowed: () => false,
        grantForTask: () => {},
        saveRule: () => {},
        onDenied: () => {},
      } as unknown as CheckSandboxRequest;
      try {
        await startJob(
          folder,
          command,
          level === "full"
            ? { unsandboxed: true, cwd, env: process.env }
            : { ...checkSandboxOptions(request), argv: [], cwd, env: process.env },
          { internet: internetOpen(state.sandboxGrants) },
        );
      } catch (error) {
        throw new CommandError("NOT_READY", error instanceof Error ? error.message : String(error));
      }
      const record = {
        id,
        workerId: jobOwner!,
        stepId: worker?.input.stepIds?.[0] ?? leadStepId,
        name: name || command.slice(0, 60),
        command,
        folder,
        startedAt: new Date().toISOString(),
        state: "running" as const,
      };
      host.workflows.mutate(taskId, generation, (value) => {
        value.jobs = [...(value.jobs ?? []), record];
      });
      host.event(taskId, "job_started", { jobId: id, workerId, name: record.name, command });
      return {
        accepted: true,
        jobId: id,
        instruction: `Job ${id} is running. End your turn now and say you are waiting for job ${id}; don't poll it or sleep. Kith wakes you in this conversation with its exit code and the end of its output when it finishes. You can check it any time with {"kind":"job_status","id":"${id}"}.`,
      };
    };
    /** A job's state and the end of its output. */
    const jobStatus = (id: string) => {
      const record = (host.workflows.get(taskId)!.jobs ?? []).find(
        (entry) => entry.id === id && entry.workerId === jobOwner,
      );
      if (!record) throw new CommandError("INVALID_COMMAND", `No job ${id} of yours.`);
      const files = readJob(record.folder, 3000);
      return {
        jobId: id,
        state: files.lost ? "lost" : (files.status?.state ?? record.state),
        exitCode: files.status?.exitCode ?? null,
        output: files.output,
      };
    };
    /** Stop a job of this step (it is stuck): its owner then starts it again or reports. */
    const stopOwnJob = (id: string) => {
      const record = (host.workflows.get(taskId)!.jobs ?? []).find(
        (entry) => entry.id === id && entry.workerId === jobOwner,
      );
      if (!record) throw new CommandError("INVALID_COMMAND", `No job ${id} of yours.`);
      const stopped = host.stopJob(taskId, id, true);
      return {
        jobId: id,
        stopped: stopped.state !== "running",
        output: readJob(record.folder, 3000).output,
      };
    };
    const runningJob = () =>
      (host.workflows.get(taskId)!.jobs ?? []).find(
        (entry) => entry.workerId === jobOwner && entry.state === "running",
      );
    // The requests this session may send beside its answer (`command-requests.ts`).
    const requestContext = {
      doesStep: role !== "supervisor",
      jobs: role !== "supervisor" && !!jobOwner,
      attachments: !!attachmentView,
      helpers: policy.helpersEnabled,
      helperAnswers: !!knownAnswers(host.workflows.get(taskId)!),
      pages: !!host.taskPages,
    };
    const available = availableRequests(requestContext);
    const listed = listedRequests(requestContext);
    const answerForm =
      role === "supervisor"
        ? 'decision: {"id":"<unique id>","action":"<action>","reason":"<why>", and the action\'s fields}'
        : `report: ${REPORT_FORMAT}`;
    bridge = await openCommandBridge(async (input) => {
      if (!host.current(execution) || restart)
        throw new CommandError("STALE_EXECUTION", "This execution was stopped or replaced.");
      // What was sent: a request beside the turn, the turn's answer, or neither.
      const sent = classifyCommand(input, role === "supervisor" ? "action" : "outcome");
      if (sent.type === "not_understood") {
        const problem = notUnderstood(sent.nearMiss, answerForm, listed);
        host.event(taskId, "command_not_understood", {
          role,
          problem,
          raw: JSON.stringify(input ?? null).slice(0, 4000),
        });
        if (++notUnderstoodCount > NOT_UNDERSTOOD_LIMIT) {
          lastCommandError = `Kith did not understand ${NOT_UNDERSTOOD_LIMIT} objects this turn. End this turn.`;
          throw new CommandError("LIMIT_REACHED", lastCommandError);
        }
        lastCommandError = problem;
        throw new CommandError("INVALID_COMMAND", problem);
      }
      if (sent.type === "request") {
        // Requests run beside the turn: none is the turn's decision or report, or a correction.
        const { name, command } = sent;
        const { kind: _kind, ...fields } = command;
        // Helper commands answer for themselves (reading answers stays open with helpers off).
        if (name === "ask_helpers" || name === "helper_answers")
          return helperCommand(host, execution, helperCaller, command);
        if (!available.includes(name))
          throw new CommandError(
            "NOT_READY",
            name === "read_attachment"
              ? "This session has no attachments."
              : name.startsWith("job")
                ? "Only a session doing a step can start or check a job."
                : "Pages are not available.",
          );
        if (name === "read_attachment") {
          const read = readAttachmentCommand(command)!;
          return attachmentView!.read(
            read.attachmentId,
            read.page,
            read.view,
            vision,
            read.endPage,
          );
        }
        if (name === "job" || name === "job_status" || name === "job_stop") {
          const job = jobRequest(name, fields);
          if (job.kind === "start") return startWorkerJob(job.command, job.name);
          return job.kind === "stop" ? stopOwnJob(job.id) : jobStatus(job.id);
        }
        const pages = host.taskPages!;
        if (name === "page_instructions") return { instructions: pages.instructions(task, drafts) };
        const caller: TaskPageCaller = {
          taskId,
          projectId: task.projectId,
          // The step this session does; none for the lead's planning turn.
          stepId: worker
            ? (worker.input.stepIds?.[0] ?? null)
            : role === "implementation"
              ? (host.workflows.get(taskId)!.stepId ?? null)
              : null,
          drafts,
          runtime: selection.runtime,
          model: selection.model ?? "",
          reasoning: selection.reasoningEffort ?? null,
        };
        if (name === "preview_page") return pages.previewTaskPage(caller, fields);
        return pages.submitTaskPage(caller, fields);
      }
      if (pendingDocumentImages.size)
        throw new CommandError(
          "NOT_READY",
          "PDF images will be supplied when this model turn ends. Finish the turn to continue reading.",
        );
      if (commandApplied && JSON.stringify(input) === acceptedInput)
        return {
          accepted: true,
          replayed: true,
          instruction: "Already accepted. End your turn.",
        };
      // The caller decides on its helper answers, so it collects them first.
      if (!commandApplied && helperOutstanding(host, taskId, helperCaller)) {
        lastCommandError = HELPER_COLLECT_FIRST;
        rejected(lastCommandError, input);
        throw new CommandError("NOT_READY", HELPER_COLLECT_FIRST);
      }
      if (commandApplied)
        throw new CommandError(
          "COMMAND_ALREADY_APPLIED",
          "One operation was accepted for this turn. End this turn; do not repeat work.",
        );
      if (++commandAttempts > LEAD_FORMAT_RETRIES) {
        lastCommandError = "Command correction allowance exhausted. End this turn.";
        throw new CommandError("LIMIT_REACHED", lastCommandError);
      }
      if (role === "supervisor") {
        const current = host.core.get(taskId)!;
        const {
          helperIds: _supplied,
          answersMessageIds: _answers,
          ...object
        } = input && typeof input === "object" && !Array.isArray(input)
          ? (dropInapplicable(input, host.pageSections(taskId)) as Record<string, unknown>)
          : {};
        const helperIds = [...helperCaller.received];
        // Identity is supplied by this execution, never trusted from the provider.
        const parsed = LeadCommandSchema.safeParse({
          ...object,
          protocolVersion: 1,
          generation,
          expectedRevision: current.revision,
          // Which helper answers this decision was based on; recorded by Kith.
          ...(helperIds.length ? { helperIds } : {}),
        });
        if (!parsed.success) {
          const problems = parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "answer"}: ${issue.message}`)
            .join("; ");
          lastCommandError = `Invalid answer fields (${problems}).`;
          rejected(lastCommandError, input);
          throw new CommandError("INVALID_COMMAND", lastCommandError, parsed.error.issues);
        }
        if ((await host.workspace.fingerprint(cwd, isPlain(state.workspace!))) !== baseline)
          throw new CommandError(
            "NOT_READY",
            "Read-only supervisor modified files; preserve them and request human input.",
          );
        if (parsed.data.action === "request_human") {
          heldAsk = { object, input };
          host.event(taskId, "lead_ask_held", { attemptId, decisionId: parsed.data.id });
          return {
            accepted: true,
            held: true,
            instruction:
              "Kith shows this to the user when your turn ends. If you sent it by mistake, send your real decision now instead; otherwise end your turn.",
          };
        }
        try {
          await host.applyDecision(execution, parsed.data);
          if (heldAsk) {
            host.event(taskId, "lead_ask_withdrawn", {
              attemptId,
              replacedBy: parsed.data.action,
            });
            heldAsk = null;
          }
        } catch (error) {
          lastCommandError = error instanceof Error ? error.message : String(error);
          rejected(lastCommandError, input);
          throw new CommandError(
            error instanceof CommandError ? error.code : "NOT_READY",
            lastCommandError,
            {
              plan: host.workflows.get(taskId)!.plan,
              approved: host.workflows.get(taskId)!.approved,
            },
          );
        }
      } else {
        const parsed = StructuredWorkerReportSchema.safeParse(input);
        if (!parsed.success) {
          lastCommandError = parsed.error.message;
          rejected("Worker report missing status or summary.", input);
          throw new CommandError(
            "INVALID_COMMAND",
            "Report requires outcome, summary, checks and blockers.",
            parsed.error.issues,
          );
        }
        if (parsed.data.outcome === "blocked" && !parsed.data.blockers.length) {
          lastCommandError = "A blocked report must name what blocked it.";
          rejected(lastCommandError, input);
          throw new CommandError(
            "INVALID_COMMAND",
            'A blocked report must list at least one blocker with its kind (permission, missing_tool, credentials, service, input, resources or code) and detail. Submit the report again with "blockers".',
          );
        }
        if (
          parsed.data.outcome === "blocked" &&
          parsed.data.blockers.some(({ kind }) => kind === "permission") &&
          [...execution.pending.keys()].some(
            (id) => host.repos.getInteraction(id)?.kind === "permission",
          )
        ) {
          lastCommandError =
            "Wait for the pending tool approval before reporting a permission stop.";
          throw new CommandError("NOT_READY", lastCommandError);
        }
        // Done but nothing committed, with new files left: the agent forgot to commit. Asked
        // once; the second report is taken as it is (what it left is shown to the lead).
        if (parsed.data.outcome === "done" && commitsOwnWork && !uncommittedAsked) {
          const forgotten = await forgottenFiles();
          if (forgotten.length) {
            uncommittedAsked = true;
            lastCommandError = uncommittedMessage(forgotten);
            rejected(lastCommandError, input);
            throw new CommandError("INVALID_COMMAND", lastCommandError);
          }
        }
        report = parsed.data;
      }
      if (!host.current(execution))
        throw new CommandError(
          "STALE_EXECUTION",
          "Execution stopped before command acknowledgement.",
        );
      host.event(taskId, "command_accepted", {
        attemptId,
        role,
        workerId,
        command: input,
      });
      acceptedInput = JSON.stringify(input);
      commandApplied = true;
      return {
        accepted: true,
        instruction: "End your turn now. The backend will schedule the next action.",
      };
    });
    /**
     * The turn ended with the lead's "ask the user" still held (nothing replaced it): apply it
     * now, against the task as it is now, once.
     */
    applyHeldAsk = async () => {
      const held = heldAsk;
      heldAsk = null;
      if (!held || commandApplied || !host.current(execution)) return;
      const helperIds = [...helperCaller.received];
      const parsed = LeadCommandSchema.safeParse({
        ...held.object,
        protocolVersion: 1,
        generation,
        expectedRevision: host.core.get(taskId)!.revision,
        ...(helperIds.length ? { helperIds } : {}),
      });
      if (!parsed.success) {
        lastCommandError = "The held question could not be applied.";
        return;
      }
      try {
        await host.applyDecision(execution, parsed.data);
      } catch (error) {
        lastCommandError = error instanceof Error ? error.message : String(error);
        rejected(lastCommandError, held.input);
        return;
      }
      if (!host.current(execution)) return;
      host.event(taskId, "command_accepted", { attemptId, role, workerId, command: held.input });
      acceptedInput = JSON.stringify(held.input);
      commandApplied = true;
    };
    /** Kith's private temp folder for this session, once its sandbox exists: part of the task. */
    let scratch: string[] = limits.readOnly ? [] : [drafts];
    /** Folders this session may read besides the task: allowed for the task, or once. */
    // The task's own folders in Kith's data folder (its copy, workers' folders, jobs' logs): Kith
    // points agents there, so every agent of the task may read them. Its own folder is excluded.
    const ownTaskFolders = taskFolders(host.workflows.get(taskId)!).filter(
      (folder) => folder !== cwd,
    );
    const readGrants = () =>
      liveReadGrants(
        [
          ...(host.workflows.get(taskId)!.folderReadGrants ?? []),
          ...ownTaskFolders,
          ...(restartedFor?.readOnce ?? []),
          ...readOnceFromStop,
        ],
        cwd,
      );
    /**
     * The session's wall, once its sandbox exists (none at Full). Until then, with "Keep agents'
     * reads to this project" on, the wall such a sandbox is built from: the home stays hidden.
     */
    let wall: (() => WallReads | undefined) | undefined;
    if (project.agentAccess?.projectOnlyReads) {
      const narrow = wallReads(
        {
          runtime: null,
          providerHome: { root: "" },
          worktree: cwd,
          argv: [],
          hiddenPaths: [host.config.dataDir],
          projectOnlyReads: true,
        },
        null,
      );
      wall = () => narrow;
    }
    /**
     * The hidden folders a request would read (a file stands for its folder), or the secret
     * files in the task or a folder you allowed that it names (each by itself); null for none.
     */
    const hiddenReadPaths = (request: Parameters<typeof autoDecision>[1]) => {
      const allowed = [
        ...readGrants(),
        ...(host.workflows.get(taskId)!.folderGrants ?? []),
        ...projectRules()
          .filter((rule) => rule.kind === "folder" && rule.action === "allow")
          .map((rule) => rule.value),
        ...fileGrants(projectRules(), cwd),
      ];
      const context = { cwd, scratch, readable: allowed, wall: wall?.() };
      const walled = sessionWall(context);
      const text = commandText(request.details);
      // Each path as named (a trailing slash names a folder) and as resolved.
      const named: Array<[string, string]> =
        text !== null
          ? [...commandPaths(text), ...commandSecretFiles(text, cwd)].map((path) => [path, path])
          : requestPaths(request.details).map((path) => [path, resolveFrom(path, cwd, context)]);
      const targets = named.map(([, target]) => target);
      const isFile = (target: string) => {
        try {
          return statSync(target).isFile();
        } catch {
          return false;
        }
      };
      // Editing a secret file in the task is the level's call; reading one is asked.
      const secrets =
        !hideSecretFiles || EDITS.has(request.operation)
          ? []
          : targets.filter(
              (target) =>
                inSecretScan(target, context) && isFile(target) && hiddenSecret(target, allowed),
            );
      // Edits outside the task are write questions (`foldersOfRequest`), walled where they write.
      const folders = EDITS.has(request.operation)
        ? []
        : named
            .filter(([, target]) => wallHides(target, walled))
            .map(([value, target]) => folderOf(value, target));
      const found = [...secrets, ...folders];
      return found.length
        ? { paths: [...new Set(found)], secretFiles: [...new Set(secrets)] }
        : null;
    };
    const requestInteraction: RuntimeAdapterContext["requestInteraction"] = async (request) => {
      if (bridge && isBridgeApproval(request, bridge.invocation, scratch))
        return Promise.resolve({ response: "once" });
      // A provider's own "outside the workspace" question (OpenCode's external_directory,
      // Claude's reads outside its folder) for a path the sandbox lets this session read: the
      // sandbox already decides, so Kith answers yes rather than asking twice (agent access
      // design). Credentials stay unreadable whatever the answer.
      if (
        request.operation === "external_directory" &&
        sessionCanRead(
          request.details.patterns,
          wall?.(),
          readGrants(),
          // The project's folder deny rules still refuse (the gate decides those below).
          projectRules()
            .filter((rule) => rule.kind === "folder" && rule.action === "deny")
            .map((rule) => rule.value),
        )
      )
        return Promise.resolve({ response: "once" });
      if (role === "supervisor" && request.operation === "external_directory") {
        const roots = host.workflows
          .get(taskId)!
          .workers.flatMap((item) => (item.worktreePath ? [item.worktreePath] : []));
        if (isOwnedReadRequest(request.details.patterns, roots)) {
          host.event(taskId, "owned_workspace_read_allowed", {
            attemptId,
            resource: request.resource,
          });
          return Promise.resolve({ response: "once" });
        }
        host.event(taskId, "supervisor_permission_rejected", {
          attemptId,
          operation: request.operation,
        });
        return Promise.resolve({
          response: "reject",
          message: `Directory access is outside this task's recorded workspaces. Run the control command from the supplied workspace ${cwd}, never /tmp. Use native read tools for these child directories only: ${roots.join(", ") || "No child workspaces"}.`,
        });
      }
      // The planning turns only read (`readOnlyGate`), under the task's level now.
      const gated = role === "supervisor" ? readOnlyGate(limitsNow(), request, cwd) : null;
      if (gated) {
        if (gated.response === "reject")
          host.event(taskId, "supervisor_permission_rejected", {
            attemptId,
            operation: request.operation,
            resource: request.resource?.slice(0, 2000) ?? null,
          });
        return Promise.resolve(gated);
      }
      // Decided under the task's level now: a change applies to the agent's next action.
      const level = limitsNow().taskLevel;
      // Folders outside the task: one question for all of them (not at Full: no room). A folder
      // to write to; else a folder the sandbox hides from this session, to read.
      const writeFolders = level === "full" ? null : foldersOfRequest(request, cwd, scratch);
      const reads = level === "full" || writeFolders ? null : hiddenReadPaths(request);
      // Your keys, credential stores and whole home are never opened to an agent, not even once.
      // (A secret file in the task is asked by name: the task lives in Kith's data folder.)
      const refused = reads?.paths
        ?.filter((folder) => !inTask(folder, { cwd, scratch }))
        .map((folder) => readRefusal(folder, host.config.dataDir))
        .find((reason) => reason !== null);
      if (refused) return Promise.resolve({ response: "reject", message: refused });
      const folders = writeFolders ?? reads?.paths;
      const access = writeFolders ? "write" : "read";
      // Denied earlier in this session: refused again without asking.
      if (folders?.every((folder) => deniedFolders.has(folder)))
        return Promise.resolve({
          response: "reject",
          message: `The user denied ${folders.join(", ")} this time.`,
        });
      const asked = folders
        ? {
            ...request,
            details: {
              ...request.details,
              sandboxQuestion: "folder",
              grantFolders: folders,
              ...(reads?.secretFiles.length ? { secretFiles: reads.secretFiles } : {}),
              access,
            },
            // Reading can be allowed once: the restarted session alone may read it.
            allowedResponses: access === "read" ? ["once", ...FOLDER_RESPONSES] : FOLDER_RESPONSES,
          }
        : request;
      const canSuggest = role !== "supervisor" && request.kind === "permission";
      const command = canSuggest
        ? (toolCommand(request.details) ??
          (request.operation === "network" ? await networkCommand() : undefined))
        : undefined;
      if (!host.current(execution)) return { response: "reject", message: SESSION_ENDED };
      const permissionCommand: PermissionCommand | undefined = command
        ? { command, workspace: cwd }
        : undefined;
      const interaction = host.repos.createInteraction({
        taskId,
        attemptId,
        ...asked,
        ...(permissionCommand ? { details: { ...asked.details, permissionCommand } } : {}),
      });
      host.events.append("interaction.requested", {
        taskId,
        attemptId,
        payload: {
          interactionId: interaction.id,
          kind: interaction.kind,
          displaySummary: interaction.displaySummary,
        },
      });
      const decide = (at: PermissionLevel) => {
        const workflow = host.workflows.get(taskId)!;
        const rules = [
          ...projectRules(),
          ...(workflow.folderGrants ?? []).map(
            (value) => ({ kind: "folder", value, action: "allow" }) as const,
          ),
        ];
        return autoDecision(
          at,
          request,
          cwd,
          rules,
          host.config.dataDir,
          scratch,
          readGrants(),
          wall?.(),
          hideSecretFiles,
        );
      };
      // A hidden path needs a direct answer even when the level normally allows the command.
      const decided = decide(level);
      // A command the user allowed for this task: the same answer, without asking again.
      if (
        !folders &&
        decided?.response !== "reject" &&
        permissionCommand &&
        asked.allowedResponses.includes("once") &&
        (host.workflows.get(taskId)!.commandsAllowed ?? []).includes(permissionCommand.command)
      ) {
        const remembered: InteractionResponse = { response: "once" };
        host.repos.resolveInteraction(interaction.id, { ...remembered, automatic: "task" });
        host.events.append("interaction.responded", {
          taskId,
          attemptId,
          payload: { interactionId: interaction.id, automatic: "task" },
        });
        return Promise.resolve(remembered);
      }
      const automatic = reads && decided?.response !== "reject" ? null : decided;
      if (automatic) {
        host.repos.resolveInteraction(interaction.id, {
          ...automatic,
          automatic: level,
        });
        host.events.append("interaction.responded", {
          taskId,
          attemptId,
          payload: { interactionId: interaction.id, automatic: level },
        });
        return Promise.resolve(automatic);
      }
      const answered = new Promise<InteractionResponse>((resolve) =>
        execution.pending.set(interaction.id, {
          resolve,
          // The planning turns stay read-only whatever the task's level.
          ...(role === "supervisor" ? {} : { decide }),
        }),
      );
      unanswered.add(answered);
      // A restart waiting for this question goes ahead once it is answered.
      void answered.then((reply) => {
        unanswered.delete(answered);
        if (permissionCommand && ["deny", "reject", "always_deny"].includes(reply.response))
          deniedCommand = permissionCommand;
        if (!folders && permissionCommand && reply.response === "always")
          host.workflows.mutate(taskId, generation, (value) => {
            value.commandsAllowed = [
              ...new Set([...(value.commandsAllowed ?? []), permissionCommand.command]),
            ];
          });
        setImmediate(restartIfSafe);
      });
      if (!folders) return answered;
      return answered.then((reply) => {
        const result = folderAnswer(
          folders,
          reply,
          {
            dataDir: host.config.dataDir,
            taskFolder: cwd,
            grantForTask: (granted, file) =>
              host.workflows.mutate(taskId, generation, (value) => {
                if (file)
                  value.fileReadGrants = [...new Set([...(value.fileReadGrants ?? []), file])];
                else if (access === "read")
                  value.folderReadGrants = [
                    ...new Set([...(value.folderReadGrants ?? []), granted]),
                  ];
                else value.folderGrants = [...new Set([...(value.folderGrants ?? []), granted])];
              }),
            saveRule,
          },
          access,
        );
        if (reply.response === "deny") for (const folder of folders) deniedFolders.add(folder);
        if (result.allowed && host.current(execution))
          // The running room cannot open a folder: end this session once the agent has the
          // answer, then the same step resumes the same provider session with it writable.
          restartNow(
            result.folders,
            0,
            access === "read" && reply.response === "once" ? result.folders : [],
          );
        return result.reply;
      });
    };
    const saveRule = (rule: PermissionRule) =>
      host.repos.addPermissionRule(project.id, normalizeRule(rule, host.config.dataDir));
    // Each session previews its page files afresh (the limit is per turn, as its message says).
    host.taskPages?.resetPreviews(taskId, drafts);
    // Kith's copies of the page skills (filled by page_instructions): made now, at each session,
    // so the sandbox can open the folder for reading (never writable by the session). Removed
    // when the task ends; a task started again gets it back here.
    const pageSkillsView = (() => {
      if (!host.taskPages) return undefined;
      const dir = host.taskPages.skillCopiesDir(taskId);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
      } catch {
        return undefined;
      }
    })();
    // Ask and Workspace: the agent's CLI runs in Kith's sandbox, whatever its role (Full: none).
    const sandbox = await host.prepareSandbox({
      ...(agentHome ? { agentHome } : {}),
      config: host.config,
      level: limits.taskLevel,
      runtime: selection.runtime,
      profile: selection.profileId ? host.repos.getRuntimeProfile(selection.profileId) : null,
      // The model as the CLI is given it (pi: provider/model), so the sign-in check asks about
      // the provider the session uses.
      model:
        selection.runtime === "pi" && selection.model
          ? piModelArg(selection.provider, selection.model)
          : selection.model,
      worktree: cwd,
      hideSecretFiles,
      readOnly: limits.readOnly,
      ...(sessionGitDir ? { sessionGit: sessionGitDir } : {}),
      bridge: { endpoint: bridge.endpoint, directory: bridge.directory },
      ...(attachmentView ? { attachmentView: attachmentView.directory } : {}),
      ...(pageSkillsView ? { pageSkillsView } : {}),
      kithReads: [
        ...(roleSkills.folder ? [roleSkills.folder] : []),
        // The saved versions of the task's pages: a lead reviews a worker's page there.
        ...host.taskPagesMade(taskId).map((page) => dirname(page.file)),
      ],
      pageDrafts: drafts,
      taskGrants: host.workflows.get(taskId)!.sandboxGrants ?? [],
      folderGrants: host.workflows.get(taskId)!.folderGrants ?? [],
      folderReadGrants: readGrants(),
      projectFolder: project.canonicalPath,
      agentAccess: taskAccess(project.agentAccess, host.core.get(taskId)!.policy),
      rules: projectRules(),
      requestInteraction: async (request) => {
        if (!host.current(execution)) return { response: "deny", message: SESSION_ENDED };
        return requestInteraction(request);
      },
      internetAllowed: () => internetOpen(host.workflows.get(taskId)!.sandboxGrants),
      siteNow: (target) => {
        const network = host.taskNetwork(taskId);
        return network
          ? jobSiteDecision(network, {
              ...target,
              site: target.local ? siteLabel(target.host, target.port) : target.host,
            })
          : "ask";
      },
      grantForTask: (site) =>
        host.workflows.mutate(taskId, generation, (value) => {
          value.sandboxGrants = [...new Set([...(value.sandboxGrants ?? []), site])];
        }),
      saveRule,
      onDenied: (denial) => {
        deniedHosts.push(denial.host);
        host.event(taskId, "sandbox_denied", {
          attemptId,
          role,
          workerId,
          host: denial.host,
          port: denial.port,
          reason: denial.reason,
          runtime: denial.runtime,
        });
      },
    });
    if (sandbox?.tmpDir) scratch = [...scratch, sandbox.tmpDir];
    if (sandbox?.reads) wall = () => sandbox.reads?.();
    execution.handle = await host.runner.open(
      {
        taskId,
        attemptId,
        cwd,
        selection,
        developerInstructions,
        resumeSession,
        readOnly: limits.readOnly,
        permissionLevel: limits.taskLevel,
        managedDelegation: true,
        // Only the lead plans; any other session asks the lead in its report.
        kithQuestions: role === "supervisor" ? "lead" : "worker",
        commandBridgeInvocation: bridge.invocation,
        ...(attachmentView ? { canReadAttachment: attachmentView.canRead } : {}),
        ...(sandbox ? { sandbox } : {}),
        ...(nativeTool
          ? {
              commandTool: {
                name: "kith_command",
                description:
                  "Send a command to Kith, the orchestrator, as the `command` object: your answer for this turn (a supervisor decision, or an implementation or worker report)" +
                  (listed.length
                    ? `, or one of these requests: ${requestsForTool(listed)}. `
                    : ". ") +
                  "A decision or report changes the task at once: send only your real one, never a test or a placeholder. " +
                  "It does not run shell commands or read files; use your own tools for those.",
                call: async (command: unknown) => {
                  const reply = await bridge!.call(command);
                  const output = attachmentView?.nativeReply(reply) ?? {
                    ok: reply.ok,
                    text: JSON.stringify(reply),
                  };
                  if (!continueWithImages || !output.images?.length) return output;
                  for (const image of output.images) {
                    if (!deliveredDocumentImages.has(image.path))
                      pendingDocumentImages.set(image.path, image);
                  }
                  return {
                    ok: output.ok,
                    text: pendingDocumentImages.size
                      ? `Kith prepared ${output.images.map((image) => image.caption).join("; ")}. Finish this model turn. Kith will supply the images before accepting an answer.`
                      : "These page images were already supplied in this request. Use them to answer.",
                  };
                },
              },
              commandToolServer: bridge!.toolServer,
            }
          : {}),
      },
      generation,
      adapter,
      {
        beforeTurn: (identity) => host.checkTurnAllowed(taskId, selection, identity),
        usage: (report) =>
          host.usage.record(
            {
              taskId,
              attemptId,
              projectId: task.projectId,
              agentId: worker?.input.agentId ?? policy.leadAgentId,
              role,
            },
            report,
          ),
        current: () => host.current(execution),
        emit: (event) => {
          if (!host.current(execution)) return;
          execution.silentSince = Date.now();
          if (
            [
              "message.delta",
              "message.completed",
              "reasoning.delta",
              "tool.started",
              "tool.completed",
            ].includes(event.type)
          )
            heardFromProvider = true;
          if (event.type === "tool.started") toolCallsThisTurn++;
          if (event.type === "reasoning.delta") {
            if (writingMessageId) host.transcript.appendReasoning(writingMessageId, event.text);
            else if (execution.leadChat && !execution.leadChat.accepted)
              execution.leadChat.reasoning = (execution.leadChat.reasoning + event.text).slice(
                -20000,
              );
          }
          // Calls without an id cannot be matched to their end: only the deadline covers them.
          if (event.type === "tool.completed" && event.callId) {
            toolsRunning.delete(event.callId);
            runningCommands.delete(event.callId);
          }
          // A finished turn has nothing running.
          if (event.type === "turn.completed" || event.type === "turn.failed") {
            toolsRunning.clear();
            runningCommands.clear();
            for (const ready of waitingForCommand) ready();
          }
          if (event.type === "tool.completed") restartIfSafe();
          const controlStart =
            event.type === "tool.started" && isKithControlTool(event.tool, event.payload);
          if (controlStart && event.callId) controlCalls.add(event.callId);
          // The command a running call runs, once the provider says it (OpenCode names it only
          // after the call starts): the line and the command a network question shows follow it.
          if (
            event.type === "tool.updated" &&
            !controlCalls.has(event.callId) &&
            !isKithControlTool(event.tool, event.payload)
          ) {
            const detail = describeTool(event.tool, event.payload);
            if (toolsRunning.has(event.callId))
              toolsRunning.set(event.callId, detail.replaceAll(`${cwd}/`, "").slice(0, 240));
            if (runningCommands.has(event.callId)) {
              runningCommands.set(event.callId, toolCommand(event.payload));
              for (const ready of waitingForCommand) ready();
            }
            if (!detail.startsWith("Using ")) {
              if (writingMessageId)
                host.transcript.noteActivity(writingMessageId, event.callId, detail);
              else if (
                execution.leadChat &&
                !execution.leadChat.accepted &&
                execution.leadChat.activity.some(({ id }) => id === event.callId)
              )
                execution.leadChat.activity = recordActivity(
                  execution.leadChat.activity,
                  event.callId,
                  detail.replaceAll(`${cwd}/`, ""),
                );
            }
          }
          if (event.type === "tool.started" && !controlStart) {
            const detail = describeTool(event.tool, event.payload);
            if (event.callId) {
              toolsRunning.set(event.callId, detail.replaceAll(`${cwd}/`, "").slice(0, 240));
              if (event.tool === "command") {
                runningCommands.set(event.callId, toolCommand(event.payload));
                for (const ready of waitingForCommand) ready();
              }
            }
            restartIfSafe();
            if (writingMessageId)
              host.transcript.noteActivity(writingMessageId, event.callId, detail);
            else if (execution.leadChat && !execution.leadChat.accepted)
              execution.leadChat.activity = recordActivity(
                execution.leadChat.activity,
                event.callId,
                detail.replaceAll(`${cwd}/`, ""),
              );
          }
          // Some providers (OpenCode) name the file or pattern only when the call ends: the
          // finished call's description replaces its bare "read"/"glob" line.
          if (
            event.type === "tool.completed" &&
            event.callId &&
            !controlCalls.has(event.callId) &&
            !isKithControlTool(event.tool, event.payload)
          ) {
            const detail = describeTool(event.tool, event.payload);
            // Only a clearer line replaces the one shown when the call started.
            if (detail.startsWith("Using ")) {
              // nothing better to say
            } else if (writingMessageId)
              host.transcript.noteActivity(writingMessageId, event.callId, detail);
            else if (
              execution.leadChat &&
              !execution.leadChat.accepted &&
              execution.leadChat.activity.some(({ id }) => id === event.callId)
            )
              execution.leadChat.activity = recordActivity(
                execution.leadChat.activity,
                event.callId,
                detail.replaceAll(`${cwd}/`, ""),
              );
          }
          if (event.type.startsWith("tool.") && textSource) textSource.toolSince = true;
          if (event.type === "message.delta") {
            const text = separatedText(execution.text, event.text, textSource, event.itemId);
            textSource = { itemId: event.itemId, toolSince: false };
            execution.text += text;
            publishProgress(text);
          }
          if (event.type === "message.completed") finalMessage = event.text;
          if (event.type === "message.completed" && !execution.text) {
            execution.text = event.text;
            publishProgress(event.text);
          }
          if (event.type === "error" || event.type === "turn.failed") {
            failed = event.message;
            // Only the failure that ends the turn counts, and only the adapter's verdict
            // (payload.usageLimit / structured signals), never free text.
            usageLimit = usageLimitOf(event.message, event.payload);
          }
          if (event.type === "session.created") {
            host.workflows.mutate(taskId, generation, (value) => {
              value.nativeContexts ??= {};
              value.nativeContexts[contextKey] = {
                identity: contextIdentity,
                session: {
                  nativeSessionId: event.nativeSessionId,
                  nativeThreadId: event.nativeThreadId,
                  cwd,
                },
              };
            });
            host.repos.updateAttempt(attemptId, {
              state: "running",
              nativeSessionId: event.nativeSessionId,
              nativeThreadId: event.nativeThreadId,
            });
            execution.sessionId = host.conversations.createSession({
              taskId,
              runtime: selection.runtime,
              model: selection.model,
              nativeSessionId: event.nativeSessionId,
              nativeThreadId: event.nativeThreadId,
            }).id;
            if (writingMessageId)
              host.conversations.updateMessage(writingMessageId, {
                sessionId: execution.sessionId,
              });
          }
          const controlEnd =
            event.type === "tool.completed" && event.callId && controlCalls.delete(event.callId);
          if (controlStart || controlEnd) return;
          host.recordRuntimeEvent(
            taskId,
            generation,
            { attemptId, role, workerId, agentName: name },
            event,
          );
        },
        onProcessSpawned: (pid, startedAt) =>
          host.repos.updateAttempt(attemptId, {
            pid,
            processGroupId: pid,
            processStartedAtMs: startedAt,
          }),
        onProcessExited: (info) =>
          host.repos.updateAttempt(attemptId, {
            exitCode: info.exitCode,
            exitSignal: info.signal,
          }),
        openingTimeoutMs: Math.min(30000, host.budget(taskId)),
        requestInteraction,
      },
    );
    // A level change while the session was opening waits for the handle: check it now.
    restartIfSafe();
    watchSilence();
    state = host.workflows.get(taskId)!;
    // A file allowed once from a stop is for the work that resumes: the lead's planning turns
    // may read it too, the next writing session uses it up.
    const usedReadOnce = role !== "supervisor" && state.readOnceNext;
    const granted = worker ? state.grantedOnResume?.[worker.input.id] : undefined;
    // Its job ended while it waited: told once, in the resumed conversation.
    const noteKey =
      worker?.input.id ??
      (role === "implementation" && state.stepId ? leadJobOwner(state.stepId) : null);
    const jobNote = noteKey ? state.resumeNotes?.[noteKey] : undefined;
    // Files earlier steps made outside Git are in the task's copy, not in this worker's own Git
    // copy (Git never carries them): say where they are, to read in place.
    const earlierFiles =
      worker && state.workspace && state.workspace.path !== cwd
        ? ((await ignoredFiles(host.workspace.git, state.workspace.path).catch(() => null))
            ?.files ?? [])
        : [];
    const earlierNote = earlierFiles.length
      ? `Files earlier steps made outside Git are in the task's copy at ${state.workspace!.path}, not in your folder: ${earlierFiles
          .slice(0, 30)
          .map((file) => file.path)
          .join(
            ", ",
          )}${earlierFiles.length > 30 ? ` and ${earlierFiles.length - 30} more` : ""}. Read them there, in place; write your own outputs in your folder.\n`
      : "";
    if (state.sessionRestarts?.[contextKey] || usedReadOnce || granted || jobNote)
      host.workflows.mutate(taskId, generation, (value) => {
        delete value.sessionRestarts?.[contextKey];
        if (usedReadOnce) delete value.readOnceNext;
        if (granted && worker) delete value.grantedOnResume?.[worker.input.id];
        if (jobNote && noteKey) delete value.resumeNotes?.[noteKey];
      });
    const restartNote = [
      jobNote ? `${jobNote}\n\n` : "",
      restartedFor?.stalls
        ? `Kith note: your previous answer stopped arriving (nothing came from ${providerLabel} for ${silenceText(host.turnSilenceMs)}), so Kith resumed this conversation. Continue where you left off.\n\n`
        : "",
      restartedFor?.folders.length
        ? `Kith note: Kith restarted this step after the user allowed ${restartedFor.folders.join(", ")}. It is available now; retry what was blocked.\n\n`
        : "",
      granted
        ? `Kith note: the user allowed ${granted} after your report. It is available now: run again what was blocked (do not report the same blocker without retrying it).\n\n`
        : "",
      switchedFrom
        ? isPlain(state.workspace!)
          ? `Kith note: the previous worker (${host.agents.enabled(task.projectId).find((agent) => agent.id === switchedFrom)?.name ?? switchedFrom}) reached its usage limit, so Kith handed this step to you. Its changes so far are in this folder: look at the files to see what is done, then continue the step.\n\n`
          : `Kith note: the previous worker (${host.agents.enabled(task.projectId).find((agent) => agent.id === switchedFrom)?.name ?? switchedFrom}) reached its usage limit, so Kith handed this step to you. Its changes so far are in this worktree: check \`git status\` and \`git diff\` to see what is done, then continue the step.\n\n`
        : "",
    ].join("");
    const helperText = helperInstructions(policy);
    const knownText = knownAnswers(host.workflows.get(taskId)!);
    // What helpers already answered in this task comes first, helpers on or off.
    const helper = [knownText, helperText]
      .filter(Boolean)
      .map((text) => `\n${text}`)
      .join("");
    const checks = projectChecksText(
      host.repos.getProject(task.projectId)?.verificationCommands ?? [],
    );
    const prompt =
      role === "supervisor"
        ? host.supervisorPrompt(taskId, execution.leadTurn)
        : workerId
          ? `# Your task\nTask: ${task.prompt}\nAcceptance criteria for the whole task:\n${criteriaPrompt(parseCriteria(task.acceptanceCriteria))}\nYour plan steps: ${
              (worker!.input.stepIds ?? [])
                .map((id) => {
                  const step = state.plan.find((entry) => entry.id === id);
                  // The lead's notes for the step, unless the assignment already carries them.
                  const details =
                    step?.details && !worker!.input.objective.includes(step.details)
                      ? ` (${step.details})`
                      : "";
                  return `${step?.title ?? id}${details}`;
                })
                .join("; ") || "none"
            }\nAssignment: ${worker!.input.objective}\nFiles you are expected to change: ${worker!.input.scope.join(", ")}\nDone when: ${worker!.input.successCriteria.join("; ")}\n${earlierNote}${replacementContext(state, worker!)}If you are resuming, check the changes already in your folder first. Do not delegate.\n\n# How to work\n- ${JOB_NOTE}\n- ${TASK_PAGE_NOTE}\n- ${checks}${helper}`
          : `# Your task\nTask: ${task.prompt}\nAcceptance criteria for the whole task:\n${criteriaPrompt(parseCriteria(task.acceptanceCriteria))}\nThe approved plan: ${JSON.stringify(state.plan)}\n${state.blocker ? `Last problem: ${state.blocker}\n` : ""}Implement only step ${state.stepId}: ${state.plan.find((step) => step.id === state.stepId)?.title}.${state.plan.find((step) => step.id === state.stepId)?.details ? `\n${state.plan.find((step) => step.id === state.stepId)!.details}` : ""}\nDo not delegate or expand scope.\n\n# How to work\n- ${JOB_NOTE}\n- ${TASK_PAGE_NOTE}\n- ${checks}${helper}`;
    // The worker's and the implementing lead's report, once, after how to work.
    const reportSection =
      role === "supervisor"
        ? ""
        : workerId
          ? `\n# Reporting\nYour step ends only when you report; include the evidence your step's details ask for. Report through the command channel using ${REPORT_FORMAT} Do not claim checks you did not run.\n`
          : `\n# Reporting\nReport changes, actual checks, the evidence the step's details ask for, and unresolved issues, through the command channel using ${REPORT_FORMAT} Do not claim checks you did not run.\n`;
    // Each role gets its own rules once: the report format is in the worker's Reporting section.
    const reportRules =
      role === "supervisor"
        ? "Send one command per turn with id (unique), action, reason and the action's fields; Kith supplies generation and revision. If Kith rejects it, correct it using its error. After Kith accepts it, end your turn. No command means the turn is incomplete."
        : "If Kith rejects your report, correct it using its error. After Kith accepts it, end your turn.";
    const section = requestsSection(listed);
    const requests = section ? `${section}\n` : "";
    const commandInstructions = nativeTool
      ? `\nKith command channel: call the kith_command tool with ONE JSON object as its \`command\` argument. Do not use a shell command to reach Kith. ${reportRules}\n${requests}`
      : `\nKith command channel: run ${bridge.invocation} with ONE JSON object on stdin, using exactly this shell form: ${bridge.invocation} <<'KITH_COMMAND'\n{...one JSON object...}\nKITH_COMMAND\nThe quoted delimiter prevents shell expansion. Do not append other shell commands. This exact control invocation is permitted and needs no extra permissions. ${reportRules}\n${requests}`;
    // Providers that enforce an output schema answer as their final message, constrained to
    // the actions valid in the current stage. The answer goes through the same handler.
    const answerSchema = schemaAnswer
      ? leadAnswerSchema(
          execution.leadTurn!.actions,
          execution.leadTurn!.messageIds.length > 0,
          host.pageLinked(execution.taskId),
        )
      : undefined;
    // Output-schema leads send only helper commands through the channel: no report rules.
    const helperChannel = nativeTool
      ? `Requests are the one exception: send them by calling the kith_command tool with the JSON object as its \`command\` argument. Your answer is still your final message.\n${requests}`
      : `Requests are the one exception: send them by running ${bridge.invocation} with the JSON object on stdin, using exactly this shell form: ${bridge.invocation} <<'KITH_COMMAND'\n{...one JSON object...}\nKITH_COMMAND\nThis exact invocation is permitted. Your answer is still your final message.\n${requests}`;
    const answerInstructions = schemaAnswer
      ? `\nAnswer format: your final message is your answer to Kith, as one JSON object in the required format (Kith enforces it; only the valid actions are accepted). Set unused fields to null. Do not use a tool or shell command to reach Kith for your answer. Inspect first, then answer.\n${requests ? helperChannel : ""}`
      : commandInstructions;
    const attachmentInstructions =
      attachmentView?.instructions(
        nativeTool
          ? "call the kith_command tool with this object as its command argument"
          : `send this JSON object to ${bridge.invocation} on stdin using the same quoted KITH_COMMAND form`,
      ) ?? "";
    const revisionBeforeTurn = host.core.get(taskId)!.revision;
    const hiddenFiles = sandbox?.hiddenFiles?.() ?? { found: [], complete: true };
    const secretScanComplete = hiddenFiles.complete;
    if (!secretScanComplete)
      // Recorded on the task: some secret files may not be hidden.
      host.event(taskId, "secret_scan_incomplete", { attemptId, worktree: cwd });
    let outcome = await host.runner.turn(
      execution.handle,
      permissionChangeNote +
        restartNote +
        prompt +
        (attachmentInput?.prompt ?? "") +
        (role === "supervisor" ? "" : `\n- ${MISSING_TOOL_RECOVERY}`) +
        limitsNote(limits, cwd, sandbox ? hiddenFiles : undefined, hideSecretFiles, {
          projectFolder: project.canonicalPath,
          access: project.agentAccess,
          // Folders you allowed for this task or always for the project: writable now.
          writableFolders: [
            ...new Set([
              ...(host.workflows.get(taskId)!.folderGrants ?? []),
              ...projectRules()
                .filter(
                  (rule) =>
                    rule.kind === "folder" && rule.action === "allow" && rule.access !== "read",
                )
                .map((rule) => rule.value),
            ]),
          ],
        }) +
        skills +
        mergeNote +
        reportSection +
        answerInstructions +
        attachmentInstructions,
      // The coordinator's working-time clock ends the turn; it pauses while the user is asked.
      Number.POSITIVE_INFINITY,
      answerSchema,
      attachmentInput?.images,
    );
    while (
      outcome === "completed" &&
      !endedEarly &&
      host.current(execution) &&
      pendingDocumentImages.size
    ) {
      const batch = [...pendingDocumentImages.values()].slice(0, 3);
      for (const image of batch) {
        pendingDocumentImages.delete(image.path);
        deliveredDocumentImages.add(image.path);
      }
      finalMessage = "";
      execution.text = "";
      outcome = await host.runner.turn(
        execution.handle,
        `Continue the same user request. The new images below are the PDF pages you asked to inspect. Use their visible contents before answering. Their order is:\n${batch.map((image, index) => `${index + 1}. ${image.caption}`).join("\n")}\n` +
          answerInstructions +
          attachmentInstructions,
        Number.POSITIVE_INFINITY,
        answerSchema,
        batch,
      );
    }
    // A worker's step ends with its report, not with its turn: an agent may end a turn while
    // its job runs (Claude Code backgrounds long commands). The same session (and sandbox, so
    // the job keeps running) continues while each turn made progress.
    let continuations = 0;
    while (
      role !== "supervisor" &&
      workerId &&
      outcome === "completed" &&
      !endedEarly &&
      host.current(execution) &&
      !report &&
      toolCallsThisTurn > 0 &&
      // A job Kith runs: the worker waits for Kith to wake it, not by prompting.
      !runningJob() &&
      continuations < WORKER_CONTINUATIONS
    ) {
      continuations++;
      toolCallsThisTurn = 0;
      finalMessage = "";
      execution.text = "";
      host.event(taskId, "worker_continued", { attemptId, workerId, continuations });
      outcome = await host.runner.turn(
        execution.handle,
        WORKER_CONTINUE_NOTE + answerInstructions,
        Number.POSITIVE_INFINITY,
        answerSchema,
      );
    }
    if (!host.current(execution)) return;
    if (schemaAnswer && outcome === "completed" && !commandApplied) {
      const answer = parseLeadAnswer(finalMessage || execution.text);
      if (answer === null) {
        lastCommandError = "The final answer was not the required JSON object.";
        rejected(lastCommandError, finalMessage);
      } else {
        const reply = await bridge.call(answer);
        if (!reply.ok) lastCommandError = reply.error.message;
        if (!reply.ok && reply.error.message === HELPER_COLLECT_FIRST) keepHelper = true;
      }
      if (!host.current(execution)) return;
    }
    // The lead's question waited for the turn to end; nothing replaced it, so it stands.
    await applyHeldAsk();
    if (!host.current(execution)) return;
    // Closed after its report was accepted (tightened level, or silence): the turn is done.
    if (outcome !== "completed" && !endedEarly) {
      if (lastCommandError && !commandApplied)
        throw new CommandError("NOT_READY", lastCommandError);
      throw new Error(failed ?? `${role} turn ${outcome}`);
    }
    if (role === "supervisor") {
      if (commandApplied && host.core.get(taskId)!.revision === revisionBeforeTurn) {
        host.workflows.mutate(taskId, generation, (value) => {
          value.noProgress++;
        });
        if (host.workflows.get(taskId)!.noProgress >= policy.maxNoProgress)
          throw new CommandError(
            "LIMIT_REACHED",
            "Repeated acknowledged commands made no workflow progress. Human input is required.",
          );
      }
      if ((await host.workspace.fingerprint(cwd, isPlain(state.workspace!))) !== baseline)
        throw new Error(
          state.workspace!.kind === "project"
            ? "Files in your project folder changed while the lead was only reading (by you, another program, or the lead). Nothing was undone; the task stopped. Check the changes, then resume."
            : "Files in the task's workspace changed while the lead was only reading. Nothing was undone; the task stopped. Check the changes, then resume.",
        );
      if (!commandApplied)
        throw new CommandError(
          "COMMAND_REQUIRED",
          lastCommandError ??
            "No supervisor operation was submitted. Use the command channel, not conversational JSON.",
        );
    } else if (workerId) {
      const waitingFor = !report ? runningJob() : undefined;
      if (waitingFor) {
        // Its job runs on its own: the step waits, the session ends, and Kith wakes this worker
        // in the same conversation when the job ends (checkJobs).
        host.workflows.mutate(taskId, generation, (value) => {
          const entry = value.workers.find((item) => item.input.id === workerId)!;
          entry.dispatchState = "queued";
          entry.waitingJob = waitingFor.id;
        });
        host.event(taskId, "worker_waiting_job", { workerId, jobId: waitingFor.id });
        return;
      }
      if (!report)
        throw new CommandError(
          "COMMAND_REQUIRED",
          "No worker report was submitted through the command channel.",
        );
      const workerReport = report as ReturnType<typeof StructuredWorkerReportSchema.parse>;
      host.workflows.mutate(taskId, generation, (value) => {
        const entry = value.workers.find((item) => item.input.id === workerId)!;
        entry.report = {
          ...workerReport,
          ...helperIdsOf(value, workerId),
          status: workerReport.outcome === "done" ? "completed" : "failed",
          // Not measured until Kith keeps the attempt's result (below).
          headSha: null,
          dirty: true,
          changedFiles: null,
          failure: describeBlockers(workerReport.blockers) || null,
        };
        // The worker reported (any verdict): its usage-limit episode is over.
        entry.fallbackTried = [];
        entry.fallbackExhausted = null;
        // Recorded as filed: a cancel, repair or replacement may follow instead of a finish.
        host.workflows.recordReportFiled(taskId, entry);
      });
      if (workerReport.outcome !== "done") {
        // Whatever the verdict, the attempt's work is kept on its own branch and really counted.
        // It is not merged: only a result the lead accepts reaches the task's code.
        // Only while this execution is current, as on the stop and failure paths below.
        const kept = host.current(execution)
          ? await host.workspace.keep(
              taskId,
              worker!,
              `Kith worker ${workerId} (kept: ${workerReport.outcome})`,
            )
          : null;
        if (kept && host.current(execution))
          host.workflows.mutate(taskId, generation, (value) => {
            const entry = value.workers.find((item) => item.input.id === workerId)!;
            if (kept.headSha) {
              entry.sourceSha = worker!.sourceSha;
              entry.snapshot = worker!.snapshot;
              entry.left = worker!.left;
            }
            entry.report = {
              ...entry.report!,
              headSha: kept.headSha,
              dirty: kept.dirty,
              changedFiles: kept.changedFiles,
              failure: withKeepError(entry.report!.failure, kept),
            };
          });
        const stop = await stopFor(workerReport.outcome, workerReport.blockers);
        if (stop) throw new StepStopError(stop);
        throw new Error(
          `Worker reported ${workerReport.outcome}: ${workerReport.summary}; ${describeBlockers(workerReport.blockers)}${kithNote ? `\n${kithNote}` : ""}`,
        );
      }
      if (stepId && host.workflows.get(taskId)!.lastStepOutcome?.[stepId])
        host.workflows.mutate(taskId, generation, (value) => {
          delete value.lastStepOutcome![stepId];
        });
      host.conversations.updateMessage(writingMessageId!, {
        text: workerReport.summary,
        payload: { workerReport: workerReport },
      });
      if (!isPlain(state.workspace!)) await finishKithMerge(host.workspace.git, cwd);
      if (!host.current(execution)) return;
      const kept = await host.workspace.keep(taskId, worker!, `Kith worker ${workerId}`);
      // A no-VCS worker's work is in the project folder already: there is no commit to keep.
      if (!kept.headSha && !isPlain(state.workspace!))
        throw new Error(
          `Kith could not keep the worker's result: ${kept.error ?? "unknown error"}`,
        );
      if (!host.current(execution)) return;
      host.workflows.mutate(taskId, generation, (value) => {
        const entry = value.workers.find((candidate) => candidate.input.id === workerId)!;
        entry.sourceSha = worker!.sourceSha;
        entry.snapshot = worker!.snapshot;
        entry.left = worker!.left;
        entry.dispatchState = "completed";
        entry.reviewState = "reported";
        entry.finishedAt = new Date().toISOString();
        entry.report = {
          ...helperIdsOf(value, workerId),
          status: "completed",
          summary: workerReport.summary,
          outcome: workerReport.outcome,
          checks: workerReport.checks,
          blockers: workerReport.blockers,
          headSha: kept.headSha,
          dirty: kept.dirty,
          changedFiles: kept.changedFiles,
          failure: null,
        };
        host.workflows.recordWorkerReported(taskId, entry);
      });
    } else {
      const waitingFor = !report ? runningJob() : undefined;
      if (waitingFor) {
        // The lead's own step waits for its job; Kith wakes this turn's conversation when it ends.
        host.workflows.mutate(taskId, generation, (value) => {
          value.leadWaitingJob = waitingFor.id;
        });
        host.event(taskId, "lead_waiting_job", { stepId: state.stepId, jobId: waitingFor.id });
        return;
      }
      if (!report)
        throw new CommandError(
          "COMMAND_REQUIRED",
          "No implementation report was submitted through the command channel.",
        );
      const implementationReport = report as ReturnType<typeof StructuredWorkerReportSchema.parse>;
      // A merge Kith started for this step is finished by Kith, whoever implements it.
      if (!isPlain(state.workspace!)) await finishKithMerge(host.workspace.git, cwd);
      if (!host.current(execution)) return;
      // Protected files the user has not approved: the step's work stays uncommitted until
      // they answer (the step itself is done; see answerProtectedFiles).
      const protectedFiles = await host.commitStepWork(taskId, state.stepId);
      if (
        state.workspace!.kind === "project" &&
        !isPlain(state.workspace!) &&
        (await host.workspace.git.runOrThrow(cwd, ["rev-parse", "HEAD"])).trim() !==
          state.workspace!.baseSha
      )
        throw new Error("Project HEAD changed during in-place execution. No reset was performed.");
      const fingerprint = await host.workspace.fingerprint(cwd, isPlain(state.workspace!));
      if (!host.current(execution)) return;
      host.workflows.mutate(
        taskId,
        generation,
        (value) => {
          const step = value.plan.find((entry) => entry.id === value.stepId)!;
          step.status = implementationReport.outcome === "done" ? "reported" : "failed";
          step.outcome = [
            implementationReport.summary,
            ...implementationReport.checks.map((check) => `${check.result}: ${check.command}`),
            ...implementationReport.blockers.map(
              (blocker) => `Blocked (${blocker.kind}): ${blocker.detail}`,
            ),
          ]
            .join("\n")
            .slice(-10000);
          // The step is reported: the lead has no step selected any more.
          value.stepId = null;
          value.workspace!.fingerprint = fingerprint;
          value.verification.status = "not_run";
        },
        "reviewing",
      );
      if (needsProtectedDecision(protectedFiles))
        host.block(taskId, protectedFilesMessage(protectedFiles), {
          kind: "protected_files_changed",
          stepId: state.stepId,
          workerId: null,
          ...protectedFiles,
        });
      else if (implementationReport.outcome !== "done") {
        const stop = await stopFor(implementationReport.outcome, implementationReport.blockers);
        if (stop) host.block(taskId, stop.message, stop.action);
        else if (kithNote) {
          const note = kithNote;
          // The lead reviews its step with Kith's answer beside the agent's report.
          host.workflows.mutate(taskId, generation, (value) => {
            const step = value.plan.find((entry) => entry.id === stepId);
            if (step) step.outcome = `${step.outcome ?? ""}\n${note}`.slice(-10000);
          });
        }
      } else if (stepId && host.workflows.get(taskId)!.lastStepOutcome?.[stepId])
        host.workflows.mutate(taskId, generation, (value) => {
          delete value.lastStepOutcome![stepId];
        });
    }
    if (writingMessageId) host.transcript.finishAssistant(writingMessageId, "delivered");
    host.repos.updateAttempt(attemptId, {
      state: "completed",
      endedAt: new Date().toISOString(),
    });
  } catch (error) {
    // The turn failed after the lead asked the user: the question stands, the turn is done.
    if (heldAsk && !commandApplied && host.current(execution)) {
      await applyHeldAsk();
      if (commandApplied) {
        if (writingMessageId) host.transcript.finishAssistant(writingMessageId, "delivered");
        host.repos.updateAttempt(attemptId, {
          state: "completed",
          endedAt: new Date().toISOString(),
        });
        return;
      }
    }
    const reason = error instanceof Error ? error.message : String(error);
    // A worker attempt that ends here keeps its work on its own branch, really counted (only
    // while this execution is current: a killed one's process may still be writing).
    const keepAttempt = (end: string) => {
      const outcome =
        host.workflows.get(taskId)?.workers.find((item) => item.input.id === workerId)?.report
          ?.outcome ?? end;
      return host.workspace.keep(
        taskId,
        worker!,
        outcome === "done"
          ? `Kith worker ${workerId}`
          : `Kith worker ${workerId} (kept: ${outcome})`,
      );
    };
    // The turn failed while a question waited for you (e.g. the agent's request timed out while
    // the sandbox asked about a site): wait for your answer. Allowed, the turn starts again, as
    // after any permission you grant mid-turn; denied, it fails as it would have.
    if (unanswered.size && !restart && host.current(execution)) {
      const replies = await Promise.all([...unanswered]);
      if (
        host.current(execution) &&
        replies.some((reply) => !["deny", "reject", "always_deny"].includes(reply.response))
      )
        restart = { folders: [], stalls: 0, readOnce: [] };
    }
    // The user allowed a folder or changed the permission level, or the provider went silent:
    // not a failure and no retry. The same step starts again (same provider session) in a new
    // sandbox under the task's level; silent twice in a row, the task stops for the user first.
    if ((restart || stalledOut) && host.current(execution)) {
      const opened = (restart as { folders: string[] } | null)?.folders ?? [];
      const stopped = `${providerLabel} stopped responding mid-answer.`;
      const note = stalledOut
        ? stopped
        : opened.length
          ? `Restarting to apply the new permissions for ${opened.join(", ")}.`
          : (restart as { stalls: number } | null)?.stalls
            ? `No reply from ${providerLabel} for ${silenceText(host.turnSilenceMs)}. Resuming the conversation.`
            : "Restarting to apply the new permissions.";
      host.repos.updateAttempt(attemptId, {
        state: "interrupted",
        endedAt: new Date().toISOString(),
        error: note,
      });
      // Chat says why this answer ends here, after whatever part of it arrived.
      if (writingMessageId) {
        if (execution.text.trim()) host.transcript.appendAssistant(writingMessageId, `\n\n${note}`);
        host.transcript.finishAssistant(writingMessageId, "interrupted", note);
      }
      host.event(taskId, "session_restart", {
        attemptId,
        role,
        workerId,
        folders: opened,
      });
      host.workflows.mutate(taskId, generation, (value) => {
        value.sessionRestarts ??= {};
        value.sessionRestarts[contextKey] = {
          contextKey,
          stepKey: sessionRestartStepKey(value, workerId),
          generation,
          folders: opened,
          ...((restart as { stalls: number } | null)?.stalls
            ? { stalls: (restart as { stalls: number }).stalls }
            : {}),
          ...((restart as { readOnce: string[] } | null)?.readOnce.length
            ? { readOnce: (restart as { readOnce: string[] }).readOnce }
            : {}),
        };
      });
      if (workerId)
        host.workflows.mutate(taskId, generation, (value) => {
          const record = value.workers.find((item) => item.input.id === workerId)!;
          // Recorded as the attempt row records it (interrupted) before the restart replaces it.
          host.workflows.reportAttempt(taskId, record, "interrupted");
          record.dispatchState = "queued";
          // This attempt does not count as a try of this agent.
          record.attemptedAgentIds.pop();
          for (const step of value.plan)
            if (record.input.stepIds?.includes(step.id) && step.status === "running")
              step.status = "pending";
        });
      // An interrupted lead step stays selected (stepId): it resumes as it was.
      else if (role === "implementation")
        host.workflows.mutate(taskId, generation, () => {}, "reviewing");
      if (stalledOut) host.block(taskId, stopped);
      return;
    }
    // The login ran out of usage: not a failed attempt. The same work waits for the login.
    if (usageLimit && host.current(execution) && !commandApplied) {
      host.repos.updateAttempt(attemptId, {
        state: "interrupted",
        endedAt: new Date().toISOString(),
        error: reason,
      });
      if (writingMessageId)
        host.transcript.finishAssistant(writingMessageId, "interrupted", reason);
      if (role === "implementation") {
        const fingerprint = await host.workspace.fingerprint(cwd, isPlain(state.workspace!));
        if (!host.current(execution)) return;
        host.workflows.mutate(taskId, generation, (value) => {
          value.workspace!.fingerprint = fingerprint;
          value.sessionRestarts ??= {};
          value.sessionRestarts.implementation = {
            contextKey: "implementation",
            stepKey: sessionRestartStepKey(value, null),
            generation,
            folders: [],
          };
        });
      }
      host.pauseLogin(execution, selection, usageLimit, reason);
      return;
    }
    host.repos.updateAttempt(attemptId, {
      state: host.current(execution) ? "failed" : "interrupted",
      endedAt: new Date().toISOString(),
      error: reason,
    });
    if (writingMessageId)
      host.transcript.finishAssistant(
        writingMessageId,
        host.current(execution) ? "failed" : "interrupted",
        reason,
      );
    // The agent could not start for a reason a retry cannot fix (no sandbox, provider not
    // sandboxable, Kith's own sign-in missing): stop and say how to fix it.
    if (host.current(execution) && isSetupBlock(error)) {
      if (workerId)
        host.workflows.mutate(taskId, generation, (value) => {
          const record = value.workers.find((item) => item.input.id === workerId)!;
          record.dispatchState = "failed";
          host.workflows.recordWorkerReported(taskId, record);
          for (const step of value.plan)
            if (record.input.stepIds?.includes(step.id) && step.status !== "completed")
              step.status = "failed";
        });
      // Carries the sign-in step (details.signIn) to the stop panel.
      host.blockOnError(taskId, error);
      return;
    }
    // The sandbox refused a site during the attempt: whatever the agent said, that is what
    // stopped it, and another try would hit the same wall.
    const stop =
      error instanceof StepStopError
        ? error.stop
        : host.current(execution) && stepId && (role === "implementation" || workerId)
          ? withDeniedCommand(
              stepStop(stepId, workerId, [], stopDenials(), cwd, [], false, stepLabel()),
            )
          : null;
    if (stop && host.current(execution)) {
      const kept = workerId ? await keepAttempt("stopped") : null;
      if (!host.current(execution)) throw error;
      if (workerId && kept)
        host.workflows.mutate(
          taskId,
          generation,
          (value) => {
            const record = value.workers.find((item) => item.input.id === workerId)!;
            record.dispatchState = "failed";
            if (kept.headSha) {
              record.sourceSha = worker!.sourceSha;
              record.snapshot = worker!.snapshot;
              record.left = worker!.left;
            }
            record.report = {
              ...record.report,
              status: "failed",
              summary: record.report?.summary ?? reason,
              headSha: kept.headSha,
              dirty: kept.dirty,
              changedFiles: kept.changedFiles,
              failure: withKeepError(stop.message, kept),
            };
            host.workflows.recordWorkerReported(taskId, record);
            for (const step of value.plan)
              if (record.input.stepIds?.includes(step.id) && step.status !== "completed")
                step.status = "failed";
          },
          "reviewing",
        );
      host.block(taskId, stop.message, stop.action);
      return;
    }
    if (
      host.current(execution) &&
      (role === "supervisor" || role === "implementation") &&
      error instanceof CommandError &&
      !commandApplied
    ) {
      const current = host.workflows.get(taskId)!;
      // Decision 1: one retry; a second failed answer stops and asks the user.
      if (current.corrections < LEAD_ANSWER_RETRIES) {
        host.workflows.mutate(
          taskId,
          generation,
          (value) => {
            value.corrections++;
            value.blocker = `Command correction required (${error.code}): ${reason}`;
          },
          "reviewing",
        );
        correctionComing = true;
        return;
      }
    }
    if (
      host.current(execution) &&
      (role === "supervisor" || role === "implementation") &&
      error instanceof CommandError &&
      !commandApplied
    ) {
      throw new CommandError(
        error.code,
        role === "supervisor"
          ? `The lead could not give a valid answer ${LEAD_ANSWER_LIMIT} times in a row while ${leadTurnLabel(execution.leadTurn!)}. Last problem: ${reason} Send a message in Chat, then resume.`
          : `The lead's implementation turn did not report its result ${LEAD_ANSWER_LIMIT} times in a row. Last problem: ${reason} Send a message in Chat, then resume.`,
      );
    }
    if (host.current(execution) && workerId) {
      const stateNow = host.workflows.get(taskId)!;
      const entry = stateNow.workers.find((candidate) => candidate.input.id === workerId)!;
      const currentPolicy = host.core.get(taskId)!.policy;
      const policyViolation =
        error instanceof WorkspaceSafetyError ||
        (error instanceof HarnessError &&
          ["RECOVERY_REQUIRES_ATTENTION", "GIT_WORKTREE_CONFLICT"].includes(error.code));
      const candidate =
        !policyViolation && (!entry.report?.outcome || entry.report.outcome === "done")
          ? currentPolicy.workerAgentIds.find(
              (id) =>
                !entry.attemptedAgentIds.includes(id) &&
                host.agents.enabled(project.id).some((agent) => agent.id === id),
            )
          : undefined;
      if (
        candidate &&
        entry.retries < currentPolicy.maxRepairs &&
        stateNow.repairs < currentPolicy.maxRepairs
      ) {
        const agent = host.agents.enabled(project.id).find((agent) => agent.id === candidate)!;
        host.workflows.mutate(
          taskId,
          generation,
          (value) => {
            const record = value.workers.find((item) => item.input.id === workerId)!;
            // The failed attempt's end, before the retry replaces it.
            host.workflows.reportAttempt(taskId, record, record.report?.outcome ?? "failed");
            record.attemptFailures.push({
              agentId: record.input.agentId,
              error: reason,
              at: new Date().toISOString(),
            });
            record.input.agentId = candidate;
            record.selection = host.workerSelectionOf(taskId, agent);
            record.retries++;
            value.repairs++;
            record.dispatchState = "blocked";
          },
          "waiting_workers",
        );
        return;
      }
      const kept = await keepAttempt("failed");
      if (!host.current(execution)) throw error;
      host.workflows.mutate(
        taskId,
        generation,
        (value) => {
          const record = value.workers.find((item) => item.input.id === workerId)!;
          record.dispatchState = "failed";
          if (kept.headSha) {
            record.sourceSha = worker!.sourceSha;
            record.snapshot = worker!.snapshot;
            record.left = worker!.left;
          }
          record.report = {
            ...record.report,
            status: "failed",
            summary: execution.text.slice(-100000),
            headSha: kept.headSha,
            dirty: kept.dirty,
            changedFiles: kept.changedFiles,
            failure: withKeepError(reason, kept),
          };
          host.workflows.recordWorkerReported(taskId, record);
          value.stepId = null;
        },
        "reviewing",
      );
      if (!policyViolation) return;
    }
    throw error;
  } finally {
    clearTimeout(restartDeadline);
    clearInterval(silenceWatch);
    execution.silentSince = undefined;
    await bridge?.close();
    // Questions this turn never collected stop with it: no one is left to read their answers.
    // Kept questions wait only for a correction turn that is actually coming.
    if (keepHelper && correctionComing && host.current(execution))
      host.keepLeadHelper(taskId, helperCaller.asked);
    else if (helperCaller.asked.length)
      host.stopTaskHelper(taskId, HELPER_NOT_COLLECTED, helperCaller.asked);
    for (const question of execution.pending.values())
      question.resolve({ response: "reject", message: SESSION_ENDED });
    execution.pending.clear();
    host.repos.markInteractionsStale(attemptId);
    if (execution.handle) await host.runner.close(execution.handle);
    await attachmentView?.close();
    if (agentHome) host.syncAgentHome(agentHome);
    if (host.core.get(taskId)?.phase === "done" && host.workflows.get(taskId)?.answeredInChat)
      host.workflows.release(`checkout:${taskId}`);
    if (!host.current(execution))
      host.repos.updateAttempt(attemptId, {
        state: "interrupted",
        endedAt: new Date().toISOString(),
      });
    if (execution.sessionId)
      host.conversations.updateSession(execution.sessionId, {
        state: host.current(execution) ? "closed" : "interrupted",
        closedAt: new Date().toISOString(),
      });
  }
}

/**
 * The conflicted result this attempt merges in and resolves: in a task copy (Git can merge it);
 * in the project folder there is no branch to merge, so the attempt reapplies the changes.
 */
function resolvableConflict(state: WorkflowState, worker: WorkerRecord): WorkerRecord | undefined {
  return state.workspace?.kind === "project" ? undefined : conflictedPredecessor(state, worker);
}

/**
 * Stop the running jobs of the attempt `workerId` (its owner is told nothing: a new attempt
 * takes the step) and wait briefly for them to end. Returns the jobs Kith stopped, and the ids of
 * those still running then.
 */
async function stopJobsOf(
  host: TaskCoordinator,
  taskId: string,
  workerId: string,
): Promise<{ stopped: Array<{ id: string; name: string; command: string }>; running: string[] }> {
  const running = (host.workflows.get(taskId)?.jobs ?? []).filter(
    (job) => job.workerId === workerId && job.state === "running",
  );
  for (const job of running) host.stopJob(taskId, job.id, true);
  const deadline = Date.now() + 6000;
  const ended = (folder: string) => {
    const { status, lost } = readJob(folder, 0);
    return !status || status.state === "exited" || lost;
  };
  while (running.some((job) => !ended(job.folder)) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 100));
  return {
    stopped: running.map(({ id, name, command }) => ({ id, name, command })),
    running: running.filter((job) => !ended(job.folder)).map((job) => job.id),
  };
}

/** For a replacement assignment: where it starts, and the replaced attempt's jobs Kith stopped. */
function replacementContext(state: WorkflowState, worker: WorkerRecord): string {
  const jobs = worker.stoppedJobs ?? [];
  const stopped = jobs.length
    ? `Kith stopped ${jobs.length === 1 ? "job" : "jobs"} ${jobs.map((job) => `"${job.name}" (${job.command.slice(0, 200)})`).join(", ")} of attempt "${worker.input.supersedesAssignmentId}" when this attempt started; start ${jobs.length === 1 ? "it" : "them"} again if still needed.\n`
    : "";
  return replacementStart(state, worker) + stopped;
}

/** For a replacement assignment: what the replaced one changed and why it did not land. */
function replacementStart(state: WorkflowState, worker: WorkerRecord): string {
  const previousId = worker.input.supersedesAssignmentId;
  const previous = previousId
    ? state.workers.find((entry) => entry.input.id === previousId)
    : undefined;
  if (!previous) return "";
  const rework = worker.rework;
  if (isPlain(state.workspace))
    return rework?.kind === "start_over"
      ? `This replaces assignment "${previous.input.id}": the lead chose to start the step over. Its work is still in this folder (Kith keeps no copy and undoes nothing): remove or replace what the step does not need.\n`
      : `This replaces assignment "${previous.input.id}": the work it left is in this folder. Apply the lead's notes; do not redo the step.\n`;
  const lost = worker.leftoversNotKept;
  const notKept = lost
    ? `Kith could not keep the last changes in ${lost.folder} (${lost.reason}); they are not in your folder.\n`
    : "";
  if (rework?.kind === "continue" || rework?.kind === "on_kept_result") {
    const ignored =
      rework.kind === "on_kept_result" &&
      previous.worktreePath &&
      previous.worktreePath !== worker.worktreePath &&
      existsSync(previous.worktreePath)
        ? `Files it made in folders Git ignores stay in ${previous.worktreePath}; Git does not carry them.\n`
        : "";
    return `Your folder already holds attempt "${rework.from}"'s work${notKept ? ", as far as Kith could keep it" : ""}: what it committed (\`git diff ${worker.inputSha}\` shows the whole step so far), and the files it made but did not commit, back as uncommitted files (commit the ones that are part of your work). Apply the lead's notes; do not redo the step.\n${notKept}${ignored}`;
  }
  if (rework?.kind === "start_over")
    return `This replaces assignment "${previous.input.id}": the lead chose to start the step over. You start from the task's code; that attempt's work is not in your folder.\n`;
  const files = previous.integration?.conflictFiles ?? [];
  if (resolvableConflict(state, worker))
    return `This replaces assignment "${previous.input.id}": its result was accepted, but merging it into the task conflicted${files.length ? ` in ${files.join(", ")}` : ""}, because work merged since changes the same lines. Kith has started merging that result into your copy, on top of the current task code. Resolve the conflicts so both the task's current work and that result are kept, check the step still works, and report. Do not redo the step.\n`;
  const failure = previous.report?.failure ? `: ${previous.report.failure.slice(0, 2000)}` : "";
  if (previous.integration?.state !== "conflicted")
    return `This replaces assignment "${previous.input.id}": it failed${failure}.${notKept ? " You start" : " It left no changes; you start"} from the task's code.\n${notKept}`;
  const problem = `merging it into the task conflicted${files.length ? ` in ${files.join(", ")}` : ""}; the task code now contains other work that touches the same lines`;
  const patch = previous.snapshot?.patch
    ? `Its changes were:\n${previous.snapshot.patch.slice(0, 20000)}\n`
    : "";
  return `This replaces assignment "${previous.input.id}": ${problem}. You start from the current task code. Reapply its intent on top of it, keeping the work already in the task, and resolve any overlap sensibly.\n${patch}`;
}

/** An attempt's failure text, with why Kith could not keep its work (when it could not). */
function withKeepError(failure: string | null | undefined, kept: KeptResult): string | null {
  if (!kept.error) return failure ?? null;
  if (failure?.includes(kept.error)) return failure;
  return [failure, `Kith could not keep this attempt's work: ${kept.error}`]
    .filter(Boolean)
    .join("\n");
}

/** The attempt stopped for something only the user can change (see step-blockers). */
class StepStopError extends Error {
  constructor(readonly stop: StepStop) {
    super(stop.message);
  }
}

/** The one reminder for a report made without committing: the new files it would leave out. */
function uncommittedMessage(paths: string[]): string {
  const shown = paths.slice(0, 30).join(", ");
  const more = paths.length > 30 ? ` and ${paths.length - 30} more` : "";
  return `You reported done but committed nothing, so your result is empty. New files in your folder: ${shown}${more}. Commit the ones that are part of your work (git add <files>, then git commit -m "<what you did>"), leave out caches and generated files, then send your report again. A second report is taken as it is.`;
}

function describeBlockers(blockers: Array<{ kind: string; detail: string }>): string {
  return blockers.map((blocker) => `${blocker.kind}: ${blocker.detail}`).join("; ");
}

/** Errors that stop the task instead of being retried: the session could not start at all. */
function isSetupBlock(error: unknown): error is HarnessError {
  return (
    error instanceof HarnessError &&
    !error.retryable &&
    ["SANDBOX_UNAVAILABLE", "PROFILE_NOT_AUTHENTICATED"].includes(error.code)
  );
}

/** "20 s", "5 min": how long a turn may stay silent, in words. */
function silenceText(ms: number): string {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;
}

/** The step(s) a folder restart belongs to: the worker's steps, or the current step. */
export function sessionRestartStepKey(
  state: {
    stepId: string | null;
    workers: Array<{ input: { id: string; stepIds?: string[] } }>;
  },
  workerId: string | null | undefined,
): string {
  if (!workerId) return state.stepId ?? "";
  const worker = state.workers.find((item) => item.input.id === workerId);
  return (worker?.input.stepIds ?? []).join(",");
}

/**
 * The folders of a folder restart this session resumes, or null: the marker must name the same
 * context, step(s) and run generation, so a stale one never skips the clean-workspace check.
 */
export function sessionRestartFor(
  state: Parameters<typeof sessionRestartStepKey>[0] & Pick<WorkflowState, "sessionRestarts">,
  contextKey: string,
  workerId: string | null | undefined,
  generation: number,
): { folders: string[]; stalls: number; readOnce: string[] } | null {
  const marker = state.sessionRestarts?.[contextKey];
  if (!marker) return null;
  return marker.contextKey === contextKey &&
    marker.stepKey === sessionRestartStepKey(state, workerId) &&
    marker.generation === generation
    ? { folders: marker.folders, stalls: marker.stalls ?? 0, readOnce: marker.readOnce ?? [] }
    : null;
}

/** The helper questions a worker asked, for its report (absent when it asked none). */
function helperIdsOf(state: WorkflowState, workerId: string): { helperIds?: string[] } {
  const ids = workerHelper(state, workerId).map((question) => question.id);
  return ids.length ? { helperIds: ids } : {};
}

/**
 * Whether every path a directory request names is readable in this session: not under a denied
 * read unless re-allowed, or a granted read folder, and not under a `refused` folder (a project
 * deny rule). No wall (Full): everything is but the refused folders.
 */
export function sessionCanRead(
  patterns: unknown,
  wall: { denyRead: string[]; allowRead: string[] } | undefined,
  grants: readonly string[] = [],
  refused: readonly string[] = [],
): boolean {
  if (!Array.isArray(patterns) || !patterns.length) return false;
  const under = (root: string, path: string) => path === root || path.startsWith(`${root}/`);
  return patterns.every((pattern) => {
    if (typeof pattern !== "string" || !pattern.startsWith("/")) return false;
    const path = resolve(pattern.replace(/\/\*{1,2}$/, ""));
    if (refused.some((root) => under(resolve(root), path) || under(path, resolve(root))))
      return false;
    if (!wall) return true;
    const reAllowed = [...wall.allowRead, ...grants].some((root) => under(resolve(root), path));
    const denied = wall.denyRead.some((root) => under(resolve(root), path));
    return reAllowed || !denied;
  });
}

/** A job request's fields (`command-requests.ts`), checked. */
export function jobRequest(
  name: "job" | "job_status" | "job_stop",
  fields: Record<string, unknown>,
):
  | { kind: "start"; command: string; name: string }
  | { kind: "status"; id: string }
  | { kind: "stop"; id: string } {
  if (name !== "job") {
    if (typeof fields.id !== "string" || !fields.id)
      throw new CommandError("INVALID_COMMAND", `Send it as ${request(name).example}.`);
    return { kind: name === "job_stop" ? "stop" : "status", id: fields.id };
  }
  const { command, name: title } = fields;
  if (typeof command !== "string" || !command.trim())
    throw new CommandError("INVALID_COMMAND", `A job needs a command: ${request("job").example}.`);
  return { kind: "start", command, name: typeof title === "string" ? title.slice(0, 80) : "" };
}
