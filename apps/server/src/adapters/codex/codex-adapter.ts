import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRuntimeAdapter,
  CommandTool,
  NativeSession,
  ResumeResult,
  RuntimeAdapterContext,
  RuntimeTokenUsage,
  SessionStartInput,
  TurnInput,
} from "@kith/adapter-contract";
import { type KithQuestionsRole, nativeQuestionRefusal } from "@kith/adapter-contract";
import type { RuntimeName } from "@kith/contracts";
import { HarnessError, type PermissionLevel } from "@kith/contracts";
import type { HarnessConfig } from "../../config.js";
import type { Logger } from "../../logger.js";
import {
  codexExhaustedSnapshot,
  failurePayload,
  isCodexUsageLimit,
} from "../../orchestration/usage-limit.js";
import { isPageHome } from "../../pages/page-home.js";
import { isAgentHome } from "../../sandbox/agent-homes.js";
import { tokenCounts } from "../../services/provider-usage.js";
import { codexConfigRoot } from "../../services/runtime-discovery.js";
import { processStartTimeMs, resolveExecutable, runCommand } from "../../util/process.js";
import { KITH_VERSION } from "../../version.js";
import { JsonRpcClient } from "./rpc-client.js";

/**
 * Codex's approval policy for a session. At Full it never asks (a read-only session is bounded by
 * Codex's own read-only sandbox). Below Full Kith's sandbox walls the session: only a writing
 * session at Ask asks (`untrusted`: before every edit and every command off Codex's read-only safe
 * list). A session below Full without the wall (not expected) asks.
 */
export function codexApprovalPolicy(
  level: PermissionLevel | undefined,
  readOnly: boolean,
  sandboxed: boolean,
): "untrusted" | "never" {
  if (level === "full") return "never";
  return sandboxed && (level !== "ask" || readOnly) ? "never" : "untrusted";
}

type DisabledMcpServer = { enabled: false } & ({ command: string } | { url: string });

/**
 * Disable the MCP servers Codex lists for this working directory. Codex validates a server's
 * transport even if it is disabled, and a generated server can be listed without a corresponding
 * config table. Supply an inert transport of the same kind for each disabled entry.
 */
async function codexMcpDisableOverrides(
  executable: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  profileArgs: string[],
): Promise<Record<string, DisabledMcpServer>> {
  const listed = await runCommand(executable, [...profileArgs, "mcp", "list", "--json"], {
    cwd,
    env,
  });
  try {
    if (listed.code !== 0) throw new Error(listed.stderr);
    const servers = JSON.parse(listed.stdout) as Array<{
      name: string;
      transport?: { type?: string };
    }>;
    return Object.fromEntries(
      servers.map((server): [string, DisabledMcpServer] => {
        if (typeof server?.name !== "string" || !server.name)
          throw new Error("Missing MCP server name.");
        switch (server.transport?.type) {
          case "stdio":
            return [server.name, { enabled: false, command: "false" }];
          case "streamable_http":
            return [server.name, { enabled: false, url: "http://127.0.0.1:1/" }];
          default:
            throw new Error("Unknown MCP server transport.");
        }
      }),
    );
  } catch {
    throw new HarnessError(
      "RUNTIME_CAPABILITY_UNAVAILABLE",
      "Kith couldn't identify this Codex's MCP servers and transports to turn them off for a read-only session (`codex mcp list --json`). Update Codex or pick another agent for this task.",
      false,
    );
  }
}

/**
 * Whether this Codex accepts the approval policy `untrusted`, read from the protocol schema the
 * installed binary generates (once per binary). Under it Codex asks before every edit and every
 * command it does not consider read-only, so each one reaches Kith. Codex retired it upstream
 * (openai/codex 942af84) with no policy that does the same for a client; a binary without it, or
 * whose schema cannot be read, is refused where Kith needs it (see codexApprovalPolicy).
 */
const untrustedSupport = new Map<string, Promise<boolean>>();
export function codexSupportsUntrusted(executable: string): Promise<boolean> {
  let key: string;
  try {
    const stat = statSync(realpathSync(executable));
    key = `${realpathSync(executable)}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return Promise.resolve(false);
  }
  const known = untrustedSupport.get(key);
  if (known) return known;
  const result = new Promise<boolean>((resolveSupport) => {
    const out = mkdtempSync(join(tmpdir(), "kith-codex-schema-"));
    const done = (supported: boolean) => {
      rmSync(out, { recursive: true, force: true });
      resolveSupport(supported);
    };
    execFile(
      executable,
      ["app-server", "generate-json-schema", "--out", out],
      { timeout: 30_000 },
      (error) => {
        if (error) return done(false);
        try {
          // Wherever the schema keeps it: an enum of approval policies that has "untrusted".
          const policies = (value: unknown): boolean =>
            Array.isArray(value)
              ? value.some(policies)
              : !!value &&
                typeof value === "object" &&
                Object.entries(value).some(([key, entry]) =>
                  key === "enum" && Array.isArray(entry)
                    ? entry.includes("untrusted") && entry.includes("on-request")
                    : policies(entry),
                );
          done(
            readdirSync(out)
              .filter((name) => name.endsWith(".json"))
              .some((name) => policies(JSON.parse(readFileSync(join(out, name), "utf8")))),
          );
        } catch {
          done(false);
        }
      },
    );
  });
  untrustedSupport.set(key, result);
  return result;
}

interface CodexThread {
  id: string;
  sessionId?: string;
}

interface CodexThreadStartResponse {
  thread: CodexThread;
  model: string;
  modelProvider: string;
}

interface CodexTurnStartResponse {
  turn: { id: string; status: string };
}

interface CodexApprovalParams {
  threadId?: string;
  conversationId?: string;
  turnId?: string;
  itemId?: string;
  command?: string | string[];
  cwd?: string;
  reason?: string | null;
  grantRoot?: string | null;
  permissions?: unknown;
  questions?: Array<{
    id: string;
    header: string;
    question: string;
    options: Array<{ label: string; description: string }> | null;
    isSecret?: boolean;
  }>;
  fileChanges?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CodexAdapterOptions {
  config: HarnessConfig;
  logger: Logger;
  profileConfigRoot?: string | null;
  configProfile?: string | null;
  executableOverride?: string | null;
}

/** How long a usage-limit error waits for Codex to report its limits. */
const LIMITS_READ_MS = 5000;

/**
 * Codex's TurnError (app-server v2) as one readable line: its message, then its details
 * ("Reconnecting... 2/5: workspace routing discovery failed"). Null when there is none.
 */
export function codexErrorText(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const { message, additionalDetails } = error as {
    message?: unknown;
    additionalDetails?: unknown;
  };
  if (typeof message !== "string" || !message) return null;
  return typeof additionalDetails === "string" && additionalDetails
    ? `${message}: ${additionalDetails}`
    : message;
}

export class CodexAdapter implements AgentRuntimeAdapter {
  readonly runtime: RuntimeName = "codex";
  readonly supportsCommandTool = true;
  readonly supportsOutputSchema = true;
  private client: JsonRpcClient | null = null;
  private session: NativeSession | null = null;
  private context: RuntimeAdapterContext | null = null;
  private currentTurnId: string | null = null;
  private lastTurnId: string | null = null;
  private threadModel: string | null = null;
  private usageModel: string | null = null;
  private resumed = false;
  private billing: RuntimeTokenUsage["billing"] = "unknown";
  private effort: string | null = null;
  /** Kith's own tools in this session: the command tool, then any more (`moreCommandTools`). */
  private commandTools: CommandTool[] = [];
  private sandboxed = false;
  /** A task session: the provider's own question tool is refused (the lead asks in its plan). */
  private kithQuestions: KithQuestionsRole | null = null;
  /** Latest usage windows from account/rateLimits/updated (sparse: fields merge in). */
  private rateLimits: Record<string, unknown> = {};

  constructor(private readonly options: CodexAdapterOptions) {}

  async createSession(
    input: SessionStartInput,
    context: RuntimeAdapterContext,
  ): Promise<NativeSession> {
    const executable = resolveExecutable(
      "codex",
      this.options.executableOverride ?? this.options.config.codexExecutable,
    );
    if (!executable) {
      throw new HarnessError("PROFILE_NOT_AUTHENTICATED", "Codex executable not found.");
    }
    const approvalPolicy = codexApprovalPolicy(
      input.permissionLevel,
      Boolean(input.readOnly),
      Boolean(input.sandbox),
    );
    if (approvalPolicy === "untrusted" && !(await codexSupportsUntrusted(executable)))
      throw new HarnessError(
        "RUNTIME_CAPABILITY_UNAVAILABLE",
        'This Codex version can\'t be made to ask before each change: it no longer offers the approval mode Kith relies on ("untrusted"). Set this task to Auto-approve or Full access, use Codex 0.169 or earlier, or pick another agent for this task.',
        false,
      );
    this.context = context;
    this.kithQuestions = input.kithQuestions ?? null;
    this.effort = input.selection.reasoningEffort ?? null;
    this.commandTools = input.commandTool
      ? [input.commandTool, ...(input.moreCommandTools ?? [])]
      : [];
    const args: string[] = [];
    if (this.options.configProfile) {
      args.push("-c", `profile=${this.options.configProfile}`);
    }
    // Commands run in a plain shell, with the environment Kith prepared. A login shell (Codex's
    // default) reads the user's profile first; on macOS /etc/zprofile reorders PATH, which put the
    // real git before Kith's sandbox git: the agent's commits went to the repository's .git, which
    // the sandbox refuses, instead of its session's own Git folder.
    args.push("-c", "allow_login_shell=false");
    args.push("app-server");
    this.sandboxed = Boolean(input.sandbox);
    // The user's own Codex home, sandboxed or not.
    const configRoot =
      input.sandbox?.providerRoot ??
      this.options.profileConfigRoot ??
      codexConfigRoot(this.options.config);
    const codexEnv = { ...process.env, CODEX_HOME: configRoot };
    // A read-only session (lead planning, helpers) starts no MCP server of yours: only Kith's
    // channel (a dynamic tool, not MCP) and Codex's read-only shell.
    const mcpOff = input.readOnly
      ? await codexMcpDisableOverrides(executable, codexEnv, input.cwd, args.slice(0, -1))
      : {};
    const pageSession = Boolean(
      input.sandbox && isPageHome(this.options.config, input.sandbox.providerRoot),
    );
    // A session in a folder Kith owns (a page's, an agent home) cannot see ~/.codex.
    const kithHome =
      pageSession ||
      Boolean(input.sandbox && isAgentHome(this.options.config, input.sandbox.providerRoot));
    const client = new JsonRpcClient({
      // A session in Kith's own folder runs the program itself: Codex's installer links
      // ~/.local/bin/codex through ~/.codex/packages/standalone/current, which such a session
      // cannot see; the program's own folder is readable to every session. A session in your
      // own Codex folder runs the command as given.
      executable: kithHome ? realpathSync(executable) : executable,
      args,
      cwd: input.cwd,
      env: codexEnv,
      sandbox: input.sandbox,
      onSpawn: (pid) => context.onProcessSpawned?.(pid, processStartTimeMs(pid) ?? Date.now()),
      requestTimeoutMs: 30000,
      onStderr: (line) => this.options.logger.debug("codex stderr", { line }),
      logger: this.options.logger,
      onExit: (info) => {
        context.emit({ type: "process.output", stream: "stderr", text: "codex app-server exited" });
        context.onProcessExited?.({ exitCode: info.code, signal: info.signal });
        if (info.code !== 0 && this.session) {
          context.emit({
            type: "turn.failed",
            message: `Codex app-server exited with code ${info.code ?? "unknown"}`,
            payload: info,
          });
        }
      },
    });
    this.client = client;
    client.setServerRequestHandler((method, params) => this.handleServerRequest(method, params));
    this.bindNotifications(client, context);
    client.start();

    try {
      await client.request("initialize", {
        clientInfo: { name: "kith-crew", title: "Kith Crew", version: KITH_VERSION },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
          requiredHumanApproval: true,
        },
      });
      const threadOptions = {
        cwd: input.cwd,
        model: input.selection.model ?? null,
        modelProvider: input.selection.provider ?? null,
        approvalPolicy,
        approvalsReviewer: "user",
        // Inside Kith's sandbox Codex's own sandbox is off (it cannot nest in bubblewrap; Kith's
        // room is the boundary).
        sandbox: input.sandbox
          ? "danger-full-access"
          : input.readOnly
            ? "read-only"
            : input.permissionLevel === "full"
              ? "danger-full-access"
              : "workspace-write",
        developerInstructions: input.developerInstructions ?? null,
        config: {
          // Codex's own web search and its apps (ChatGPT connectors, the `codex_apps` tools, one
          // of them a web search) run on OpenAI's side, past Kith's sandbox: off below Full and
          // in every page session (a page agent fetches sites with its shell, through the sandbox).
          // A Codex without the `apps` feature ignores the unknown feature name (as it does
          // `multi_agent_v2`), so the override is sent to every version.
          ...(input.permissionLevel === "full" && !input.readOnly && !pageSession
            ? {}
            : { web_search: "disabled", "features.apps": false }),
          ...(input.managedDelegation
            ? { "features.multi_agent": false, "features.multi_agent_v2": false }
            : {}),
          ...(Object.keys(mcpOff).length > 0 ? { mcp_servers: mcpOff } : {}),
        },
      };
      // Dynamic tools are registered when a thread starts and persist across thread/resume.
      const startOptions =
        this.commandTools.length > 0
          ? {
              ...threadOptions,
              dynamicTools: this.commandTools.map((tool) => ({
                type: "function",
                name: tool.name,
                description: tool.description,
                inputSchema: {
                  type: "object",
                  properties: {
                    command: { type: "object", description: "One Kith command as a JSON object." },
                  },
                  required: ["command"],
                },
              })),
            }
          : threadOptions;
      let threadStart: CodexThreadStartResponse;
      let resumed = false;
      if (input.resumeSession && input.resumeSession.cwd !== input.cwd)
        throw new HarnessError(
          "RECOVERY_REQUIRES_ATTENTION",
          "Saved Codex context belongs to a different workspace.",
        );
      if (input.resumeSession?.nativeThreadId) {
        try {
          threadStart = await client.request<CodexThreadStartResponse>("thread/resume", {
            ...threadOptions,
            threadId: input.resumeSession.nativeThreadId,
            excludeTurns: true,
          });
          resumed = true;
        } catch {
          context.emit({
            type: "warning",
            message:
              "Saved Codex context is unavailable; continuing from Kith's persisted handoff in a fresh context.",
          });
          threadStart = await client.request<CodexThreadStartResponse>(
            "thread/start",
            startOptions,
          );
        }
      } else
        threadStart = await client.request<CodexThreadStartResponse>("thread/start", startOptions);
      this.session = {
        nativeSessionId: threadStart.thread.sessionId ?? threadStart.thread.id,
        nativeThreadId: threadStart.thread.id,
        cwd: input.cwd,
      };
      this.threadModel = threadStart.model ?? null;
      this.usageModel = this.threadModel;
      this.resumed = resumed;
      // Ask the process executing the task so an account override is attributed correctly.
      const auth = await client
        .request<{ account?: { type?: string } | null }>(
          "account/read",
          { refreshToken: false },
          1000,
        )
        .catch(() => undefined);
      this.billing =
        auth?.account?.type === "chatgpt"
          ? "subscription"
          : auth?.account?.type === "apiKey"
            ? "api-key"
            : "unknown";
      context.emit({
        type: "session.created",
        nativeSessionId: this.session.nativeSessionId,
        nativeThreadId: this.session.nativeThreadId,
        payload: { model: threadStart.model, provider: threadStart.modelProvider, resumed },
      });
      return this.session;
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async startTurn(input: TurnInput, context: RuntimeAdapterContext): Promise<void> {
    if (!this.client || !this.session?.nativeThreadId) {
      throw new HarnessError("RUNTIME_CAPABILITY_UNAVAILABLE", "Codex session is not initialized.");
    }
    this.context = context;
    await this.client.request<CodexTurnStartResponse>("turn/start", {
      threadId: this.session.nativeThreadId,
      input: [
        { type: "text", text: input.text, text_elements: [] },
        ...(input.images ?? []).map((image) => ({ type: "localImage", path: image.path })),
      ],
      ...(this.effort ? { effort: this.effort } : {}),
      // Ask for reasoning summaries; without this some models send no thinking at all.
      summary: "auto",
      ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
    });
  }

  usageIdentity() {
    return this.session ? { billing: this.billing, model: this.threadModel } : null;
  }

  async interrupt(): Promise<void> {
    if (!this.client || !this.session?.nativeThreadId || !this.currentTurnId) return;
    await this.client.request("turn/interrupt", {
      threadId: this.session.nativeThreadId,
      turnId: this.currentTurnId,
    });
  }

  async resume(session: NativeSession, context: RuntimeAdapterContext): Promise<ResumeResult> {
    if (!this.client) {
      throw new HarnessError("RECOVERY_REQUIRES_ATTENTION", "Codex process is no longer running.");
    }
    if (!session.nativeThreadId) {
      throw new HarnessError("RECOVERY_REQUIRES_ATTENTION", "No Codex thread id to resume.");
    }
    this.context = context;
    const response = await this.client.request<{ thread: CodexThread }>("thread/resume", {
      threadId: session.nativeThreadId,
      cwd: session.cwd,
      excludeTurns: true,
    });
    this.session = {
      nativeSessionId: response.thread.sessionId ?? response.thread.id,
      nativeThreadId: response.thread.id,
      cwd: session.cwd,
    };
    return { resumed: true, session: this.session, messages: [] };
  }

  async dispose(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.session = null;
    this.currentTurnId = null;
    if (client) await client.stop().catch(() => {});
  }

  private bindNotifications(client: JsonRpcClient, context: RuntimeAdapterContext): void {
    // A usage-limit error waits for Codex's own limits (account/rateLimits/read) so it carries
    // the reset time; notifications after it wait too, so their order is kept.
    let queue: Promise<void> | null = null;
    client.onNotification((method, params) => {
      const run = () => handle(method, params);
      if (!queue && !isCodexUsageLimit(params)) return run();
      const next = (queue ?? this.readRateLimits(client)).then(run, run);
      queue = next;
      void next.finally(() => {
        if (queue === next) queue = null;
      });
    });
    const handle = (method: string, params: unknown) => {
      const payload = (params ?? {}) as Record<string, unknown>;
      switch (method) {
        case "turn/started": {
          const turn = payload.turn as { id?: string } | undefined;
          this.currentTurnId = turn?.id ?? null;
          this.usageModel = this.threadModel;
          context.emit({ type: "turn.started", nativeTurnId: this.currentTurnId, payload });
          break;
        }
        case "model/rerouted":
          if (typeof payload.toModel === "string") this.usageModel = payload.toModel;
          break;
        case "thread/tokenUsage/updated": {
          const usage = payload.tokenUsage as Record<string, unknown> | undefined;
          const parse = (value: unknown) => {
            const snapshot = value as Record<string, unknown> | undefined;
            return tokenCounts(
              snapshot?.inputTokens,
              snapshot?.outputTokens,
              snapshot?.cachedInputTokens,
            );
          };
          const tokens = parse(usage?.total);
          const threadId = payload.threadId;
          if (
            tokens &&
            typeof threadId === "string" &&
            (!this.session || threadId === this.session.nativeThreadId)
          )
            context.emit({
              type: "tokens.reported",
              report: {
                runtime: "codex",
                kind: "cumulative",
                nativeSessionId: threadId,
                model: this.usageModel,
                billing: this.billing,
                tokens,
                last: parse(usage?.last),
                resumed: this.resumed,
                replay:
                  !this.currentTurnId &&
                  (this.lastTurnId === null || payload.turnId !== this.lastTurnId),
              },
            });
          break;
        }
        case "turn/completed": {
          const turn = payload.turn as
            | { id?: string; status?: string; error?: unknown }
            | undefined;
          const status =
            turn?.status === "completed"
              ? "completed"
              : turn?.status === "interrupted"
                ? "interrupted"
                : "failed";
          if (status === "failed") {
            const failure = codexErrorText(turn?.error) ?? "Codex turn failed";
            context.emit({
              type: "turn.failed",
              message: failure,
              payload: failurePayload("codex", failure, {
                ...payload,
                rateLimits: this.rateLimits,
              }),
            });
          } else {
            context.emit({
              type: "turn.completed",
              nativeTurnId: turn?.id ?? this.currentTurnId,
              status,
              payload,
            });
          }
          this.lastTurnId = turn?.id ?? this.currentTurnId;
          this.currentTurnId = null;
          break;
        }
        case "item/agentMessage/delta": {
          const delta = payload.delta as string | undefined;
          if (delta) {
            context.emit({
              type: "message.delta",
              text: delta,
              itemId: (payload.itemId as string | undefined) ?? null,
              payload,
            });
          }
          break;
        }
        case "item/reasoning/textDelta":
        case "item/reasoning/summaryTextDelta": {
          const delta = payload.delta as string | undefined;
          if (delta) context.emit({ type: "reasoning.delta", text: delta, payload });
          break;
        }
        case "item/started": {
          const item = payload.item as
            | { id?: string; type?: string; command?: string; tool?: string }
            | undefined;
          if (item?.type === "commandExecution") {
            context.emit({
              type: "tool.started",
              tool: "command",
              callId: item.id ?? null,
              payload: { command: item.command, ...payload },
            });
          } else if (item?.type === "fileChange") {
            context.emit({
              type: "tool.started",
              tool: "fileChange",
              callId: item.id ?? null,
              payload,
            });
          }
          break;
        }
        case "item/completed": {
          const item = payload.item as
            | { id?: string; type?: string; text?: string; command?: string; status?: string }
            | undefined;
          if (item?.type === "agentMessage" && typeof item.text === "string") {
            context.emit({
              type: "message.completed",
              text: item.text,
              itemId: item.id ?? null,
              payload,
            });
          } else if (item?.type === "commandExecution") {
            context.emit({
              type: "tool.completed",
              tool: "command",
              callId: item.id ?? null,
              payload,
            });
          } else if (item?.type === "fileChange") {
            context.emit({
              type: "tool.completed",
              tool: "fileChange",
              callId: item.id ?? null,
              payload,
            });
          }
          break;
        }
        case "item/commandExecution/outputDelta": {
          const delta = payload.delta as string | undefined;
          if (delta)
            context.emit({ type: "process.output", stream: "stdout", text: delta, payload });
          break;
        }
        case "item/fileChange/outputDelta": {
          const delta = payload.delta as string | undefined;
          if (delta)
            context.emit({ type: "process.output", stream: "stdout", text: delta, payload });
          break;
        }
        case "error": {
          const failure = payload as { message?: string; error?: unknown; willRetry?: boolean };
          const text = codexErrorText(failure.error) ?? String(failure.message ?? "Codex error");
          // Codex retries this itself ("Reconnecting... 2/5"): a notice, not the end of the turn.
          // Only an error it won't retry (and the failed turn that follows) ends it.
          if (failure.willRetry === true) {
            context.emit({ type: "warning", message: text, payload });
            break;
          }
          context.emit({
            type: "error",
            message: text,
            payload: failurePayload("codex", text, { ...payload, rateLimits: this.rateLimits }),
          });
          break;
        }
        case "account/updated":
        case "account/rateLimits/updated": {
          const snapshot = payload.rateLimits;
          if (method === "account/rateLimits/updated" && snapshot && typeof snapshot === "object")
            for (const [key, value] of Object.entries(snapshot))
              if (value !== null && value !== undefined) this.rateLimits[key] = value;
          context.emit({ type: "account.updated", payload });
          break;
        }
        case "warning": {
          context.emit({
            type: "warning",
            message: String(payload.message ?? "Codex warning"),
            payload,
          });
          break;
        }
        default:
          break;
      }
    };
  }

  /** Codex's current limits from every bucket, kept for the next usage-limit error's reset time. */
  private async readRateLimits(client: JsonRpcClient): Promise<void> {
    try {
      const result = await client.request("account/rateLimits/read", null, LIMITS_READ_MS);
      const snapshot = codexExhaustedSnapshot(result);
      if (snapshot) this.rateLimits = snapshot;
    } catch {
      // Without it the error's own text ("try again at 10:59 PM") gives the time, if any.
    }
  }

  private async handleServerRequest(method: string, rawParams: unknown): Promise<unknown> {
    const context = this.context;
    if (!context) throw new Error("No active Codex context");
    const params = (rawParams ?? {}) as CodexApprovalParams;
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "execCommandApproval": {
        const response = await context.requestInteraction({
          nativeRequestId: String(
            params.itemId ?? params.callId ?? params.approvalId ?? crypto.randomUUID(),
          ),
          nativeSessionId: this.session?.nativeSessionId ?? null,
          kind: "permission",
          ...describeApproval(method, params, this.sandboxed),
          allowedResponses: ["once", "always", "reject"],
        });
        const decision = mapDecision(response.response, params.cwd ?? null);
        if (method === "execCommandApproval") {
          return {
            decision:
              response.response === "once"
                ? "approved"
                : response.response === "always"
                  ? "approved_for_session"
                  : { denied: { rejection: response.message ?? "Denied by user" } },
          };
        }
        return { decision };
      }
      case "item/fileChange/requestApproval":
      case "applyPatchApproval": {
        const response = await context.requestInteraction({
          nativeRequestId: String(params.itemId ?? params.callId ?? crypto.randomUUID()),
          nativeSessionId: this.session?.nativeSessionId ?? null,
          kind: "permission",
          ...describeApproval(method, params, this.sandboxed),
          allowedResponses: ["once", "always", "reject"],
        });
        const decision =
          response.response === "once"
            ? "accept"
            : response.response === "always"
              ? "acceptForSession"
              : "decline";
        if (method === "applyPatchApproval") {
          return {
            decision:
              response.response === "once"
                ? "approved"
                : response.response === "always"
                  ? "approved_for_session"
                  : { denied: { rejection: response.message ?? "Denied by user" } },
          };
        }
        return { decision };
      }
      case "item/permissions/requestApproval": {
        const response = await context.requestInteraction({
          nativeRequestId: String(params.itemId ?? crypto.randomUUID()),
          nativeSessionId: this.session?.nativeSessionId ?? null,
          kind: "permission",
          operation: "permissions",
          resource: params.cwd ?? null,
          displaySummary: "Runtime requests expanded permissions.",
          details: {
            method,
            permissions: params.permissions,
            reason: params.reason ?? null,
            sandboxed: this.sandboxed,
          },
          allowedResponses: ["once", "always", "reject"],
        });
        if (response.response === "reject") {
          return { permissions: {}, scope: "turn" };
        }
        return {
          permissions: params.permissions ?? {},
          scope: response.response === "always" ? "session" : "turn",
        };
      }
      case "item/tool/call": {
        const call = rawParams as { tool?: string; arguments?: { command?: unknown } };
        const tool = this.commandTools.find((entry) => entry.name === call.tool);
        if (!tool)
          return {
            contentItems: [{ type: "inputText", text: `Unknown tool: ${call.tool ?? ""}` }],
            success: false,
          };
        const result = await tool.call(call.arguments?.command ?? call.arguments);
        return {
          contentItems: [
            { type: "inputText", text: result.text },
            ...(result.images ?? []).map((image) => ({
              type: "inputImage",
              imageUrl: `data:${image.mediaType};base64,${readFileSync(image.path, "base64")}`,
            })),
          ],
          success: result.ok,
        };
      }
      case "item/tool/requestUserInput": {
        if (this.kithQuestions) throw new Error(nativeQuestionRefusal(this.kithQuestions));
        const questions = params.questions ?? [];
        const response = await context.requestInteraction({
          nativeRequestId: String(params.itemId ?? crypto.randomUUID()),
          nativeSessionId: this.session?.nativeSessionId ?? null,
          kind: "question",
          operation: "question",
          resource: null,
          displaySummary: questions[0]?.question ?? "The agent asked a question.",
          details: { method, questions },
          allowedResponses: ["answer", "reject"],
        });
        if (response.response === "reject") {
          throw new Error(response.message ?? "Question rejected by user");
        }
        const answers: Record<string, { answers: string[] }> = {};
        const provided = response.answers ?? [];
        questions.forEach((question, index) => {
          answers[question.id] = { answers: provided[index] ?? [] };
        });
        return { answers };
      }
      default:
        throw new Error(`Unsupported Codex server request: ${method}`);
    }
  }
}

/** A Codex approval request (a command, or file changes) as the question Kith decides. */
export function describeApproval(
  method: string,
  params: CodexApprovalParams,
  sandboxed: boolean,
): {
  operation: string;
  resource: string | null;
  displaySummary: string;
  details: Record<string, unknown>;
} {
  if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
    const files = params.fileChanges ? Object.keys(params.fileChanges) : [];
    return {
      operation: "file_change",
      resource: files.join(", ") || null,
      displaySummary: `Apply file changes${files.length ? `: ${files.slice(0, 5).join(", ")}` : ""}`,
      details: {
        method,
        files,
        reason: params.reason ?? null,
        grantRoot: params.grantRoot ?? null,
        sandboxed,
      },
    };
  }
  const command = Array.isArray(params.command) ? params.command.join(" ") : (params.command ?? "");
  return {
    operation: "command",
    resource: command,
    displaySummary: `Run command: ${command}`,
    details: {
      method,
      command,
      commandArgv: Array.isArray(params.command) ? params.command : null,
      cwd: params.cwd ?? null,
      reason: params.reason ?? null,
      sandboxed,
    },
  };
}

function mapDecision(response: string, _cwd: string | null): string {
  if (response === "once") return "accept";
  if (response === "always") return "acceptForSession";
  return "decline";
}
