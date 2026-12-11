import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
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
import { type KithQuestionsRole, nativeQuestionRefusal } from "@kith/adapter-contract";
import type { PermissionLevel, RuntimeName, RuntimeSelection } from "@kith/contracts";
import { HarnessError, runtimeProviderInfo } from "@kith/contracts";
import type { HarnessConfig } from "../../config.js";
import type { Logger } from "../../logger.js";
import { failurePayload } from "../../orchestration/usage-limit.js";
import { tokenCounts } from "../../services/provider-usage.js";
import { opencodeConfigRoot } from "../../services/runtime-discovery.js";
import { readJsonc } from "../../util/jsonc.js";
import { executableVersion, processStartTimeMs, resolveExecutable } from "../../util/process.js";
import { KITH_VERSION } from "../../version.js";
import { JsonRpcClient } from "../codex/rpc-client.js";
import { opencodeBilling } from "./opencode-billing.js";
import { openCodeEnvironment, openCodeMajor, type openCodeState } from "./opencode-installation.js";
import { opencodeDatabasePath, readAssistantUsage } from "./opencode-messages.js";

/** How to launch one ACP-speaking CLI. */
export interface AcpRuntimeSpec {
  runtime: RuntimeName;
  label: string;
  executables: string[];
  args: string[];
  /**
   * Environment that sets the agent's own permissions for the level (what it still asks reaches
   * Kith), its own web tools are off below Full and, when Kith manages delegation, its sub-agents
   * are off. Runtimes without it run only at Full (not sandboxed yet).
   */
  permissionEnv?: (
    env: NodeJS.ProcessEnv,
    input: {
      permissionLevel?: PermissionLevel;
      managedDelegation?: boolean;
      kithQuestions?: KithQuestionsRole;
      readOnly?: boolean;
      sandbox?: SandboxBinding;
      commandBridgeInvocation?: string | null;
      /** Kith's channel is the `kith` MCP server's tool: allow it, and give read-only roles no shell. */
      commandTool?: boolean;
      /** A page session: the CLI's own folders are Kith's (see AcpAdapterOptions.isolated). */
      isolated?: boolean;
    },
  ) => Record<string, string>;
  /** Takes Kith's command channel as a tool from an MCP server it starts (`commandToolServer`). */
  commandTool?: boolean;
  /** Extra CLI flags for a model / reasoning selection, applied at launch. */
  launchArgs?: (selection: RuntimeSelection) => string[];
  /** Environment variable that points the CLI at a profile-specific config folder. */
  configEnv?: string;
  signInHint: string;
}

const READ_ONLY_MODES = ["plan", "ask", "read-only", "readonly"];

export interface SessionChoice {
  kind: "model" | "effort" | "mode";
  /** Set through `session/set_config_option` when present; otherwise the older set_model/set_mode. */
  configId: string | null;
  values: Array<{ id: string; name: string; description: string | null }>;
}

/**
 * The models, effort levels and modes an agent offers on a new session. ACP agents report them
 * in one of two standard shapes: session config options (`configOptions`, by category) or the
 * older `models.availableModels` / `modes.availableModes` lists.
 */
export function sessionChoices(result: Record<string, unknown> | null | undefined): {
  model: SessionChoice | null;
  effort: SessionChoice | null;
  mode: SessionChoice | null;
} {
  type Option = { value?: string; name?: string; description?: string | null };
  const configOptions = (result?.configOptions ?? []) as Array<{
    id?: string;
    category?: string;
    options?: Option[];
  }>;
  const fromConfig = (category: string, kind: SessionChoice["kind"]): SessionChoice | null => {
    const option = configOptions.find((entry) => entry.category === category && entry.id);
    if (!option) return null;
    return {
      kind,
      configId: option.id!,
      values: (option.options ?? []).flatMap((entry) =>
        entry.value
          ? [
              {
                id: entry.value,
                name: entry.name || entry.value,
                description: entry.description ?? null,
              },
            ]
          : [],
      ),
    };
  };
  const legacyModels = (
    result?.models as
      | {
          availableModels?: Array<{ modelId?: string; name?: string; description?: string | null }>;
        }
      | undefined
  )?.availableModels;
  const legacyModes = (
    result?.modes as
      | { availableModes?: Array<{ id?: string; name?: string; description?: string | null }> }
      | undefined
  )?.availableModes;
  return {
    model:
      fromConfig("model", "model") ??
      (legacyModels
        ? {
            kind: "model",
            configId: null,
            values: legacyModels.flatMap((entry) =>
              entry.modelId
                ? [
                    {
                      id: entry.modelId,
                      name: entry.name || entry.modelId,
                      description: entry.description ?? null,
                    },
                  ]
                : [],
            ),
          }
        : null),
    effort: fromConfig("thought_level", "effort"),
    mode:
      fromConfig("mode", "mode") ??
      (legacyModes
        ? {
            kind: "mode",
            configId: null,
            values: legacyModes.flatMap((entry) =>
              entry.id
                ? [
                    {
                      id: entry.id,
                      name: entry.name || entry.id,
                      description: entry.description ?? null,
                    },
                  ]
                : [],
            ),
          }
        : null),
  };
}

/**
 * The agents your own OpenCode settings define (its config folder's opencode.json(c) and
 * agent/*.md files, and OPENCODE_CONFIG / OPENCODE_CONFIG_DIR), so Kith's permissions are given
 * to each of them too.
 */
export function openCodeGlobalAgents(
  env: NodeJS.ProcessEnv,
  options: { followLinks?: boolean } = {},
): string[] {
  const folders = [
    join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"),
    ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : []),
  ];
  // Read on the host. By default a link is never followed, so no name of a folder a session could
  // not read reaches Kith's settings; a task's OpenCode (the user's own folder, where a dotfile
  // manager may link its agents) follows them, so every agent the CLI loads gets Kith's rules.
  const plain = (entry: string, kind: "file" | "folder") => {
    try {
      const stat = options.followLinks ? statSync(entry) : lstatSync(entry);
      return kind === "file" ? stat.isFile() : stat.isDirectory();
    } catch {
      return false;
    }
  };
  const files = [
    ...folders.flatMap((folder) =>
      ["opencode.json", "opencode.jsonc", "config.json"].map((name) => join(folder, name)),
    ),
    ...(env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : []),
  ];
  const names = new Set<string>();
  for (const file of files) {
    if (!plain(file, "file")) continue;
    const config = readJsonc(file);
    for (const agents of [config?.agent, config?.agents])
      if (agents && typeof agents === "object")
        for (const name of Object.keys(agents)) names.add(name);
  }
  for (const folder of folders)
    for (const sub of ["agent", "agents"]) {
      const dir = join(folder, sub);
      if (!plain(dir, "folder")) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true }))
        if (
          entry.name.endsWith(".md") &&
          (entry.isFile() || (options.followLinks && plain(join(dir, entry.name), "file")))
        )
          names.add(entry.name.slice(0, -3));
    }
  return [...names];
}

/** OpenCode's permission key for the tools of Kith's `kith` MCP server. */
export const KITH_TOOL_PATTERN = "kith_*";

/**
 * OpenCode's own permission map for a level. OpenCode takes the last matching key, so "*" leads:
 * at Ask every tool Kith does not name (an MCP tool) asks Kith; above it they run. Then reads run;
 * its to-do list runs, its question tool runs (denied in a task session: the lead asks in its plan), its loop guard asks Kith; edits and commands ask only
 * at Ask; reaching outside the task asks below Full (Kith's wall answers or asks); its web tools
 * are off below Full; `task` (its sub-agents) is off when Kith manages delegation.
 */
export function openCodePermission(
  level: PermissionLevel,
  managedDelegation: boolean,
  kithQuestions: KithQuestionsRole | null = null,
): Record<string, string> {
  const full = level === "full";
  const change = level === "ask" ? "ask" : "allow";
  return {
    "*": change,
    read: "allow",
    glob: "allow",
    grep: "allow",
    list: "allow",
    todowrite: "allow",
    question: kithQuestions ? "deny" : "allow",
    doom_loop: full ? "allow" : "ask",
    edit: change,
    bash: change,
    external_directory: full ? "allow" : "ask",
    webfetch: full ? "allow" : "deny",
    websearch: full ? "allow" : "deny",
    codesearch: full ? "allow" : "deny",
    ...(managedDelegation ? { task: "deny" } : {}),
  };
}

/**
 * OpenCode's permission map for a read-only session (lead planning turns, helpers), at every
 * level: only its read tools run. No edits, no web tools, no shell but Kith's command channel,
 * which still asks Kith per call; any other tool is denied.
 */
export function openCodeReadOnlyPermission(
  bridgeInvocation: string | null,
  managedDelegation: boolean,
  kithQuestions: KithQuestionsRole | null = null,
): Record<string, string | Record<string, string>> {
  return {
    "*": "deny",
    read: "allow",
    glob: "allow",
    grep: "allow",
    list: "allow",
    todowrite: "allow",
    question: kithQuestions ? "deny" : "allow",
    doom_loop: "ask",
    edit: "deny",
    bash: bridgeInvocation ? { "*": "deny", [`${bridgeInvocation}*`]: "ask" } : "deny",
    // The channel's script lives outside the task folder: Kith answers that read.
    external_directory: "ask",
    webfetch: "deny",
    websearch: "deny",
    codesearch: "deny",
    ...(managedDelegation ? { task: "deny" } : {}),
  };
}

/** Keep Kith's rules authoritative over a native V2 permissions array. */
function openCodeV2Permissions(content: string): string {
  const config = JSON.parse(content);
  const rules = Object.entries(
    config.permission as Record<string, string | Record<string, string>>,
  ).flatMap(([tool, effects]) => {
    const action = tool === "bash" ? "shell" : tool === "task" ? "subagent" : tool;
    return Object.entries(typeof effects === "string" ? { "*": effects } : effects).map(
      ([resource, effect]) => ({ action, resource, effect }),
    );
  });
  // Native agent definitions take precedence over legacy definitions, so retain their settings
  // while replacing their permission rules too.
  const agents = Object.fromEntries(
    [...new Set([...Object.keys(config.agent ?? {}), ...Object.keys(config.agents ?? {})])].map(
      (name) => [name, { ...config.agents?.[name], permissions: rules }],
    ),
  );
  return JSON.stringify({ ...config, permissions: rules, agents });
}

export const ACP_RUNTIMES: Record<
  "copilot" | "cursor" | "antigravity" | "opencode",
  AcpRuntimeSpec
> = {
  // Kith drives every OpenCode version through `opencode acp` over stdio (an HTTP server inside
  // Kith's sandbox would not be reachable).
  opencode: {
    runtime: "opencode",
    label: "OpenCode",
    executables: ["opencode"],
    args: ["acp"],
    commandTool: true,
    // OpenCode reads inline JSON config from OPENCODE_CONFIG_CONTENT. Auto-approve allows only
    // inside Kith's sandbox, and a read-only session lets Kith answer every change.
    permissionEnv: (env, input) => {
      let config: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
          config = parsed as Record<string, unknown>;
      } catch {
        // Unreadable inherited config is replaced rather than guessed at.
      }
      const requested = input.permissionLevel ?? "ask";
      const level =
        !input.readOnly && (requested === "full" || (requested === "workspace" && input.sandbox))
          ? requested
          : "ask";
      const kith = {
        ...(input.readOnly
          ? openCodeReadOnlyPermission(
              input.commandTool ? null : (input.commandBridgeInvocation ?? null),
              input.managedDelegation === true,
              input.kithQuestions ?? null,
            )
          : {
              ...openCodePermission(
                level,
                input.managedDelegation === true,
                input.kithQuestions ?? null,
              ),
              // A page session: OpenCode's webfetch runs in its own process, inside the page
              // sandbox, so a new site raises the page's question like a shell fetch. Its search
              // tools (Exa, on the provider's side) stay off.
              // Never without the sandbox, whose proxy is what makes it ask.
              ...(input.isolated && input.sandbox ? { webfetch: "allow" } : {}),
            }),
        // The `kith` MCP server's tools (OpenCode names them kith_<tool>): Kith's own channel.
        ...(input.commandTool ? { [KITH_TOOL_PATTERN]: "allow" } : {}),
      };
      // An agent's own permission overrides the top level, so every agent gets Kith's too: the
      // built-in ones and any the inherited settings name. Kith's map replaces theirs (merged,
      // a key like "bash*" would loosen it).
      const agents =
        config.agent && typeof config.agent === "object"
          ? (config.agent as Record<string, Record<string, unknown>>)
          : {};
      const names = new Set([
        "build",
        "plan",
        "general",
        "explore",
        ...Object.keys(agents),
        // A page session's config folder holds only Kith's settings (no agents of the user's).
        ...(input.isolated ? [] : openCodeGlobalAgents(env, { followLinks: true })),
      ]);
      return {
        // A project's own opencode.json (which could loosen an agent's permissions) is not read.
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        // A page session reads no Claude Code settings, skills or CLAUDE.md of the user's.
        ...(input.isolated ? { OPENCODE_DISABLE_CLAUDE_CODE: "1" } : {}),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...config,
          permission: kith,
          agent: Object.fromEntries(
            [...names].map((name) => [
              name,
              {
                ...(agents[name] ?? {}),
                permission: kith,
              },
            ]),
          ),
        }),
      };
    },
    signInHint: "Run `opencode auth login`.",
  },
  // Antigravity CLI (agy) replaced Gemini CLI; its official ACP server is `agy acp`.
  antigravity: {
    runtime: "antigravity",
    label: "Antigravity CLI",
    executables: ["agy"],
    args: ["acp"],
    // `agy acp` has no --model flag; the model is chosen over the protocol (session/set_model).
    commandTool: true,
    signInHint: "Run `agy` once to sign in (or `agy acp --login`).",
  },
  copilot: {
    runtime: "copilot",
    label: "GitHub Copilot CLI",
    executables: ["copilot"],
    args: ["--acp", "--stdio"],
    launchArgs: (selection) => {
      const args: string[] = [];
      if (selection.model) args.push("--model", selection.model);
      if (
        selection.reasoningEffort &&
        ["low", "medium", "high", "xhigh", "max"].includes(selection.reasoningEffort)
      )
        args.push("--effort", selection.reasoningEffort);
      return args;
    },
    signInHint: "Run `copilot login`, or configure COPILOT_PROVIDER_* for your own API key.",
  },
  cursor: {
    runtime: "cursor",
    label: "Cursor",
    executables: ["cursor-agent", "agent"],
    args: ["acp"],
    signInHint: `Run \`${runtimeProviderInfo("cursor").signInHint}\`, or set CURSOR_API_KEY.`,
  },
};

export interface AcpAdapterOptions {
  config: HarnessConfig;
  logger: Logger;
  spec: AcpRuntimeSpec;
  profileConfigRoot?: string | null;
  executableOverride?: string | null;
  /** Test seam: OpenCode's session database (default: the user's XDG data folder). */
  opencodeDatabase?: string;
  openCodeState?: ReturnType<typeof openCodeState>;
  openCodeVersion?: string | undefined;
  requireOpenCodeMajor?: boolean;
  /**
   * A page session: the CLI runs in Kith's page home (its own folders hold only Kith's settings)
   * and reads nothing else of the user's (OpenCode: no Claude Code settings).
   */
  isolated?: boolean;
}

/**
 * A call of one of the `kith` MCP server's tools (`names`: kith_command, or a page session's
 * submit_page and request_library), however the agent names it (kith_kith_command,
 * mcp__kith__kith_command, Antigravity's "Run mcp_kith_kith_command").
 */
export function isKithTool(
  info: { name?: string; title?: string },
  names: readonly string[] = ["kith_command"],
): boolean {
  return [info.name, info.title].some(
    (value) =>
      typeof value === "string" &&
      names.some((name) =>
        new RegExp(`(^|\\s)(mcp_{1,2})?kith(_{1,2}|\\/|: ?)${name}$`).test(value.trim()),
      ),
  );
}

interface ToolInfo {
  kind?: string;
  title?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: Array<{ path?: string }>;
  /** The tool's own name (the first title, e.g. OpenCode's "bash"); later titles describe the call. */
  name?: string;
}

interface PermissionOption {
  optionId: string;
  kind?: string;
}

const MUTATING_KINDS = new Set(["edit", "delete", "move"]);

export class AcpAdapter implements AgentRuntimeAdapter {
  readonly runtime: RuntimeName;
  /** This session has Kith's channel as the `kith` MCP server's tool. */
  private kithTool = false;
  private kithToolNames: string[] = [];
  private client: JsonRpcClient | null = null;
  private session: NativeSession | null = null;
  private context: RuntimeAdapterContext | null = null;
  private currentTurnId: string | null = null;
  private turnText = "";
  private replaying = false;
  /** Kith's instructions, put at the head of a new session's first prompt. */
  private firstPromptHead: string | null = null;
  private readOnly = false;
  /** A task session: Cursor's ask_question is skipped with a pointer to the plan's questions. */
  private kithQuestions: KithQuestionsRole | null = null;
  private sandboxed = false;
  private bridge: string | null = null;
  private tools = new Map<string, ToolInfo>();
  private pendingPermissions = new Set<() => void>();
  /**
   * Permission requests asked so far. One tool call can ask more than once (OpenCode's shell
   * tool asks for an outside folder, then for the command), so each request gets its own id.
   */
  private permissionRequests = 0;
  /** OpenCode usage: the model Kith selected (null when it could not), and its billing. */
  private usageModel: string | null = null;
  private usageBilling: RuntimeBilling = "unknown";
  /** OpenCode's running session cost, to take each turn's share from it. */
  private sessionCost: number | null = null;
  private turnCost: number | null = null;
  /** OpenCode messages created from here on belong to this process's work. */
  private usageSince = 0;

  constructor(private readonly options: AcpAdapterOptions) {
    this.runtime = options.spec.runtime;
  }

  /** Kith's command channel reaches it as a tool (an MCP server it starts), not a shell command. */
  get supportsCommandTool(): boolean {
    return this.options.spec.commandTool === true;
  }

  async createSession(
    input: SessionStartInput,
    context: RuntimeAdapterContext,
  ): Promise<NativeSession> {
    const { spec } = this.options;
    const envOverride = process.env[`KITH_${spec.runtime.toUpperCase()}_EXECUTABLE`] ?? null;
    let executable: string | null = null;
    for (const name of spec.executables) {
      executable = resolveExecutable(name, this.options.executableOverride ?? envOverride);
      if (executable) break;
    }
    if (!executable)
      throw new HarnessError("PROFILE_NOT_AUTHENTICATED", `${spec.label} executable not found.`);
    if (input.resumeSession && input.resumeSession.cwd !== input.cwd)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        `Saved ${spec.label} context belongs to a different workspace.`,
      );
    if (
      this.options.requireOpenCodeMajor &&
      this.options.openCodeVersion !== openCodeMajor(await executableVersion(executable))
    )
      throw new HarnessError(
        "RUNTIME_CAPABILITY_UNAVAILABLE",
        "This OpenCode executable changed major version. Select its original binary or add the new one as a separate installation.",
      );
    this.context = context;
    this.readOnly = input.readOnly === true;
    this.kithQuestions = input.kithQuestions ?? null;
    this.sandboxed = Boolean(input.sandbox);
    const toolServer =
      spec.commandTool && input.commandTool && input.commandToolServer
        ? { tool: input.commandTool, server: input.commandToolServer }
        : null;
    // With the channel as a tool, a read-only session has no shell at all.
    this.bridge = toolServer ? null : (input.commandBridgeInvocation ?? null);
    this.kithTool = !!toolServer;
    // The tool server offers the command tool, or (a page session) its tools by name.
    this.kithToolNames = toolServer
      ? [toolServer.tool.name, ...(input.moreCommandTools ?? []).map((tool) => tool.name)]
      : [];

    const env = this.options.openCodeState
      ? openCodeEnvironment(this.options.openCodeState)
      : { ...process.env };
    if (spec.configEnv && this.options.profileConfigRoot)
      env[spec.configEnv] = this.options.profileConfigRoot;
    if (spec.permissionEnv)
      Object.assign(
        env,
        spec.permissionEnv(env, {
          ...input,
          commandTool: !!toolServer,
          isolated: this.options.isolated === true,
        }),
      );
    if (this.options.openCodeVersion === "2" && env.OPENCODE_CONFIG_CONTENT)
      env.OPENCODE_CONFIG_CONTENT = openCodeV2Permissions(env.OPENCODE_CONFIG_CONTENT);
    const client = new JsonRpcClient({
      executable,
      args: [...spec.args, ...(spec.launchArgs?.(input.selection) ?? [])],
      cwd: input.cwd,
      env,
      jsonrpc: true,
      requestTimeoutMs: 60000,
      sandbox: input.sandbox,
      onSpawn: (pid) => context.onProcessSpawned?.(pid, processStartTimeMs(pid) ?? Date.now()),
      onStderr: (line) => this.options.logger.debug(`${spec.runtime} stderr`, { line }),
      logger: this.options.logger,
      onExit: (info) => {
        context.onProcessExited?.({ exitCode: info.code, signal: info.signal });
        if (this.currentTurnId && this.client) {
          this.currentTurnId = null;
          this.context?.emit({
            type: "turn.failed",
            message: `${spec.label} exited unexpectedly (${info.code ?? info.signal ?? "unknown"})`,
          });
        }
      },
    });
    this.client = client;
    client.setServerRequestHandler((method, params) => this.handleAgentRequest(method, params));
    client.onNotification((method, params) => this.handleNotification(method, params));
    client.start();

    try {
      const init = await client.request<{
        agentCapabilities?: { loadSession?: boolean };
        authMethods?: Array<{ id: string; name?: string }>;
      }>("initialize", {
        protocolVersion: 1,
        // Sandboxed, the agent reads and writes files itself, inside the sandbox; Kith's process
        // (outside it) must not do it on the agent's behalf.
        clientCapabilities: {
          fs: { readTextFile: !this.sandboxed, writeTextFile: !this.sandboxed },
          terminal: false,
        },
        clientInfo: { name: "kith-crew", title: "Kith Crew", version: KITH_VERSION },
      });
      const authNames = (init.authMethods ?? []).map((method) => method.name ?? method.id);
      const sessionParams = {
        cwd: input.cwd,
        mcpServers: toolServer
          ? [
              {
                name: "kith",
                command: toolServer.server.command,
                args: toolServer.server.args,
                env: [
                  { name: "KITH_TOOL_DESCRIPTION", value: toolServer.tool.description },
                  ...Object.entries(toolServer.server.env ?? {}).map(([name, value]) => ({
                    name,
                    value,
                  })),
                ],
              },
            ]
          : [],
      };
      let sessionId: string | null = null;
      let resumed = false;
      let sessionResult: Record<string, unknown> = {};
      if (input.resumeSession && init.agentCapabilities?.loadSession) {
        this.replaying = true;
        try {
          sessionResult =
            (await client.request<Record<string, unknown>>("session/load", {
              ...sessionParams,
              sessionId: input.resumeSession.nativeSessionId,
            })) ?? {};
          sessionId = input.resumeSession.nativeSessionId;
          resumed = true;
        } catch {
          context.emit({
            type: "warning",
            message: `Saved ${spec.label} context is unavailable; continuing from Kith's persisted handoff in a fresh context.`,
          });
        } finally {
          this.replaying = false;
        }
      } else if (input.resumeSession)
        context.emit({
          type: "warning",
          message: `${spec.label} cannot reload sessions; continuing from Kith's persisted handoff in a fresh context.`,
        });
      if (!sessionId) {
        try {
          sessionResult = await client.request<Record<string, unknown>>(
            "session/new",
            sessionParams,
          );
        } catch (error) {
          throw authError(error, spec, authNames);
        }
        sessionId = String(sessionResult.sessionId ?? "");
        if (!sessionId)
          throw new HarnessError("INTERNAL_ERROR", `${spec.label} did not return a session id.`);
      }
      await this.applySessionOptions(client, sessionId, sessionResult, input);
      this.session = { nativeSessionId: sessionId, nativeThreadId: sessionId, cwd: input.cwd };
      this.usageSince = Date.now() - 1000;
      this.firstPromptHead = resumed ? null : input.developerInstructions?.trim() || null;
      context.emit({
        type: "session.created",
        nativeSessionId: sessionId,
        nativeThreadId: sessionId,
        payload: { model: input.selection.model ?? null, resumed },
      });
      return this.session;
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  /** Model, effort and read-only mode, when the agent advertises them on the session. */
  private async applySessionOptions(
    client: JsonRpcClient,
    sessionId: string,
    result: Record<string, unknown>,
    input: SessionStartInput,
  ): Promise<void> {
    const choices = sessionChoices(result);
    const warn = (what: string) => (error: unknown) =>
      this.context?.emit({
        type: "warning",
        message: `Could not select ${what}: ${String(error)}`,
      });
    const set = (choice: SessionChoice, value: string) =>
      choice.configId
        ? client.request("session/set_config_option", {
            sessionId,
            configId: choice.configId,
            value,
          })
        : choice.kind === "model"
          ? client.request("session/set_model", { sessionId, modelId: value })
          : client.request("session/set_mode", { sessionId, modeId: value });
    const wanted = input.selection.model;
    this.usageModel = null;
    if (wanted && choices.model?.values.some((entry) => entry.id === wanted))
      await set(choices.model, wanted)
        .then(() => {
          this.usageModel = wanted;
        })
        .catch(warn(`model ${wanted}`));
    // Billing follows the model's own source (subscription, metered API, local server).
    this.usageBilling =
      this.runtime === "opencode"
        ? opencodeBilling(
            this.usageModel,
            this.options.profileConfigRoot ?? opencodeConfigRoot(this.options.config),
          )
        : "unknown";
    const effort = input.selection.reasoningEffort;
    if (effort && choices.effort?.values.some((entry) => entry.id === effort))
      await set(choices.effort, effort).catch(warn(`effort ${effort}`));
    if (this.readOnly && choices.mode) {
      const readOnlyMode = choices.mode.values.find((mode) => READ_ONLY_MODES.includes(mode.id));
      if (readOnlyMode) await set(choices.mode, readOnlyMode.id).catch(() => {});
    }
  }

  async startTurn(input: TurnInput, context: RuntimeAdapterContext): Promise<void> {
    const client = this.client;
    const session = this.session;
    if (!client || !session)
      throw new HarnessError(
        "RUNTIME_CAPABILITY_UNAVAILABLE",
        `${this.options.spec.label} session is not initialized.`,
      );
    this.context = context;
    const turnId = input.turnId ?? crypto.randomUUID();
    this.currentTurnId = turnId;
    this.turnText = "";
    this.turnCost = null;
    context.emit({ type: "turn.started", nativeTurnId: turnId });
    const text = this.firstPromptHead ? `${this.firstPromptHead}\n\n${input.text}` : input.text;
    this.firstPromptHead = null;
    client
      .request<{ stopReason?: string; usage?: Record<string, unknown> }>(
        "session/prompt",
        { sessionId: session.nativeSessionId, prompt: [{ type: "text", text }] },
        24 * 60 * 60 * 1000,
      )
      .then((result) => {
        this.reportUsage(turnId, session.nativeSessionId, result?.usage, context);
        this.finishTurn(turnId, result?.stopReason ?? "end_turn");
      })
      .catch((error) =>
        this.failTurn(turnId, String(error instanceof Error ? error.message : error)),
      );
  }

  private openCodeDatabase(): string {
    return (
      this.options.opencodeDatabase ??
      this.options.openCodeState?.database ??
      opencodeDatabasePath()
    );
  }

  /**
   * OpenCode usage after a turn. Its stored assistant messages are the full record: one per model
   * step, each with its own model, tokens and cost, so tool-using turns and model switches count
   * correctly; a message id is reported once however often it is read. ACP's prompt-response
   * `usage` (the last step only) is the fallback when the store can't be read.
   */
  private reportUsage(
    turnId: string,
    sessionId: string,
    usage: Record<string, unknown> | undefined,
    context: RuntimeAdapterContext,
  ): void {
    if (this.runtime !== "opencode") return;
    const configRoot = this.options.profileConfigRoot ?? opencodeConfigRoot(this.options.config);
    const messages = readAssistantUsage(this.openCodeDatabase(), sessionId, this.usageSince);
    if (messages) {
      for (const message of messages) {
        const model = message.model ?? this.usageModel;
        context.emit({
          type: "tokens.reported",
          report: {
            runtime: "opencode",
            kind: "turn",
            nativeSessionId: sessionId,
            reportId: message.id,
            model,
            billing: opencodeBilling(model, configRoot),
            tokens: message.tokens,
            costUsd: message.cost,
          },
        });
      }
      return;
    }
    this.reportPromptUsage(turnId, sessionId, usage, context);
  }

  private reportPromptUsage(
    turnId: string,
    sessionId: string,
    usage: Record<string, unknown> | undefined,
    context: RuntimeAdapterContext,
  ): void {
    if (this.runtime !== "opencode" || !usage) return;
    const cacheRead = typeof usage.cachedReadTokens === "number" ? usage.cachedReadTokens : 0;
    const cacheWrite = typeof usage.cachedWriteTokens === "number" ? usage.cachedWriteTokens : 0;
    const input = typeof usage.inputTokens === "number" ? usage.inputTokens : null;
    const output = typeof usage.outputTokens === "number" ? usage.outputTokens : null;
    const total = typeof usage.totalTokens === "number" ? usage.totalTokens : null;
    // Kith stores input with cache reads and writes included. When totalTokens counts the cached
    // tokens on top of inputTokens, inputTokens left them out, so add them back.
    const cacheOutside =
      input !== null &&
      output !== null &&
      total !== null &&
      cacheRead + cacheWrite > 0 &&
      total >= input + output + cacheRead + cacheWrite;
    const tokens = tokenCounts(
      input === null ? null : cacheOutside ? input + cacheRead + cacheWrite : input,
      output,
      cacheRead,
      cacheWrite,
    );
    if (!tokens) return;
    context.emit({
      type: "tokens.reported",
      report: {
        runtime: "opencode",
        kind: "turn",
        nativeSessionId: sessionId,
        reportId: turnId,
        model: this.usageModel,
        billing: this.usageBilling,
        tokens,
        costUsd: this.turnCost,
      },
    });
  }

  usageIdentity(): UsageIdentity | null {
    return this.session && this.runtime === "opencode"
      ? { billing: this.usageBilling, model: this.usageModel }
      : null;
  }

  private finishTurn(turnId: string, stopReason: string): void {
    if (this.currentTurnId !== turnId) return;
    this.currentTurnId = null;
    const context = this.context;
    if (!context) return;
    if (this.turnText)
      context.emit({ type: "message.completed", text: this.turnText, itemId: turnId });
    if (stopReason === "end_turn")
      context.emit({ type: "turn.completed", nativeTurnId: turnId, status: "completed" });
    else if (stopReason === "cancelled")
      context.emit({ type: "turn.completed", nativeTurnId: turnId, status: "interrupted" });
    else
      context.emit({
        type: "turn.failed",
        message: `${this.options.spec.label} stopped: ${stopReason}`,
        payload: { stopReason },
      });
  }

  private failTurn(turnId: string, message: string): void {
    if (this.currentTurnId !== turnId) return;
    // A failed turn can still have spent tokens on its earlier steps.
    if (this.context && this.session)
      this.reportUsage(turnId, this.session.nativeSessionId, undefined, this.context);
    this.currentTurnId = null;
    this.context?.emit({ type: "turn.failed", message, payload: failurePayload("acp", message) });
  }

  async interrupt(): Promise<void> {
    if (!this.client || !this.session || !this.currentTurnId) return;
    for (const cancel of this.pendingPermissions) cancel();
    this.pendingPermissions.clear();
    this.client.notify("session/cancel", { sessionId: this.session.nativeSessionId });
  }

  async resume(session: NativeSession, context: RuntimeAdapterContext): Promise<ResumeResult> {
    if (!this.client?.running)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        `${this.options.spec.label} process is no longer running.`,
      );
    if (this.session?.nativeSessionId !== session.nativeSessionId)
      throw new HarnessError(
        "RECOVERY_REQUIRES_ATTENTION",
        `Running ${this.options.spec.label} process belongs to a different session.`,
      );
    this.context = context;
    return { resumed: true, session: this.session, messages: [] };
  }

  async dispose(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.session = null;
    this.currentTurnId = null;
    for (const cancel of this.pendingPermissions) cancel();
    this.pendingPermissions.clear();
    await client?.stop().catch(() => {});
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== "session/update" || this.replaying) return;
    const context = this.context;
    const update = (params as { update?: Record<string, unknown> } | undefined)?.update;
    if (!context || !update) return;
    const content = update.content as { type?: string; text?: string } | undefined;
    switch (update.sessionUpdate) {
      case "usage_update": {
        // OpenCode's cost is a running total for the session; a turn's share is the change.
        const amount = (update.cost as { amount?: unknown } | undefined)?.amount;
        if (typeof amount === "number" && amount >= 0) {
          if (this.sessionCost !== null && amount >= this.sessionCost)
            this.turnCost = (this.turnCost ?? 0) + (amount - this.sessionCost);
          this.sessionCost = amount;
        }
        break;
      }
      case "agent_message_chunk":
        if (content?.type === "text" && content.text) {
          this.turnText += content.text;
          context.emit({
            type: "message.delta",
            text: content.text,
            itemId: (update.messageId as string | undefined) ?? this.currentTurnId,
          });
        }
        return;
      case "agent_thought_chunk":
        if (content?.type === "text" && content.text)
          context.emit({ type: "reasoning.delta", text: content.text });
        return;
      case "tool_call":
      case "tool_call_update": {
        const id = String(update.toolCallId ?? "");
        const known = this.tools.get(id);
        const info: ToolInfo = {
          ...known,
          ...stripNullish(update),
          name: known ? known.name : (update.title as string | undefined),
        } as ToolInfo;
        this.tools.set(id, info);
        if (!known)
          context.emit({
            type: "tool.started",
            tool: toolKind(info.kind),
            callId: id || null,
            payload: toolPayload(info),
          });
        else if (
          id &&
          update.rawInput &&
          JSON.stringify(known.rawInput) !== JSON.stringify(info.rawInput)
        )
          context.emit({
            type: "tool.updated",
            tool: toolKind(info.kind),
            callId: id,
            payload: toolPayload(info),
          });
        // A call can arrive already finished, and "cancelled" ends it too.
        const status = update.status as string | undefined;
        // Output so far while the call runs (providers that send it mid-call): the whole text
        // each time, so it replaces what was shown.
        if (
          known &&
          id &&
          status !== "completed" &&
          status !== "failed" &&
          status !== "cancelled"
        ) {
          const now = liveOutput(info);
          if (now && now !== liveOutput(known))
            context.emit({
              type: "process.output",
              stream: "stdout",
              text: now,
              payload: { itemId: id, replace: true },
            });
        }
        if (status === "completed" || status === "failed" || status === "cancelled") {
          context.emit({
            type: "tool.completed",
            tool: toolKind(info.kind),
            callId: id || null,
            payload: {
              ...toolPayload(info),
              status,
              isError: status !== "completed",
              output: toolOutput(info),
              exitCode: toolExit(info),
            },
          });
          this.tools.delete(id);
        }
        return;
      }
      default:
        return;
    }
  }

  private async handleAgentRequest(method: string, params: unknown): Promise<unknown> {
    const body = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "session/request_permission":
        return this.handlePermission(body);
      case "fs/read_text_file": {
        if (this.sandboxed) throw new Error("File access goes through the agent's own tools.");
        const path = this.confine(String(body.path ?? ""));
        const text = readFileSync(path, "utf8");
        const line = typeof body.line === "number" ? Math.max(1, body.line) : null;
        const limit = typeof body.limit === "number" ? body.limit : null;
        if (line === null && limit === null) return { content: text };
        const lines = text.split("\n");
        const start = (line ?? 1) - 1;
        return { content: lines.slice(start, limit ? start + limit : undefined).join("\n") };
      }
      case "fs/write_text_file": {
        if (this.sandboxed) throw new Error("File access goes through the agent's own tools.");
        if (this.readOnly) throw new Error("This session is read-only.");
        const path = this.confine(String(body.path ?? ""));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, String(body.content ?? ""));
        return null;
      }
      // Cursor blocks on these until answered; Kith handles questions and plans itself.
      case "cursor/ask_question":
        return {
          outcome: "skipped",
          reason: this.kithQuestions
            ? nativeQuestionRefusal(this.kithQuestions)
            : "Kith handles questions through its own workflow.",
        };
      case "cursor/create_plan":
        return { outcome: "rejected", reason: "Kith manages plans through its own workflow." };
      default:
        throw new Error(`Unsupported request: ${method}`);
    }
  }

  /** Keep agent file access inside the session workspace. */
  private confine(path: string): string {
    const root = this.session?.cwd;
    if (!root || !isAbsolute(path))
      throw new Error("Path must be absolute and inside the workspace.");
    const resolved = resolve(path);
    // Resolve symlinks through the nearest existing ancestor so new files and folders work.
    let existing = resolved;
    while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
    const real = resolve(realpathSync(existing), relative(existing, resolved));
    const base = realpathSync(root);
    const rel = relative(base, real);
    if (rel.startsWith("..") || isAbsolute(rel))
      throw new Error(`Access outside the workspace is not allowed: ${path}`);
    return real;
  }

  private async handlePermission(body: Record<string, unknown>): Promise<unknown> {
    const options = (body.options as PermissionOption[] | undefined) ?? [];
    const toolCall = (body.toolCall ?? {}) as ToolInfo & { toolCallId?: string };
    const info: ToolInfo = {
      ...(this.tools.get(String(toolCall.toolCallId)) ?? {}),
      ...stripNullish(toolCall),
    };
    const pick = (...kinds: string[]) =>
      kinds.map((kind) => options.find((option) => option.kind === kind)).find(Boolean);
    const reject = () => {
      const option = pick("reject_once", "reject_always");
      return option
        ? { outcome: { outcome: "selected", optionId: option.optionId } }
        : { outcome: { outcome: "cancelled" } };
    };
    // Kith's own channel (the `kith` MCP server's tool) needs no approval from Kith.
    if (this.kithTool && isKithTool(info, this.kithToolNames)) {
      const allow = pick("allow_once", "allow_always");
      if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    const described = describeTool(info);
    // Read-only sessions never edit; shell is only for Kith's command bridge.
    if (this.readOnly && MUTATING_KINDS.has(String(info.kind))) return reject();
    if (this.readOnly && info.kind === "execute" && !this.bridge) return reject();
    const context = this.context;
    if (!context) return reject();

    let cancel: (() => void) | null = null;
    const cancelled = new Promise<"cancelled">((resolveCancel) => {
      cancel = () => resolveCancel("cancelled");
      this.pendingPermissions.add(cancel);
    });
    const answer = await Promise.race([
      context.requestInteraction({
        nativeRequestId: `${toolCall.toolCallId ?? crypto.randomUUID()}#${++this.permissionRequests}`,
        nativeSessionId: this.session?.nativeSessionId ?? null,
        kind: "permission",
        operation: described.operation,
        resource: described.resource,
        displaySummary: described.summary,
        details: {
          tool: info.title ?? null,
          kind: info.kind ?? null,
          input: info.rawInput ?? null,
          ...described.details,
          sandboxed: this.sandboxed,
        },
        allowedResponses: ["once", "always", "reject"],
      }),
      cancelled,
    ]).finally(() => {
      if (cancel) this.pendingPermissions.delete(cancel);
    });
    if (answer === "cancelled") return { outcome: { outcome: "cancelled" } };
    const option =
      answer.response === "once"
        ? pick("allow_once", "allow_always")
        : answer.response === "always"
          ? pick("allow_always", "allow_once")
          : null;
    return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : reject();
  }
}

function stripNullish<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined),
  ) as Partial<T>;
}

/**
 * The shape every runtime's tool events share: the tool's name, what it was asked to do
 * (`input`), a human title and the files it touched. ACP sends the input on a later
 * tool_call_update, so the completed event carries everything known by then.
 */
function toolPayload(info: ToolInfo): Record<string, unknown> {
  const files = (info.locations ?? []).flatMap((location) =>
    location.path ? [location.path] : [],
  );
  return {
    name: info.name ?? info.title ?? info.kind ?? "tool",
    title: info.title ?? null,
    kind: info.kind ?? null,
    input: info.rawInput && typeof info.rawInput === "object" ? info.rawInput : {},
    // A command's location is just its working folder.
    ...(files.length && info.kind !== "execute" ? { files } : {}),
  };
}

/** A tool's text result, from ACP rawOutput or content blocks (trimmed for the event log). */
function toolOutput(info: ToolInfo): string | null {
  const raw = info.rawOutput as Record<string, unknown> | string | undefined;
  let text: string | null = typeof raw === "string" ? raw : null;
  if (!text && raw && typeof raw === "object") {
    const value = raw.output ?? raw.error ?? raw.stdout;
    if (typeof value === "string") text = value;
  }
  if (!text && Array.isArray(info.content))
    text =
      (info.content as Array<{ content?: { type?: string; text?: string } }>)
        .map((block) => (block.content?.type === "text" ? (block.content.text ?? "") : ""))
        .join("\n") || null;
  return text ? text.slice(0, 4000) : null;
}

/** A running call's output so far: its result fields, or a progress field some providers use. */
function liveOutput(info: ToolInfo): string | null {
  const meta = (info.rawOutput as { metadata?: { output?: unknown } } | undefined)?.metadata;
  const text = toolOutput(info) ?? (typeof meta?.output === "string" ? meta.output : null);
  return text ? text.slice(-4000) : null;
}

function toolExit(info: ToolInfo): number | null {
  const meta = (info.rawOutput as { metadata?: { exit?: unknown } } | undefined)?.metadata;
  return typeof meta?.exit === "number" ? meta.exit : null;
}

function toolKind(kind: string | undefined): string {
  if (kind === "execute") return "command";
  if (kind && MUTATING_KINDS.has(kind)) return "fileChange";
  return kind ?? "tool";
}

export function describeTool(info: ToolInfo): {
  operation: string;
  resource: string | null;
  summary: string;
  details: Record<string, unknown>;
} {
  const input = (info.rawInput ?? {}) as Record<string, unknown>;
  const files = (info.locations ?? []).flatMap((location) =>
    location.path ? [location.path] : [],
  );
  if (info.kind === "execute") {
    const raw = input.command ?? input.cmd;
    const command = Array.isArray(raw) ? raw.join(" ") : String(raw ?? info.title ?? "");
    return {
      operation: "command",
      resource: command,
      summary: `Run command: ${command}`,
      details: { command, commandArgv: Array.isArray(raw) ? raw : null, cwd: null },
    };
  }
  // OpenCode's question for paths outside the session's folder (its external_directory
  // permission): kind "other" with the folder as parentDir (file tools) or the folders as
  // directories (a shell command, with the command). Kith asks it as a folder question.
  const outside =
    typeof input.parentDir === "string" && input.parentDir
      ? [input.parentDir]
      : Array.isArray(input.directories)
        ? input.directories.filter((entry): entry is string => typeof entry === "string" && !!entry)
        : [];
  if ((info.kind ?? "other") === "other" && outside.length) {
    const folders = outside.join(", ");
    return {
      operation: "external_directory",
      resource: folders,
      summary: `Access outside the workspace: ${folders}`,
      details: { patterns: outside, files },
    };
  }
  if (info.kind && MUTATING_KINDS.has(info.kind)) {
    const file = files[0] ?? String(input.path ?? input.file_path ?? "");
    return {
      operation: "file_change",
      resource: file || null,
      summary: `${info.title ?? "Apply file changes"}`,
      details: { files: files.length ? files : file ? [file] : [] },
    };
  }
  return {
    operation: info.kind ?? "tool",
    resource: files[0] ?? null,
    summary: info.title ?? `Use tool: ${info.kind ?? "unknown"}`,
    // A search with no location searches the session's folder.
    details: { files, searchesTask: info.kind === "search" },
  };
}

function authError(error: unknown, spec: AcpRuntimeSpec, methods: string[]): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/auth|login|api key|credential|not configured/i.test(message))
    return new HarnessError(
      "PROFILE_NOT_AUTHENTICATED",
      `${spec.label} is not signed in (${message}). ${spec.signInHint}${
        methods.length ? ` Available sign-in methods: ${methods.join(", ")}.` : ""
      }`,
    );
  return error instanceof Error ? error : new Error(message);
}
