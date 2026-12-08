import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AgentProcess,
  AgentRuntimeAdapter,
  NativeSession,
  ResumeResult,
  RuntimeAdapterContext,
  RuntimeBilling,
  SandboxBinding,
  SessionStartInput,
  TurnInput,
  UsageIdentity,
} from "@kith/adapter-contract";
import type { RuntimeName } from "@kith/contracts";
import { HarnessError, piModelArg } from "@kith/contracts";
import type { HarnessConfig } from "../../config.js";
import type { Logger } from "../../logger.js";
import { failurePayload } from "../../orchestration/usage-limit.js";
import { tokenCounts } from "../../services/provider-usage.js";
import { processStartTimeMs, resolveExecutable } from "../../util/process.js";
import { piBilling, piConfigRoot } from "./pi-billing.js";

export interface PiAdapterOptions {
  config: HarnessConfig;
  logger: Logger;
  profileConfigRoot?: string | null;
  executableOverride?: string | null;
  /**
   * A page session: pi loads nothing it would find by itself (extensions, MCP servers, skills,
   * prompt templates, themes, AGENTS.md or CLAUDE.md, a project's trusted files), only Kith's
   * extension, which it is given by path.
   */
  isolated?: boolean;
}

/** Kith's command channel as a pi tool (registered by Kith's extension). */
export const PI_COMMAND_TOOL = "kith_command";

/** The variables that give pi Kith's channel (see the extension): set per session only. */
const PI_CHANNEL_ENV = [
  "KITH_COMMAND_CLIENT",
  "KITH_TOOL_DESCRIPTION",
  "KITH_COMMAND_TOOLS",
  "KITH_BRIDGE_TOKEN",
];

/** Marker the Kith extension puts in its select() title so the adapter can recognise it. */
export const PI_PERMISSION_MARKER = "KITH_PERMISSION:";
export const PI_ALLOW_ONCE = "Allow once";
export const PI_REJECT = "Reject";
const PI_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * pi has no built-in approvals. This extension asks the RPC client (Kith) about every tool call,
 * reads included, through the extension UI protocol, so Kith's permission level decides each
 * one. It remembers nothing itself: Kith's own rules do that.
 */
export const PI_PERMISSION_EXTENSION = `
import { spawn } from "node:child_process";
export default function (pi) {
  // Kith's command channel as tools: each runs Kith's channel client with the command on stdin
  // (no shell, nothing for the model to type). Present only when Kith supplies the channel: one
  // tool (kith_command), or a page session's tools by name (KITH_COMMAND_TOOLS), whose calls go
  // as {tool, command} and answer with the tool's own text.
  const client = process.env.KITH_COMMAND_CLIENT ? JSON.parse(process.env.KITH_COMMAND_CLIENT) : null;
  const named = process.env.KITH_COMMAND_TOOLS ? JSON.parse(process.env.KITH_COMMAND_TOOLS) : null;
  // A channel whose token is in no file: removed from this process's variables so the commands
  // pi's tools start don't inherit it (pi's own /proc/<pid>/environ still holds it, readable by
  // this session's processes: harmless, it is this session's own channel).
  const token = process.env.KITH_BRIDGE_TOKEN || "";
  delete process.env.KITH_BRIDGE_TOKEN;
  const tools = !client
    ? []
    : named ?? [{
        name: ${JSON.stringify(PI_COMMAND_TOOL)},
        description: process.env.KITH_TOOL_DESCRIPTION || "Send one command to Kith, the orchestrator running this task.",
      }];
  const send = (body) =>
    new Promise((resolve) => {
      const env = token ? { ...process.env, KITH_BRIDGE_TOKEN: token } : process.env;
      const child = spawn(client[0], client.slice(1), { stdio: ["pipe", "pipe", "pipe"], env });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      child.on("error", (error) => resolve({ text: String(error.message), code: 2 }));
      child.on("close", (exit) => resolve({ text: out.trim(), code: exit }));
      child.stdin.end(JSON.stringify(body ?? null));
    });
  for (const tool of tools)
    pi.registerTool({
      name: tool.name,
      label: "Kith",
      description: tool.description,
      parameters: { type: "object", properties: { command: { type: "object", description: "One Kith command (a JSON object)." } }, required: ["command"] },
      async execute(_id, params) {
        let command = params.command;
        if (typeof command === "string") { try { command = JSON.parse(command); } catch {} }
        const { text, code } = await send(named ? { tool: tool.name, command: command ?? null } : command);
        if (named) {
          let reply = null;
          try { reply = JSON.parse(text); } catch {}
          if (reply?.ok === true && typeof reply.result?.text === "string") {
            if (reply.result.ok !== true) throw new Error(reply.result.text);
            return { content: [{ type: "text", text: reply.result.text }], details: {} };
          }
          throw new Error(reply?.error?.message || text || "Kith did not accept the command.");
        }
        if (code !== 0) throw new Error(text || "Kith did not accept the command.");
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  const own = new Set(tools.map((tool) => tool.name));
  pi.on("tool_call", async (event, ctx) => {
    // Kith's own channel needs no approval from Kith.
    if (own.has(event.toolName)) return undefined;
    if (!ctx.hasUI) return { block: true, reason: "Kith approval unavailable" };
    const title = ${JSON.stringify(PI_PERMISSION_MARKER)} + JSON.stringify({
      tool: event.toolName,
      input: event.input ?? {},
    });
    const choice = await ctx.ui.select(title, ${JSON.stringify([PI_ALLOW_ONCE, PI_REJECT])});
    if (choice === ${JSON.stringify(PI_ALLOW_ONCE)}) return undefined;
    return { block: true, reason: "Rejected in Kith" };
  });
}
`;

interface PiRecord {
  type: string;
  id?: string;
  [key: string]: unknown;
}

/** Strict LF-delimited JSONL over a child process (pi forbids U+2028-splitting readers). */
class PiRpc {
  private buffer = "";
  private pending = new Map<
    string,
    { resolve: (record: PiRecord) => void; reject: (error: Error) => void }
  >();
  exited = false;

  constructor(
    readonly child: AgentProcess,
    onRecord: (record: PiRecord) => void,
    onExit: (code: number | null, signal: NodeJS.Signals | null) => void,
  ) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, index).replace(/\r$/, "");
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) continue;
        let record: PiRecord;
        try {
          record = JSON.parse(line) as PiRecord;
        } catch {
          continue;
        }
        if (record.type === "response" && record.id && this.pending.has(record.id)) {
          const waiter = this.pending.get(record.id)!;
          this.pending.delete(record.id);
          waiter.resolve(record);
        } else onRecord(record);
      }
    });
    child.on("exit", (code, signal) => {
      this.exited = true;
      for (const waiter of this.pending.values())
        waiter.reject(this.startError ?? new Error(`pi exited (${code ?? signal ?? "unknown"})`));
      this.pending.clear();
      onExit(code, signal);
    });
    // A sandbox that could not start says why; pending requests fail with that reason.
    child.on("error", (error) => {
      this.startError = error;
    });
    child.stdin.on("error", () => {});
  }

  startError: Error | null = null;

  send(record: Record<string, unknown>): void {
    if (this.exited) throw new HarnessError("RECOVERY_REQUIRES_ATTENTION", "pi is not running.");
    this.child.stdin.write(`${JSON.stringify(record)}\n`);
  }

  request(record: Record<string, unknown>, timeoutMs = 30000): Promise<PiRecord> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi did not answer ${String(record.type)} in time`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.send({ ...record, id });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    const exited = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGTERM"), 3000);
    await exited;
    clearTimeout(timer);
  }
}

export class PiAdapter implements AgentRuntimeAdapter {
  readonly runtime: RuntimeName = "pi";
  /** Kith's extension gives pi the command channel as a tool (`kith_command`). */
  readonly supportsCommandTool = true;
  private rpc: PiRpc | null = null;
  private session: NativeSession | null = null;
  private context: RuntimeAdapterContext | null = null;
  private currentTurnId: string | null = null;
  private turnError: string | null = null;
  private interruptRequested = false;
  private disposing = false;
  private sandboxed = false;
  /** The selected model and its billing, known before the first turn. */
  private usageModel: string | null = null;
  private usageBilling: RuntimeBilling = "unknown";
  private billingRoot: string = piConfigRoot(null);

  constructor(private readonly options: PiAdapterOptions) {}

  private sessionDir(): string {
    return join(this.options.config.dataDir, "pi-sessions");
  }

  /**
   * Kith's pi extension, written where pi can read it. Sandboxed, Kith's data folder is hidden from
   * pi and pi's own folder is writable by the session (a link left there would be written
   * through), so it goes in a new folder of Kith's own for this session (made by Kith, 0700, not
   * writable from the sandbox), removed when the session ends or another one starts on this
   * adapter.
   */
  private extensionPath(sandbox?: SandboxBinding): string {
    if (this.extensionDir) rmSync(this.extensionDir, { recursive: true, force: true });
    this.extensionDir = null;
    let dir: string;
    if (sandbox) {
      dir = mkdtempSync(join(tmpdir(), "kith-pi-ext-"));
      this.extensionDir = dir;
    } else {
      dir = join(this.options.config.dataDir, "pi-extension");
      mkdirSync(dir, { recursive: true });
    }
    const path = join(dir, "kith-permissions.js");
    rmSync(path, { force: true, recursive: true });
    writeFileSync(path, PI_PERMISSION_EXTENSION, { flag: "wx", mode: 0o600 });
    return path;
  }

  /** This session's own extension folder (sandboxed), removed at dispose. */
  private extensionDir: string | null = null;

  async createSession(
    input: SessionStartInput,
    context: RuntimeAdapterContext,
  ): Promise<NativeSession> {
    const executable = resolveExecutable(
      "pi",
      this.options.executableOverride ?? process.env.KITH_PI_EXECUTABLE ?? null,
    );
    if (!executable)
      throw new HarnessError("PROFILE_NOT_AUTHENTICATED", "pi executable not found.");
    if (input.resumeSession && input.resumeSession.cwd !== input.cwd)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Saved pi context belongs to a different workspace.",
      );
    // A session opened again on this adapter (a resume that failed, a fresh retry): the previous
    // pi process ends first, never left running beside the new one.
    const previous = this.rpc;
    this.rpc = null;
    this.session = null;
    this.currentTurnId = null;
    await previous?.stop().catch(() => {});
    this.context = context;
    this.sandboxed = Boolean(input.sandbox);
    // Sandboxed, pi's sessions live in the user's pi folder (Kith's data folder is not writable there).
    const sessionDir = input.sandbox
      ? join(input.sandbox.providerRoot, "kith-sessions")
      : this.sessionDir();
    mkdirSync(sessionDir, { recursive: true });

    let sessionId: string = randomUUID();
    let resumed = false;
    if (input.resumeSession) {
      if (piSessionExists(sessionDir, input.resumeSession.nativeSessionId)) {
        sessionId = input.resumeSession.nativeSessionId;
        resumed = true;
      } else
        context.emit({
          type: "warning",
          message:
            "Saved pi context is unavailable; continuing from Kith's persisted handoff in a fresh context.",
        });
    }

    const args = [
      "--mode",
      "rpc",
      "--session-dir",
      sessionDir,
      "--session-id",
      sessionId,
      "--extension",
      this.extensionPath(input.sandbox),
    ];
    const { provider, model, reasoningEffort } = input.selection;
    if (model) args.push("--model", piModelArg(provider, model));
    this.usageModel = model ? piModelArg(provider, model) : null;
    this.billingRoot = piConfigRoot(
      input.sandbox ? input.sandbox.providerRoot : this.options.profileConfigRoot,
    );
    this.usageBilling = piBilling(
      provider ?? (model?.includes("/") ? model.slice(0, model.indexOf("/")) : null),
      this.billingRoot,
    );
    if (reasoningEffort && PI_THINKING.includes(reasoningEffort))
      args.push("--thinking", reasoningEffort);
    if (input.developerInstructions)
      args.push("--append-system-prompt", input.developerInstructions);
    // Kith's channel client sits beside its MCP tool server (see command-bridge).
    const channel =
      input.commandTool && input.commandToolServer
        ? {
            client: [
              input.commandToolServer.command,
              join(dirname(input.commandToolServer.args[0]!), "command.mjs"),
            ],
            description: input.commandTool.description,
            // A page session's tools, offered by name (the channel takes {tool, command}).
            named:
              input.commandTool.name !== PI_COMMAND_TOOL ||
              (input.moreCommandTools?.length ?? 0) > 0
                ? [input.commandTool, ...(input.moreCommandTools ?? [])].map(
                    ({ name, description }) => ({ name, description }),
                  )
                : null,
            token: input.commandToolServer.env?.KITH_BRIDGE_TOKEN ?? null,
          }
        : null;
    const toolNames = channel ? (channel.named?.map((tool) => tool.name) ?? [PI_COMMAND_TOOL]) : [];
    if (input.readOnly) {
      // A read-only session (lead planning, helpers) gets only pi's read tools, at every level:
      // no MCP servers, no extension tools; a shell only for Kith's command bridge, still
      // approved per call.
      // With the channel as a tool there is no shell at all.
      const tools = ["read", "grep", "find", "ls"];
      if (channel) tools.push(...toolNames);
      else if (input.commandBridgeInvocation) tools.push("bash");
      args.push("--tools", tools.join(","), "--no-mcp");
    } else {
      if (channel) args.push("--tools", toolNames.map((name) => `+${name}`).join(","));
      if (this.options.isolated) args.push("--no-mcp");
      // pi has no sub-agents of its own; they come from extensions, conventionally as `subagent`.
      if (input.managedDelegation) args.push("--exclude-tools", "subagent");
    }

    if (this.options.isolated)
      args.push(
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--no-approve",
      );

    const env: NodeJS.ProcessEnv = { ...process.env };
    // Kith's channel variables come from this session only, never from Kith's own environment.
    for (const name of PI_CHANNEL_ENV) delete env[name];
    if (this.options.profileConfigRoot) env.PI_CODING_AGENT_DIR = this.options.profileConfigRoot;
    if (channel) {
      env.KITH_COMMAND_CLIENT = JSON.stringify(channel.client);
      env.KITH_TOOL_DESCRIPTION = channel.description;
      if (channel.named) env.KITH_COMMAND_TOOLS = JSON.stringify(channel.named);
      if (channel.token) env.KITH_BRIDGE_TOKEN = channel.token;
    }
    const child: AgentProcess = input.sandbox
      ? input.sandbox.spawn(executable, args, { cwd: input.cwd, env })
      : spawn(executable, args, { cwd: input.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.on("data", (chunk: Buffer) =>
      this.options.logger.debug("pi stderr", { data: chunk.toString() }),
    );
    child.once("spawn", () => {
      if (child.pid)
        context.onProcessSpawned?.(child.pid, processStartTimeMs(child.pid) ?? Date.now());
    });
    const rpc = new PiRpc(
      child,
      (record) => this.handleRecord(record),
      (code, signal) => {
        context.onProcessExited?.({ exitCode: code, signal });
        // A process this adapter already replaced reports nothing about the current session.
        if (this.disposing || this.rpc !== rpc) return;
        if (this.currentTurnId) {
          this.currentTurnId = null;
          this.context?.emit({
            type: "turn.failed",
            message: `pi exited unexpectedly (${code ?? signal ?? "unknown"})`,
          });
        }
      },
    );
    this.rpc = rpc;

    try {
      const state = await rpc.request({ type: "get_state" }, 20000);
      if (!state.success)
        throw new HarnessError(
          "RUNTIME_CAPABILITY_UNAVAILABLE",
          String(state.error ?? "pi failed"),
        );
      const data = (state.data ?? {}) as { sessionId?: string; model?: { id?: string } };
      this.session = { nativeSessionId: sessionId, nativeThreadId: sessionId, cwd: input.cwd };
      context.emit({
        type: "session.created",
        nativeSessionId: sessionId,
        nativeThreadId: data.sessionId ?? sessionId,
        payload: { model: data.model?.id ?? model ?? null, resumed },
      });
      return this.session;
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async startTurn(input: TurnInput, context: RuntimeAdapterContext): Promise<void> {
    if (!this.rpc || !this.session)
      throw new HarnessError("RUNTIME_CAPABILITY_UNAVAILABLE", "pi session is not initialized.");
    this.context = context;
    this.interruptRequested = false;
    this.turnError = null;
    const turnId = input.turnId ?? randomUUID();
    this.currentTurnId = turnId;
    context.emit({ type: "turn.started", nativeTurnId: turnId });
    const response = await this.rpc.request({ type: "prompt", message: input.text });
    if (!response.success) {
      this.currentTurnId = null;
      const failure = String(response.error ?? "pi rejected the prompt");
      context.emit({
        type: "turn.failed",
        message: failure,
        payload: failurePayload("pi", failure),
      });
      return;
    }
    const disposition = (response.data as { disposition?: string } | undefined)?.disposition;
    if (disposition === "handled") {
      this.currentTurnId = null;
      context.emit({ type: "turn.completed", nativeTurnId: turnId, status: "completed" });
    }
  }

  async interrupt(): Promise<void> {
    if (!this.rpc || !this.currentTurnId) return;
    this.interruptRequested = true;
    await this.rpc.request({ type: "abort" }, 30000).catch(() => {});
  }

  async resume(session: NativeSession, context: RuntimeAdapterContext): Promise<ResumeResult> {
    if (!this.rpc || this.rpc.exited)
      throw new HarnessError("RECOVERY_REQUIRES_ATTENTION", "pi process is no longer running.");
    if (this.session?.nativeSessionId !== session.nativeSessionId)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        "Running pi process belongs to a different session.",
      );
    this.context = context;
    return { resumed: true, session: this.session, messages: [] };
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    const rpc = this.rpc;
    this.rpc = null;
    this.session = null;
    this.currentTurnId = null;
    await rpc?.stop().catch(() => {});
    if (this.extensionDir) rmSync(this.extensionDir, { recursive: true, force: true });
    this.extensionDir = null;
  }

  usageIdentity(): UsageIdentity | null {
    return this.session ? { billing: this.usageBilling, model: this.usageModel } : null;
  }

  /** Each assistant message is one model step, with its own provider, model, tokens and cost. */
  private reportUsage(message: PiAssistantMessage, context: RuntimeAdapterContext): void {
    const usage = message.usage;
    if (!usage || !this.session) return;
    const read = usage.cacheRead ?? 0;
    const write = usage.cacheWrite ?? 0;
    // pi counts input without cache; Kith stores input with cache included.
    const tokens = tokenCounts((usage.input ?? 0) + read + write, usage.output ?? 0, read, write);
    if (!tokens || (!tokens.input && !tokens.output)) return;
    const provider = message.provider ?? null;
    const model = provider && message.model ? `${provider}/${message.model}` : this.usageModel;
    const cost = usage.cost?.total;
    context.emit({
      type: "tokens.reported",
      report: {
        runtime: "pi",
        kind: "turn",
        nativeSessionId: this.session.nativeSessionId,
        reportId: message.responseId ?? `${message.timestamp ?? randomUUID()}`,
        model,
        billing: provider ? piBilling(provider, this.billingRoot) : this.usageBilling,
        tokens,
        costUsd: typeof cost === "number" && cost >= 0 ? cost : null,
      },
    });
  }

  private handleRecord(record: PiRecord): void {
    const context = this.context;
    if (!context) return;
    switch (record.type) {
      case "extension_ui_request":
        void this.handleUiRequest(record, context);
        return;
      case "message_update": {
        const event = record.assistantMessageEvent as
          | { type?: string; delta?: string; contentIndex?: number }
          | undefined;
        if (event?.type === "text_delta" && event.delta)
          context.emit({
            type: "message.delta",
            text: event.delta,
            itemId: `${this.currentTurnId ?? "turn"}:${event.contentIndex ?? 0}`,
          });
        else if (event?.type === "thinking_delta" && event.delta)
          context.emit({ type: "reasoning.delta", text: event.delta });
        return;
      }
      case "message_end": {
        const message = record.message as
          | { role?: string; content?: unknown; stopReason?: string; errorMessage?: string }
          | undefined;
        if (message?.role !== "assistant") return;
        this.reportUsage(record.message as PiAssistantMessage, context);
        if (message.stopReason === "error")
          this.turnError = message.errorMessage ?? "pi model request failed";
        const text = Array.isArray(message.content)
          ? (message.content as Array<{ type?: string; text?: string }>)
              .filter((block) => block.type === "text" && block.text)
              .map((block) => block.text)
              .join("")
          : typeof message.content === "string"
            ? message.content
            : "";
        if (text) context.emit({ type: "message.completed", text, itemId: null });
        return;
      }
      case "tool_execution_start":
        context.emit({
          type: "tool.started",
          tool: toolKind(String(record.toolName)),
          callId: (record.toolCallId as string | undefined) ?? null,
          payload: { name: record.toolName, args: record.args },
        });
        return;
      case "tool_execution_update": {
        // pi's bash tool sends the whole output so far every so often while it runs.
        const partial = record.partialResult as
          | { content?: Array<{ type?: string; text?: string }> }
          | undefined;
        const text = (partial?.content ?? [])
          .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
          .join("");
        const id = record.toolCallId as string | undefined;
        if (id && text)
          context.emit({
            type: "process.output",
            stream: "stdout",
            text: text.slice(-4000),
            payload: { itemId: id, replace: true },
          });
        return;
      }
      case "tool_execution_end":
        context.emit({
          type: "tool.completed",
          tool: toolKind(String(record.toolName)),
          callId: (record.toolCallId as string | undefined) ?? null,
          payload: { name: record.toolName, isError: record.isError === true },
        });
        return;
      case "agent_settled": {
        const turnId = this.currentTurnId;
        if (!turnId) return;
        this.currentTurnId = null;
        if (record.aborted === true || this.interruptRequested) {
          this.interruptRequested = false;
          context.emit({ type: "turn.completed", nativeTurnId: turnId, status: "interrupted" });
        } else if (this.turnError)
          context.emit({
            type: "turn.failed",
            message: this.turnError,
            payload: failurePayload("pi", this.turnError),
          });
        else context.emit({ type: "turn.completed", nativeTurnId: turnId, status: "completed" });
        this.turnError = null;
        return;
      }
      case "extension_error":
        context.emit({
          type: "warning",
          message: `pi extension error: ${String(record.error ?? "unknown")}`,
          payload: record,
        });
        return;
      default:
        return;
    }
  }

  private async handleUiRequest(record: PiRecord, context: RuntimeAdapterContext): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || !record.id) return;
    const method = String(record.method ?? "");
    const title = String(record.title ?? "");
    if (method === "select" && title.startsWith(PI_PERMISSION_MARKER)) {
      let request: { tool: string; input: Record<string, unknown> };
      try {
        request = JSON.parse(title.slice(PI_PERMISSION_MARKER.length));
      } catch {
        rpc.send({ type: "extension_ui_response", id: record.id, value: PI_REJECT });
        return;
      }
      const described = describeTool(request.tool, request.input);
      try {
        const response = await context.requestInteraction({
          nativeRequestId: record.id,
          nativeSessionId: this.session?.nativeSessionId ?? null,
          kind: "permission",
          operation: described.operation,
          resource: described.resource,
          displaySummary: described.summary,
          details: {
            tool: request.tool,
            input: request.input,
            ...described.details,
            sandboxed: this.sandboxed,
          },
          allowedResponses: ["once", "reject"],
        });
        const value = response.response === "once" ? PI_ALLOW_ONCE : PI_REJECT;
        rpc.send({ type: "extension_ui_response", id: record.id, value });
      } catch {
        if (!rpc.exited)
          rpc.send({ type: "extension_ui_response", id: record.id, value: PI_REJECT });
      }
      return;
    }
    // Dialogs from other extensions cannot be shown in Kith; decline them.
    if (["select", "confirm", "input", "editor"].includes(method))
      rpc.send({ type: "extension_ui_response", id: record.id, cancelled: true });
  }
}

function toolKind(name: string): string {
  if (name === "bash") return "command";
  if (name === "edit" || name === "write") return "fileChange";
  return name;
}

export function describeTool(
  tool: string,
  input: Record<string, unknown>,
): {
  operation: string;
  resource: string | null;
  summary: string;
  details: Record<string, unknown>;
} {
  if (tool === "bash") {
    const command = String(input.command ?? "");
    return {
      operation: "command",
      resource: command,
      summary: `Run command: ${command}`,
      details: { command, cwd: null },
    };
  }
  if (tool === "edit" || tool === "write") {
    const file = String(input.path ?? input.file_path ?? "");
    return {
      operation: "file_change",
      resource: file || null,
      summary: `Apply file changes${file ? `: ${file}` : ""}`,
      details: { files: file ? [file] : [] },
    };
  }
  if (["read", "grep", "find", "ls"].includes(tool)) {
    const path = String(input.path ?? input.file_path ?? "");
    return {
      operation: "read",
      resource: path || null,
      summary: `Read ${path || "files"}`,
      details: { paths: path ? [path] : [], searchesTask: tool !== "read" },
    };
  }
  return { operation: tool, resource: null, summary: `Use tool: ${tool}`, details: {} };
}

/** pi names session files with the session id; search the Kith session directory for it. */
interface PiAssistantMessage {
  provider?: string;
  model?: string;
  responseId?: string;
  timestamp?: number;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { total?: number };
  };
}

export function piSessionExists(sessionDir: string, sessionId: string): boolean {
  const walk = (dir: string, depth: number): boolean => {
    if (depth > 3 || !existsSync(dir)) return false;
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (entry.endsWith(".jsonl") && entry.includes(sessionId)) return true;
      try {
        if (statSync(path).isDirectory() && walk(path, depth + 1)) return true;
      } catch {
        /* ignore unreadable entries */
      }
    }
    return false;
  };
  return walk(sessionDir, 0);
}
