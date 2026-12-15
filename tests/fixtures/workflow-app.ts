import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RuntimeAdapterContext, SessionStartInput, TurnInput } from "@kith/adapter-contract";
import type { LeadDecision } from "@kith/contracts";
import { expect } from "vitest";
import { createApp } from "../../apps/server/src/app.js";
import type { WorkflowState } from "../../apps/server/src/orchestration/workflow-store.js";
import type { PageRenderer } from "../../apps/server/src/pages/page-renderer.js";
import { FakeAdapter, fakeInstallation } from "./fake-adapter.js";
import { until } from "./wait.js";
import { submitWorkflowCommand } from "./workflow-command.js";

export { until };

export type Behavior = {
  /** The app's page renderer (default: none, as KITH_PAGE_RENDERER=off). */
  pageRenderer?: PageRenderer;
  delegate?: boolean;
  dependencies?: boolean;
  hang?: boolean;
  failChecks?: boolean;
  permission?: boolean;
  /** A writing session asks once to write this folder (or file) outside its workspace; replies recorded. */
  folderRequest?: string;
  folderReplies?: Array<{ response: string; message?: string }>;
  /** Every writing turn's prompt. */
  writerPrompts?: string[];
  onDecision?: (decision: LeadDecision) => void;
  /** The task's acceptance criteria; default "Result exists", "" for none. */
  criteria?: string;
  onWorkerReview?: (assignmentId: string) => Partial<LeadDecision>;
  /** Kith refused the lead's review_result: what the lead changes before answering again. */
  onRefusedReview?: (message: string) => Partial<LeadDecision>;
  onMessages?: (messages: string[], state: WorkflowState) => Partial<LeadDecision> | null;
  onBaseline?: () => Partial<LeadDecision>;
  leadMessagesSeen?: string[][];
  failFirstWorker?: boolean;
  /** The second worker's first turn starts this Kith job and ends without a report. */
  startJob?: string;
  /** The lead's own implementation turn (delegation off) starts this job on its first turn. */
  leadStartJob?: string;
  leadJobStarted?: boolean;
  jobStarted?: boolean;
  /** The prompts of turns that resumed after a job (they carry Kith's job note). */
  jobNotes?: string[];
  /** The prompts of turns Kith woke to check on a running job. */
  checkIns?: string[];
  /** At the first check-in: stop the job and start this command instead. */
  stopAtCheckIn?: string;
  stoppedAtCheckIn?: boolean;
  stopReply?: unknown;
  /** The first worker's first try stops on a write it can't make to this folder. */
  blockFirstWorkerOn?: string;
  firstWorkerBlocked?: boolean;
  workerFailed?: boolean;
  repairs?: number;
  scopeEscape?: boolean;
  invalid?: boolean;
  multiStep?: boolean;
  splitWorkerSteps?: boolean;
  malformedThenCorrect?: boolean;
  noisyDecisionText?: boolean;
  sessionInputs?: SessionStartInput[];
  /** The agent never acknowledges an interrupt (its output channel is dead). */
  interruptHangs?: boolean;
  /** Session lifecycle in order: "create" and "dispose", one per session. */
  lifecycle?: string[];
  /** Plays a helper agent: every helper turn (its question or Kith's wrap-up) comes here. */
  helpers?: (turn: {
    input: SessionStartInput;
    text: string;
    context: RuntimeAdapterContext;
  }) => Promise<unknown>;
  /** The second agent (OpenCode, an ACP runtime) leads instead of the first (Codex). */
  secondAgentLeads?: boolean;
  /** A third agent (Claude Code, its own login) leads; both workers stay Codex and OpenCode. */
  thirdAgentLeads?: boolean;
  /** The lead's answer when no other worker can take a used-up step (default keep_waiting). */
  onOutOfQuota?: (state: WorkflowState) => Partial<LeadDecision>;
  /** Runs at the start of every lead (read-only) turn, before its decision. */
  onLeadTurn?: (text: string, context: RuntimeAdapterContext) => Promise<void>;
  /** Runs at the start of every worker turn (prompt with "Assignment:"), before its work. */
  onWorkerTurn?: (text: string, cwd: string, context: RuntimeAdapterContext) => Promise<void>;
  /** The outcome a worker turn reports instead of `done` (turn counts worker turns from 1). */
  workerOutcome?: (text: string, turn: number) => "done" | "partial" | "failed" | undefined;
  /** The blocker a worker turn reports with a workerOutcome other than done. */
  workerBlocker?: { kind: "missing_tool" | "resources" | "code"; detail: string };
  /** Worker turns write only what onWorkerTurn writes (no result file of their own). */
  ownFilesOnly?: boolean;
  /** Worker turns started so far (counted for workerOutcome). */
  workerTurnCount?: number;
  /** The fake lead's answer when it is asked for a repair (merged over a plain repair answer).
   * failFirstWorker keeps its own answer. */
  onRepair?: (state: WorkflowState, text: string) => Partial<LeadDecision>;
  /** Runs at the start of every lead step-work turn (writable, not a worker's assignment). */
  onImplementationTurn?: (text: string, context: RuntimeAdapterContext) => Promise<void>;
  /** Runs after a writing turn's report was accepted, before the turn ends. */
  afterReport?: (context: RuntimeAdapterContext) => Promise<void>;
  /** Further edits the implementing agent makes in its folder, after writing its result. */
  implement?: (cwd: string) => void;
  /** The fake agent does not commit its work before reporting done (a real agent that forgot). */
  leaveUncommitted?: boolean;
  /**
   * Kith refused a done report because nothing was committed: what the agent does before it
   * reports again (nothing: a weak model that reports as it is). Gets the refusal's message.
   */
  onUncommittedRefusal?: (cwd: string, message: string) => void;
  /** Refusals of a done report the fake agent received (messages). */
  refusals?: string[];
  /** The first worker turn starts a job and ends without its report (as Claude Code does when
   * it backgrounds a long command); the continued session then reports. */
  backgroundJob?: boolean;
  backgroundStarted?: boolean;
  /** The prompts of turns that continued a worker's session. */
  continuations?: string[];
  noProgress?: boolean;
  /** The first lead turn sends a mistaken "ask the user" (a placeholder), then its real decision. */
  mistakenAsk?: boolean;
  /** Kith's replies to that mistaken ask and to the real decision after it. */
  mistakenAskReplies?: unknown[];
  alreadySatisfied?: boolean;
  /** Every delegated step gets this scope instead of its own result file. */
  sharedScope?: string[];
  /** The first worker turn hits a usage limit resetting after this many ms (null: unknown). */
  usageLimitInMs?: number | null;
  usageLimited?: boolean;
  /** How many first worker turns hit that limit (default 1). */
  usageLimitTurns?: number;
  /** Worker turns that hit the limit so far. */
  usageLimitHits?: number;
  /** The first lead (supervisor) turn hits a usage limit resetting after this many ms. */
  /** null: the limit gives no reset time. */
  leadUsageLimitInMs?: number | null;
  /** How many first lead turns hit that limit (default 1). */
  leadUsageLimitTurns?: number;
  leadTurns?: number;
  interruptImplementation?: boolean;
  /** The first implementation turn asks to reach a site, then fails before the answer comes (a timeout). */
  siteTimeout?: boolean;
  siteTimedOut?: boolean;
  hideSecretFiles?: boolean;
  implementationInterrupted?: boolean;
  /** Each worker turn's folder and what its result file held when the turn began. */
  workerTurns?: Array<{ cwd: string; found: string | null }>;
  /** The full prompt of every worker turn. */
  workerPrompts?: string[];
  active: number;
  peak: number;
  workers: string[];
  calls: number;
  sawPrerequisite: boolean;
  delay: number;
};
/** The session Git folder Kith gave the latest session in each folder (as the sandbox would). */
const sessionGits = new Map<string, string>();

/** Tests run without Kith's sandbox; the session Git folder it would use is remembered. */
const noSandbox = async (request: { worktree: string; sessionGit?: string }) => {
  if (request.sessionGit) sessionGits.set(request.worktree, request.sessionGit);
  else sessionGits.delete(request.worktree);
  return undefined;
};

/** `git` as an agent runs it in its folder (through the sandbox's wrapper below Full). */
export function agentGit(cwd: string, args: string[]): string {
  const sessionGit = sessionGits.get(cwd);
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      ...(sessionGit ? { GIT_DIR: sessionGit, GIT_WORK_TREE: cwd } : {}),
      GIT_AUTHOR_NAME: "Fake agent",
      GIT_AUTHOR_EMAIL: "agent@example.test",
      GIT_COMMITTER_NAME: "Fake agent",
      GIT_COMMITTER_EMAIL: "agent@example.test",
    },
  });
}

/**
 * What a well-behaved agent does before reporting done when Kith asks it to commit: commits
 * everything it made (the fake's whole folder is its work; Git's ignore rules apply). Not in the
 * user's checkout, and not while a merge Kith started is in progress (Kith commits that).
 */
export function commitOwnWork(cwd: string, instructions?: string | null) {
  if (!instructions?.includes("Commit your work with git")) return;
  // Below Full, the sandbox's git uses the session's own Git folder for the task's folder.
  const sessionGit = sessionGits.get(cwd);
  // Its session was ended under it (a restart): a real agent's process is gone with it.
  if (sessionGit && !existsSync(sessionGit)) return;
  const run = (args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        ...(sessionGit ? { GIT_DIR: sessionGit, GIT_WORK_TREE: cwd } : {}),
        GIT_AUTHOR_NAME: "Fake agent",
        GIT_AUTHOR_EMAIL: "agent@example.test",
        GIT_COMMITTER_NAME: "Fake agent",
        GIT_COMMITTER_EMAIL: "agent@example.test",
      },
    });
  try {
    if (run(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).trim()) return;
  } catch {
    // no merge in progress
  }
  run(["add", "-A"]);
  if (run(["diff", "--cached", "--name-only"]).trim())
    run(["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "Fake agent's work"]);
}

export class WorkflowAdapter extends FakeAdapter {
  private disposed = false;
  /** The worker assignment this session was given (a continued turn carries on with it). */
  private workerText?: string;
  input!: SessionStartInput;
  constructor(readonly behavior: Behavior) {
    super();
  }
  override async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    this.input = input;
    this.behavior.sessionInputs ??= [];
    this.behavior.sessionInputs.push(input);
    this.behavior.lifecycle ??= [];
    this.behavior.lifecycle.push("create");
    return super.createSession(input, context);
  }
  override async interrupt() {
    if (this.behavior.interruptHangs) return new Promise<void>(() => {});
    return super.interrupt();
  }
  override async dispose() {
    if (!this.disposed) {
      this.behavior.lifecycle ??= [];
      this.behavior.lifecycle.push("dispose");
    }
    this.disposed = true;
    await super.dispose();
  }
  override async startTurn(input: TurnInput, context: RuntimeAdapterContext) {
    let text = input.text;
    if (
      this.behavior.helpers &&
      /^(You are a helper agent for Kith|Stop looking things up)/.test(text)
    ) {
      await this.behavior.helpers({ input: this.input, text, context });
      return;
    }
    if (this.input.readOnly) {
      this.behavior.leadTurns = (this.behavior.leadTurns ?? 0) + 1;
      if (
        this.behavior.leadUsageLimitInMs !== undefined &&
        this.behavior.leadTurns <= (this.behavior.leadUsageLimitTurns ?? 1)
      ) {
        context.emit({
          type: "turn.failed",
          message: "Usage limit reached.",
          payload: {
            usageLimit: {
              resetsAt:
                this.behavior.leadUsageLimitInMs === null
                  ? null
                  : new Date(Date.now() + this.behavior.leadUsageLimitInMs).toISOString(),
            },
          },
        });
        return;
      }
      await this.behavior.onLeadTurn?.(text, context);
      if (this.disposed) return;
      const state = JSON.parse(
        text.match(/Persisted workflow: (.+)\nAvailable/)![1]!,
      ) as WorkflowState;
      const messageBlock = text.match(
        /MESSAGES FROM THE USER \(answer them now, oldest first\):\n([\s\S]*?)\nPut your answer/,
      );
      const messages =
        messageBlock?.[1]?.split("\n").map((line) => JSON.parse(line) as string) ?? [];
      if (messages.length) {
        this.behavior.leadMessagesSeen ??= [];
        this.behavior.leadMessagesSeen.push(messages);
      }
      const generation = 1;
      const expectedRevision = 0;
      const decision: LeadDecision = {
        protocolVersion: 1,
        id: `decision-${++this.behavior.calls}`,
        generation,
        expectedRevision,
        action: "request_human",
        reason: "Need guidance",
        assignments: [],
      };
      if (this.behavior.invalid) {
        context.emit({ type: "message.delta", text: "not a decision", itemId: "reply" });
        context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
        return;
      }
      if (this.behavior.failFirstWorker && text.includes("Answer repair with instructions")) {
        this.behavior.repairs = (this.behavior.repairs ?? 0) + 1;
        decision.action = "repair";
        decision.reason = "Try again; write the result file.";
      } else if (this.behavior.onRepair && text.includes("Answer repair with instructions")) {
        Object.assign(
          decision,
          { action: "repair", reason: "Apply the notes." },
          this.behavior.onRepair(state, text),
        );
      } else if (!messages.length && text.includes("Answer keep_waiting")) {
        decision.action = "keep_waiting";
        decision.reason = "Let the step wait for the login.";
        Object.assign(decision, this.behavior.onOutOfQuota?.(state));
      } else if (messages.length && (state.plan.length || this.behavior.alreadySatisfied)) {
        const answer =
          this.behavior.onMessages?.(messages, state) ??
          (state.approved
            ? { action: "reply", message: "Noted." }
            : { action: "update_plan", plan: state.plan, message: "Updated the proposed plan." });
        Object.assign(decision, answer);
      } else if (this.behavior.alreadySatisfied && !state.plan.length) {
        if (state.verification.status === "failed") {
          decision.action = "request_human";
          decision.blocker = { kind: "input", detail: "Configured verification failed." };
        } else {
          decision.action = state.completion ? "propose_complete" : "propose_already_satisfied";
          decision.reason = "The baseline already satisfies the request.";
          decision.criteria = [
            {
              criterion: "AC1",
              outcome: "met",
              evidence: ["README.md:1"],
              reason: "The README exists at the starting revision.",
            },
          ];
          if (!state.completion) Object.assign(decision, this.behavior.onBaseline?.());
        }
      } else if (!state.plan.length || this.behavior.noProgress) {
        decision.action = "propose_work";
        decision.reason = "Build storage before CLI; then verify the original criteria.";
        // With delegation, one step per worker: Kith starts each on its suggested agent.
        decision.plan = this.behavior.delegate
          ? this.behavior.workers.map((agent, index) => {
              const id = this.behavior.splitWorkerSteps
                ? ["first", "second"][index]!
                : `work-${index}`;
              const first = this.behavior.splitWorkerSteps ? "first" : "work-0";
              return {
                id,
                title: `Build result${index}`,
                status: "pending" as const,
                dependsOn:
                  index && (this.behavior.dependencies || this.behavior.splitWorkerSteps)
                    ? [first]
                    : [],
                outcome: null,
                scope: this.behavior.sharedScope ?? [`result${index}.txt`],
                agent,
              };
            })
          : this.behavior.multiStep
            ? ["storage", "cli", "tests", "docs"].map((id, index, all) => ({
                id,
                title: `Build ${id}`,
                status: "pending" as const,
                dependsOn: index ? [all[index - 1]!] : [],
                outcome: null,
              }))
            : [
                {
                  id: "build",
                  title: "Build result",
                  status: "pending",
                  dependsOn: [],
                  outcome: null,
                },
              ];
      } else if (
        state.workers.some((worker) => worker.dispatchState === "completed" && !worker.reviewed)
      ) {
        decision.action = "review_result";
        decision.assignmentId = state.workers.find(
          (worker) => worker.dispatchState === "completed" && !worker.reviewed,
        )!.input.id;
        decision.verdict = "accept";
        decision.reason =
          "Reviewed the recorded diff and report; accept this result for integration.";
        Object.assign(decision, this.behavior.onWorkerReview?.(decision.assignmentId));
      } else if (
        state.plan.some((step) => step.status === "reported") ||
        (state.workers.length &&
          state.workers.every((worker) => worker.integrationState === "verified") &&
          state.plan.some((step) => step.status === "pending"))
      ) {
        if (state.plan.some((step) => step.status === "reported")) {
          decision.action = "assess_step";
          decision.stepId = state.plan.find((step) => step.status === "reported")!.id;
          decision.verdict = "accept";
        } else {
          decision.action = "update_plan";
          decision.plan = state.plan.map((step) => ({ ...step, status: "completed" }));
        }
        decision.reason = "Implementation evidence is available; now run independent checks.";
      } else if (!this.behavior.delegate && state.plan.some((step) => step.status === "pending")) {
        decision.action = "implement_step";
        decision.stepId = "build";
        decision.reason = "Implement the approved build step.";
      } else if (state.verification.status === "not_run") {
        decision.action = "request_verification";
        decision.reason = "Run the configured checks independently.";
      } else if (state.verification.status === "failed") {
        decision.action = "request_human";
        decision.reason = "Configured checks failed; human guidance is required.";
        decision.blocker = { kind: "input", detail: "how to handle the failed checks" };
      } else {
        decision.action = "propose_complete";
        decision.reason = "Assess the original objective against saved evidence.";
        decision.criteria = [
          {
            criterion: "Result exists",
            outcome: "met",
            evidence: state.verification.runIds,
            reason: "Configured check inspected the result.",
          },
        ];
      }
      this.behavior.onDecision?.(decision);
      // Scope by evidence: a plan lists the request's parts; the fake lead has one, covered by
      // every step (a test can set its own).
      if (
        ["propose_work", "update_plan"].includes(decision.action) &&
        decision.plan &&
        !decision.request
      )
        decision.request = [
          { id: "r1", part: "The requested result", steps: decision.plan.map((step) => step.id) },
        ];
      if (messages.length && !decision.message) decision.message = decision.reason;
      if (decision.action === "confirm_no_changes") {
        const ids = JSON.parse(text.match(/Message IDs in order: (.+)/)![1]!) as string[];
        decision.confirmationMessageId = ids[0];
      }
      if (this.behavior.noisyDecisionText) {
        context.emit({
          type: "reasoning.delta",
          text: JSON.stringify({ ...decision, id: "reasoning-example" }),
        });
        context.emit({
          type: "message.delta",
          text: `Example ${JSON.stringify({ ...decision, id: "example-one" })} and ${JSON.stringify({ ...decision, id: "example-two" })}`,
          itemId: "narration",
        });
      }
      if (this.behavior.malformedThenCorrect && decision.action === "assess_step") {
        // Which step is filled in by Kith; a missing verdict is a real gap in meaning.
        const { verdict: _omitted, ...invalid } = decision;
        const rejected = await submitWorkflowCommand(text, invalid);
        expect(rejected.ok).toBe(false);
        if (!rejected.ok) expect(rejected.error.code).toBe("INVALID_COMMAND");
      }
      context.emit({ type: "reasoning.delta", text: "Weighing the plan." });
      context.emit({
        type: "tool.started",
        tool: "command",
        callId: "look",
        payload: { command: "/usr/bin/bash -lc 'rg --files'" },
      });
      if (this.behavior.mistakenAsk && !this.behavior.mistakenAskReplies) {
        this.behavior.mistakenAskReplies = [
          await submitWorkflowCommand(text, {
            protocolVersion: 1,
            id: "chk-gitlog-1",
            generation,
            expectedRevision,
            action: "request_human",
            reason: "placeholder",
            assignments: [],
            blocker: { kind: "input", detail: "placeholder" },
          }),
        ];
      }
      let reply = await submitWorkflowCommand(text, decision);
      // A refused review: the lead reads Kith's message and answers again (a test's second say).
      if (!reply.ok && decision.action === "review_result" && this.behavior.onRefusedReview) {
        Object.assign(decision, this.behavior.onRefusedReview(reply.error.message));
        reply = await submitWorkflowCommand(text, decision);
      }
      this.behavior.mistakenAskReplies?.length === 1 &&
        this.behavior.mistakenAskReplies.push(reply);
      if (!reply.ok) throw new Error(JSON.stringify(reply.error));
      context.emit({ type: "message.delta", text: decision.reason, itemId: "reply" });
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
      return;
    }
    this.behavior.writerPrompts ??= [];
    this.behavior.writerPrompts.push(text);
    if (!text.includes("Assignment:")) {
      if (this.behavior.siteTimeout && !this.behavior.siteTimedOut) {
        this.behavior.siteTimedOut = true;
        // Not awaited: the agent's own request gives up while you are still being asked.
        void context.requestInteraction({
          kind: "permission",
          operation: "network",
          resource: "models.example.test",
          nativeRequestId: `${this.input.attemptId}-site`,
          nativeSessionId: "native",
          displaySummary: "The agent wants to reach models.example.test",
          details: { host: "models.example.test", sandboxed: true },
          allowedResponses: ["once", "task", "always", "deny", "always_deny"],
        });
        context.emit({ type: "turn.failed", message: "Request timed out." });
        return;
      }
      if (this.behavior.interruptImplementation && !this.behavior.implementationInterrupted) {
        this.behavior.implementationInterrupted = true;
        writeFileSync(join(this.input.cwd, "partial.txt"), "preserved\n");
        context.emit({
          type: "turn.failed",
          message: "Usage limit reached.",
          payload: { usageLimit: { resetsAt: null } },
        });
        return;
      }
      await this.behavior.onImplementationTurn?.(text, context);
    }
    if (this.disposed) return;
    if (this.behavior.folderRequest && !this.behavior.folderReplies) {
      this.behavior.folderReplies = [];
      // Work in progress before the blocked write: kept across the restart.
      writeFileSync(join(this.input.cwd, "partial.txt"), "in progress\n");
      const reply = await context.requestInteraction({
        kind: "permission",
        operation: "file_change",
        resource: this.behavior.folderRequest,
        nativeRequestId: `${this.input.attemptId}-folder`,
        nativeSessionId: "native",
        displaySummary: `Write outside the workspace: ${this.behavior.folderRequest}`,
        details: { files: [this.behavior.folderRequest], sandboxed: true },
        allowedResponses: ["once", "always", "reject"],
      });
      this.behavior.folderReplies.push(reply);
      // Kith restarts the step: this session ends here.
      if (reply.message?.startsWith("Allowed.")) return;
    }
    if (this.behavior.permission)
      await context.requestInteraction({
        kind: "permission",
        operation: "write",
        resource: "result",
        nativeRequestId: this.input.attemptId,
        nativeSessionId: "native",
        displaySummary: "Write result",
        details: {},
        allowedResponses: ["once", "reject"],
      });
    if (text.includes("you have not sent your report")) {
      // The same session, continued: carry on with the worker's own assignment.
      this.behavior.continuations ??= [];
      this.behavior.continuations.push(text);
      text = this.workerText ?? text;
    } else if (text.includes("Assignment:")) this.workerText = text;
    if (
      text.includes("Assignment:") &&
      this.behavior.backgroundJob &&
      !this.behavior.backgroundStarted
    ) {
      this.behavior.backgroundStarted = true;
      context.emit({
        type: "tool.started",
        tool: "command",
        callId: "job",
        payload: { command: "python train.py &" },
      });
      context.emit({
        type: "tool.completed",
        tool: "command",
        callId: "job",
        payload: { exitCode: 0 },
      });
      context.emit({
        type: "message.completed",
        text: "The job runs in the background; I'll report when it finishes.",
        itemId: null,
      });
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
      return;
    }
    if (text.includes("Assignment:")) {
      this.behavior.workerTurnCount = (this.behavior.workerTurnCount ?? 0) + 1;
      await this.behavior.onWorkerTurn?.(text, this.input.cwd, context);
      if (this.disposed) return;
      const resultFile = join(
        this.input.cwd,
        text.match(/Files you are expected to change: (.+)/)?.[1] ?? "result.txt",
      );
      this.behavior.workerPrompts ??= [];
      this.behavior.workerPrompts.push(text);
      this.behavior.workerTurns ??= [];
      this.behavior.workerTurns.push({
        cwd: this.input.cwd,
        found:
          existsSync(resultFile) && statSync(resultFile).isFile()
            ? readFileSync(resultFile, "utf8")
            : null,
      });
      if (
        this.behavior.usageLimitInMs !== undefined &&
        (this.behavior.usageLimitHits ?? 0) < (this.behavior.usageLimitTurns ?? 1)
      ) {
        this.behavior.usageLimitHits = (this.behavior.usageLimitHits ?? 0) + 1;
        this.behavior.usageLimited = true;
        // Partial work, then the provider stops: the login is out of usage.
        writeFileSync(resultFile, "partial\n");
        const ms = this.behavior.usageLimitInMs;
        context.emit({
          type: "turn.failed",
          message: "Usage limit reached.",
          payload: {
            usageLimit: { resetsAt: ms === null ? null : new Date(Date.now() + ms).toISOString() },
          },
        });
        return;
      }
    }
    if (text.includes("Kith note: check-in on your job")) {
      this.behavior.checkIns ??= [];
      this.behavior.checkIns.push(text);
      if (this.behavior.stopAtCheckIn && !this.behavior.stoppedAtCheckIn) {
        this.behavior.stoppedAtCheckIn = true;
        const id = /check-in on your job (job-\w+)/.exec(text)![1]!;
        this.behavior.stopReply = await submitWorkflowCommand(text, { job_stop: id });
        const again = await submitWorkflowCommand(text, {
          job: { command: this.behavior.stopAtCheckIn, name: "test job again" },
        });
        if (!again.ok) throw new Error(JSON.stringify(again.error));
      }
      // Progressing (or restarted): the turn ends and the step waits for the job again.
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
      return;
    }
    if (text.includes("Kith note: your job")) {
      this.behavior.jobNotes ??= [];
      this.behavior.jobNotes.push(text);
    }
    if (
      this.behavior.leadStartJob &&
      !this.behavior.leadJobStarted &&
      !text.includes("Assignment:")
    ) {
      this.behavior.leadJobStarted = true;
      const started = await submitWorkflowCommand(text, {
        job: { command: this.behavior.leadStartJob, name: "lead job" },
      });
      if (!started.ok) throw new Error(JSON.stringify(started.error));
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
      return;
    }
    // The job goes to the second worker: the first one's result1 is what the checks need.
    if (this.behavior.startJob && !this.behavior.jobStarted && text.includes("Build result1")) {
      this.behavior.jobStarted = true;
      const started = await submitWorkflowCommand(text, {
        job: { command: this.behavior.startJob, name: "test job" },
      });
      if (!started.ok) throw new Error(JSON.stringify(started.error));
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
      return;
    }
    if (
      this.behavior.blockFirstWorkerOn &&
      !this.behavior.firstWorkerBlocked &&
      text.includes("Build result0")
    ) {
      this.behavior.firstWorkerBlocked = true;
      const blocked = await submitWorkflowCommand(text, {
        outcome: "blocked",
        summary: "uv could not write its cache.",
        checks: [],
        blockers: [
          {
            kind: "permission",
            detail: "Read-only file system",
            access: [{ kind: "folder", value: this.behavior.blockFirstWorkerOn }],
          },
        ],
      });
      if (!blocked.ok) throw new Error(JSON.stringify(blocked.error));
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
      return;
    }
    this.behavior.active++;
    this.behavior.peak = Math.max(this.behavior.peak, this.behavior.active);
    if (this.behavior.hang) return;
    await new Promise((resolve) => setTimeout(resolve, this.behavior.delay));
    if (this.disposed) {
      this.behavior.active--;
      return;
    }
    if (text.includes("Build result1") && this.behavior.dependencies)
      this.behavior.sawPrerequisite = existsSync(join(this.input.cwd, "result0.txt"));
    const scoped = text.match(/Files you are expected to change: (.+)/)?.[1] ?? "result.txt";
    // A scope that names a folder (or the whole workspace) gets a result file inside it.
    const file =
      existsSync(join(this.input.cwd, scoped)) &&
      statSync(join(this.input.cwd, scoped)).isDirectory()
        ? join(scoped, "result.txt")
        : scoped;
    if (this.behavior.ownFilesOnly && text.includes("Assignment:")) {
      // The test's onWorkerTurn wrote this turn's files.
    } else if (this.behavior.sharedScope) {
      const name = `${this.behavior.sharedScope[0]}/${text.match(/Build (result\d)/)?.[1] ?? "result"}.txt`;
      mkdirSync(dirname(join(this.input.cwd, name)), { recursive: true });
      writeFileSync(join(this.input.cwd, name), "result\n");
    } else writeFileSync(join(this.input.cwd, file), "result\n");
    this.behavior.implement?.(this.input.cwd);
    // The work, plus a file beyond the step's planned files.
    if (this.behavior.scopeEscape)
      writeFileSync(join(this.input.cwd, `outside-${file}`), "extra\n");
    this.behavior.active--;
    if (this.behavior.failFirstWorker && !this.behavior.workerFailed) {
      // The first attempt gives up, as a real worker does when its checks cannot run.
      this.behavior.workerFailed = true;
      const failed = await submitWorkflowCommand(text, {
        outcome: "failed",
        summary: "Could not finish: the test runner is unavailable here.",
        checks: [],
        blockers: [{ kind: "code", detail: "The test runner is unavailable here." }],
      });
      if (!failed.ok) throw new Error(JSON.stringify(failed.error));
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
      return;
    }
    const outcome = text.includes("Assignment:")
      ? this.behavior.workerOutcome?.(text, this.behavior.workerTurnCount ?? 0)
      : undefined;
    // Told to commit before it reports, whatever the outcome.
    if (!this.behavior.leaveUncommitted)
      commitOwnWork(this.input.cwd, this.input.developerInstructions);
    if (outcome && outcome !== "done") {
      const reported = await submitWorkflowCommand(text, {
        outcome,
        summary: `The attempt is ${outcome}: part of the work is done.`,
        checks: [],
        blockers: [
          this.behavior.workerBlocker ?? {
            kind: "code",
            detail: "Some of the work is still missing.",
          },
        ],
      });
      if (!reported.ok) throw new Error(JSON.stringify(reported.error));
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
      return;
    }
    const done = {
      outcome: "done",
      summary: "Implemented and inspected result. Independent checks are still needed.",
      checks: [],
      blockers: [],
    };
    let reply = await submitWorkflowCommand(text, done);
    const refusal = reply.ok ? "" : reply.error.message;
    if (refusal.startsWith("You reported done but committed nothing")) {
      this.behavior.refusals = [...(this.behavior.refusals ?? []), refusal];
      this.behavior.onUncommittedRefusal?.(this.input.cwd, refusal);
      reply = await submitWorkflowCommand(text, done);
    }
    if (!reply.ok) throw new Error(JSON.stringify(reply.error));
    await this.behavior.afterReport?.(context);
    context.emit({
      type: "message.delta",
      text: text.includes("Assignment:")
        ? JSON.stringify({
            outcome: "done",
            summary: "Implemented and inspected result. Independent checks are still needed.",
            checks: [],
            blockers: [],
          })
        : "Implemented and inspected result. Independent checks are still needed.",
      itemId: "reply",
    });
    context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
  }
}
export const apps: Awaited<ReturnType<typeof createApp>>[] = [];
export const dirs: string[] = [];
/** Shut down every app and remove every folder made by `fixture`; call from afterEach. */
export async function cleanup() {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
export async function fixture(
  options: Partial<Behavior> = {},
  policy: Record<string, unknown> = {},
  checks = true,
  port = 0,
  /** Extra app config, e.g. `webDistDir` to serve a built web app for a browser test. */
  config: { webDistDir?: string } = {},
  /** The project's Git setup. `initializeGit: false` leaves the folder a plain directory: its
   * tasks run without Git (in place, untracked). */
  projectInit: { initializeGit?: boolean; createInitialCommit?: boolean } = {
    initializeGit: true,
    createInitialCommit: true,
  },
) {
  const dir = mkdtempSync(join(tmpdir(), "kith-workflow-"));
  dirs.push(dir);
  mkdirSync(join(dir, "projects"));
  const behavior: Behavior = {
    active: 0,
    peak: 0,
    workers: [],
    calls: 0,
    sawPrerequisite: false,
    delay: 100,
    ...options,
  };
  const app = await createApp(
    {
      dataDir: join(dir, "data"),
      projectsRoot: join(dir, "projects"),
      port,
      defaultMemoryReserveMb: 0,
      ...config,
    },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [
          fakeInstallation("codex"),
          fakeInstallation("opencode"),
          ...(options.thirdAgentLeads ? [fakeInstallation("claude")] : []),
        ],
        refreshedAt: new Date().toISOString(),
      },
      prepareSandbox: noSandbox,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => new WorkflowAdapter(behavior),
      ...(options.pageRenderer ? { pageRenderer: options.pageRenderer } : {}),
    },
  );
  app.settings.updateProviders({
    enabled: ["codex", "opencode", ...(options.thirdAgentLeads ? ["claude" as const] : [])],
  });
  apps.push(app);
  const project = (
    await app.projects.createProject({
      name: "Workflow",
      parentDir: join(dir, "projects"),
      slug: "workflow",
      initializeGit: projectInit.initializeGit ?? true,
      createReadme: true,
      createInitialCommit: projectInit.createInitialCommit ?? true,
    })
  ).project;
  // Existing permission fixtures exercise secret masking explicitly.
  app.repos.updateProject(project.id, { hideSecretFiles: options.hideSecretFiles ?? true });
  const origin = `http://127.0.0.1:${app.config.port}`;
  const call = async (path: string, body: unknown) => {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const agents = (await (
    await fetch(`${origin}/api/projects/${project.id}/agents`)
  ).json()) as Array<{ id: string; runtime: string }>;
  const leadId = agents[0]!.id;
  const other = await call(`/api/projects/${project.id}/agents`, {
    name: "Second worker",
    runtime: "opencode",
    provider: "fake",
    model: "fake-model",
    enabled: true,
    isDefault: false,
  });
  behavior.workers = [leadId, (other.body as { id: string }).id];
  if (options.thirdAgentLeads)
    app.repos.updateProject(project.id, {
      enabledRuntimes: [...app.repos.getProject(project.id)!.enabledRuntimes, "claude"],
    });
  const thirdLead = options.thirdAgentLeads
    ? (
        (
          await call(`/api/projects/${project.id}/agents`, {
            name: "Lead",
            runtime: "claude",
            provider: "fake",
            model: "fake-model",
            enabled: true,
            isDefault: false,
          })
        ).body as { id: string }
      ).id
    : null;
  if (checks)
    app.repos.updateProject(project.id, {
      verificationCommands: [
        {
          name: "check",
          kind: "test",
          argv: [
            process.execPath,
            "-e",
            options.failChecks
              ? "process.exit(1)"
              : options.alreadySatisfied
                ? "require('fs').statSync('README.md')"
                : "const fs=require('fs'); if(!fs.existsSync('result.txt')&&!fs.existsSync('result0.txt')) process.exit(1)",
          ],
          cwd: null,
          timeoutMs: 2000,
          required: true,
          enabled: true,
        },
      ],
    });
  const response = await call("/api/lead/tasks", {
    task: {
      projectId: project.id,
      title: "Workflow task",
      prompt: "Build result",
      acceptanceCriteria: options.criteria ?? "Result exists",
    },
    policy: {
      leadAgentId: thirdLead ?? (options.secondAgentLeads ? behavior.workers[1] : leadId),
      continueAutomatically: true,
      allowMultipleAgents: !!options.delegate,
      workerAgentIds: options.delegate || policy.allowMultipleAgents ? behavior.workers : [],
      allowInternalCommits: !!options.delegate || !!policy.allowMultipleAgents,
      workerFallback: { enabled: false, order: [] },
      ...policy,
    },
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  const taskId = (response.body as { id: string }).id;
  return { app, behavior, project, taskId, leadId, call, origin };
}
/** Shuts the app down and opens a new one on the same data folder (a Kith restart). */
export async function restart(ctx: {
  app: Awaited<ReturnType<typeof createApp>>;
  behavior: Behavior;
}) {
  const old = ctx.app;
  await old.shutdown();
  apps.splice(apps.indexOf(old), 1);
  ctx.app = await createApp(old.config, {
    skipDiscovery: true,
    inventory: {
      runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
      refreshedAt: new Date().toISOString(),
    },
    prepareSandbox: noSandbox,
    prepareCheckSandbox: async () => undefined,
    adapterFactory: () => new WorkflowAdapter(ctx.behavior),
    ...(ctx.behavior.pageRenderer ? { pageRenderer: ctx.behavior.pageRenderer } : {}),
  });
  apps.push(ctx.app);
  return ctx.app;
}
/**
 * Waits for the task to stop moving. A whole task run is the longest thing a test waits for
 * (many git commands, several sessions), so its limit is longer than a single wait's.
 */
export async function finished(
  app: Awaited<ReturnType<typeof createApp>>,
  taskId: string,
  timeoutMs = 15000,
) {
  await until(
    () =>
      ["awaiting_review", "needs_attention", "awaiting_approval"].includes(
        app.coordinator.core.get(taskId)!.phase,
      ) && !app.coordinator.isActive(taskId),
    timeoutMs,
  );
  return app.coordinator.context(taskId)!;
}

/** The git subcommand of an argument list, skipping `-c key=value` options before it. */
/**
 * A prompt without its "Skills for this task" section (the general skills note and the list of
 * skill names, paths and descriptions), so a test about Kith's own wording is not tripped by a
 * word in a skill's description or in the note on how skills relate to Kith's rules.
 */
export function withoutSkillsSection(prompt: string): string {
  return prompt.replace(
    /\nSkills for this task \([\s\S]*?links in a skill are relative to its own folder:\n(?:(?:- [^\n]*|Read (?:before|when) [^\n]*:)\n?)*/g,
    "\n",
  );
}

export function gitSubcommand(args: string[]): string | undefined {
  return args.find((arg, index) => arg !== "-c" && args[index - 1] !== "-c");
}
