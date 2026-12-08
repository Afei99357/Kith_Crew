import { z } from "zod";
import type { InteractionResponse } from "./index.js";
import { LeadQuestionInputSchema, SettledPageQuestionSchema } from "./lead-questions.js";
import { SECTION_ID } from "./pages.js";
import { type RuntimeSelection, RuntimeSelectionSchema } from "./runtime-selection.js";

/** Default agent working time for a task before Kith stops and asks you. */
export const DEFAULT_TASK_TIMEOUT_MINUTES = 240;

/** Shared label for the global limit and messages about waiting for a slot. */
export const MAX_WORK_SESSIONS_LABEL = "Max concurrent work sessions";

/** One helper agent row: the runtime, login and model a helper question runs on. */
export const HelperAgentSchema = RuntimeSelectionSchema;

/**
 * The helper rows a task can use when `enabled` are the providers turned on (in preference
 * order): rows on a provider that is off are dropped, and with none left the first provider
 * that is on helps, on its defaults. Empty only when no provider is on.
 */
export function usableHelperRows<Row extends RuntimeSelection>(
  rows: Row[],
  enabled: RuntimeSelection["runtime"][],
): RuntimeSelection[] {
  const kept = rows.filter((row) => enabled.includes(row.runtime));
  if (kept.length || !enabled.length) return kept;
  return [
    { runtime: enabled[0]!, profileId: null, provider: null, model: null, reasoningEffort: null },
  ];
}

export const AgentFallbackSchema = z
  .strictObject({
    enabled: z.boolean(),
    order: z.array(z.string().min(1)).max(50).default([]),
  })
  .refine(({ order }) => new Set(order).size === order.length, {
    path: ["order"],
    message: "Switch order must list each agent at most once.",
  });
export type AgentFallback = z.infer<typeof AgentFallbackSchema>;
export const DEFAULT_AGENT_FALLBACK: AgentFallback = { enabled: true, order: [] };

const LegacyWorkerFallbackSchema = z.strictObject({
  enabled: z.boolean().default(false),
  order: z.array(z.string().min(1)).max(50).default([]),
});
/**
 * One worker's model for one task, chosen in the task's form: a model (null keeps the agent's
 * default) and a thinking level (null keeps the model's default).
 */
export const WorkerModelSchema = z.strictObject({
  provider: z.string().nullable(),
  model: z.string().min(1).nullable(),
  reasoningEffort: z.string().min(1).nullable(),
});
export type WorkerModel = z.infer<typeof WorkerModelSchema>;

/** A worker's selection: its agent's default, with the task's choice for that worker on top. */
export function withWorkerModel(base: RuntimeSelection, choice?: WorkerModel): RuntimeSelection {
  if (!choice) return base;
  return {
    ...base,
    ...(choice.model ? { provider: choice.provider, model: choice.model } : {}),
    ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
  };
}

export const EnginePolicyInputSchema = z
  .strictObject({
    leadAgentId: z.string().min(1),
    leadSelection: RuntimeSelectionSchema.optional(),
    /**
     * The lead's reasoning effort is the task's own: `leadSelection.reasoningEffort`, where null
     * means the model's default. Older global/project/agent effort settings are not inherited.
     * Omitted on tasks made before effort moved to the task, which keep their old resolution.
     */
    taskEffort: z.boolean().optional(),
    workspace: z.enum(["isolated", "project"]).default("isolated"),
    allowMultipleAgents: z.boolean().default(false),
    continueAutomatically: z.boolean().default(false),
    workerAgentIds: z.array(z.string().min(1)).max(50).default([]),
    /**
     * This task's model and thinking level for agents it runs (its workers and the agents fallback
     * may switch to), by agent id; others run on their defaults. One choice per agent, used for
     * every role it takes in the task.
     */
    workerModels: z.record(z.string().min(1), WorkerModelSchema).default({}),
    maxRepairs: z.number().int().min(0).max(30).default(15),
    maxWallClockMs: z
      .number()
      .int()
      .min(1000)
      .max(24 * 60 * 60 * 1000)
      .default(DEFAULT_TASK_TIMEOUT_MINUTES * 60 * 1000),
    maxNoProgress: z.number().int().min(1).max(10).default(10),
    allowInternalCommits: z.boolean().default(false),
    permissionLevel: z.enum(["ask", "workspace", "full"]).default("ask"),
    /**
     * Programs in the task's sandbox may use local (Unix) sockets (multiprocessing). Omitted, the
     * project's default applies. No effect at Full access (no sandbox).
     */
    allowLocalSockets: z.boolean().optional(),
    /**
     * When a worker's login runs out, hand its step to the next agent in `order` (the task's
     * worker agents). Inert unless the task delegates to workers.
     */
    agentFallback: AgentFallbackSchema.optional(),
    workerFallback: LegacyWorkerFallbackSchema.optional(),
    /**
     * Helpers on/off for the task. Off keeps the rows saved but the task has no helper agents.
     * Omitted, it is on exactly when rows are given (so older policies without it keep meaning).
     */
    helpersEnabled: z.boolean().optional(),
    /** Helper agent rows, in order of preference; at least one while helpers are on. */
    helperAgents: z.array(HelperAgentSchema).max(16).default([]),
    /** Helper questions running at once. */
    maxHelperAgents: z.number().int().min(1).max(16).default(4),
    /** Helper steps (tool calls) one question may take before it must answer. */
    maxHelperSteps: z.number().int().min(5).max(200).default(30),
    /** Minutes a question may hold a helper slot without finishing before Kith stops it as hung. */
    helperHangMinutes: z.number().int().min(1).max(120).default(20),
  })
  .superRefine((policy, ctx) => {
    if (policy.helpersEnabled === true && !policy.helperAgents.length)
      ctx.addIssue({
        code: "custom",
        path: ["helperAgents"],
        message: "Add a helper agent or turn helpers off.",
      });
    // A model is set for an agent this task may run: the lead, a worker, or an agent fallback
    // may switch to (any agent while the fallback order is the default).
    const fallback = policy.agentFallback ?? policy.workerFallback;
    const fallbackAgents = fallback?.enabled ? fallback.order : [];
    const anyFallback = Boolean(fallback?.enabled) && fallbackAgents.length === 0;
    for (const agentId of Object.keys(policy.workerModels))
      if (
        !anyFallback &&
        agentId !== policy.leadAgentId &&
        !policy.workerAgentIds.includes(agentId) &&
        !fallbackAgents.includes(agentId)
      )
        ctx.addIssue({
          code: "custom",
          path: ["workerModels", agentId],
          message:
            "A model can only be set for an agent this task runs: a worker or a fallback agent.",
        });
    if (new Set(policy.workerAgentIds).size !== policy.workerAgentIds.length)
      ctx.addIssue({
        code: "custom",
        path: ["workerAgentIds"],
        message: "Worker agents must be unique.",
      });
    const order = policy.workerFallback?.order ?? [];
    if (
      new Set(order).size !== order.length ||
      order.some((agentId) => !policy.workerAgentIds.includes(agentId))
    )
      ctx.addIssue({
        code: "custom",
        path: ["workerFallback", "order"],
        message: "Switch order must list each allowed worker agent at most once.",
      });
    if (!policy.allowMultipleAgents) return;
    if (!policy.workerAgentIds.length)
      ctx.addIssue({
        code: "custom",
        path: ["workerAgentIds"],
        message: "Select at least one allowed worker.",
      });
    if (!policy.allowInternalCommits)
      ctx.addIssue({
        code: "custom",
        path: ["allowInternalCommits"],
        message: "Worker integration requires explicit internal task commit permission.",
      });
  });

export const EnginePolicySchema = EnginePolicyInputSchema.safeExtend({
  workerFallback: LegacyWorkerFallbackSchema.default({ enabled: false, order: [] }),
})
  // helpersEnabled always comes last, so a stored policy serialises the same after parsing.
  .transform(({ helpersEnabled, ...policy }) => ({
    ...policy,
    helpersEnabled: helpersEnabled ?? policy.helperAgents.length > 0,
  }));
export type EnginePolicy = z.infer<typeof EnginePolicySchema>;

export const HelperAnswerSchema = z.strictObject({
  status: z.enum(["answered", "partial", "failed"]),
  answer: z.string().min(1).max(20000),
  sources: z.array(z.string()).max(50).default([]),
  confidence: z.enum(["high", "medium", "low"]),
});
export type HelperAnswer = z.infer<typeof HelperAnswerSchema>;

/**
 * Who asked a helper question. The lead asks while planning, while working on a step itself
 * (stepIds: that step) or while reviewing steps (stepIds: the steps under review); a record
 * without either is a lead question from another stage.
 */
export type HelperAsker =
  | { role: "lead"; planning?: true; stepIds?: string[] }
  | { role: "worker"; workerId: string; stepIds: string[] };

/**
 * "lead (planning)", "lead (step 2)", "step 2 (Codex worker)", "a worker": who asked, for the
 * Helpers section, Right now, the timeline and the agents' "already known" record.
 */
export function helperAskerText(
  asker: HelperAsker,
  stepNumber: (stepId: string) => number | undefined,
  workerLabel?: string,
): string {
  const steps = (asker.stepIds ?? [])
    .map(stepNumber)
    .filter((number): number is number => number !== undefined && number > 0);
  if (asker.role === "lead") {
    if (asker.planning) return "lead (planning)";
    return steps.length ? `lead (step ${steps.join(", ")})` : "lead";
  }
  const where = steps.length ? `step ${steps.join(", ")}` : "a worker";
  return `${where}${workerLabel ? ` (${workerLabel} worker)` : ""}`;
}

export interface HelperQuestion {
  id: string;
  number: number;
  question: string;
  agentIndex: number;
  selection: RuntimeSelection;
  status: "waiting" | "running" | "answered" | "partial" | "failed";
  waitingReason: string | null;
  askedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  answer: HelperAnswer | null;
  askedInDecisionRound: number;
  usedInStepIds: string[];
  attemptId: string | null;
  askedBy: HelperAsker;
  attachmentIds?: string[];
  /** The asker's workspace (a worker's worktree); the helper agent sees what the asker sees. */
  cwd?: string;
}

export const LeadPhaseSchema = z.enum([
  "queued",
  "inspecting",
  "awaiting_approval",
  "working",
  "waiting_workers",
  "reviewing",
  "integrating",
  "verifying",
  "awaiting_review",
  "done",
  "needs_attention",
  "paused",
  "cancelled",
  "failed",
]);
export type LeadPhase = z.infer<typeof LeadPhaseSchema>;

export const AssignmentInputSchema = z
  .strictObject({
    id: z.string().min(1).max(128),
    objective: z.string().min(1).max(100000),
    stepIds: z.array(z.string().min(1).max(128)).min(1).max(50).optional(),
    supersedesAssignmentId: z.string().min(1).max(128).optional(),
    agentId: z.string().min(1),
    scope: z.array(z.string().min(1).max(1000)).min(1).max(100),
    successCriteria: z.array(z.string().min(1).max(4000)).min(1).max(50),
    attachmentIds: z.array(z.string().uuid()).max(16).optional(),
  })
  .superRefine((assignment, ctx) => {
    if (
      assignment.scope.some(
        (path) =>
          path.startsWith("/") ||
          path.includes("\\") ||
          path.split("/").includes("..") ||
          path.split("/").includes(".git"),
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["scope"],
        message: "Scope must name project paths outside Git metadata.",
      });
  });
export type AssignmentInput = z.infer<typeof AssignmentInputSchema>;

/** Why an agent could not finish: only "code" is something another try can fix. */
export const BLOCKER_KINDS = [
  "permission",
  "missing_tool",
  "credentials",
  "service",
  "input",
  "resources",
  "code",
] as const;
/**
 * A site (host name), folder (absolute path) or secret file in the task (its path in the task,
 * such as .env, which the sandbox hides) an agent was denied or needs.
 */
export const AccessSubjectSchema = z.object({
  kind: z.enum(["site", "folder", "file"]),
  value: z.string().min(1).max(1000),
});
export type AccessSubject = z.infer<typeof AccessSubjectSchema>;
/** Why an agent (a worker or the lead itself) stopped: one format for every stop. */
export const WorkerBlockerSchema = z.object({
  kind: z.enum(BLOCKER_KINDS),
  detail: z.string().min(1).max(4000),
  /** For a missing tool: optional install advice for the user. */
  install: z.object({ command: z.string().min(1).max(2000), needsAdmin: z.boolean() }).optional(),
  /** For a permission: the sites, folders, or task secret files needed. */
  access: z.array(AccessSubjectSchema).max(20).optional(),
});
export type WorkerBlocker = z.infer<typeof WorkerBlockerSchema>;

/** What the user can answer from a stop panel. */
export const BLOCKER_ANSWERS = [
  "check_again",
  /** Secret files only: readable until the next writing session has used them. */
  "allow_once",
  "allow_task",
  "allow_always",
  "continue_without",
  "approve_protected_files",
  "discard_protected_files",
  /** Unexpected workspace changes: untrack the chosen files (ignore rule + cleanup commit). */
  "untrack_files",
  /** Unexpected workspace changes: put the chosen files back as committed. */
  "restore_files",
] as const;
export type BlockerAnswer = (typeof BLOCKER_ANSWERS)[number];

export const PermissionCommandSchema = z.object({
  command: z.string().min(1).max(4000),
  workspace: z.string().min(1),
});
export type PermissionCommand = z.infer<typeof PermissionCommandSchema>;

/**
 * A stop that needs the user (structural, for the task's stop panel): the step it stopped, the
 * kind, and what the user can do about it. Worker steps and the lead's own stops use it alike.
 */
export interface BlockerAction {
  kind:
    | Exclude<WorkerBlocker["kind"], "code">
    | "no_progress"
    | "protected_files_changed"
    | "workspace_changed";
  /** The step that stopped; null when the lead stopped outside a step (e.g. while planning). */
  stepId: string | null;
  /** The assignment that stopped; null when the lead itself ran the step or stopped. */
  workerId: string | null;
  /** Permission: exactly the sites, folders and secret files denied (or needed), offered for allowing. */
  access?: AccessSubject[];
  install?: { command: string; needsAdmin: boolean };
  permissionCommand?: PermissionCommand;
  /** Protected files the task changed (paths in the repository), waiting for Approve or Discard. */
  files?: string[];
  /** The object id of each file's content shown ("" for a deletion): Approve approves this. */
  contents?: Record<string, string>;
  /** Kith couldn't check every folder for ignored protected files: Approve goes on without it. */
  unchecked?: boolean;
  /** When each ignored protected file the folder already had at the start was last changed. */
  changedAt?: Record<string, string>;
  /** Workspace changed: files ticked by default (obvious caches such as __pycache__). */
  preselected?: string[];
  /** Workspace changed: the .gitignore line Stop tracking adds for each file. */
  ignoreLines?: Record<string, string>;
  /** Workspace changed: other changes Kith can't fix from here (new, staged or deleted files). */
  others?: string[];
  /** Error output saved by the former host installer. */
  output?: string;
}

export const StructuredWorkerReportSchema = z.object({
  outcome: z.enum(["done", "partial", "failed", "blocked"]),
  summary: z.string().min(1).max(100000),
  checks: z
    .array(
      z.object({
        command: z.string().max(4000),
        // Form, not meaning: common spellings of a check result are accepted.
        result: z.preprocess(
          (value) => {
            const text = String(value ?? "")
              .trim()
              .toLowerCase();
            if (["passed", "pass", "ok", "success", "succeeded", "green"].includes(text))
              return "passed";
            if (["failed", "fail", "failure", "error", "red"].includes(text)) return "failed";
            return "skipped";
          },
          z.enum(["passed", "failed", "skipped"]),
        ),
      }),
    )
    .max(50)
    .default([]),
  blockers: z.array(WorkerBlockerSchema).max(50).default([]),
});
export const AssignmentReportSchema = z.strictObject({
  status: z.enum(["completed", "failed"]),
  summary: z.string().max(100000),
  outcome: z.enum(["done", "partial", "failed", "blocked"]).optional(),
  checks: z
    .array(
      z.object({
        command: z.string(),
        result: z.enum(["passed", "failed", "skipped"]),
      }),
    )
    .optional(),
  blockers: z.array(WorkerBlockerSchema).optional(),
  headSha: z.string().nullable(),
  dirty: z.boolean(),
  changedFiles: z.number().int().nonnegative().nullable(),
  failure: z.string().nullable().default(null),
  /** Helper questions the worker asked while working on this assignment. */
  helperIds: z.array(z.string()).max(200).optional(),
});
export type AssignmentReport = z.infer<typeof AssignmentReportSchema>;

export const AssignmentAttemptFailureSchema = z.object({
  agentId: z.string(),
  error: z.string(),
  at: z.string(),
});
export type AssignmentAttemptFailure = z.infer<typeof AssignmentAttemptFailureSchema>;

/** Kith handed a step from one worker agent to another because the first one's login ran out. */
export const AgentSwitchSchema = z.object({
  from: z.string(),
  to: z.string(),
  at: z.string(),
  /** When the first agent's login resets; null when the provider gave no time. */
  resetsAt: z.string().nullable(),
  /** Whether the first agent had started on the step (false: its login was used up before). */
  started: z.boolean().default(true),
});
export type AgentSwitch = z.infer<typeof AgentSwitchSchema>;
/** Why Kith could not hand a used-up step to an agent. */
export const FallbackRefusalSchema = z.enum([
  "login used up",
  "not enabled",
  "not set up",
  "already tried",
]);
/** No agent could take a used-up step: the agents tried and why, and whether the lead answered. */
export const FallbackExhaustedSchema = z.object({
  at: z.string(),
  /** The agent that ran out, in plain words (e.g. "Codex"). */
  agent: z.string().optional(),
  tried: z.array(
    z.object({
      agentId: z.string(),
      why: FallbackRefusalSchema,
      /** The agent in plain words (e.g. "Claude Code"). */
      label: z.string().optional(),
    }),
  ),
  answered: z.boolean(),
});
export type FallbackExhausted = z.infer<typeof FallbackExhaustedSchema>;

export const LeadAssignmentSchema = z.object({
  input: AssignmentInputSchema,
  selection: RuntimeSelectionSchema.optional(),
  dispatchState: z.string(),
  reviewState: z.string(),
  integrationState: z.string(),
  inputSha: z.string().nullable().optional(),
  sourceSha: z.string().nullable().optional(),
  snapshot: z
    .object({
      patch: z.string(),
      paths: z.array(z.string()),
      truncated: z.boolean(),
    })
    .nullable()
    .optional(),
  /** New files the attempt made and did not commit: kept beside its branch, not its result. */
  left: z
    .object({ sha: z.string(), paths: z.array(z.string()), truncated: z.boolean() })
    .nullable()
    .optional(),
  integration: z
    .object({
      beforeSha: z.string(),
      sourceSha: z.string(),
      afterSha: z.string().nullable(),
      state: z.string(),
      verificationIds: z.array(z.string()),
    })
    .nullable()
    .optional(),
  attemptId: z.string().nullable(),
  attemptedAgentIds: z.array(z.string()).default([]),
  attemptFailures: z.array(AssignmentAttemptFailureSchema).default([]),
  /** Usage-limit hand-offs of this step, oldest first. */
  agentSwitches: z.array(AgentSwitchSchema).default([]),
  /** Agents tried in the current run-out episode; cleared when the step's worker reports. */
  fallbackTried: z.array(z.string()).default([]),
  /** Set when no agent could take the step in this episode; the lead is asked once. */
  fallbackExhausted: FallbackExhaustedSchema.nullable().default(null),
  worktreePath: z.string().nullable(),
  branch: z.string().nullable(),
  report: AssignmentReportSchema.nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type LeadAssignment = z.infer<typeof LeadAssignmentSchema>;

export const LeadStepSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(4000),
  dependsOn: z.array(z.string()).max(50).default([]),
  status: z
    .enum(["pending", "running", "reported", "completed", "failed", "blocked"])
    .default("pending"),
  outcome: z.string().max(10000).nullable().default(null),
  /** Files or folders the step changes. Steps with separate files can run in parallel. */
  scope: z.array(z.string().min(1).max(1000)).max(100).optional(),
  /** The agent the lead suggests for this step; Kith uses it when that agent is free. */
  agent: z.string().max(128).nullable().optional(),
  /** Context Kith adds for a step it created itself (e.g. resolving a merge conflict). */
  details: z.string().max(100000).optional(),
  /** A commit Kith merges into the step's working copy before the agent starts. */
  mergeFrom: z.string().max(64).optional(),
  /** For a task that started from a page: the page section this step comes from. */
  pageSection: z.string().max(64).regex(SECTION_ID).optional(),
});
export type LeadStep = z.infer<typeof LeadStepSchema>;
export const CriterionAssessmentSchema = z.object({
  criterion: z.string().min(1).max(10000),
  outcome: z.enum(["met", "unmet", "unverified", "not_assessed"]),
  evidence: z.array(z.string().max(1000)).max(50).default([]),
  reason: z.string().max(4000),
  /** A real problem with this criterion (not met, or not assessed), shown as a warning. */
  warning: z.string().max(1000).nullable().optional(),
  /** Neutral context, e.g. why Kith could not see the cited evidence. */
  note: z.string().max(1000).nullable().optional(),
});
export type CriterionAssessment = z.infer<typeof CriterionAssessmentSchema>;
const LeadMessageOutcomeSchema = z
  .strictObject({
    messageId: z.string().min(1),
    kind: z.enum(["answered", "satisfied", "scheduled", "clarification", "declined"]),
    stepIds: z.array(z.string().min(1)).min(1).max(50).optional(),
    note: z.string().trim().min(1).max(2000).optional(),
  })
  .superRefine((outcome, ctx) => {
    if ((outcome.kind === "scheduled") !== Boolean(outcome.stepIds))
      ctx.addIssue({
        code: "custom",
        path: ["stepIds"],
        message: "Only scheduled outcomes name plan steps, and they must name at least one.",
      });
    if (["satisfied", "clarification", "declined"].includes(outcome.kind) && !outcome.note)
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: "Include evidence, a clarification question, or a reason for declining.",
      });
  });
export type LeadMessageOutcome = z.infer<typeof LeadMessageOutcomeSchema>;

/**
 * One part of the user's request, in the lead's words, and how the plan covers it: by steps, or
 * not done because the user said so (their message). Only the user takes a part out of scope; a
 * step that failed keeps its part, shown as blocked.
 */
export const RequestPartSchema = z.strictObject({
  id: z.string().min(1).max(64),
  part: z.string().trim().min(1).max(1000),
  steps: z.array(z.string().min(1).max(128)).max(50).default([]),
  /** The user's message in this task that took this part out. */
  notDoneMessageId: z.string().min(1).max(128).optional(),
});
export type RequestPart = z.infer<typeof RequestPartSchema>;

export const LeadDecisionSchema = z
  .strictObject({
    protocolVersion: z.literal(1),
    id: z.string().min(1).max(128),
    generation: z.number().int().positive(),
    expectedRevision: z.number().int().nonnegative(),
    reason: z.string().min(1).max(10000),
    message: z.string().trim().min(1).max(4000).optional(),
    answersMessageIds: z.array(z.string()).optional(),
    messageOutcomes: z.array(LeadMessageOutcomeSchema).optional(),
    action: z.enum([
      "reply",
      "propose_work",
      "update_plan",
      "implement_step",
      "assess_step",
      "request_assignments",
      "review_result",
      "request_integration",
      "request_verification",
      "request_human",
      "propose_complete",
      "propose_already_satisfied",
      "confirm_no_changes",
      "repair",
      "keep_waiting",
    ]),
    assignments: z.array(AssignmentInputSchema).max(50).default([]),
    plan: z.array(LeadStepSchema).max(50).optional(),
    /** propose_work / update_plan: every part of the user's request and how the plan covers it. */
    request: z.array(RequestPartSchema).max(40).optional(),
    /**
     * propose_work / update_plan: questions for the user. At most 5 that aren't page questions
     * (Kith checks); a page's up to 50 open questions come on top.
     */
    questions: z.array(LeadQuestionInputSchema).max(55).optional(),
    /** propose_work / update_plan: page questions the lead settled itself (a page has up to 50). */
    settled: z.array(SettledPageQuestionSchema).max(50).optional(),
    stepId: z.string().max(128).optional(),
    assignmentId: z.string().max(128).optional(),
    verdict: z.enum(["accept", "reject"]).optional(),
    /** review_result reject / repair: the work went the wrong way; the next attempt starts without it. */
    startOver: z.boolean().optional(),
    /** review_result accept: files the worker left out (not committed) that belong to its result. */
    include: z.array(z.string().min(1).max(4096)).max(200).optional(),
    criteria: z.array(CriterionAssessmentSchema).max(100).optional(),
    confirmationMessageId: z.string().min(1).optional(),
    /** request_human: why the lead stopped, in the same form workers report blockers. */
    blocker: WorkerBlockerSchema.optional(),
    /** Set by Kith: helper questions answered during the turn that made this decision. */
    helperIds: z.array(z.string()).max(200).optional(),
  })
  .superRefine((decision, ctx) => {
    if (decision.action === "request_assignments" && !decision.assignments.length)
      ctx.addIssue({
        code: "custom",
        path: ["assignments"],
        message: "Dispatch requires assignments.",
      });
    if (
      !["propose_work", "request_assignments"].includes(decision.action) &&
      decision.assignments.length
    )
      ctx.addIssue({
        code: "custom",
        path: ["assignments"],
        message: "This decision cannot add assignments.",
      });
  });
export type LeadDecision = z.infer<typeof LeadDecisionSchema>;

/** Strict execution contract; preview records keep their original permissive read schema. */
export const LeadCommandSchema = LeadDecisionSchema.superRefine((decision, ctx) => {
  const requireField = (
    field:
      | "plan"
      | "request"
      | "stepId"
      | "assignmentId"
      | "verdict"
      | "criteria"
      | "blocker"
      | "message"
      | "confirmationMessageId",
  ) => {
    const value = decision[field];
    if (value === undefined || value === "" || (Array.isArray(value) && !value.length))
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: `${decision.action} requires ${field}.`,
      });
  };
  // Which step or worker an answer is about is filled in by Kith from the current question,
  // and a missing assessment is recorded as such, so only the plan itself is required here.
  if (["propose_work", "update_plan"].includes(decision.action)) {
    requireField("plan");
    requireField("request");
  }
  if (decision.action === "request_human") requireField("blocker");
  if (decision.action === "reply") requireField("message");
  if (decision.action === "propose_already_satisfied") requireField("criteria");
  if (decision.action === "confirm_no_changes") {
    requireField("confirmationMessageId");
    requireField("message");
  }
  if (decision.blocker?.kind === "code")
    ctx.addIssue({
      code: "custom",
      path: ["blocker", "kind"],
      message: "A code problem is not a reason to stop for the user; repair it instead.",
    });
  const applicable: Record<string, string[]> = {
    plan: ["propose_work", "update_plan"],
    request: ["propose_work", "update_plan"],
    questions: ["propose_work", "update_plan"],
    settled: ["propose_work", "update_plan"],
    stepId: ["implement_step", "assess_step"],
    assignmentId: ["review_result", "request_integration"],
    verdict: ["review_result", "assess_step"],
    startOver: ["review_result", "repair"],
    include: ["review_result"],
    criteria: ["propose_complete", "propose_already_satisfied"],
    confirmationMessageId: ["confirm_no_changes"],
    blocker: ["request_human"],
  };
  for (const [field, actions] of Object.entries(applicable))
    if (
      decision[field as keyof typeof decision] !== undefined &&
      !actions.includes(decision.action)
    )
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: `${field} is not applicable to ${decision.action}.`,
      });
});

/** A Chat message awaiting or carrying an answer from the lead. */
export interface LeadInboxMessage {
  id: string;
  text: string;
  at: string;
  status: "queued" | "reading" | "answered" | "dropped";
  answeredAt?: string;
  reviewResultId?: string;
  outcome?: Omit<LeadMessageOutcome, "messageId">;
  answer?: { kind: "reply" | "plan" | "other"; revision?: number; decisionId: string };
}

/** What a running task is doing this moment (task page "Right now"); built from Kith's state only. */
export interface RightNow {
  lead: {
    /** `waiting_job`: the lead's own step waits for its job; no session runs meanwhile. */
    state: "free" | "reading" | "working_step" | "deciding" | "waiting_job";
    step: number | null;
    who: string | null;
    /** The job the lead's step waits for (with `waiting_job`). */
    job?: string;
    /** The active turn's live status in Chat. Absent when the lead is idle. */
    chatActivity?: string;
    currentActivity?: string;
    narration?: string;
    /** The tail of the lead's reasoning this turn, for providers that stream it. */
    thinking?: string;
  } | null;
  /** Current worker attempts shown in Chat, independent of the scrollback. */
  workers?: Array<{
    attemptId: string;
    step: number | null;
    who: string;
    currentActivity: string | null;
    waitingForUser: boolean;
  }>;
  waitingMessages: number;
  sentence: string;
  active: Array<{
    kind: "lead" | "worker" | "helper";
    label: string;
    who: string;
    sinceMs: number;
    /** How long nothing has come from the agent's provider, once that is half the limit. */
    silentMs?: number;
    /**
     * How long nothing has come from the provider so far (absent while a tool or a question
     * holds the clock): the page adds the time since it read this and shows the warning at half
     * of `silenceLimitMs`, with no further read.
     */
    silenceMs?: number;
  }>;
  /** How long an agent turn may stay silent before Kith resumes it. */
  silenceLimitMs?: number;
  limits: Array<{ label: string; value: string; full: boolean }>;
  /** The limit (or reason) something of this task waits on, in a few words; null when nothing waits. */
  waitingOn: string | null;
  /** Why each queued worker waits to start, by worker id (Kith's own reasons, live counts). */
  workerWaits?: Record<string, WorkerWait>;
}

/** One queued worker's reason to wait: the step row's badge and the line under it. */
export interface WorkerWait {
  kind: "work_slot" | "account" | "login" | "job" | "other";
  label: string;
  /** e.g. "2 of 2 in use"; null when there is no count to show. */
  detail: string | null;
}

/** One kind of "Needs you", whose buttons send that kind's answers. */
interface NeedsYouOf<Kind extends string, Response extends string> {
  kind: Kind;
  text: string;
  /** The pending interaction to answer (permission); null otherwise. */
  requestId: string | null;
  actions: Array<{ label: string; response: Response }>;
  permissionCommand?: PermissionCommand;
}
/** One answer to a "needs you" item, as every screen shows it. */
export interface NeedAction {
  /** What the answer route receives: an interaction response, a stop answer, "approve", ... */
  id: string;
  label: string;
  tone: "primary" | "plain" | "danger";
  /** Why it can't be chosen now (shown, button disabled); absent when it can. */
  unavailable?: string;
  /** The answer carries the user's text (a question's answer). */
  needsText?: boolean;
  /** The answer carries the files the user picked (changed files outside any step). */
  needsFiles?: boolean;
}

/**
 * One thing waiting on the user, complete enough that a screen only renders it: the server
 * decides it once for the task page, the lists, the Dashboard and the chat bridge.
 */
export interface NeedItem {
  /** Stable: an interaction id, `plan:<decision id>`, `stop:<generation>`, `review:<task>`. */
  id: string;
  kind: "question" | "permission" | "plan" | "stop" | "review";
  /** Who asks: "The lead", "Step 2's worker", "A helper", "A check". */
  who: string;
  /** One line, e.g. "Allow this task to use the internet?" */
  title: string;
  /** What it is about, e.g. "The agent wants to reach huggingface.co". */
  detail: string;
  /** For a permission: the kind of request (command, internet, site, folder, file). */
  topic?: "command" | "internet" | "site" | "folder" | "file" | "other";
  permissionCommand?: PermissionCommand;
  actions: NeedAction[];
  /** When it started waiting (ISO). */
  since: string;
  /** A question the lead asked in its plan (`leadq:<question id>`), answered from its card. */
  leadQuestion?: { questionId: string };
}

/** What Kith waits on the user for (task page "Needs you"). */
export type NeedsYou =
  | NeedsYouOf<"permission", InteractionResponse["response"]>
  | NeedsYouOf<"stop", BlockerAnswer>
  | NeedsYouOf<"plan", "approve">;
