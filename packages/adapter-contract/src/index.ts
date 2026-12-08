import type { Readable, Writable } from "node:stream";
import type {
  InteractionKind,
  InteractionResponse,
  RuntimeName,
  RuntimeSelection,
} from "@kith/contracts";

/** "local": a model served on this machine or network; tokens count, nothing is billed. */
export type RuntimeBilling = "api-key" | "subscription" | "local" | "unknown";

/** How a session is billed and which model it resolved to, known before its first turn. */
export interface UsageIdentity {
  billing: RuntimeBilling;
  model: string | null;
}

/**
 * Cumulative usage for one native session (and, for Claude Code, one model in it). Kith stores
 * the difference from its last checkpoint, so replays and repeated reports count once.
 */
export type RuntimeTokenUsage = {
  runtime: "codex" | "claude" | "opencode" | "pi";
  nativeSessionId: string;
  model: string | null;
  billing: RuntimeBilling;
  /** Input includes both cache reads and cache writes. */
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
} & (
  | {
      kind: "cumulative";
      resumed: boolean;
      replay: boolean;
      /** The most recent request, used as a baseline when a resumed session was never tracked. */
      last: RuntimeTokenUsageCounts | null;
      /** Claude Code: the SDK's cumulative cost estimate for this model and its price table. */
      cost?: { usd: number; basis: "list" | "managed" | "unknown" } | null;
    }
  | {
      /** One turn's own usage, reported once (OpenCode's prompt response). */
      kind: "turn";
      reportId: string;
      /** The provider's own cost estimate for this turn, when it reports one. */
      costUsd?: number | null;
    }
);

type RuntimeTokenUsageCounts = RuntimeTokenUsage["tokens"];

export type NormalizedRuntimeEvent =
  | { type: "tokens.reported"; report: RuntimeTokenUsage }
  | {
      type: "session.created";
      nativeSessionId: string;
      nativeThreadId: string | null;
      payload?: Record<string, unknown>;
    }
  | { type: "turn.started"; nativeTurnId: string | null; payload?: Record<string, unknown> }
  | {
      type: "message.delta";
      text: string;
      itemId: string | null;
      payload?: Record<string, unknown>;
    }
  | {
      type: "message.completed";
      text: string;
      itemId: string | null;
      payload?: Record<string, unknown>;
    }
  | { type: "reasoning.delta"; text: string; payload?: Record<string, unknown> }
  | { type: "tool.started"; tool: string; callId: string | null; payload?: Record<string, unknown> }
  /** A running call's input became known (OpenCode names a command only after it starts). */
  | { type: "tool.updated"; tool: string; callId: string; payload?: Record<string, unknown> }
  | {
      type: "tool.completed";
      tool: string;
      callId: string | null;
      payload?: Record<string, unknown>;
    }
  | {
      type: "turn.completed";
      nativeTurnId: string | null;
      status: "completed" | "interrupted" | "failed";
      payload?: Record<string, unknown>;
    }
  | {
      type: "turn.failed";
      message: string;
      /**
       * Provider details. When the provider reports that the login reached its usage limit,
       * adapters set `usageLimit: { resetsAt: string | null }` (ISO time, null when unknown);
       * Kith then pauses that login instead of counting a failed attempt.
       */
      payload?: Record<string, unknown>;
    }
  | {
      type: "process.output";
      stream: "stdout" | "stderr";
      text: string;
      payload?: Record<string, unknown>;
    }
  | { type: "account.updated"; payload: Record<string, unknown> }
  | { type: "warning"; message: string; payload?: Record<string, unknown> }
  | { type: "error"; message: string; payload?: Record<string, unknown> };

export interface NativeSession {
  nativeSessionId: string;
  nativeThreadId: string | null;
  cwd: string;
}

export interface CommandTool {
  name: string;
  description: string;
  /** Returns the JSON reply and any Kith-prepared images. */
  call(command: unknown): Promise<{ ok: boolean; text: string; images?: readonly TurnImage[] }>;
}

/** The CLI process an adapter talks to over stdio (a ChildProcess, or one started in the sandbox). */
export interface AgentProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Unknown until the process has started ("spawn" event). */
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "spawn", listener: () => void): this;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  once(event: "spawn", listener: () => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
}

/**
 * Run the session's CLI inside Kith's sandbox (Ask and Workspace levels). Absent at Full.
 * Adapters must start their CLI only through `spawn`, use `providerRoot` as the CLI's home, turn
 * the CLI's own sandbox off, and mark permission requests with `details.sandboxed = true`.
 */
export interface SandboxBinding {
  /** The user's own provider folder, the same as at Full (CODEX_HOME / Claude config folder / OpenCode config folder / PI_CODING_AGENT_DIR). */
  providerRoot: string;
  /**
   * The session's private temp folder (TMPDIR, TMP, TEMP and zsh's TMPPREFIX inside the sandbox): writable and
   * counted as part of the task. Absent for bindings without one (tests).
   */
  tmpDir?: string;
  /**
   * Start `command args` in the sandbox. Returns at once; the process emits "spawn" when it
   * runs, or "error" (a HarnessError) when the sandbox could not start it.
   */
  spawn(
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ): AgentProcess;
  /**
   * The secret files the sandbox hides now (they can be allowed for the task); `complete` is
   * false when the scan for them stopped early.
   */
  hiddenFiles?(): { found: string[]; complete: boolean };
  /**
   * What the sandbox lets the session read (its srt read lists, before secret files): the wall the
   * permission gate decides reads by.
   */
  reads?(): { denyRead: string[]; allowRead: string[] };
}

export interface SessionStartInput {
  taskId: string;
  attemptId: string;
  cwd: string;
  selection: RuntimeSelection;
  /** Kith's standing instructions for the session. Every adapter delivers them: as system or developer text where the runtime has it; ACP runtimes get them at the head of a new session's first prompt. */
  developerInstructions?: string | null;
  readOnly?: boolean;
  /** ask: every permission goes to the user; workspace: Kith approves requests confined to cwd; full: everything is approved. */
  permissionLevel?: "ask" | "workspace" | "full";
  managedDelegation?: boolean;
  /**
   * A task session: questions to the user go through the lead's plan; the provider's own
   * question tool is refused, with how to ask instead for this session's role (`lead`: in its
   * plan; `worker`, a worker's or helper's session: in its report to the lead).
   */
  kithQuestions?: KithQuestionsRole;
  commandBridgeInvocation?: string;
  /** Kith's command channel offered as a native tool, for runtimes that support one. */
  commandTool?: CommandTool;
  /**
   * Further tools of the same kind, beside `commandTool` (a page session's `request_library`).
   * Codex and Claude Code take them natively; OpenCode from `commandToolServer`, which then offers
   * all of them by name. Ignored without `commandTool`.
   */
  moreCommandTools?: readonly CommandTool[];
  /**
   * The same tool as an MCP server over stdio (Kith's `kith_command`), for runtimes that take
   * tools only from MCP servers they start themselves (OpenCode).
   */
  commandToolServer?: { command: string; args: string[]; env?: Record<string, string> };
  resumeSession?: NativeSession;
  /** Individually projected, read-only files that the user attached to this task. */
  canReadAttachment?: (file: string) => boolean;
  /** Set at Ask and Workspace: the CLI runs in Kith's sandbox. */
  sandbox?: SandboxBinding;
}

export interface TurnImage {
  /** Absolute path to a Kith-prepared image in the session's readable files. */
  path: string;
  mediaType: "image/png" | "image/jpeg";
}

export interface TurnInput {
  text: string;
  images?: readonly TurnImage[];
  turnId?: string;
  /** Strict JSON schema the turn's final answer must match (adapters with supportsOutputSchema). */
  outputSchema?: Record<string, unknown>;
}

export interface ResumeResult {
  resumed: boolean;
  session: NativeSession;
  messages: string[];
}

export interface RuntimeAdapterContext {
  emit(event: NormalizedRuntimeEvent): void;
  requestInteraction(request: {
    nativeRequestId: string;
    nativeSessionId: string | null;
    kind: InteractionKind;
    operation: string;
    resource: string | null;
    displaySummary: string;
    details: Record<string, unknown>;
    allowedResponses: string[];
  }): Promise<InteractionResponse>;
  onProcessSpawned?(pid: number, startedAtMs: number): void;
  onProcessExited?(info: { exitCode: number | null; signal: string | null }): void;
}

export interface AgentRuntimeAdapter {
  readonly runtime: RuntimeName;
  /** True when createSession honours `commandTool` (Kith's channel as a native tool). */
  readonly supportsCommandTool?: boolean;
  /** True when startTurn enforces `outputSchema` on the final answer. */
  readonly supportsOutputSchema?: boolean;
  createSession(input: SessionStartInput, context: RuntimeAdapterContext): Promise<NativeSession>;
  startTurn(input: TurnInput, context: RuntimeAdapterContext): Promise<void>;
  interrupt(context?: RuntimeAdapterContext): Promise<void>;
  resume(session: NativeSession, context: RuntimeAdapterContext): Promise<ResumeResult>;
  dispose(): Promise<void>;
  /** Billing mode and resolved model of the open session, or null when not yet known. */
  usageIdentity?(): UsageIdentity | null;
}

/** Who asks in a task session: the lead (in its plan) or a worker or helper (in its report). */
export type KithQuestionsRole = "lead" | "worker";

/** What a native question tool answers the lead: Kith takes its questions in its plan instead. */
export const NATIVE_QUESTION_REFUSAL =
  "Kith doesn't take questions through this tool. Ask the user in your plan instead: the questions field of propose_work or update_plan.";

/** What it answers a worker or helper, which can't plan: the lead asks the user for it. */
export const NATIVE_QUESTION_REFUSAL_WORKER =
  "Kith doesn't take questions through this tool, and only the lead asks the user. Put your question in your report (a helper: in your answer), with what you assumed meanwhile; the lead asks the user if it needs to.";

/** The refusal for a session's role. */
export const nativeQuestionRefusal = (role: KithQuestionsRole): string =>
  role === "lead" ? NATIVE_QUESTION_REFUSAL : NATIVE_QUESTION_REFUSAL_WORKER;
