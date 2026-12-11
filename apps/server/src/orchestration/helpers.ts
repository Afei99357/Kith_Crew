import type { RuntimeAdapterContext } from "@kith/adapter-contract";
import {
  type EnginePolicy,
  HarnessError,
  type HelperAnswer,
  HelperAnswerSchema,
  type HelperAsker,
  type HelperQuestion,
  helperAskerText,
  type InteractionResponse,
  loosens,
  type PermissionRule,
  piModelArg,
  runtimeProviderInfo,
  siteLabel,
  type Task,
} from "@kith/contracts";
import { z } from "zod";
import { claudeSessionHasShell } from "../adapters/claude/claude-adapter.js";
import { jobSiteDecision } from "../sandbox/host-rules.js";
import { internetOpen, SESSION_ENDED, taskAccess } from "../sandbox/session-preparation.js";
import {
  attachmentVision,
  readAttachmentCommand,
  SessionAttachments,
} from "../services/session-attachments.js";
import { isKithControlTool } from "./activity.js";
import {
  type CommandBridge,
  CommandError,
  isBridgeApproval,
  openCommandBridge,
} from "./command-bridge.js";
import type { Execution, TaskCoordinator } from "./coordinator.js";
import { leadStage } from "./lead-stage.js";
import { autoDecision, normalizeRule, taskFileRules } from "./permission-gate.js";
import { limitsNote, readOnlyGate, sessionLimits } from "./session-limits.js";
import { accountKeyOf, decideSlot, type RunningSession } from "./session-slots.js";
import { type UsageLimit, usageLimitOf } from "./usage-limit.js";
import { taskFolders, type WorkflowState } from "./workflow-store.js";

/** What Kith tells a helper agent that reached its step limit, in a second turn. */
export const HELPER_WRAP_UP =
  "Stop looking things up. Answer now with what you have found, and mark it partial.";
export const HELPER_RESTARTED = "Kith restarted while this question was running.";
export const HELPER_NOT_COLLECTED =
  "Not collected: the agent that asked finished without waiting for it.";
export const HELPER_COLLECT_FIRST = "Collect your helper answers first (helper_answers).";
const ANSWER_FORMAT =
  '{"status":"answered|partial|failed","answer":"what you found","sources":["file paths or URLs you used"],"confidence":"high|medium|low"}';

/** Test-only: a helper hang limit in milliseconds (the live check uses it). Read once. */
const HANG_OVERRIDE_MS = (() => {
  const value = Number(process.env.KITH_HELPER_HANG_MS);
  return Number.isFinite(value) && value > 0 ? value : null;
})();

/** How long a helper question may run (while it holds a slot) before Kith treats it as hung. */
export function helperHangMs(policy: EnginePolicy): number {
  return HANG_OVERRIDE_MS ?? policy.helperHangMinutes * 60_000;
}

/** Why a hung question was stopped, in the limit's real units (seconds under a minute). */
export function helperStoppedText(hangMs: number): string {
  const seconds = Math.max(1, Math.round(hangMs / 1000));
  const span =
    seconds < 60
      ? `${seconds} second${seconds === 1 ? "" : "s"}`
      : `${Math.round(seconds / 60)} minute${Math.round(seconds / 60) === 1 ? "" : "s"}`;
  return `Helper agent stopped after ${span} without finishing.`;
}

export function helperPrompt(
  task: Task,
  question: HelperQuestion,
  /** The session's limits, as `limitsNote` renders them. */
  limits: string,
  /** Whether the helper session has a shell; Claude Code's read-only sessions do not. */
  shell = true,
  /** The task's skills for helpers, as `helperSkillsSection` renders them. */
  skills = "",
): string {
  return [
    "You are a helper agent for Kith. Answer one question.",
    limits.trim(),
    shell
      ? "Read files, search, run read-only commands and look up websites as needed. Do not delegate."
      : "Read files, search and look up websites as needed; you have no shell, so do not try to run commands. Do not delegate.",
    `Task objective (for context): ${task.prompt}`,
    `Question: ${question.question}`,
    skills.trim(),
    `Answer with ONE JSON object: ${ANSWER_FORMAT}. Use "partial" when you found only part of the answer and "failed" when you could not answer. List the files and URLs your answer rests on.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Questions waiting to start, oldest first. */
export function nextQueuedHelper(state: WorkflowState): HelperQuestion[] {
  return state.helpers
    .filter((question) => question.status === "waiting")
    .sort((a, b) => a.number - b.number);
}

export function finishHelper(
  state: WorkflowState,
  id: string,
  answer: HelperAnswer,
  at: string,
  /** Records the question's `helper_answered` fact (`WorkflowStore.helperEnded`), in the save's txn. */
  ended: (question: HelperQuestion) => void,
): void {
  const question = state.helpers.find((entry) => entry.id === id);
  if (!question) return;
  question.status = answer.status;
  question.answer = answer;
  question.waitingReason = null;
  question.endedAt = at;
  ended(question);
}

export function failHelper(
  state: WorkflowState,
  id: string,
  message: string,
  at: string,
  ended: (question: HelperQuestion) => void,
): void {
  finishHelper(
    state,
    id,
    { status: "failed", answer: message, sources: [], confidence: "low" },
    at,
    ended,
  );
}

/** Runs one helper question as a read-only session in the task's workspace. */
export async function performHelper(host: TaskCoordinator, execution: Execution): Promise<void> {
  const { taskId, generation } = execution;
  const helperId = execution.helperId!;
  const task = host.repos.getTask(taskId)!;
  const project = host.repos.getProject(task.projectId)!;
  const state = host.workflows.get(taskId)!;
  const policy = host.core.get(taskId)!.policy;
  const question = state.helpers.find((entry) => entry.id === helperId)!;
  // "Runtime default": the provider's default model now.
  const selection = host.agents.modelAccess.resolve(
    host.agents.resolveSelection(question.selection),
    task.projectId,
  );
  // The asker's workspace: a worker's question sees the worker's worktree.
  const cwd = question.cwd ?? state.workspace!.path;
  const record = (update: (value: WorkflowState) => void, status: HelperQuestion["status"]) => {
    host.workflows.mutateQuietly(taskId, generation, update);
    host.helperFinished(taskId, helperId, status);
  };
  const fail = (message: string) =>
    record(
      (value) =>
        failHelper(
          value,
          helperId,
          message,
          new Date().toISOString(),
          host.workflows.helperEnded(taskId),
        ),
      "failed",
    );

  const validation = await host.agents.validateSelection(selection);
  if (!validation.ok) {
    if (host.current(execution)) fail(validation.messages.join(" "));
    return;
  }
  const limits = sessionLimits(policy.permissionLevel, "helper");
  /** The helper's limits under the task's level now: its questions are decided with them. */
  const limitsNow = () => sessionLimits(host.core.get(taskId)!.policy.permissionLevel, "helper");
  // A helper is read-only by its tools (read tools only, no MCP; a shell only for Kith's channel)
  // and `readOnlyGate`, at every level. Its workspace is not compared: the worker that asked
  // usually writes there meanwhile.
  if (!host.current(execution)) return;
  const attempt = host.repos.createAttempt({
    taskId,
    subtaskId: null,
    runtime: selection.runtime,
    model: selection.model,
    profileId: selection.profileId,
    state: "starting",
  });
  const attemptId = attempt.id;
  host.workflows.mutateQuietly(taskId, generation, (value) => {
    const entry = value.helpers.find((item) => item.id === helperId);
    if (entry) entry.attemptId = attemptId;
  });
  host.event(taskId, "helper_started", { helperId, attemptId });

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
  const level = limits.taskLevel;
  /** A changed level restarts the question in a new session (`followPermission`). */
  let restartWanted = false;
  let restarting = false;
  let restartDeadline: NodeJS.Timeout | undefined;
  let deadlinePassed = false;
  const toolsRunning = new Set<string>();
  const restartNow = () => {
    if (restarting || answer) return;
    restarting = true;
    setImmediate(() => {
      if (execution.handle) void host.runner.close(execution.handle);
    });
  };
  const restartIfSafe = () => {
    if (!restartWanted || !execution.handle) return;
    if (deadlinePassed || (toolsRunning.size === 0 && execution.pending.size === 0)) restartNow();
  };
  /** As for every session: loosening restarts at the next safe point; tightening too, but after
   * `permissionRestartMs` even with a command running. */
  const followPermission = () => {
    const now = host.core.get(taskId)!.policy.permissionLevel;
    restartWanted = now !== level;
    if (!restartWanted || !loosens(now, level)) {
      clearTimeout(restartDeadline);
      restartDeadline = undefined;
      deadlinePassed = false;
    } else if (!restartDeadline && !deadlinePassed)
      restartDeadline = setTimeout(() => {
        restartDeadline = undefined;
        deadlinePassed = true;
        restartIfSafe();
      }, host.permissionRestartMs);
    restartIfSafe();
  };
  execution.restartForPermission = followPermission;
  /** Back to waiting: the question starts again under the task's level now. */
  const requeue = () => {
    host.repos.updateAttempt(attemptId, {
      state: "interrupted",
      endedAt: new Date().toISOString(),
      error: "Restarting to apply the new permissions.",
    });
    host.event(taskId, "session_restart", { attemptId, role: "helper", helperId, folders: [] });
    host.workflows.mutateQuietly(taskId, generation, (value) => {
      const entry = value.helpers.find((item) => item.id === helperId);
      if (entry) {
        entry.status = "waiting";
        entry.startedAt = null;
      }
    });
    host.helperFinished(taskId, helperId, "waiting");
    host.queueHelper(taskId);
  };
  let bridge: CommandBridge | null = null;
  let attachmentView: SessionAttachments | undefined;
  const controlCalls = new Set<string>();
  let answer: HelperAnswer | null = null;
  let lastCommandError: string | null = null;
  let failed: string | null = null;
  let usageLimit: UsageLimit | null = null;
  let steps = 0;
  let stepLimited = false;
  try {
    const ids = new Set(question.attachmentIds ?? []);
    const files = host.attachments.list(taskId).filter((file) => ids.has(file.id));
    const vision = attachmentVision(host.repos, selection);
    attachmentView = await SessionAttachments.project(host.config.dataDir, files);
    const attachmentInput = await attachmentView?.input(new Set(), vision, true);
    bridge = await openCommandBridge(async (input) => {
      if (!host.current(execution))
        throw new CommandError("STALE_EXECUTION", "This helper question was stopped.");
      const read = readAttachmentCommand(input);
      if (read) {
        if (!attachmentView)
          throw new CommandError("NOT_READY", "This session has no attachments.");
        return attachmentView.read(read.attachmentId, read.page, read.view, vision, read.endPage);
      }
      if (isHelperCommand(input)) throw new CommandError("INVALID_COMMAND", HELPER_FROM_HELPER);
      if (answer)
        return {
          accepted: true,
          replayed: true,
          instruction: "Already accepted. End your turn.",
        };
      const parsed = HelperAnswerSchema.safeParse(input);
      if (!parsed.success) {
        lastCommandError = `Invalid helper answer (${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "answer"}: ${issue.message}`)
          .join("; ")}).`;
        throw new CommandError("INVALID_COMMAND", lastCommandError, parsed.error.issues);
      }
      answer = parsed.data;
      host.event(taskId, "command_accepted", {
        attemptId,
        role: "helper",
        helperId,
      });
      return { accepted: true, instruction: "End your turn now." };
    });
    const saveRule = (rule: PermissionRule) =>
      host.repos.addPermissionRule(project.id, normalizeRule(rule, host.config.dataDir));
    /** Kith's private temp folder for this session, once its sandbox exists: part of the task. */
    let scratch: string[] = [];
    const requestInteraction: RuntimeAdapterContext["requestInteraction"] = (request) => {
      if (bridge && isBridgeApproval(request, bridge.invocation, scratch))
        return Promise.resolve({ response: "once" });
      // A helper only reads (`readOnlyGate`), under the task's level now.
      const gated = readOnlyGate(limitsNow(), request, cwd);
      if (gated) return Promise.resolve(gated);
      const interaction = host.repos.createInteraction({
        taskId,
        attemptId,
        ...request,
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
      const rules = [
        ...[
          ...host.repos.getPermissionRules(project.id),
          ...taskFileRules(host.workflows.get(taskId)!.fileReadGrants),
        ],
        ...(host.workflows.get(taskId)!.folderGrants ?? []).map(
          (value) => ({ kind: "folder", value, action: "allow" }) as const,
        ),
      ];
      const now = limitsNow().taskLevel;
      const decide = (decided: typeof now) =>
        autoDecision(
          decided,
          request,
          cwd,
          rules,
          host.config.dataDir,
          scratch,
          undefined,
          undefined,
          project.hideSecretFiles,
        );
      const automatic = decide(now);
      if (automatic) {
        host.repos.resolveInteraction(interaction.id, {
          ...automatic,
          automatic: now,
        });
        host.events.append("interaction.responded", {
          taskId,
          attemptId,
          payload: { interactionId: interaction.id, automatic: now },
        });
        return Promise.resolve(automatic);
      }
      // A looser level set while it waits answers it (`changePermission`); the restart that
      // follows waits for it to be answered.
      return new Promise<InteractionResponse>((resolve) =>
        execution.pending.set(interaction.id, {
          resolve: (reply) => {
            resolve(reply);
            setImmediate(restartIfSafe);
          },
          decide,
        }),
      );
    };
    const sandbox = await host.prepareSandbox({
      ...(agentHome ? { agentHome } : {}),
      config: host.config,
      level: limits.taskLevel,
      runtime: selection.runtime,
      profile: selection.profileId ? host.repos.getRuntimeProfile(selection.profileId) : null,
      model:
        selection.runtime === "pi" && selection.model
          ? piModelArg(selection.provider, selection.model)
          : selection.model,
      worktree: cwd,
      hideSecretFiles: project.hideSecretFiles,
      readOnly: limits.readOnly,
      bridge: { endpoint: bridge.endpoint, directory: bridge.directory },
      ...(attachmentView ? { attachmentView: attachmentView.directory } : {}),
      taskGrants: host.workflows.get(taskId)!.sandboxGrants ?? [],
      folderGrants: host.workflows.get(taskId)!.folderGrants ?? [],
      // The task's own folders in Kith's data folder, as for every agent of the task.
      folderReadGrants: [
        ...(host.workflows.get(taskId)!.folderReadGrants ?? []),
        ...taskFolders(host.workflows.get(taskId)!),
      ],
      projectFolder: project.canonicalPath,
      agentAccess: taskAccess(project.agentAccess, host.core.get(taskId)!.policy),
      rules: [
        ...host.repos.getPermissionRules(project.id),
        ...taskFileRules(host.workflows.get(taskId)!.fileReadGrants),
      ],
      requestInteraction: async (request) => {
        if (!host.current(execution)) return { response: "deny" };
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
        host.workflows.mutateQuietly(taskId, generation, (value) => {
          value.sandboxGrants = [...new Set([...(value.sandboxGrants ?? []), site])];
        }),
      saveRule,
      onDenied: (denial) =>
        host.event(taskId, "sandbox_denied", {
          attemptId,
          role: "helper",
          helperId,
          host: denial.host,
          port: denial.port,
          reason: denial.reason,
          runtime: denial.runtime,
        }),
    });
    if (sandbox?.tmpDir) scratch = [sandbox.tmpDir];
    const handle = await host.runner.open(
      {
        taskId,
        attemptId,
        cwd,
        selection,
        developerInstructions: [
          project.harnessInstructions,
          "Kith owns orchestration. You are a helper agent: do not spawn subagents.",
        ]
          .filter(Boolean)
          .join("\n"),
        readOnly: limits.readOnly,
        permissionLevel: level,
        managedDelegation: true,
        // A helper puts its question in its answer; only the lead asks the user.
        kithQuestions: "worker",
        commandBridgeInvocation: bridge.invocation,
        ...(attachmentView ? { canReadAttachment: attachmentView.canRead } : {}),
        ...(sandbox ? { sandbox } : {}),
        ...(nativeTool
          ? {
              commandTool: {
                name: "kith_command",
                description:
                  "Send your helper answer to Kith. Pass the answer object as the `command` argument.",
                call: async (command: unknown) => {
                  const reply = await bridge!.call(command);
                  return (
                    attachmentView?.nativeReply(reply) ?? {
                      ok: reply.ok,
                      text: JSON.stringify(reply),
                    }
                  );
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
              agentId: null,
              role: "helper",
            },
            report,
          ),
        current: () => host.current(execution),
        emit: (event) => {
          if (!host.current(execution)) return;
          if (event.type === "message.delta") execution.text += event.text;
          if (event.type === "tool.started" && event.callId) toolsRunning.add(event.callId);
          if (event.type === "tool.completed" && event.callId) toolsRunning.delete(event.callId);
          if (event.type === "turn.completed" || event.type === "turn.failed") toolsRunning.clear();
          if (event.type === "tool.started" || event.type === "tool.completed") restartIfSafe();
          if (event.type === "error" || event.type === "turn.failed") {
            failed = event.message;
            usageLimit = usageLimitOf(event.message, event.payload);
          }
          if (event.type === "session.created")
            host.repos.updateAttempt(attemptId, {
              state: "running",
              nativeSessionId: event.nativeSessionId,
              nativeThreadId: event.nativeThreadId,
            });
          const controlStart =
            event.type === "tool.started" && isKithControlTool(event.tool, event.payload);
          if (controlStart && event.callId) controlCalls.add(event.callId);
          const controlEnd =
            event.type === "tool.completed" && event.callId && controlCalls.delete(event.callId);
          if (controlStart || controlEnd) return;
          host.recordRuntimeEvent(
            taskId,
            generation,
            { attemptId, role: "helper", helperId, agentName: `Helper · Q${question.number}` },
            event,
          );
          // Each tool call is one helper step; at the limit Kith stops the turn and asks once
          // for an answer with what was found.
          if (
            event.type === "tool.started" &&
            !event.tool.includes("kith_command") &&
            ++steps >= policy.maxHelperSteps &&
            !stepLimited &&
            !answer
          ) {
            stepLimited = true;
            const current = execution.handle;
            if (current) {
              current.settle?.("interrupted");
              void current.adapter.interrupt(current.context).catch(() => {});
            }
          }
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
    execution.handle = handle;
    // A change since this question read the level is taken up at once.
    followPermission();
    const channel = nativeTool
      ? "Send the answer by calling the kith_command tool with the JSON object as its `command` argument. Do not use a shell command to reach Kith."
      : `Send the answer by running ${bridge.invocation} with the JSON object on stdin, using exactly this shell form: ${bridge.invocation} <<'KITH_COMMAND'\n{...one JSON object...}\nKITH_COMMAND\nThis exact invocation is permitted. Correct a rejected answer using its error.`;
    const attachmentInstructions =
      attachmentView?.instructions(
        nativeTool
          ? "call the kith_command tool with this object as its command argument"
          : `send this JSON object to ${bridge.invocation} on stdin using the same quoted KITH_COMMAND form`,
      ) ?? "";
    await host.runner.turn(
      handle,
      `${helperPrompt(
        task,
        question,
        limitsNote(
          limits,
          cwd,
          sandbox ? (sandbox.hiddenFiles?.() ?? { found: [], complete: true }) : undefined,
          project.hideSecretFiles,
          { projectFolder: project.canonicalPath, access: project.agentAccess },
        ),
        // The prompt names only tools the session has; Claude Code's own rule decides its shell.
        selection.runtime !== "claude" ||
          claudeSessionHasShell({
            readOnly: limits.readOnly,
            commandTool: nativeTool || undefined,
            commandBridgeInvocation: bridge.invocation,
          }),
        host.skills.helperSkillsSection(taskId),
      )}${attachmentInput?.prompt ?? ""}\n${channel}${attachmentInstructions}\nAfter an accepted answer, end your turn.`,
      Number.POSITIVE_INFINITY,
      undefined,
      attachmentInput?.images,
    );
    if (!host.current(execution)) return;
    if (restarting) return requeue();
    if (stepLimited && !answer && !handle.closed)
      await host.runner.turn(handle, `${HELPER_WRAP_UP}\n${channel}`, Number.POSITIVE_INFINITY);
    if (!host.current(execution)) return;
    const accepted = answer as HelperAnswer | null;
    if (accepted) {
      const final: HelperAnswer = stepLimited
        ? {
            ...accepted,
            status: "partial",
            answer: `Partial (stopped after ${policy.maxHelperSteps} steps): ${accepted.answer}`,
          }
        : accepted;
      record(
        (value) =>
          finishHelper(
            value,
            helperId,
            final,
            new Date().toISOString(),
            host.workflows.helperEnded(taskId),
          ),
        final.status,
      );
      host.repos.updateAttempt(attemptId, {
        state: "completed",
        endedAt: new Date().toISOString(),
      });
      return;
    }
    // The login ran out of usage: not a failed answer. The question waits for the login.
    const limit = usageLimit as UsageLimit | null;
    if (limit) {
      const reason = failed ?? "Usage limit reached.";
      host.repos.updateAttempt(attemptId, {
        state: "interrupted",
        endedAt: new Date().toISOString(),
        error: reason,
      });
      host.pauseLogin(execution, selection, limit, reason);
      host.workflows.mutateQuietly(taskId, generation, (value) => {
        const entry = value.helpers.find((item) => item.id === helperId);
        if (entry) {
          entry.status = "waiting";
          entry.startedAt = null;
        }
      });
      host.queueHelper(taskId);
      return;
    }
    throw new Error(
      lastCommandError ?? failed ?? "The helper agent ended without sending an answer.",
    );
  } catch (error) {
    if (!host.current(execution)) return;
    if (restarting && !answer) return requeue();
    // An allowance reached before this turn: the helper waits with the reason, then retries.
    if (error instanceof HarnessError && error.details?.allowanceHold) {
      host.repos.updateAttempt(attemptId, {
        state: "interrupted",
        endedAt: new Date().toISOString(),
        error: error.message,
      });
      host.workflows.mutateQuietly(taskId, generation, (value) => {
        const entry = value.helpers.find((item) => item.id === helperId);
        if (entry) {
          entry.status = "waiting";
          entry.startedAt = null;
          entry.waitingReason = error.message;
        }
      });
      host.queueHelper(taskId);
      return;
    }
    const reason = error instanceof Error ? error.message : String(error);
    host.repos.updateAttempt(attemptId, {
      state: "failed",
      endedAt: new Date().toISOString(),
      error: reason,
    });
    fail(reason);
  } finally {
    clearTimeout(restartDeadline);
    execution.restartForPermission = undefined;
    await bridge?.close();
    for (const question of execution.pending.values())
      question.resolve({ response: "reject", message: SESSION_ENDED });
    execution.pending.clear();
    host.repos.markInteractionsStale(attemptId);
    if (execution.handle) await host.runner.close(execution.handle);
    await attachmentView?.close();
    if (agentHome) host.syncAgentHome(agentHome);
    if (!host.current(execution))
      host.repos.updateAttempt(attemptId, {
        state: "interrupted",
        endedAt: new Date().toISOString(),
      });
  }
}

export const HELPER_OFF = "Helpers are off for this task.";
export const HELPER_FROM_HELPER = "Helper agents can't ask helpers.";
/** Questions one ask_helpers command may send. */
const MAX_QUESTIONS_PER_ASK = 8;
const AskHelperSchema = z.strictObject({
  kind: z.literal("ask_helpers"),
  questions: z
    .array(
      z.strictObject({
        question: z.string().trim().min(1).max(4000),
        agent: z.number().int().min(1).optional(),
        attachmentIds: z.array(z.string().uuid()).max(16).optional(),
      }),
    )
    .min(1)
    .max(MAX_QUESTIONS_PER_ASK),
});
const HelperAnswersSchema = z.strictObject({
  kind: z.literal("helper_answers"),
  ids: z.array(z.string()).max(200).optional(),
});

/**
 * The helper command inside a bridge command, or null. A lead may name it in `kind` or, as it does
 * every decision, in `action`; the decision envelope (`id`, `reason`, `action`) is dropped.
 */
export function helperCommandOf(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { id: _id, reason: _reason, action, ...rest } = input as Record<string, unknown>;
  const name = rest.kind ?? action;
  if (name !== "ask_helpers" && name !== "helper_answers") return null;
  return { ...rest, kind: name };
}

/** Whether a bridge command is a helper command (handled apart from the turn's decision). */
export function isHelperCommand(input: unknown): boolean {
  return helperCommandOf(input) !== null;
}

const WHEN_TO_USE =
  'When to use helper agents — Questions that need outside information: documentation, websites, package registries, API references. Surveying the codebase widely before deciding ("how is X done everywhere", "which files use Y"). Several independent questions: send them together so they run in parallel. Checking an assumption before you act, when being wrong would waste a step. Don\'t use helpers for things you can check yourself in a moment, like reading one file you already know. Ask before planning (or before a step) when there are unknowns. Helper agents are listed in the user\'s order of preference (cheapest first): use the lowest-numbered one that can handle the question, and pick a higher-numbered one only when the question clearly needs a stronger model. Treat answers as information to verify, not fact.';

/** The helper section of the lead's and workers' prompts; empty when helpers are off. */
export function helperInstructions(
  policy: Pick<EnginePolicy, "helpersEnabled" | "helperAgents">,
): string {
  if (!policy.helpersEnabled) return "";
  const list = policy.helperAgents
    .map(
      (row, index) =>
        `${index + 1}. ${runtimeProviderInfo(row.runtime).label} · ${row.model ?? "default model"} · ${row.reasoningEffort ?? "default reasoning"}`,
    )
    .join("\n");
  return [
    "Helper agents answer questions and never change files. Helper agents are listed in the user's order of preference (cheapest first):",
    list,
    `Ask through the Kith command channel: {"kind":"ask_helpers","questions":[{"question":"...","agent":1,"attachmentIds":["optional attachment IDs"]}]} (up to ${MAX_QUESTIONS_PER_ASK} questions; "agent" is the row number, omit it to use the first free row). Kith replies with the question ids at once; the questions run in parallel while you keep working.`,
    'Collect answers with {"kind":"helper_answers","ids":["..."]} (omit ids for all of yours). It waits up to 20 seconds; call it again until "done" is true. Helper commands do not count as your answer or report.',
    WHEN_TO_USE,
  ].join("\n");
}

type HelperEntry = {
  id: string;
  number: number;
  status: HelperQuestion["status"];
  waitingReason: string | null;
};
const entryOf = (question: HelperQuestion): HelperEntry => ({
  id: question.id,
  number: question.number,
  status: question.status,
  waitingReason: question.waitingReason,
});
const finished = (question: HelperQuestion | undefined) =>
  !question || !["waiting", "running"].includes(question.status);

/** Whether the caller still has questions waiting or running: it may not decide yet. */
export function helperOutstanding(host: TaskCoordinator, taskId: string, caller: HelperCaller) {
  const helper = host.workflows.get(taskId)?.helpers ?? [];
  return caller.asked.some((id) => !finished(helper.find((question) => question.id === id)));
}

/** What one calling session (lead or worker turn) has asked and received during its turn. */
export interface HelperCaller {
  askedBy: HelperQuestion["askedBy"];
  /** The caller's workspace; its questions run there. */
  cwd: string;
  /** Questions this caller asked in this turn. */
  asked: string[];
  /** Questions whose answers this caller received in this turn. */
  received: Set<string>;
}

/** Handles ask_helpers and helper_answers from a lead or worker session. */
export async function helperCommand(
  host: TaskCoordinator,
  execution: Execution,
  caller: HelperCaller,
  rawInput: unknown,
): Promise<Record<string, unknown>> {
  const { taskId } = execution;
  const input = helperCommandOf(rawInput) ?? rawInput;
  const policy = host.core.get(taskId)!.policy;
  const ask = AskHelperSchema.safeParse(input);
  // Reading answers stays open with helpers off: the "already known" record points to them.
  if (!policy.helpersEnabled && (input as { kind?: unknown }).kind === "ask_helpers")
    throw new CommandError("INVALID_COMMAND", HELPER_OFF);
  if (ask.success) return askHelper(host, execution, caller, ask.data.questions);
  const answers = HelperAnswersSchema.safeParse(input);
  if (!answers.success) {
    const issues = (
      (input as { kind?: unknown }).kind === "ask_helpers" ? ask.error : answers.error
    ).issues;
    throw new CommandError(
      "INVALID_COMMAND",
      `Invalid helper command (${issues
        .map((issue) => `${issue.path.join(".") || "command"}: ${issue.message}`)
        .join("; ")}).`,
      issues,
    );
  }
  const ids = answers.data.ids ?? caller.asked;
  const deadline = Date.now() + host.helperAnswersWaitMs;
  const read = () => {
    const helper = host.workflows.get(taskId)?.helpers ?? [];
    return ids.map((id) => helper.find((question) => question.id === id));
  };
  // Waits without blocking: other sessions keep running while this command is open.
  while (Date.now() < deadline && host.current(execution) && !read().every(finished))
    await new Promise((resolve) => setTimeout(resolve, 100));
  if (!host.current(execution))
    throw new CommandError("STALE_EXECUTION", "This execution was stopped or replaced.");
  const questions = read();
  const unknown = ids.filter((_, index) => !questions[index]);
  if (unknown.length)
    throw new CommandError("INVALID_COMMAND", `Unknown helper question: ${unknown.join(", ")}.`);
  const known = questions as HelperQuestion[];
  // Without ids, answers this caller already received are not sent again; they still count for done.
  const fresh = answers.data.ids
    ? known
    : known.filter((question) => !caller.received.has(question.id));
  for (const question of known) if (finished(question)) caller.received.add(question.id);
  return {
    done: known.every(finished),
    questions: fresh.map((question) => ({
      ...entryOf(question),
      answer: question.answer,
    })),
  };
}

async function askHelper(
  host: TaskCoordinator,
  execution: Execution,
  caller: HelperCaller,
  questions: Array<{
    question: string;
    agent?: number | undefined;
    attachmentIds?: string[] | undefined;
  }>,
): Promise<Record<string, unknown>> {
  const { taskId, generation } = execution;
  const task = host.repos.getTask(taskId)!;
  const worker = execution.workerId
    ? host.workflows.get(taskId)!.workers.find((entry) => entry.input.id === execution.workerId)
    : undefined;
  const allowed = new Set(
    execution.workerId
      ? (worker?.input.attachmentIds ?? [])
      : host.attachments.list(taskId).map((file) => file.id),
  );
  if (questions.some((question) => question.attachmentIds?.some((id) => !allowed.has(id))))
    throw new CommandError(
      "INVALID_COMMAND",
      "Share only attachments available in your assignment.",
    );
  // Each row on its login, so a "default account" row counts toward that login's cap.
  const rows = host.core.get(taskId)!.policy.helperAgents.map((row) => host.agents.withLogin(row));
  const enabled = (index: number) =>
    host.agents.runtimeEnabled(task.projectId, rows[index]!.runtime);
  for (const { agent } of questions)
    if (agent !== undefined && agent > rows.length)
      throw new CommandError(
        "INVALID_COMMAND",
        `There is no helper agent ${agent}; agents are numbered 1 to ${rows.length}.`,
      );
  // An unnamed question takes the first row with a free slot now; questions of this call count.
  const running: RunningSession[] = [...host.workflows.runningSessions()];
  const limits = host.slotLimits();
  const now = new Date();
  const slot = (index: number, sessions: RunningSession[]) =>
    decideSlot(
      { taskId, accountKey: accountKeyOf(rows[index]!), kind: "helper" },
      sessions,
      limits,
      now,
    );
  // Full even when only the asker's own session runs there: waiting would never end.
  const asker = running.filter((session) => session.executionId === execution.id);
  const blockedByAsker = (index: number) => {
    const decision = slot(index, asker);
    return !decision.ok && decision.reason === "login";
  };
  /** The row a question goes to, and why it fails at once (null: it runs or waits). */
  const pick = (agent: number | undefined): { index: number; failure: string | null } => {
    const candidates =
      agent !== undefined ? [agent - 1] : rows.map((_, index) => index).filter(enabled);
    // Every candidate row disabled: the first one says its provider is off.
    if (!candidates.length || !enabled(candidates[0]!)) {
      const index = candidates[0] ?? 0;
      return {
        index,
        failure: `Helper agent ${index + 1}'s provider is turned off.`,
      };
    }
    const free = candidates.find((index) => slot(index, running).ok);
    if (free !== undefined) return { index: free, failure: null };
    // Nothing is free now: wait on the first row the asker itself does not hold full.
    const waitable = candidates.find((index) => !blockedByAsker(index));
    if (waitable !== undefined) return { index: waitable, failure: null };
    return {
      index: candidates[0]!,
      failure: `Helper agent ${candidates[0]! + 1}'s account is full because the agent asking uses it. Add a helper row on another account or raise Max agents per account.`,
    };
  };
  const at = new Date().toISOString();
  const round = host.workflows.get(taskId)!.corrections + host.workflows.decisionCount(taskId);
  const created: HelperQuestion[] = [];
  host.workflows.mutateQuietly(taskId, generation, (state) => {
    let number = Math.max(0, ...state.helpers.map((question) => question.number));
    for (const entry of questions) {
      const { index, failure } = pick(entry.agent);
      const selection = rows[index]!;
      number++;
      const question: HelperQuestion = {
        id: `helper-${number}`,
        number,
        question: entry.question,
        agentIndex: index,
        selection,
        status: "waiting",
        waitingReason: null,
        askedAt: at,
        startedAt: null,
        endedAt: null,
        answer: null,
        askedInDecisionRound: round,
        usedInStepIds: [],
        attemptId: null,
        askedBy: caller.askedBy,
        cwd: caller.cwd,
        ...(entry.attachmentIds?.length ? { attachmentIds: entry.attachmentIds } : {}),
      };
      if (failure) {
        question.status = "failed";
        question.endedAt = at;
        question.answer = {
          status: "failed",
          answer: failure,
          sources: [],
          confidence: "low",
        };
      } else
        running.push({
          taskId,
          accountKey: accountKeyOf(selection),
          kind: "helper",
        });
      state.helpers.push(question);
      host.workflows.recordHelperAsked(taskId, state, question);
      if (question.status === "failed") host.workflows.recordHelperAnswered(taskId, question);
      created.push(question);
    }
  });
  caller.asked.push(...created.map((question) => question.id));
  for (const question of created)
    host.event(taskId, "helper_asked", {
      helperId: question.id,
      number: question.number,
      agent: question.agentIndex + 1,
      askedBy: question.askedBy,
    });
  await host.startHelper(taskId);
  const helper = host.workflows.get(taskId)!.helpers;
  const queued = created.map((question) => {
    const current = helper.find((entry) => entry.id === question.id) ?? question;
    // A question that failed at once (provider off, account full by the asker) says why; the
    // call succeeds.
    return {
      ...entryOf(current),
      agent: question.agentIndex + 1,
      ...(current.status === "failed" && current.answer ? { error: current.answer.answer } : {}),
    };
  });
  return { ids: created.map((question) => question.id), queued };
}

/** The answers to a worker's helper questions, for the lead's review of its step. */
export function workerHelper(state: WorkflowState, workerId: string): HelperQuestion[] {
  return state.helpers.filter(
    (question) => question.askedBy.role === "worker" && question.askedBy.workerId === workerId,
  );
}

/** Who a lead session asks as: planning, its own step, or the steps it reviews. */
export function leadAsker(
  state: WorkflowState,
  role: "supervisor" | "implementation",
): Extract<HelperAsker, { role: "lead" }> {
  if (role === "implementation")
    return { role: "lead", stepIds: state.stepId ? [state.stepId] : [] };
  const stage = leadStage(state);
  if (stage.kind === "plan" || stage.kind === "revise") return { role: "lead", planning: true };
  const stepIds =
    stage.kind === "assess_step"
      ? stage.stepIds
      : stage.kind === "review_worker" || stage.kind === "repair_worker"
        ? (state.workers.find((worker) => worker.input.id === stage.workerId)?.input.stepIds ?? [])
        : [];
  return stepIds.length ? { role: "lead", stepIds } : { role: "lead" };
}

/** The longest answer text the "already known" record carries; longer ones point to the full text. */
export const KNOWN_ANSWER_CHARS = 1200;
const KNOWN_QUESTION_CHARS = 400;
export const KNOWN_ANSWERS_HEADING = "## Already known (helper answers in this task)";
export const KNOWN_ANSWERS_RULE =
  "These questions are already answered. Use these answers; ask helpers only about what is still unknown.";

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;

/**
 * Every finished helper question of the task, for every new lead or worker session: what was
 * asked, the answer (capped; the full text by id), its sources and confidence, and who asked.
 * Failed questions are listed apart so they are not asked again blindly. Empty when none.
 */
export function knownAnswers(state: WorkflowState): string {
  const done = state.helpers
    .filter((question) => question.answer && !["waiting", "running"].includes(question.status))
    .sort((a, b) => a.number - b.number);
  if (!done.length) return "";
  const stepNumber = (id: string) => {
    const index = state.plan.findIndex((step) => step.id === id);
    return index < 0 ? undefined : index + 1;
  };
  const who = (question: HelperQuestion) => helperAskerText(question.askedBy, stepNumber);
  const answered = done.filter((question) => question.status !== "failed");
  const failed = done.filter((question) => question.status === "failed");
  const lines = [KNOWN_ANSWERS_HEADING, KNOWN_ANSWERS_RULE];
  for (const question of answered) {
    const answer = question.answer!;
    const cut = answer.answer.length > KNOWN_ANSWER_CHARS;
    lines.push(
      `- ${question.id} (asked by ${who(question)}; ${question.status === "partial" ? "partly answered" : "answered"}, confidence ${answer.confidence}): ${clip(question.question, KNOWN_QUESTION_CHARS)}`,
      `  Answer: ${clip(answer.answer, KNOWN_ANSWER_CHARS)}${cut ? ` (full answer: helper_answers ids=["${question.id}"])` : ""}`,
      ...(answer.sources.length ? [`  Sources: ${answer.sources.slice(0, 10).join(", ")}`] : []),
    );
  }
  if (failed.length) {
    lines.push(
      "Failed (not answered; ask again only with a different question or agent, saying why):",
    );
    for (const question of failed)
      lines.push(
        `- ${question.id} (asked by ${who(question)}): ${clip(question.question, KNOWN_QUESTION_CHARS)} — ${clip(question.answer!.answer, 200)}`,
      );
  }
  return lines.join("\n");
}
