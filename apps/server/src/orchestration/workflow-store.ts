import type { NativeSession } from "@kith/adapter-contract";
import type {
  AccessSubject,
  AssignmentInput,
  CriterionAssessmentSchema,
  HelperQuestion,
  LeadAssignment,
  LeadDecision,
  LeadPhase,
  LeadQuestion,
  LeadStep,
  MergeConflict,
  RequestPart,
  RuntimeSelection,
  SettledPageQuestion,
} from "@kith/contracts";
import {
  assignmentDependencies,
  type BlockerAction,
  dependencyLoop,
  HarnessError,
  ownsSteps,
  type TaskFact,
} from "@kith/contracts";
import type { z } from "zod";
import type { Database } from "../db/database.js";
import { decisionPayloadHash } from "../db/decision-records.js";
import {
  attemptReported,
  completionReview,
  helperAnswered,
  helperAsked,
  helperGroupKey,
  type LooseCompletion,
  type LooseHelper,
  type LooseWorker,
  workerReported,
  workerStarted,
} from "../db/history-facts.js";
import { InboxRepository } from "../db/inbox-repository.js";
import { type PlanRevisionEntry, planRevisionHistory } from "../db/plan-revisions.js";
import { FIRST_START_SQL, TaskJournal } from "../db/task-journal.js";
import type { JobAsk } from "../sandbox/job-host.js";
import { isProcessAlive, processStartTimeMs } from "../util/process.js";
import { takeSuggested } from "./lead-questions.js";
import { workerCanStart } from "./lead-stage.js";
import { workersUnsettled } from "./next-jobs.js";
import {
  accountKeyOf,
  decideSlot,
  type RunningSession,
  type SessionKind,
  type SlotDecision,
  type SlotLimits,
} from "./session-slots.js";
import type { LeadRun } from "./store.js";

/** A long job a worker started through Kith (phase 2): it runs on its own, see sandbox/jobs.ts. */
export interface JobRecord {
  id: string;
  workerId: string;
  stepId: string | null;
  /** A short name the worker gave it ("QLoRA sweep"). */
  name: string;
  command: string;
  /** Its files: job.json, status.json, output.log. */
  folder: string;
  startedAt: string;
  state: "running" | "exited" | "stopped" | "lost";
  exitCode?: number | null;
  endedAt?: string;
  /**
   * Sites it needed and could not reach yet, as its host recorded them; shown in "Needs you"
   * until answered. `answer`: the user's (or the task got the permission another way: "allow").
   */
  asks?: Array<JobAsk & { answer?: "allow" | "deny" }>;
  /** Check-ins done (its owner woken to look at it), when the last was, and the log's size then. */
  checkIns?: number;
  checkedAt?: string;
  checkedSize?: number;
}

export interface WorkerRecord
  extends Omit<LeadAssignment, "agentSwitches" | "fallbackTried" | "fallbackExhausted"> {
  selection: RuntimeSelection;
  /** Files the step made outside Git, carried into the task's copy; `notCarried` stayed in the
   * worker's copy (a listing that failed is the path "."). */
  produced?: {
    files: number;
    replaced: string[];
    notCarried?: { path: string; reason: string }[];
  };
  /** The job this worker waits for: its session ended, and it is woken when the job ends. */
  waitingJob?: string | null;
  /** Usage-limit hand-offs (absent on records saved before worker fallback existed). */
  agentSwitches?: LeadAssignment["agentSwitches"];
  /** Agents tried in the current run-out episode; cleared when the step's worker reports. */
  fallbackTried?: string[];
  /** No agent could take the step in this run-out episode; the lead is asked once. */
  fallbackExhausted?: LeadAssignment["fallbackExhausted"];
  inputSha: string | null;
  sourceSha: string | null;
  reviewed: boolean;
  /** The lead answered this failure with repair instructions; Kith starts the new attempt. */
  repairRequested?: boolean;
  /** The lead chose to start this step over: its next attempt starts from the task's code
   * without this work. */
  startOver?: boolean;
  /** Changes the replaced attempt left in its folder that Kith could not keep for this one
   * (they stay in that folder and are not in this attempt's). Set when its worktree is made. */
  leftoversNotKept?: { folder: string; reason: string; jobIds?: string[] } | null;
  /** The running attempt's own Git folder (where its agent commits) and the commit it started
   * from (`session-git.ts`); none at Full or for a step that finishes a merge Kith started. */
  sessionGit?: { dir: string; start: string } | null;
  /** New files the attempt did not commit: kept beside its branch (never merged), put back as
   * uncommitted files for an attempt that continues, and shown to the lead and in the review. */
  left?: { sha: string; paths: string[]; truncated: boolean } | null;
  /** Jobs of the replaced attempt Kith stopped when this attempt started (it is told so). */
  stoppedJobs?: Array<{ id: string; name: string; command: string }>;
  /** Where this attempt started, set when its worktree is made. */
  rework?: {
    kind: "resolve_conflict" | "continue" | "on_kept_result" | "start_over";
    from: string;
    sha: string | null;
    merge: boolean;
  } | null;
  retries: number;
  integration: {
    beforeSha: string;
    sourceSha: string;
    afterSha: string | null;
    state: "intent" | "merged" | "verified" | "conflicted";
    verificationIds: string[];
    /** Files that conflicted when merging; the merge itself was aborted. */
    conflictFiles?: string[];
  } | null;
  snapshot: {
    patch: string;
    paths: string[];
    truncated: boolean;
    /** Files changed beyond the step's planned files; shown to the lead's review. */
    outsideScope?: string[];
  } | null;
}
export interface SessionRestart {
  contextKey: string;
  stepKey: string;
  generation: number;
  folders: string[];
  stalls?: number;
  readOnce?: string[];
}

export type CompletionResult =
  | { id: string; kind: "implemented"; status: "review" }
  | {
      id: string;
      kind: "already_satisfied";
      status: "verifying" | "review" | "accepted";
      head: string;
      tree: string;
      committedTree: string | null;
      baseline: string;
      repository: string;
      checks: string;
      permissionLevel: LeadRun["policy"]["permissionLevel"];
      requestIds: string[];
      approval?: { at: string; source: "review" | "chat"; messageId?: string };
    };

/** The fingerprint (and baseline-snapshot head/tree) of a task without a VCS. A constant means
 * "no change can be detected": every change guard compares equal and passes without running
 * Git, and completion checks stay fresh. */
export const NO_VCS_FINGERPRINT = "no-vcs";

/** Whether a task runs in a folder that is not a Git repository: agents edit files in place,
 * Kith commits, diffs, merges and undoes nothing. */
export function isNoVcs(workspace: { vcs?: "git" | "none" } | null | undefined): boolean {
  return workspace?.vcs === "none";
}

export interface WorkflowState {
  version: 2;
  /**
   * The user's request in parts and how the plan covers each (scope by evidence): recorded with the
   * plan, kept across revisions; a part leaves only with the user's message.
   */
  request?: RequestPart[];
  /** Follow-up requests the lead declined in Chat, kept visible beside the request. */
  declined?: Array<{ messageId: string; text: string; note: string; at: string }>;
  /** Sites the user allowed "for this task" in the sandbox; every later session starts with them. */
  sandboxGrants?: string[];
  /** Folders the user allowed "for this task": writable in every later session, not asked again. */
  folderGrants?: string[];
  /** Folders the user allowed "for this task" to be read (not written) in every later session. */
  folderReadGrants?: string[];
  /** Secret files the user allowed "for this task", by their path in the task (`.env`): readable
   * in every folder of the task, the lead's and the workers'. */
  fileReadGrants?: string[];
  /** Secret files the user allowed once from a stop (paths in the task): readable by the lead's
   * planning turns and the next writing session, which uses them up. */
  readOnceNext?: string[];
  /** Per worker: access the user granted from its stop, told to the resumed session once. */
  grantedOnResume?: Record<string, string>;
  /** Long jobs workers started (phase 2). */
  jobs?: JobRecord[];
  /** The lead's own step waits for this job (an implementation turn started it). */
  leadWaitingJob?: string | null;
  /** The lead's own step's Git folder and start commit, while that step runs (`session-git.ts`). */
  leadSessionGit?: { dir: string; start: string } | null;
  /** Per worker: a note for its next session (its job ended), told once. */
  resumeNotes?: Record<string, string>;
  /** Commands the user answered "Allow for this task" to: approved again without asking for the
   * rest of the task, also after a session restart (the provider's own memory ends with it). */
  commandsAllowed?: string[];
  /** The user's answers to this task's access stops, for its permission record. */
  accessAnswers?: { at: string; access: AccessSubject[]; answer: string }[];
  /** A stop answered while other agents ran: resumed (or continued with `message`) when they finish. */
  resumeWhenIdle?: { action: BlockerAction; message?: string } | null;
  sessionRestarts?: Record<string, SessionRestart>;
  nativeContexts?: Record<string, { session: NativeSession; identity: string }>;
  plan: LeadStep[];
  /** The lead answered the task in Chat (a direct answer); a new message reopens it. */
  answeredInChat?: boolean;
  /**
   * The current plan's revision: its number (the revision cap counts it) and the decision that
   * made it (a turn checks its proposal is still current). The revision history itself has one
   * owner, the `plan_revised` facts (`WorkflowStore.planRevisions`). Null before the first plan.
   */
  latestRevision: { revision: number; decisionId: string } | null;
  workers: WorkerRecord[];
  workspace: {
    kind: "isolated" | "project";
    path: string;
    /** How the task tracks changes: `"git"` (the folder is a Git repository) or `"none"` (it is
     * not, and no Git runs for the task: agents edit files in place, nothing is committed,
     * diffed, merged or undone by Kith). Saved states from before this field existed are `"git"`. */
    vcs: "git" | "none";
    branch: string;
    /** The commit the task started from. */
    baseSha: string;
    /** What the task's work is compared against: `baseSha` for an isolated worktree; for the
     * user's own folder, a snapshot of it as it was at the start (uncommitted and untracked
     * files included), so their pre-existing work is never counted as the task's. */
    baselineSha: string;
    /** The ignored protected files the folder had at the start (Git's snapshots leave them out),
     * by path, with an id of each one's content: none for a new worktree. Unknown for an
     * in-place task started before Kith recorded it. */
    ignoredProtected?: Record<string, string>;
    commonDir: string;
    fingerprint: string;
  } | null;
  approved: boolean;
  /**
   * The step the lead implements itself (delegation off), kept while it is unfinished so a
   * pause, restart or stop resumes the same step; cleared once it reports or the lead moves on.
   * What can start next is decided from current facts (`nextJobs`), never saved.
   */
  stepId: string | null;
  consumedMs: number;
  noProgress: number;
  lastEvidence: string | null;
  repairs: number;
  corrections: number;
  verification: {
    status: "not_run" | "passed" | "failed" | "skipped";
    runIds: string[];
    fingerprint: string | null;
    contentFingerprint?: string;
  };
  criteria: Array<z.infer<typeof CriterionAssessmentSchema>>;
  blocker: string | null;
  /** What the user can do about a step that stopped to ask (structural, for the stop panel). */
  blockerAction?: BlockerAction | null;
  /** Protected files the user approved for this task, each with the object id of the content
   * approved ("" for a deletion): Kith commits that content without asking again. */
  protectedApproved?: Record<string, string>;
  /** Files you chose to stop tracking in this task (Stop tracking): a worker's changes to them are dropped at merge. */
  untrackedFiles?: string[];
  /** The user said to go on although Kith's scan for ignored protected files stopped early. */
  protectedScanAccepted?: boolean;
  /** How each step's latest unfinished try ended, to spot a retry that changed nothing. */
  lastStepOutcome?: Record<string, { outcome: string; result: string }>;
  completion: CompletionResult | null;
  startedAt: string | null;
  /** Helper questions asked during this task, in the order asked. */
  helpers: HelperQuestion[];
  /** The lead's questions to the user, asked in its plans, in the order asked. An open one holds
   * the steps that wait for its answer (`heldStepIds`). */
  questions?: LeadQuestion[];
  /** Questions the task's page left open that the lead settled itself, with its reason. */
  settled?: Array<SettledPageQuestion & { at: string }>;
  /** The latest "Update from <branch>": what came in and what conflicted, for the review. */
  baseUpdate?: {
    destination: string;
    destinationSha: string;
    incoming: string;
    conflicts: MergeConflict[];
    resolvedBy: "git" | "agent";
    at: string;
  } | null;
}
export type { PlanRevisionEntry };
/** A revision a decision makes, returned by its `apply` and recorded as its `plan_revised` fact. */
export type PlanRevisionDraft = Omit<PlanRevisionEntry, "decisionId" | "reason">;

/** Most revisions one task's plan may have; the lead asks for help instead. */
export const PLAN_REVISION_LIMIT = 200;

/** Numbers the plan's next revision (made by `decisionId`) and makes it current. */
export function nextPlanRevision(state: WorkflowState, decisionId: string): number {
  const revision = (state.latestRevision?.revision ?? 0) + 1;
  state.latestRevision = { revision, decisionId };
  return revision;
}

export function emptyWorkflow(): WorkflowState {
  return {
    version: 2,
    plan: [],
    latestRevision: null,
    workers: [],
    workspace: null,
    approved: false,
    stepId: null,
    consumedMs: 0,
    noProgress: 0,
    lastEvidence: null,
    repairs: 0,
    corrections: 0,
    verification: { status: "not_run", runIds: [], fingerprint: null },
    criteria: [],
    blocker: null,
    completion: null,
    startedAt: null,
    helpers: [],
  };
}

/** Workflow JSON is authoritative for v2; the existing journal and approval tables remain shared read models. */
export class WorkflowStore {
  /** The lead's per-message inbox and turn claims; writes join the caller's transaction. */
  readonly leadInbox: InboxRepository;
  private readonly journal: TaskJournal;
  constructor(readonly database: Database) {
    this.journal = new TaskJournal(database);
    this.leadInbox = new InboxRepository(database, this.journal);
  }
  private get db() {
    return this.database.raw;
  }
  transaction<T>(fn: () => T): T {
    return this.database.transaction(() => fn());
  }
  get(taskId: string): WorkflowState | null {
    const row = this.db
      .prepare("SELECT state_json FROM orchestration_workflows WHERE task_id = ?")
      .get(taskId) as { state_json: string } | undefined;
    if (!row) return null;
    const state = JSON.parse(row.state_json) as WorkflowState;
    state.completion ??= null;
    state.latestRevision ??= null;
    // Saved before baselines existed; in-place tasks then always started from a clean folder.
    // Saved before helper agents existed.
    state.helpers ??= [];
    // Saved when only a question about attachments could be answered in Chat.
    const old = state as WorkflowState & { documentAnswered?: boolean };
    if (old.documentAnswered !== undefined) {
      if (old.documentAnswered) state.answeredInChat = true;
      delete old.documentAnswered;
    }
    // Saved before worker fallback existed.
    for (const worker of state.workers) {
      worker.agentSwitches ??= [];
      worker.fallbackTried ??= [];
      worker.fallbackExhausted ??= null;
    }
    if (state.workspace && !state.workspace.baselineSha)
      state.workspace.baselineSha = state.workspace.baseSha;
    // Saved before VCS modes existed: every workspace was a Git one.
    if (state.workspace) state.workspace.vcs ??= "git";
    // Saved before ignored protected files were recorded: a worktree started with none.
    if (state.workspace?.kind === "isolated") state.workspace.ignoredProtected ??= {};
    return withStructuredBlockers(state);
  }
  save(taskId: string, state: WorkflowState): void {
    this.db
      .prepare(
        "INSERT INTO orchestration_workflows VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at",
      )
      .run(taskId, JSON.stringify(state), new Date().toISOString());
  }
  /*
   * Worker and helper history: each transition records its fact at its own site, in the
   * transaction that saves the change (`mutate`, or a caller's `transaction`). Each fact is
   * written once per identity (`appendOnce`): the first record of an attempt or question stands.
   */
  /** A worker's attempt started (its `attemptId` was just set). */
  recordWorkerStarted(taskId: string, worker: WorkerRecord): void {
    const fact = workerStarted(worker as LooseWorker, worker.attemptId ?? "");
    if (!fact) return;
    // A worker's first start is marked: attempt numbers count workers at a step by it.
    const first = !this.db.prepare(FIRST_START_SQL).get(taskId, fact.workerId);
    this.append(
      taskId,
      first ? { ...fact, firstAttempt: true } : fact,
      worker.startedAt ?? undefined,
    );
  }
  /** A worker's attempt finished (completed, failed or cancelled) with its report saved. */
  recordWorkerReported(taskId: string, worker: WorkerRecord): void {
    this.recordAttemptEnd(taskId, workerReported(worker as LooseWorker));
  }
  /**
   * The worker just filed its report (saved on the record): recorded now, so a cancel, repair
   * or replacement that follows keeps it. Once per attempt, like `recordWorkerReported`.
   */
  recordReportFiled(taskId: string, worker: WorkerRecord): void {
    this.append(taskId, workerReported(worker as LooseWorker, true));
  }
  /**
   * Records how a worker's current attempt ended, before a retry, requeue or stop overwrites
   * it; once per attempt (a finished report recorded earlier stands). In the caller's txn.
   */
  reportAttempt(taskId: string, worker: WorkerRecord, verdict: string): void {
    this.recordAttemptEnd(
      taskId,
      attemptReported(worker as LooseWorker, worker.attemptId, verdict),
    );
  }
  private recordAttemptEnd(taskId: string, report: TaskFact | null): void {
    if (report?.kind !== "worker_reported" || this.append(taskId, report)) return;
    // A connected timeline may already have passed the filed report while it was hidden.
    this.append(taskId, {
      kind: "worker_attempt_ended",
      v: 1,
      workerId: report.workerId,
      attemptId: report.attemptId,
    });
  }
  /** A helper question was asked (it is already in `state.helpers`). */
  recordHelperAsked(taskId: string, state: WorkflowState, question: HelperQuestion): void {
    const group = helperGroupKey(question as LooseHelper);
    const earlier = state.helpers.slice(
      0,
      state.helpers.findIndex((entry) => entry.id === question.id),
    );
    const opens = !earlier.some((entry) => helperGroupKey(entry as LooseHelper) === group);
    this.append(taskId, helperAsked(question as LooseHelper, opens), question.askedAt);
  }
  /** A helper question ended: answered, partly answered or failed. */
  recordHelperAnswered(taskId: string, question: HelperQuestion): void {
    this.append(taskId, helperAnswered(question as LooseHelper), question.endedAt ?? undefined);
  }
  /** Records a helper question's end (for `finishHelper` / `failHelper`). */
  helperEnded(taskId: string): (question: HelperQuestion) => void {
    return (question) => this.recordHelperAnswered(taskId, question);
  }
  /** A result is ready for the user's review. */
  recordReview(taskId: string, completion: WorkflowState["completion"]): void {
    this.append(taskId, completionReview(completion as LooseCompletion | null));
  }
  private append(taskId: string, fact: TaskFact | null, at?: string): boolean {
    if (!fact) return false;
    const run = this.db
      .prepare("SELECT generation, revision FROM orchestration_runs WHERE task_id = ?")
      .get(taskId) as { generation: number; revision: number } | undefined;
    // Facts reference the run; a workflow without one has no history to record.
    return !!run && this.journal.appendOnce(taskId, run.generation, run.revision, fact, at);
  }
  /** The task's latest pause, stop or resume: `interrupted` when a Kith restart paused it. */
  lastLifecycle(taskId: string): string | null {
    const [last] = this.journal.facts(taskId, {
      kinds: ["task_lifecycle"],
      limit: 1,
      order: "desc",
    });
    return last?.fact.kind === "task_lifecycle" ? last.fact.transition : null;
  }
  /** Records one typed fact for the task inside the caller's transaction (see `TaskJournal`). */
  fact(taskId: string, fact: TaskFact, at?: string): { id: number; created: boolean } {
    const run = this.db
      .prepare("SELECT generation, revision FROM orchestration_runs WHERE task_id = ?")
      .get(taskId) as { generation: number; revision: number };
    return this.journal.append(taskId, run.generation, run.revision, fact, at);
  }
  mutate(
    taskId: string,
    generation: number,
    update: (state: WorkflowState) => void,
    phase?: LeadPhase,
  ): WorkflowState {
    return this.transaction(() => {
      const run = this.db
        .prepare("SELECT generation, phase FROM orchestration_runs WHERE task_id = ?")
        .get(taskId) as { generation: number; phase: string } | undefined;
      if (!run || run.generation !== generation || ["cancelled", "done"].includes(run.phase))
        throw new HarnessError("INVALID_STATE_TRANSITION", "Stale workflow execution.");
      const state = this.get(taskId)!;
      update(state);
      this.save(taskId, state);
      this.db
        .prepare(
          "UPDATE orchestration_runs SET phase = COALESCE(?, phase), revision = revision + 1, updated_at = ? WHERE task_id = ?",
        )
        .run(phase ?? null, new Date().toISOString(), taskId);
      return state;
    });
  }
  /**
   * Updates state that lives beside the lead's workflow (helper questions, sandbox grants)
   * without bumping the run revision, so it never hides or triggers the lead's progress checks.
   */
  mutateQuietly(
    taskId: string,
    generation: number,
    update: (state: WorkflowState) => void,
  ): WorkflowState {
    return this.transaction(() => {
      const run = this.db
        .prepare("SELECT generation, phase FROM orchestration_runs WHERE task_id = ?")
        .get(taskId) as { generation: number; phase: string } | undefined;
      if (!run || run.generation !== generation || ["cancelled", "done"].includes(run.phase))
        throw new HarnessError("INVALID_STATE_TRANSITION", "Stale workflow execution.");
      const state = this.get(taskId)!;
      update(state);
      this.save(taskId, state);
      return state;
    });
  }
  phase(taskId: string, phase: LeadPhase): void {
    this.db
      .prepare(
        "UPDATE orchestration_runs SET phase = ?, revision = revision + 1, updated_at = ? WHERE task_id = ?",
      )
      .run(phase, new Date().toISOString(), taskId);
  }
  /** How many lead decisions the task has recorded. */
  decisionCount(taskId: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS count FROM orchestration_decisions WHERE task_id = ?")
        .get(taskId) as { count: number }
    ).count;
  }
  /**
   * Applies an accepted lead decision. `orchestration_decisions` stays the command-identity and
   * approval index (assignments reference it; `payload_hash` only tells a retry from a reused
   * id); the decision itself, and the plan revision it made, are its `decision_accepted` /
   * `plan_revised` facts, written in the same transaction. `apply` returns the revision it made,
   * if any (numbered by `nextPlanRevision`). A retry with the same id returns false before
   * applying: no new facts.
   */
  decision(
    taskId: string,
    decision: LeadDecision,
    // biome-ignore lint/suspicious/noConfusingVoidType: an apply that revises nothing may be a plain () => {}.
    apply: (state: WorkflowState) => PlanRevisionDraft | undefined | void,
    publishedReply?: () => string | undefined,
  ): boolean {
    return this.transaction(() => {
      const run = this.db
        .prepare("SELECT generation, revision, phase FROM orchestration_runs WHERE task_id = ?")
        .get(taskId) as { generation: number; revision: number; phase: LeadPhase };
      const old = this.db
        .prepare(
          "SELECT payload_hash FROM orchestration_decisions WHERE task_id = ? AND decision_id = ?",
        )
        .get(taskId, decision.id) as { payload_hash: string } | undefined;
      if (old) {
        // Revision is transport context, not command content; the fingerprint is taken through
        // the decision's schema, so defaults and key order match after a process restart.
        if (old.payload_hash !== decisionPayloadHash(decision))
          throw new HarnessError(
            "VALIDATION_ERROR",
            "Command ID was reused with different content.",
          );
        return false;
      }
      if (run.generation !== decision.generation || run.revision !== decision.expectedRevision)
        throw new HarnessError("INVALID_STATE_TRANSITION", "Stale supervisor decision.");
      const state = this.get(taskId)!;
      const revisionBefore = state.latestRevision?.revision ?? 0;
      const revised = apply(state) ?? undefined;
      const transcriptId = publishedReply?.();
      const revisionNumber = state.latestRevision?.revision ?? 0;
      if (Boolean(revised) !== (revisionNumber === revisionBefore + 1))
        throw new Error("A plan revision must be numbered by nextPlanRevision exactly once.");
      this.save(taskId, state);
      const pending =
        !state.approved &&
        ["propose_work", "update_plan", "request_assignments"].includes(decision.action);
      if (pending)
        this.db
          .prepare(
            "UPDATE orchestration_decisions SET approval = 'invalidated' WHERE task_id = ? AND approval = 'pending'",
          )
          .run(taskId);
      const decidedAt = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO orchestration_decisions (task_id, decision_id, generation, revision, payload_hash, approval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          taskId,
          decision.id,
          run.generation,
          run.revision + 1,
          decisionPayloadHash(decision),
          pending ? "pending" : "approved",
          decidedAt,
        );
      const revision = run.revision + 1;
      this.journal.append(
        taskId,
        run.generation,
        revision,
        {
          kind: "decision_accepted",
          v: 1,
          decisionId: decision.id,
          action: decision.action,
          reason: decision.reason,
          approval: pending ? "pending" : "approved",
          revision,
          ...(transcriptId ? { transcriptId } : {}),
          decision: JSON.parse(JSON.stringify(decision)) as Record<string, unknown>,
        },
        decidedAt,
      );
      if (revised)
        this.journal.append(
          taskId,
          run.generation,
          revision,
          {
            kind: "plan_revised",
            v: 1,
            decisionId: decision.id,
            revision: revisionNumber,
            steps: structuredClone(revised.steps),
            droppedStepIds: (revised.dropped ?? []).map(({ id }) => id),
            dropped: (revised.dropped ?? []).map(({ id, title }) => ({ id, title })),
            messageIds: revised.messageIds ?? [],
          },
          // The revision's time is its fact's time (the history shows it).
          revised.createdAt,
        );
      if (
        state.completion?.status !== "accepted" &&
        !(state.answeredInChat && decision.action === "reply")
      )
        this.phase(
          taskId,
          pending
            ? "awaiting_approval"
            : decision.action === "reply"
              ? run.phase
              : workersUnsettled(state)
                ? "waiting_workers"
                : "reviewing",
        );
      return true;
    });
  }
  /** The plan's revision history, oldest first, from its `plan_revised` facts (one owner). */
  planRevisions(taskId: string): PlanRevisionEntry[] {
    return planRevisionHistory(this.db, taskId);
  }
  /**
   * Claims a client request id for this action and content. A replay (same id, same content)
   * returns `fresh: false` with the result saved for the first call, also after a restart; the
   * same id with different content is rejected.
   */
  request(
    taskId: string,
    requestId: string,
    action: string,
    payload: string,
  ): { fresh: boolean; result: { messageId?: string } | null } {
    const row = this.db
      .prepare(
        "SELECT action, payload, result_json FROM orchestration_requests WHERE task_id = ? AND request_id = ?",
      )
      .get(taskId, requestId) as
      | { action: string; payload: string; result_json: string | null }
      | undefined;
    if (row) {
      if (row.action !== action || row.payload !== payload)
        throw new HarnessError("VALIDATION_ERROR", "Request ID was reused with different content.");
      return {
        fresh: false,
        result: row.result_json ? (JSON.parse(row.result_json) as { messageId?: string }) : null,
      };
    }
    this.db
      .prepare(
        "INSERT INTO orchestration_requests (task_id, request_id, action, payload) VALUES (?, ?, ?, ?)",
      )
      .run(taskId, requestId, action, payload);
    return { fresh: true, result: null };
  }
  /** Saves what a request produced, in the transaction that produced it, for its replays. */
  recordRequestResult(taskId: string, requestId: string, result: { messageId?: string }): void {
    this.db
      .prepare(
        "UPDATE orchestration_requests SET result_json = ? WHERE task_id = ? AND request_id = ?",
      )
      .run(JSON.stringify(result), taskId, requestId);
  }
  approve(taskId: string, generation: number, revision: number, decisionId: string): void {
    this.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE orchestration_decisions SET approval = 'approved' WHERE task_id = ? AND decision_id = ? AND generation = ? AND approval = 'pending' AND EXISTS (SELECT 1 FROM orchestration_runs WHERE task_id = ? AND generation = ? AND revision = ? AND phase = 'awaiting_approval')",
        )
        .run(taskId, decisionId, generation, taskId, generation, revision);
      if (result.changes !== 1)
        throw new HarnessError(
          "INVALID_STATE_TRANSITION",
          "Approval does not match the pending work revision.",
        );
      this.journal.append(taskId, generation, revision, {
        kind: "approval_recorded",
        v: 1,
        decisionId,
      });
      const state = this.get(taskId)!;
      state.approved = true;
      state.blocker = null;
      state.blockerAction = null;
      for (const worker of state.workers)
        if (worker.dispatchState === "proposed") worker.dispatchState = "queued";
      // Approving without answering takes each question's suggested answer (shown as such).
      takeSuggested(state, new Date().toISOString());
      this.save(taskId, state);
      this.phase(taskId, workersUnsettled(state) ? "waiting_workers" : "working");
    });
  }
  enqueue(taskId: string): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO orchestration_ready (task_id, ticket) VALUES (?, (SELECT COALESCE(MAX(ticket), 0) + 1 FROM orchestration_ready))",
      )
      .run(taskId);
  }
  queue(): string[] {
    return (
      this.db.prepare("SELECT task_id FROM orchestration_ready ORDER BY ticket, task_id").all() as {
        task_id: string;
      }[]
    ).map((row) => row.task_id);
  }
  /** The task is in line: the scheduler looks at it again on its next round. */
  queued(taskId: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM orchestration_ready WHERE task_id = ?").get(taskId),
    );
  }
  dequeue(taskId: string): void {
    this.db.prepare("DELETE FROM orchestration_ready WHERE task_id = ?").run(taskId);
  }
  rotate(taskId: string): void {
    this.dequeue(taskId);
    this.enqueue(taskId);
  }
  acquire(
    resource: string,
    taskId: string,
    executionId: string,
    accountKey: string | null = null,
  ): boolean {
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM orchestration_ownership WHERE resource = ?")
        .get(resource) as
        | { execution_id: string; owner_pid: number; owner_started: number | null }
        | undefined;
      if (row) {
        if (row.execution_id === executionId && row.owner_pid === process.pid) return true;
        if (
          isProcessAlive(row.owner_pid) &&
          (row.owner_pid === process.pid ||
            row.owner_started === null ||
            processStartTimeMs(row.owner_pid) === null ||
            Math.abs(processStartTimeMs(row.owner_pid)! - row.owner_started) < 1000)
        )
          return false;
        this.db.prepare("DELETE FROM orchestration_ownership WHERE resource = ?").run(resource);
      }
      this.db
        .prepare(
          "INSERT INTO orchestration_ownership (resource, task_id, execution_id, owner_pid, owner_started, account_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          resource,
          taskId,
          executionId,
          process.pid,
          processStartTimeMs(process.pid),
          accountKey,
          new Date().toISOString(),
        );
      return true;
    });
  }
  /** Agent sessions running right now, across all tasks. */
  runningSessions(): RunningSession[] {
    const rows = this.db
      .prepare(
        "SELECT task_id, execution_id, account_key, kind FROM orchestration_ownership WHERE resource LIKE 'session:%'",
      )
      .all() as {
      task_id: string;
      execution_id: string;
      account_key: string | null;
      kind: string | null;
    }[];
    return rows.map((row) => ({
      taskId: row.task_id,
      executionId: row.execution_id,
      accountKey: row.account_key ?? "",
      kind: row.kind === "helper" || row.kind === "lead" ? row.kind : "agent",
    }));
  }
  /**
   * Whether this execution holds a session slot, i.e. is actually running rather than waiting.
   * A helper session counts as started (for its hang clock) only from this point.
   */
  holdsSlot(executionId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM orchestration_ownership WHERE resource = ?")
        .get(`session:${executionId}`),
    );
  }
  /** Starts a session only when the slot rules allow it; the check and the claim are one step. */
  claimSlot(
    taskId: string,
    executionId: string,
    request: { accountKey: string; kind: SessionKind },
    limits: SlotLimits,
  ): SlotDecision {
    return this.transaction((): SlotDecision => {
      const decision = decideSlot(
        { taskId, ...request },
        this.runningSessions(),
        limits,
        new Date(),
      );
      if (!decision.ok) return decision;
      this.db
        .prepare(
          "INSERT INTO orchestration_ownership (resource, task_id, execution_id, owner_pid, owner_started, account_key, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          `session:${executionId}`,
          taskId,
          executionId,
          process.pid,
          processStartTimeMs(process.pid),
          request.accountKey,
          request.kind,
          new Date().toISOString(),
        );
      return decision;
    });
  }
  release(executionId: string): void {
    this.db
      .prepare("DELETE FROM orchestration_ownership WHERE execution_id = ? AND owner_pid = ?")
      .run(executionId, process.pid);
  }
  releaseTask(taskId: string): void {
    this.db
      .prepare("DELETE FROM orchestration_ownership WHERE task_id = ? AND owner_pid = ?")
      .run(taskId, process.pid);
  }
  clearDeadSlots(): void {
    this.db.prepare("DELETE FROM orchestration_ownership WHERE resource LIKE 'session:%'").run();
  }
  readyWorkers(state: WorkflowState): WorkerRecord[] {
    return state.workers.filter((worker) => workerCanStart(state, worker));
  }
  /** Queued workers whose plan steps wait on a step the lead has not yet signed off
   * ("reported"). Only the lead can complete that step, so control belongs with it. */
  waitingOnLeadReview(state: WorkflowState): boolean {
    return state.workers.some(
      (worker) =>
        ["queued", "blocked"].includes(worker.dispatchState) &&
        (worker.input.stepIds ?? []).some((stepId) =>
          state.plan
            .find((step) => step.id === stepId)
            ?.dependsOn.some((id) =>
              state.plan.some((step) => step.id === id && step.status === "reported"),
            ),
        ),
    );
  }
  addWorkers(
    state: WorkflowState,
    assignments: AssignmentInput[],
    selections: Map<string, RuntimeSelection>,
  ): void {
    const ids = new Set(state.workers.map((worker) => worker.input.id));
    for (const input of assignments) {
      input.stepIds ??= state.plan.length === 1 ? [state.plan[0]!.id] : [];
      if (!input.stepIds.length)
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Assignment ${input.id} names no plan steps; set stepIds to the steps it does.`,
        );
      for (const id of input.stepIds) {
        const step = state.plan.find((entry) => entry.id === id);
        if (!step)
          throw new HarnessError(
            "VALIDATION_ERROR",
            `Assignment ${input.id} names step "${id}", which isn't a step in this plan.`,
          );
        if (!["pending", "failed", "blocked", "running"].includes(step.status))
          throw new HarnessError(
            "VALIDATION_ERROR",
            `Assignment ${input.id} names step ${id}, which is already ${step.status}.`,
          );
      }
      if (ids.has(input.id))
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Assignment ${input.id} repeats the id of an earlier assignment.`,
        );
      if (input.supersedesAssignmentId) {
        const previous = state.workers.find(
          (worker) => worker.input.id === input.supersedesAssignmentId,
        );
        // Replaceable: work that failed, or finished work that did not land (its merge
        // conflicted or its checks failed after merging).
        const notLanded =
          previous?.dispatchState === "completed" &&
          ["conflicted", "checks_failed", "failed"].includes(previous.integrationState);
        if (!previous)
          throw new HarnessError(
            "VALIDATION_ERROR",
            `Assignment ${input.id} replaces "${input.supersedesAssignmentId}", which isn't an existing assignment.`,
          );
        // A step waiting on a used-up login can go to another agent: its changes are kept.
        const usageHeld =
          previous?.dispatchState === "queued" &&
          (!!previous.fallbackExhausted ||
            !!this.db
              .prepare("SELECT 1 FROM login_holds WHERE account_key = ?")
              .get(accountKeyOf(previous.selection)));
        if (
          !["failed", "blocked", "cancelled"].includes(previous.dispatchState) &&
          !notLanded &&
          !usageHeld
        )
          throw new HarnessError(
            "VALIDATION_ERROR",
            `Assignment ${input.id} replaces ${previous.input.id}, which is ${previous.dispatchState}; only failed, blocked, not-landed (conflicted or failed checks) or usage-held assignments can be replaced.`,
          );
        if (!input.attachmentIds && previous.input.attachmentIds?.length)
          input.attachmentIds = [...previous.input.attachmentIds];
        previous.dispatchState = "cancelled";
        previous.reviewState = "superseded";
      }
      const owners = state.workers.filter(
        (worker) =>
          ownsSteps(worker) &&
          !["failed", "blocked"].includes(worker.dispatchState) &&
          worker.input.stepIds?.some((id) => input.stepIds!.includes(id)),
      );
      if (owners.length) {
        const step = input.stepIds.find((id) => owners[0]!.input.stepIds!.includes(id))!;
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Step ${step} is assigned twice (${owners[0]!.input.id}, ${input.id}).`,
        );
      }
      ids.add(input.id);
      const selection = selections.get(input.agentId);
      if (!selection)
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Assignment ${input.id} uses agent "${input.agentId}", which isn't an enabled, allowed agent for this task.`,
        );
      state.workers.push({
        input,
        selection,
        dispatchState: state.approved ? "queued" : "proposed",
        reviewState: "pending",
        integrationState: "pending",
        attemptId: null,
        attemptedAgentIds: [],
        attemptFailures: [],
        worktreePath: null,
        branch: null,
        report: null,
        startedAt: null,
        finishedAt: null,
        inputSha: null,
        sourceSha: null,
        reviewed: false,
        retries: 0,
        integration: null,
        snapshot: null,
      });
    }
    // The plan is acyclic, but grouping its steps into assignments can still make two
    // assignments wait for each other.
    const loop = dependencyLoop(assignmentDependencies(state.plan, state.workers));
    if (loop)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `These assignments wait for each other in a loop: ${loop.join(" → ")}. Group the steps so that no assignment needs another one's result before it can finish.`,
      );
  }
}

/** Reports saved before blockers had kinds carry plain text: read them as `code` blockers. */
function withStructuredBlockers(state: WorkflowState): WorkflowState {
  for (const worker of state.workers ?? []) {
    const blockers = worker.report?.blockers as unknown[] | undefined;
    if (blockers?.some((blocker) => typeof blocker === "string"))
      worker.report!.blockers = blockers.map((blocker) =>
        typeof blocker === "string" ? { kind: "code" as const, detail: blocker } : blocker,
      ) as NonNullable<typeof worker.report>["blockers"];
  }
  return state;
}

/**
 * The task's own folders inside Kith's data folder: its copy, its workers' folders and its jobs'
 * folders. Every agent of the task may read them (Kith points agents there: earlier steps'
 * files, a job's log, the worker under review); the rest of the data folder (other tasks, Kith's
 * database) stays hidden. Secret files in them stay hidden by the secret-file scan.
 */
export function taskFolders(state: WorkflowState): string[] {
  return [
    ...new Set(
      [
        state.workspace?.path,
        ...state.workers.map((worker) => worker.worktreePath),
        ...(state.jobs ?? []).map((job) => job.folder),
      ].filter((folder): folder is string => Boolean(folder)),
    ),
  ];
}

/** The owner of a job the lead's own implementation turn started for a step. */
export const leadJobOwner = (stepId: string) => `lead-step:${stepId}`;
