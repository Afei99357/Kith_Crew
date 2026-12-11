import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  type CanUseTool,
  type Options as ClaudeOptions,
  createSdkMcpServer,
  type HookCallback,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnedProcess,
  query as sdkQuery,
  tool as sdkTool,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentProcess,
  AgentRuntimeAdapter,
  NativeSession,
  ResumeResult,
  RuntimeAdapterContext,
  RuntimeTokenUsage,
  SessionStartInput,
  TurnInput,
} from "@kith/adapter-contract";
import type { PermissionLevel, RuntimeName } from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import { z } from "zod";
import type { HarnessConfig } from "../../config.js";
import type { Logger } from "../../logger.js";
import { refusedAction } from "../../orchestration/protected-files.js";
import { commandSecretFiles } from "../../orchestration/task-paths.js";
import { failurePayload } from "../../orchestration/usage-limit.js";
import { isPageHome } from "../../pages/page-home.js";
import { isAgentHome } from "../../sandbox/agent-homes.js";
import { claudeTokenLogin, readClaudeToken } from "../../services/claude-token.js";
import { tokenCounts } from "../../services/provider-usage.js";
import { runtimeConfigRoot } from "../../services/runtime-discovery.js";
import { processStartTimeMs, resolveExecutable } from "../../util/process.js";

export type ClaudeQueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: ClaudeOptions;
}) => Pick<Query, "interrupt"> &
  Partial<Pick<Query, "initializationResult">> &
  AsyncIterable<SDKMessage>;

export interface ClaudeAdapterOptions {
  config: HarnessConfig;
  logger: Logger;
  profileConfigRoot?: string | null;
  /**
   * The account's own folder when the session runs in Kith's agent home (`profileConfigRoot`):
   * which login the session uses.
   */
  loginRoot?: string | null;
  executableOverride?: string | null;
  /** Test seam: replaces the Agent SDK `query` function. */
  queryFn?: ClaudeQueryFn;
}

const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const DELEGATION_TOOLS = ["Task", "Agent"];
/**
 * Kith routes human input through its own interactions, not Claude's in-chat question tool. In a
 * task session the lead asks in its plan instead (NATIVE_QUESTION_REFUSAL's route), so the tool
 * stays off whatever `kithQuestions` says.
 */
export const ALWAYS_DISALLOWED = ["AskUserQuestion"];

/**
 * Whether a Claude Code session keeps its shell (Bash). A read-only session with Kith's native
 * tool needs none at all; otherwise a read-only shell stays only for Kith's command bridge, and
 * still asks per call.
 */
export function claudeSessionHasShell(input: {
  readOnly?: boolean | undefined;
  commandTool?: unknown;
  commandBridgeInvocation?: string | null | undefined;
}): boolean {
  if (!input.readOnly) return true;
  return !(input.commandTool || !input.commandBridgeInvocation);
}

/** Push-based async iterable used as the SDK's streaming-input prompt. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed)
      throw new HarnessError("RUNTIME_CAPABILITY_UNAVAILABLE", "Claude input closed.");
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: message, done: false });
    } else this.items.push(message);
  }

  close(): void {
    this.closed = true;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
    };
  }
}

export class ClaudeAdapter implements AgentRuntimeAdapter {
  readonly runtime: RuntimeName = "claude";
  readonly supportsCommandTool = true;
  private query: ReturnType<ClaudeQueryFn> | null = null;
  private input: InputQueue | null = null;
  private abort: AbortController | null = null;
  private session: NativeSession | null = null;
  private context: RuntimeAdapterContext | null = null;
  /** Kith's own tools in this session, as Claude Code names them. */
  private commandToolNames = new Set<string>();
  private currentTurnId: string | null = null;
  private billing: RuntimeTokenUsage["billing"] = "unknown";
  private selectedModel: string | null = null;
  private turnModels = new Set<string>();
  /** Models whose totals a resumed query's first result carried over from its transcript. */
  private resumedModels: Set<string> | null = null;
  private resumePending = false;
  private interruptRequested = false;
  /**
   * Results still to come from interrupted turns that a newer turn replaced. The SDK delivers
   * results in order, so the next result belongs to the oldest of them: it is dropped, never
   * reported as the newer turn's outcome.
   */
  private staleResults = 0;
  /**
   * The model message being streamed (from its `message_start`): with the block index it names
   * the text a delta belongs to. Each stream event has its own uuid, so that cannot.
   */
  private streamMessageId = "";
  /** The last rate-limit update that said this login is out of usage (rate_limit_event). */
  private rejectedRateLimit: Record<string, unknown> | null = null;
  private pump: Promise<void> | null = null;
  private sandboxed = false;
  /** Why the sandbox could not start the CLI, when it could not. */
  private startError: Error | null = null;

  constructor(private readonly options: ClaudeAdapterOptions) {}

  /**
   * Whether this session runs on your default Claude Code login: its own folder (~/.claude, or
   * your CLAUDE_CONFIG_DIR), or a page session's home made from it; not another login's folder.
   */
  private onDefaultLogin(): boolean {
    const root = this.options.loginRoot ?? this.options.profileConfigRoot;
    if (!root) return true;
    const own = runtimeConfigRoot("claude", this.options.config);
    return (
      (own !== null && resolve(root) === resolve(own)) || isPageHome(this.options.config, root)
    );
  }

  private configRoot(): string {
    return (
      this.options.profileConfigRoot ??
      runtimeConfigRoot("claude", this.options.config) ??
      join(homedir(), ".claude")
    );
  }

  async createSession(
    input: SessionStartInput,
    context: RuntimeAdapterContext,
  ): Promise<NativeSession> {
    const executable = resolveExecutable(
      "claude",
      this.options.executableOverride ?? process.env.KITH_CLAUDE_EXECUTABLE ?? null,
    );
    if (!executable && !this.options.queryFn)
      throw new HarnessError("PROFILE_NOT_AUTHENTICATED", "Claude Code executable not found.");
    if (input.resumeSession && input.resumeSession.cwd !== input.cwd)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Saved Claude Code context belongs to a different workspace.",
      );
    this.context = context;
    const sandbox = input.sandbox;
    this.sandboxed = Boolean(sandbox);
    this.canReadAttachment = input.canReadAttachment;
    // The user's own Claude folder, sandboxed or not.
    const configRoot = sandbox?.providerRoot ?? this.configRoot();

    let resumeId: string | null = null;
    if (input.resumeSession) {
      if (claudeSessionExists(configRoot, input.resumeSession.nativeSessionId))
        resumeId = input.resumeSession.nativeSessionId;
      else
        context.emit({
          type: "warning",
          message:
            "Saved Claude Code context is unavailable; continuing from Kith's persisted handoff in a fresh context.",
        });
    }
    const sessionId = resumeId ?? randomUUID();

    const disallowedTools = [...ALWAYS_DISALLOWED];
    if (input.managedDelegation) disallowedTools.push(...DELEGATION_TOOLS);
    if (input.readOnly || input.permissionLevel !== "full") disallowedTools.push(...WEB_TOOLS);
    if (input.readOnly) {
      disallowedTools.push(...EDIT_TOOLS);
      if (!claudeSessionHasShell(input)) disallowedTools.push("Bash");
    }
    const commandTool = input.commandTool;
    const commandTools = commandTool ? [commandTool, ...(input.moreCommandTools ?? [])] : [];
    this.commandToolNames = new Set(commandTools.map((tool) => `mcp__kith__${tool.name}`));
    const kithServer = commandTool
      ? createSdkMcpServer({
          name: "kith",
          tools: commandTools.map((tool) =>
            sdkTool(
              tool.name,
              tool.description,
              { command: z.record(z.string(), z.unknown()) },
              async (args) => {
                const result = await tool.call(args.command);
                return {
                  content: [
                    { type: "text", text: result.text },
                    ...(result.images ?? []).map((image) => ({
                      type: "image" as const,
                      mimeType: image.mediaType,
                      data: readFileSync(image.path, "base64"),
                    })),
                  ],
                  isError: !result.ok,
                };
              },
            ),
          ),
        })
      : null;

    const abort = new AbortController();
    this.abort = abort;
    const queue = new InputQueue();
    this.input = queue;
    const logger = this.options.logger;
    const { settings: levelSettings, ...level } = claudePermissions(
      input.permissionLevel,
      input.readOnly === true,
      Boolean(sandbox),
      sandbox?.hiddenFiles?.().found ?? [],
    );
    // Yours (model and login) combined with the level's: the level's permission rules always win.
    const settings = {
      ...personalSettings(this.configRoot(), logger).settings,
      ...(typeof levelSettings === "object" ? levelSettings : {}),
    };
    const options: ClaudeOptions = {
      cwd: input.cwd,
      abortController: abort,
      includePartialMessages: true,
      ...level,
      ...(Object.keys(settings).length ? { settings } : {}),
      canUseTool: this.handlePermission,
      // A read-only session (lead planning, helpers) gets only Claude Code's read tools, at every
      // level, plus a shell only when Kith's command channel needs one (it still asks per call).
      ...(input.readOnly
        ? { tools: ["Read", "Grep", "Glob", ...(claudeSessionHasShell(input) ? ["Bash"] : [])] }
        : {}),
      disallowedTools,
      ...(kithServer ? { mcpServers: { kith: kithServer } } : {}),
      // A read-only session starts no MCP server but Kith's own (none of yours, a project's
      // .mcp.json or a plugin's): an MCP tool could change files past its read-only role, and
      // with no server loaded no allow rule in your settings can approve one.
      // A session in Kith's agent home likewise: Claude Code writes its .claude.json there,
      // and an MCP server written into it must not start in the next session.
      ...(input.readOnly || (sandbox && isAgentHome(this.options.config, sandbox.providerRoot))
        ? { strictMcpConfig: true }
        : {}),
      // No settings files loaded whole: your personal plugins, skills and hooks are for your own
      // Claude Code, not Kith's agents (they contradict Kith's rules), your permission modes would
      // bypass Kith's, and a project's .claude/settings*.json can hold hooks that answer
      // permission questions past Kith. From your settings Kith carries over only what shapes the
      // model and your login (personalSettings); your CLAUDE.md and the project's are given as
      // instructions (below); skills come from Kith's picker. Managed settings still apply.
      settingSources: [],
      env: {
        ...process.env,
        // Only a profile moves Claude Code to another folder; otherwise it uses its normal one
        // (and ~/.claude.json next to it), as when run by hand.
        ...(this.options.profileConfigRoot
          ? { CLAUDE_CONFIG_DIR: this.options.profileConfigRoot }
          : {}),
        // On macOS your login is in the Keychain, closed to the sandbox: the default login's
        // sessions sign in with the token you gave Kith (services/claude-token.ts).
        ...(this.onDefaultLogin() && claudeTokenLogin(this.options.config)
          ? (() => {
              const token = readClaudeToken(this.options.config);
              return token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {};
            })()
          : {}),
        ...(sandbox ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } : {}),
        // A page session loads none of your claude.ai connectors: they run on Anthropic's side,
        // past Kith's sandbox (a page agent fetches sites with its shell, through the sandbox).
        ...(sandbox && isPageHome(this.options.config, sandbox.providerRoot)
          ? { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }
          : {}),
      },
      stderr: (data) => logger.debug("claude stderr", { data }),
      ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
      ...(input.selection.model ? { model: input.selection.model } : {}),
      ...(isEffort(input.selection.reasoningEffort)
        ? { effort: input.selection.reasoningEffort }
        : {}),
      ...(() => {
        // Yours, then the project's, then Kith's: Kith's rules come last and win a conflict.
        const append = [
          personalInstructions(this.configRoot()),
          projectInstructions(input.cwd),
          input.developerInstructions,
        ]
          .filter(Boolean)
          .join("\n\n");
        return append
          ? { systemPrompt: { type: "preset" as const, preset: "claude_code" as const, append } }
          : {};
      })(),
      ...(resumeId ? { resume: resumeId } : { sessionId }),
      // Claude's own sandbox stays off (no `sandbox` option): inside Kith's sandbox it cannot
      // start, and Kith's room is the boundary. Its permission modes per level stay.
      spawnClaudeCodeProcess: (spawnOptions) => {
        const child: AgentProcess = sandbox
          ? sandbox.spawn(spawnOptions.command, spawnOptions.args, {
              cwd: spawnOptions.cwd ?? input.cwd,
              env: spawnOptions.env,
            })
          : spawn(spawnOptions.command, spawnOptions.args, {
              cwd: spawnOptions.cwd,
              env: spawnOptions.env,
              signal: spawnOptions.signal,
              stdio: ["pipe", "pipe", "pipe"],
            });
        if (sandbox) {
          const stop = () => child.kill("SIGTERM");
          if (spawnOptions.signal.aborted) stop();
          else spawnOptions.signal.addEventListener("abort", stop, { once: true });
          // The SDK learns of a sandbox that could not start through the process exit; keep
          // the reason for the session's failure.
          child.on("error", (error) => {
            this.startError = error;
          });
        }
        child.stderr?.on("data", (chunk: Buffer) =>
          logger.debug("claude stderr", { data: chunk.toString() }),
        );
        child.once("spawn", () => {
          if (child.pid)
            context.onProcessSpawned?.(child.pid, processStartTimeMs(child.pid) ?? Date.now());
        });
        child.on("exit", (code, signal) => context.onProcessExited?.({ exitCode: code, signal }));
        // Both a ChildProcess and a SandboxedProcess (an EventEmitter) have everything it uses.
        return child as unknown as SpawnedProcess;
      },
    };

    const queryFn = this.options.queryFn ?? (sdkQuery as unknown as ClaudeQueryFn);
    this.query = queryFn({ prompt: queue, options });
    this.session = { nativeSessionId: sessionId, nativeThreadId: sessionId, cwd: input.cwd };
    this.pump = this.consume(this.query);
    this.selectedModel = input.selection.model ?? null;
    this.resumePending = resumeId !== null;
    this.resumedModels = null;
    // The CLI answers its initialize request before any turn, so billing is known in time for
    // Kith's turn gate. The account belongs to the process that runs the task, so an account
    // override (its own config folder) is attributed correctly.
    const account = await Promise.race([
      Promise.resolve(this.query.initializationResult?.())
        .then((result) => result?.account)
        .catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 10_000).unref?.()),
    ]);
    this.billing = claudeBilling(account);
    context.emit({
      type: "session.created",
      nativeSessionId: sessionId,
      nativeThreadId: sessionId,
      payload: { model: input.selection.model ?? null, resumed: resumeId !== null },
    });
    return this.session;
  }

  async startTurn(input: TurnInput, context: RuntimeAdapterContext): Promise<void> {
    if (!this.input || !this.session)
      throw new HarnessError(
        "RUNTIME_CAPABILITY_UNAVAILABLE",
        "Claude Code session is not initialized.",
      );
    const content: SDKUserMessage["message"]["content"] = input.images?.length
      ? [
          ...(input.text ? [{ type: "text" as const, text: input.text }] : []),
          ...input.images.map((image) => ({
            type: "image" as const,
            source: {
              type: "base64" as const,
              media_type: image.mediaType,
              data: readFileSync(image.path, "base64"),
            },
          })),
        ]
      : input.text;
    // The interrupted turn's result has not arrived yet: it is that turn's, not this one's.
    if (this.interruptRequested) this.staleResults++;
    this.context = context;
    this.interruptRequested = false;
    const turnId = input.turnId ?? randomUUID();
    this.currentTurnId = turnId;
    this.turnModels.clear();
    this.input.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: this.session.nativeSessionId,
    } as SDKUserMessage);
    context.emit({ type: "turn.started", nativeTurnId: turnId });
  }

  usageIdentity() {
    return this.session ? { billing: this.billing, model: this.selectedModel } : null;
  }

  async interrupt(): Promise<void> {
    if (!this.query || !this.currentTurnId) return;
    this.interruptRequested = true;
    await this.query.interrupt();
  }

  async resume(session: NativeSession, context: RuntimeAdapterContext): Promise<ResumeResult> {
    if (!this.query)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Claude Code process is no longer running.",
      );
    if (this.session?.nativeSessionId !== session.nativeSessionId)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Running Claude Code process belongs to a different session.",
      );
    this.context = context;
    return { resumed: true, session: this.session, messages: [] };
  }

  async dispose(): Promise<void> {
    this.input?.close();
    this.abort?.abort();
    const pump = this.pump;
    this.input = null;
    this.abort = null;
    this.query = null;
    this.session = null;
    this.commandToolNames = new Set();
    this.canReadAttachment = undefined;
    this.currentTurnId = null;
    this.pump = null;
    await pump?.catch(() => {});
  }

  private canReadAttachment: SessionStartInput["canReadAttachment"];

  private handlePermission: CanUseTool = async (
    toolName,
    toolInput,
    { suggestions, blockedPath },
  ) => {
    const context = this.context;
    if (!context) return { behavior: "deny", message: "No active Kith context." };
    // The registered bridge validates commands for this session. Approve only that exact tool.
    if (this.commandToolNames.has(toolName)) return { behavior: "allow", updatedInput: toolInput };
    if (
      toolName === "Read" &&
      typeof toolInput.file_path === "string" &&
      this.canReadAttachment?.(toolInput.file_path)
    ) {
      return { behavior: "allow", updatedInput: toolInput };
    }
    const cwd = this.session?.cwd ?? null;
    const outside =
      blockedPath && cwd && blockedPath !== cwd && !blockedPath.startsWith(`${cwd}/`)
        ? blockedPath
        : null;
    // Commands and edits keep their own operation so Kith's command-bridge and file
    // rules still apply; only plain reads outside the workspace become directory requests.
    const described =
      outside && toolName !== "Bash" && !EDIT_TOOLS.includes(toolName)
        ? {
            operation: "external_directory",
            resource: outside,
            summary: `Access outside the workspace: ${outside}`,
            details: { patterns: [outside] },
          }
        : describeTool(toolName, toolInput);
    if (blockedPath) described.details = { ...described.details, blockedPath };
    const response = await context.requestInteraction({
      nativeRequestId: randomUUID(),
      nativeSessionId: this.session?.nativeSessionId ?? null,
      kind: "permission",
      operation: described.operation,
      resource: described.resource,
      displaySummary: described.summary,
      details: {
        tool: toolName,
        input: toolInput,
        ...described.details,
        sandboxed: this.sandboxed,
      },
      allowedResponses: ["once", "always", "reject"],
    });
    if (response.response === "once") return { behavior: "allow", updatedInput: toolInput };
    if (response.response === "always")
      return {
        behavior: "allow",
        updatedInput: toolInput,
        ...(suggestions ? { updatedPermissions: suggestions } : {}),
      } satisfies PermissionResult;
    return { behavior: "deny", message: response.message ?? "Denied by user" };
  };

  private async consume(stream: AsyncIterable<SDKMessage>): Promise<void> {
    try {
      for await (const message of stream) this.handleMessage(message);
    } catch (error) {
      if (this.abort?.signal.aborted || !this.session) return;
      const failure = this.startError
        ? this.startError.message
        : `Claude Code failed: ${String(error)}`;
      this.context?.emit({
        type: "turn.failed",
        message: failure,
        payload: failurePayload(
          "claude",
          error instanceof Error ? error.message : String(error),
          this.limitPayload(),
        ),
      });
      this.currentTurnId = null;
    }
  }

  private limitPayload(): Record<string, unknown> {
    return this.rejectedRateLimit ? { rateLimitInfo: this.rejectedRateLimit } : {};
  }

  private handleMessage(message: SDKMessage): void {
    const context = this.context;
    if (!context) return;
    // Subagent frames are internal to a tool call; Kith tracks the parent tool only.
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) return;
    if (message.type === "result" && message.session_id) {
      // modelUsage is cumulative for the query (main loop, subagents, compaction), per model.
      // The per-turn usage field covers the main loop only, so it is a baseline at most.
      const firstOfResume = this.resumePending;
      this.resumePending = false;
      const entries = Object.entries(message.modelUsage ?? {});
      if (firstOfResume) this.resumedModels = new Set(entries.map(([model]) => model));
      const mainModel =
        this.staleResults === 0 && this.turnModels.size === 1 ? [...this.turnModels][0]! : null;
      for (const [model, usage] of entries) {
        const cacheRead = usage.cacheReadInputTokens ?? 0;
        const cacheWrite = usage.cacheCreationInputTokens ?? 0;
        const tokens = tokenCounts(
          usage.inputTokens + cacheRead + cacheWrite,
          usage.outputTokens,
          cacheRead,
          cacheWrite,
        );
        if (!tokens) continue;
        const turn = message.usage;
        const last =
          turn && model === mainModel
            ? tokenCounts(
                turn.input_tokens +
                  (turn.cache_read_input_tokens ?? 0) +
                  (turn.cache_creation_input_tokens ?? 0),
                turn.output_tokens,
                turn.cache_read_input_tokens ?? 0,
                turn.cache_creation_input_tokens ?? 0,
              )
            : null;
        context.emit({
          type: "tokens.reported",
          report: {
            runtime: "claude",
            kind: "cumulative",
            nativeSessionId: message.session_id,
            model: usage.canonicalModel ?? model,
            billing: this.billing,
            tokens,
            last,
            resumed: this.resumedModels?.has(model) ?? false,
            replay: false,
            // Only Anthropic's own backend is priced from Claude Code's price table.
            cost:
              typeof usage.costUSD === "number" &&
              (usage.provider === undefined || usage.provider === "firstParty")
                ? { usd: usage.costUSD, basis: usage.costBasis ?? "list" }
                : null,
          },
        });
      }
    }
    // Until an interrupted turn's result arrives, everything the CLI sends is still that turn's
    // (results come in order): none of it is the newer turn's activity, usage state or outcome.
    if (this.staleResults > 0) {
      if (message.type === "result") {
        this.staleResults--;
        this.rejectedRateLimit = null;
      }
      return;
    }
    switch (message.type) {
      case "stream_event": {
        const event = message.event as {
          type: string;
          index?: number;
          message?: { id?: string };
          delta?: { type: string; text?: string; thinking?: string };
        };
        if (event.type === "message_start") this.streamMessageId = event.message?.id ?? "";
        if (event.type !== "content_block_delta" || !event.delta) return;
        if (event.delta.type === "text_delta" && event.delta.text)
          context.emit({
            type: "message.delta",
            text: event.delta.text,
            itemId: `${this.streamMessageId}:${event.index ?? 0}`,
          });
        else if (event.delta.type === "thinking_delta" && event.delta.thinking)
          context.emit({ type: "reasoning.delta", text: event.delta.thinking });
        return;
      }
      case "assistant": {
        const model = message.message.model;
        if (model && !model.startsWith("<")) this.turnModels.add(model);
        for (const block of message.message.content as unknown as Array<Record<string, unknown>>) {
          if (block.type === "text" && typeof block.text === "string" && block.text)
            context.emit({
              type: "message.completed",
              text: block.text,
              itemId: message.message.id ?? null,
            });
          else if (block.type === "tool_use")
            context.emit({
              type: "tool.started",
              tool: toolKind(String(block.name)),
              callId: (block.id as string | undefined) ?? null,
              payload: { name: block.name, input: block.input },
            });
        }
        return;
      }
      case "user": {
        const content = message.message.content;
        if (!Array.isArray(content)) return;
        for (const block of content as unknown as Array<Record<string, unknown>>) {
          if (block.type !== "tool_result") continue;
          context.emit({
            type: "tool.completed",
            tool: "tool",
            callId: (block.tool_use_id as string | undefined) ?? null,
            payload: { isError: block.is_error === true, output: toolResultText(block.content) },
          });
        }
        return;
      }
      case "result": {
        const turnId = this.currentTurnId;
        this.currentTurnId = null;
        const payload = {
          subtype: message.subtype,
          durationMs: message.duration_ms,
          numTurns: message.num_turns,
          totalCostUsd: message.total_cost_usd,
          usage: message.usage,
        };
        if (this.interruptRequested) {
          this.interruptRequested = false;
          context.emit({
            type: "turn.completed",
            nativeTurnId: turnId,
            status: "interrupted",
            payload,
          });
        } else if (message.subtype === "success" && !message.is_error)
          context.emit({
            type: "turn.completed",
            nativeTurnId: turnId,
            status: "completed",
            payload,
          });
        else {
          const failure =
            message.subtype === "success"
              ? message.result || "Claude Code turn failed"
              : message.errors.join("; ") || `Claude Code turn failed (${message.subtype})`;
          context.emit({
            type: "turn.failed",
            message: failure,
            // Only the provider's errors are matched as text; a success result is model prose.
            payload: failurePayload("claude", message.subtype === "success" ? "" : failure, {
              ...payload,
              ...this.limitPayload(),
            }),
          });
        }
        // A rate-limit rejection belongs to the turn that saw it.
        this.rejectedRateLimit = null;
        return;
      }
      case "rate_limit_event": {
        this.rejectedRateLimit =
          message.rate_limit_info.status === "rejected" ? { ...message.rate_limit_info } : null;
        return;
      }
      default:
        return;
    }
  }
}

function isEffort(value: string | null | undefined): value is NonNullable<ClaudeOptions["effort"]> {
  return (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

function toolKind(name: string): string {
  if (name === "Bash") return "command";
  if (EDIT_TOOLS.includes(name)) return "fileChange";
  return name;
}

export function describeTool(
  toolName: string,
  input: Record<string, unknown>,
): {
  operation: string;
  resource: string | null;
  summary: string;
  details: Record<string, unknown>;
} {
  if (toolName === "Bash") {
    const command = String(input.command ?? "");
    return {
      operation: "command",
      resource: command,
      summary: `Run command: ${command}`,
      details: { command, cwd: null, reason: (input.description as string | undefined) ?? null },
    };
  }
  if (READ_TOOLS.includes(toolName)) {
    const path = String(input.file_path ?? input.path ?? "");
    return {
      operation: "read",
      resource: path || null,
      summary: `Read ${path || "files"}`,
      details: {
        paths: path ? [path] : [],
        // Grep, Glob and LS search the task's folder when given no path; Read needs one.
        searchesTask: toolName !== "Read",
        ...(toolName === "Glob" && typeof input.pattern === "string"
          ? { pattern: input.pattern }
          : {}),
      },
    };
  }
  if (EDIT_TOOLS.includes(toolName)) {
    const file = String(input.file_path ?? input.notebook_path ?? "");
    return {
      operation: "file_change",
      resource: file || null,
      summary: `Apply file changes${file ? `: ${file}` : ""}`,
      details: { files: file ? [file] : [] },
    };
  }
  return {
    operation: toolName,
    resource: null,
    summary: `Use tool: ${toolName}`,
    details: {},
  };
}

/**
 * The project's CLAUDE.md instructions (CLAUDE.md and .claude/CLAUDE.md in the session's folder),
 * which Claude Code loads only with project settings; Kith gives them itself.
 */
export function projectInstructions(cwd: string): string {
  let root: string;
  try {
    root = realpathSync(cwd);
  } catch {
    return "";
  }
  return ["CLAUDE.md", join(".claude", "CLAUDE.md")]
    .map((name) => join(cwd, name))
    .map((path) => {
      // Kith reads it outside the sandbox: only a regular file that really is in the folder (a
      // link to anywhere else, such as a credential file, is not read).
      try {
        const real = realpathSync(path);
        const rel = relative(root, real);
        if (rel.startsWith("..") || isAbsolute(rel) || !statSync(real).isFile()) return "";
        return readFileSync(real, "utf8").slice(0, 100_000).trim();
      } catch {
        return "";
      }
    })
    .filter(Boolean)
    .map((text) => `Project instructions (CLAUDE.md):\n${text}`)
    .join("\n\n");
}

/** Claude stores transcripts at <config>/projects/<encoded-cwd>/<sessionId>.jsonl. */
export function claudeSessionExists(configRoot: string, sessionId: string): boolean {
  const projects = join(configRoot, "projects");
  if (!existsSync(projects)) return false;
  try {
    return readdirSync(projects).some((dir) =>
      existsSync(join(projects, dir, `${sessionId}.jsonl`)),
    );
  } catch {
    return false;
  }
}

/** Claude Code's tools that read files. */
const READ_TOOLS = ["Read", "Grep", "Glob", "LS"];
/** Claude Code's own web tools: they fetch past Kith's sandbox, so they are off below Full. */
const WEB_TOOLS = ["WebSearch", "WebFetch"];

/** Refuses what Kith refuses at the level (`refusedAction`), before Claude Code's own mode can
 * allow it: at Full only a critical delete. */
function refusalHook(level: PermissionLevel | undefined): HookCallback {
  return async (hookInput) => {
    if (hookInput.hook_event_name !== "PreToolUse") return {};
    const toolInput =
      hookInput.tool_input && typeof hookInput.tool_input === "object"
        ? (hookInput.tool_input as Record<string, unknown>)
        : {};
    const reason = refusedAction(level, describeTool(hookInput.tool_name, toolInput), {
      cwd: hookInput.cwd,
    });
    return reason
      ? {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason,
          },
        }
      : {};
  };
}

/**
 * Claude Code reads files with its own tools without asking (and at Auto-approve runs commands
 * without asking), so a read of a secret file the sandbox hides (`hidden`, absolute paths) would
 * only fail. This hook makes Claude Code ask instead, for a read tool aimed at one or a command
 * naming one: the question reaches Kith through canUseTool, which asks the user to allow the file.
 */
function hiddenReadHook(hidden: string[]): HookCallback {
  const files = new Set(hidden.map((file) => resolve(file)));
  return async (hookInput) => {
    if (hookInput.hook_event_name !== "PreToolUse") return {};
    const input = (hookInput.tool_input ?? {}) as Record<string, unknown>;
    const target = input.file_path ?? input.path;
    const named =
      hookInput.tool_name === "Bash" && typeof input.command === "string"
        ? commandSecretFiles(input.command, hookInput.cwd).find((file) => files.has(file))
        : READ_TOOLS.includes(hookInput.tool_name) &&
            typeof target === "string" &&
            files.has(resolve(hookInput.cwd, target))
          ? target
          : undefined;
    if (!named) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: `${named} is a secret file the sandbox hides until the user allows it.`,
      },
    };
  };
}

/**
 * Ask and read-only sessions use Claude's default mode. Auto-approve accepts edits and
 * commands inside Kith's sandbox. Full uses the callback so Kith can apply Full's existing
 * auto-approval policy without Claude's bypass mode shadowing the channel callback.
 * The hooks still enforce Kith's refusals and detect reads of hidden secrets.
 */
function claudePermissions(
  level: PermissionLevel | undefined,
  readOnly: boolean,
  sandboxed: boolean,
  hidden: string[],
): Pick<ClaudeOptions, "permissionMode" | "settings" | "hooks"> {
  const hooks = { PreToolUse: [{ hooks: [refusalHook(level), hiddenReadHook(hidden)] }] };
  if (!readOnly && level === "workspace" && sandboxed)
    return { permissionMode: "acceptEdits", settings: { permissions: { allow: ["Bash"] } }, hooks };
  return { permissionMode: "default", hooks };
}

/** Text of a tool result (string or text blocks), trimmed for activity display. */
function toolResultText(content: unknown): string | null {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part) =>
              part &&
              typeof part === "object" &&
              typeof (part as { text?: unknown }).text === "string"
                ? (part as { text: string }).text
                : "",
            )
            .join("\n")
        : "";
  return text.trim() ? text.slice(-4000) : null;
}

/**
 * The settings Kith carries over from your Claude Code settings.json: only those that shape the
 * model and your login. Plugins, hooks, permission modes and the like stay out (see createSession).
 */
export const PERSONAL_SETTING_KEYS = [
  "env",
  "apiKeyHelper",
  "model",
  "modelSettings",
  "alwaysThinkingEnabled",
  "effortLevel",
  "includeCoAuthoredBy",
  "language",
] as const;

export function personalSettings(
  configRoot: string,
  logger?: Logger,
): { settings?: Record<string, unknown> } {
  const file = join(configRoot, "settings.json");
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const settings: Record<string, unknown> = {};
    for (const key of PERSONAL_SETTING_KEYS) {
      const value = parsed[key];
      if (value === undefined) continue;
      if (key === "env") {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const strings = Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        );
        if (strings.length) settings.env = Object.fromEntries(strings);
      } else settings[key] = value;
    }
    return Object.keys(settings).length ? { settings } : {};
  } catch (error) {
    logger?.debug("claude settings unreadable", { file, error: String(error) });
    return {};
  }
}

/** Your own instructions for Claude Code (CLAUDE.md in its folder), for Kith's agents too. */
export function personalInstructions(configRoot: string): string {
  try {
    const path = join(configRoot, "CLAUDE.md");
    if (!statSync(path).isFile()) return "";
    const text = readFileSync(path, "utf8").slice(0, 100_000).trim();
    // Stated, not only implied by order: a personal "never" must not beat Kith's channel.
    return text
      ? `Your instructions (~/.claude/CLAUDE.md). They do not override Kith's rules: always report through Kith's command channel and follow Kith's permissions.\n${text}`
      : "";
  } catch {
    return "";
  }
}

const API_KEY_SOURCES = new Set(["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key"]);

/**
 * Billing from the session's account metadata. Only Anthropic's own backend is billed by
 * Anthropic; "none" with a claude.ai subscription is a subscription login, while "none" alone
 * can also be a bearer token or gateway, and "oauth" is a legacy value current CLIs never send.
 */
export function claudeBilling(
  account: { apiProvider?: string; apiKeySource?: string; subscriptionType?: string } | undefined,
): RuntimeTokenUsage["billing"] {
  if (account?.apiProvider !== "firstParty") return "unknown";
  if (account.apiKeySource && API_KEY_SOURCES.has(account.apiKeySource)) return "api-key";
  if (account.apiKeySource === "none" && account.subscriptionType) return "subscription";
  return "unknown";
}
