import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ModelOption,
  ProviderLogin,
  RuntimeAccount,
  RuntimeCapabilities,
  RuntimeInstallation,
  RuntimeInventory,
  RuntimeName,
} from "@kith/contracts";
import { isOfferedRuntime, runtimeProviderInfo } from "@kith/contracts";
import { ACP_RUNTIMES, sessionChoices } from "../adapters/acp/acp-adapter.js";
import {
  openCodeAuthArgs,
  openCodeMajor,
  type PinnedOpenCode,
} from "../adapters/acp/opencode-installation.js";
import { JsonRpcClient } from "../adapters/codex/rpc-client.js";
import type { HarnessConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { opensLocalPorts } from "../sandbox/sandbox-manager.js";
import { executableVersion, resolveExecutable, runCommand } from "../util/process.js";
import { KITH_VERSION } from "../version.js";
import { claudeTokenLogin, readClaudeToken } from "./claude-token.js";

const UNKNOWN_ACCOUNT: RuntimeAccount = {
  state: "unknown",
  identity: null,
  detail: null,
  logins: [],
};

/** Words CLIs use when a request failed because there is no working login. */
const AUTH_ERROR = /auth|sign.?in|log.?in|credential|unauthori[sz]ed|api.?key|expired|401|403/i;

export function isAuthError(message: string): boolean {
  return AUTH_ERROR.test(message);
}

const ESC = String.fromCharCode(27);

/**
 * Logins OpenCode knows about, from `opencode auth list`. It prints a "Credentials" box
 * (stored logins) and an "Environment" box (API keys from variables); each entry is
 * "●  <name> <grey detail>". Names and variable names only; secrets are never read.
 */
export function parseOpenCodeLogins(output: string): ProviderLogin[] {
  const logins: ProviderLogin[] = [];
  let section: "stored" | "api-key" = "stored";
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    const plain = line
      .split(ESC)
      .join("")
      .replace(/\[[0-9;]*m/g, "");
    const v2 = plain.match(/^(.+?)\s{2,}(.+?)\s{2,}(environment|stored|credential)$/i);
    if (v2) {
      const [, name, detail, origin] = v2;
      const source = origin!.toLowerCase() === "environment" ? "api-key" : "stored";
      logins.push({
        name: name!.trim(),
        source,
        variable: source === "api-key" && /^[A-Z][A-Z0-9_]+$/.test(detail!) ? detail! : null,
      });
      continue;
    }
    if (/^┌\s+Environment/.test(plain)) section = "api-key";
    else if (/^┌\s+Credentials/.test(plain)) section = "stored";
    const match = /^[●•]\s+(.+)/.exec(line);
    if (!match?.[1]) continue;
    const [name, ...rest] = match[1].split(ESC);
    const detail = rest
      .join("")
      .replace(/^\[[0-9;]*m/, "")
      .trim();
    if (!name?.trim()) continue;
    logins.push({
      name: name.trim(),
      source: section,
      variable: section === "api-key" && /^[A-Z][A-Z0-9_]+$/.test(detail) ? detail : null,
    });
  }
  return logins.filter(
    (login, index) => logins.findIndex((other) => other.name === login.name) === index,
  );
}

async function openCodeLogins(
  executable: string,
  version: string | null,
  env?: NodeJS.ProcessEnv,
): Promise<ProviderLogin[] | null> {
  const result = await runCommand(executable, openCodeAuthArgs("list", version), {
    timeoutMs: 15000,
    ...(env ? { env } : {}),
  }).catch(() => null);
  if (result?.code !== 0) return null;
  return parseOpenCodeLogins(result.stdout);
}

/** Provider ids pi has a stored login for (the keys of its auth.json; secrets are not read out). */
function piStoredLogins(configRoot: string | null): Set<string> {
  if (!configRoot) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(join(configRoot, "auth.json"), "utf8")) as unknown;
    return new Set(parsed && typeof parsed === "object" ? Object.keys(parsed) : []);
  } catch {
    return new Set();
  }
}

interface ClaudeAuthStatus {
  loggedIn?: boolean;
  authMethod?: string;
  email?: string | null;
  orgName?: string | null;
  subscriptionType?: string | null;
}

/** Turn `claude auth status --json` output into an account. */
export function claudeAccount(output: string): RuntimeAccount | null {
  let status: ClaudeAuthStatus;
  try {
    status = JSON.parse(output) as ClaudeAuthStatus;
  } catch {
    return null;
  }
  if (typeof status.loggedIn !== "boolean") return null;
  if (!status.loggedIn)
    return {
      state: "signed-out",
      identity: null,
      detail: "Claude Code is not signed in.",
      logins: [],
    };
  const identity =
    [status.email, status.subscriptionType ? `${status.subscriptionType} plan` : null]
      .filter(Boolean)
      .join(" · ") ||
    (status.authMethod === "api_key" || status.authMethod === "apiKey" ? "API key" : null);
  return { state: "signed-in", identity, detail: null, logins: [] };
}

const UNAVAILABLE_CAPABILITIES: RuntimeCapabilities = {
  streaming: false,
  interactivePermissions: false,
  interactiveQuestions: false,
  followUpTurns: false,
  resumeSession: false,
  modelDiscovery: false,
  accountIdentityDiscovery: false,
  resourceUsageEvents: false,
};

function unavailable(
  runtime: RuntimeName,
  message: string,
  executablePath: string | null,
  version: string | null,
  configRoot: string | null,
): RuntimeInstallation {
  return {
    runtime,
    available: false,
    executablePath,
    version,
    configRoot,
    status: "unavailable",
    capabilities: UNAVAILABLE_CAPABILITIES,
    models: [],
    account: UNKNOWN_ACCOUNT,
    diagnostics: [message],
    discoveredAt: new Date().toISOString(),
  };
}

export function codexConfigRoot(config: HarnessConfig): string {
  return config.codexConfigRoot ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

export function opencodeConfigRoot(config: HarnessConfig): string {
  if (config.opencodeConfigRoot) return config.opencodeConfigRoot;
  const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(xdg, "opencode");
}

export function runtimeConfigRoot(runtime: RuntimeName, config: HarnessConfig): string | null {
  switch (runtime) {
    case "codex":
      return codexConfigRoot(config);
    case "opencode":
      return opencodeConfigRoot(config);
    case "claude":
      return process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
    case "cursor":
      return process.env.CURSOR_CONFIG_DIR?.trim() || join(homedir(), ".cursor");
    case "pi":
      return process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
    case "copilot":
      return process.env.COPILOT_HOME?.trim() || join(homedir(), ".copilot");
    case "antigravity":
      return join(homedir(), ".antigravity");
  }
}

interface CodexModelList {
  data?: Array<{
    id: string;
    model?: string;
    displayName?: string;
    description?: string | null;
    supportedReasoningEfforts?: Array<{ reasoningEffort: string }>;
    inputModalities?: string[];
    hidden?: boolean;
  }>;
}

async function discoverCodex(config: HarnessConfig, logger: Logger): Promise<RuntimeInstallation> {
  const executable = resolveExecutable("codex", config.codexExecutable);
  const configRoot = codexConfigRoot(config);
  if (!executable) {
    return unavailable(
      "codex",
      "Codex executable not found on PATH. Install Codex CLI or set KITH_CODEX_EXECUTABLE.",
      null,
      null,
      configRoot,
    );
  }
  const version = await executableVersion(executable);
  const diagnostics: string[] = [];
  const client = new JsonRpcClient({
    executable,
    args: ["app-server"],
    cwd: config.dataDir,
    env: { ...process.env, CODEX_HOME: configRoot },
    requestTimeoutMs: 15000,
    onStderr: (line) => diagnostics.push(line),
  });
  try {
    client.start();
    await client.request("initialize", {
      clientInfo: { name: "kith-crew", title: "Kith Crew", version: KITH_VERSION },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        requiredHumanApproval: true,
      },
    });
    const modelList = await client.request<CodexModelList>("model/list", { includeHidden: false });
    let identity: string | null = null;
    let authRequired: boolean | null = null;
    try {
      const account = await client.request<{
        account: {
          type: string;
          email?: string | null;
          planType?: string | null;
          workspaceName?: string | null;
        } | null;
        requiresOpenaiAuth: boolean;
      }>("account/read", {});
      authRequired = account.requiresOpenaiAuth;
      if (account.account?.type === "chatgpt") {
        identity =
          [account.account.email, account.account.planType].filter(Boolean).join(" · ") ||
          "ChatGPT";
      } else if (account.account) {
        identity = account.account.type;
      }
    } catch {
      diagnostics.push("Account identity/usage is not exposed by this Codex version.");
    }

    const models: ModelOption[] = (modelList.data ?? [])
      .filter((model) => !model.hidden)
      .map((model) => ({
        runtime: "codex" as const,
        provider: "openai",
        id: model.model ?? model.id,
        displayName: model.displayName ?? model.id,
        description: model.description ?? null,
        reasoningEfforts: (model.supportedReasoningEfforts ?? []).map(
          (entry) => entry.reasoningEffort,
        ),
        supportsImages: (model.inputModalities ?? []).includes("image"),
        status: "verified" as const,
      }));

    const status =
      models.length > 0 && (identity !== null || authRequired !== true)
        ? "verified"
        : "configured-but-unverified";
    return {
      runtime: "codex",
      available: true,
      executablePath: executable,
      version,
      configRoot,
      status,
      capabilities: {
        streaming: true,
        interactivePermissions: true,
        interactiveQuestions: true,
        followUpTurns: true,
        resumeSession: true,
        modelDiscovery: models.length > 0,
        accountIdentityDiscovery: identity !== null,
        resourceUsageEvents: true,
      },
      models,
      account: identity
        ? { state: "signed-in", identity, detail: null, logins: [] }
        : authRequired === true
          ? { state: "signed-out", identity: null, detail: "Codex is not signed in.", logins: [] }
          : UNKNOWN_ACCOUNT,
      diagnostics,
      discoveredAt: new Date().toISOString(),
    };
  } catch (error) {
    logger.warn("Codex discovery failed", { error: String(error) });
    return unavailable(
      "codex",
      `Codex app-server probe failed: ${String(error)}`,
      executable,
      version,
      configRoot,
    );
  } finally {
    await client.stop().catch(() => {});
  }
}

export async function discoverOpenCode(
  config: HarnessConfig,
  _logger: Logger,
  env?: NodeJS.ProcessEnv,
  pinned?: PinnedOpenCode,
): Promise<RuntimeInstallation> {
  const executable = resolveExecutable("opencode", pinned?.executable ?? config.opencodeExecutable);
  const configRoot = opencodeConfigRoot(config);
  if (!executable) {
    return unavailable(
      "opencode",
      pinned
        ? `OpenCode executable missing at ${pinned.executable}.`
        : "OpenCode executable not found on PATH. Install OpenCode or set KITH_OPENCODE_EXECUTABLE.",
      pinned?.executable ?? null,
      pinned?.version ?? null,
      configRoot,
    );
  }
  const version = await executableVersion(executable);
  if (pinned && openCodeMajor(version) !== openCodeMajor(pinned.version)) {
    return unavailable(
      "opencode",
      `This installation expects ${pinned.version}. Restore a binary from the same major version and add other versions separately.`,
      executable,
      pinned.version,
      configRoot,
    );
  }
  const logins = await openCodeLogins(executable, version, env);
  // Every OpenCode version is driven through `opencode acp` (stdio), so it is discovered that way too.
  const discovered = await acpInstallation(
    "opencode",
    {
      runtime: "opencode",
      available: true,
      executablePath: executable,
      version,
      configRoot,
      status: "configured-but-unverified",
      capabilities: UNAVAILABLE_CAPABILITIES,
      models: [],
      account: UNKNOWN_ACCOUNT,
      diagnostics: [],
      discoveredAt: new Date().toISOString(),
    },
    logins,
    env,
  );
  const warned = opensLocalPorts("opencode")
    ? { ...discovered, sandboxWarning: OPENCODE_MACOS_WARNING }
    : discovered;
  // OpenCode can offer community or configured models without a provider login.
  if (env && !logins?.length && warned.account.state === "signed-in") {
    return {
      ...warned,
      account: { ...warned.account, state: "unknown", detail: "No provider login reported." },
    };
  }
  return warned;
}

/** OpenCode on macOS: its sessions can reach this computer's local services (sandbox-manager). */
export const OPENCODE_MACOS_WARNING =
  "On macOS, OpenCode's agents are less isolated than other agents. OpenCode runs its own local server, and macOS's sandbox can only allow that by letting its agents connect to every program listening on this computer, Kith's own server included: an agent could answer its own questions or change Kith's settings. A project's No local services setting doesn't apply to them. Files and the internet stay limited as usual. Use OpenCode on macOS only for projects and models you trust, or use another agent.";

async function discoverExternal(
  runtime: Exclude<RuntimeName, "codex" | "opencode">,
  config: HarnessConfig,
  logger: Logger,
): Promise<RuntimeInstallation> {
  const provider = runtimeProviderInfo(runtime);
  const configRoot = runtimeConfigRoot(runtime, config);
  const envName = `KITH_${runtime.toUpperCase()}_EXECUTABLE`;
  let executable = resolveExecutable(provider.executable, process.env[envName] ?? null);
  if (!executable && runtime === "cursor") executable = resolveExecutable("agent");
  if (!executable) {
    return unavailable(
      runtime,
      `${provider.label} executable not found on PATH. Install with: ${provider.installHint}`,
      null,
      null,
      configRoot,
    );
  }
  const version = await executableVersion(executable);
  logger.debug("External runtime discovered", { runtime, executable, version });
  return {
    runtime,
    available: true,
    executablePath: executable,
    version,
    configRoot,
    status: "configured-but-unverified",
    capabilities: UNAVAILABLE_CAPABILITIES,
    models: [],
    account: UNKNOWN_ACCOUNT,
    diagnostics: [
      `${provider.label} detected.`,
      "Execution adapter is not implemented yet; account and provider settings are available.",
    ],
    discoveredAt: new Date().toISOString(),
  };
}

const CLAUDE_MODELS: Array<{ id: string; displayName: string; description: string }> = [
  { id: "opus", displayName: "Opus (latest)", description: "Most capable Claude model." },
  { id: "sonnet", displayName: "Sonnet (latest)", description: "Balanced speed and capability." },
  { id: "haiku", displayName: "Haiku (latest)", description: "Fastest Claude model." },
];
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

async function discoverClaude(config: HarnessConfig, logger: Logger): Promise<RuntimeInstallation> {
  const base = await discoverExternal("claude", config, logger);
  if (!base.available) return base;
  const configRoot = base.configRoot ?? join(homedir(), ".claude");
  const apiKey = Boolean(process.env.ANTHROPIC_API_KEY?.trim());
  // On macOS Kith's sessions sign in with the token you gave Kith, never your Keychain login
  // (services/claude-token.ts): the check is of that token, and without one Kith can't run them.
  const tokenLogin = claudeTokenLogin(config) && !apiKey;
  const token = tokenLogin ? readClaudeToken(config) : null;
  const status =
    base.executablePath && !(tokenLogin && !token)
      ? await runCommand(base.executablePath, ["auth", "status", "--json"], {
          timeoutMs: 15000,
          // Claude Code's own environment: CLAUDE_CONFIG_DIR only when you set it. On macOS the login
          // is in the Keychain, under a name that changes when the variable is set at all, even to
          // the default ~/.claude: setting it would hide a normal login (as the sessions avoid too).
          env: token ? { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token } : process.env,
        }).catch(() => null)
      : null;
  // Older Claude Code has no `auth status`; fall back to looking for stored credentials.
  const account: RuntimeAccount =
    tokenLogin && !token
      ? {
          state: "signed-out",
          identity: null,
          detail:
            "On macOS, Kith's Claude Code agents sign in with a token: run claude setup-token in Terminal, then paste the token it prints into Kith",
          logins: [],
        }
      : ((status && claudeAccount(status.stdout)) ??
        (apiKey
          ? { state: "signed-in", identity: "API key", detail: null, logins: [] }
          : existsSync(join(configRoot, ".credentials.json"))
            ? {
                state: "unknown",
                identity: null,
                detail: "Credentials found; this Claude Code version doesn't say whose.",
                logins: [],
              }
            : {
                state: "signed-out",
                identity: null,
                detail: "No stored Claude Code login and no ANTHROPIC_API_KEY.",
                logins: [],
              }));
  if (account.state === "signed-out" && apiKey) {
    account.state = "signed-in";
    account.identity = "API key";
    account.detail = null;
  }
  return {
    ...base,
    status: "configured-but-unverified",
    capabilities: {
      streaming: true,
      interactivePermissions: true,
      interactiveQuestions: false,
      followUpTurns: true,
      resumeSession: true,
      modelDiscovery: false,
      accountIdentityDiscovery: false,
      resourceUsageEvents: false,
    },
    models: CLAUDE_MODELS.map((model) => ({
      runtime: "claude" as const,
      provider: "anthropic",
      id: model.id,
      displayName: model.displayName,
      description: model.description,
      reasoningEfforts: CLAUDE_EFFORTS,
      supportsImages: true,
      status: "configured-but-unverified" as const,
    })),
    account,
    ...(tokenLogin ? { signInCommand: "claude setup-token" } : {}),
    diagnostics: ["Claude Code detected; runs through the Claude Agent SDK."],
  };
}

const PI_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

interface PiModel {
  id: string;
  name?: string;
  provider: string;
  reasoning?: boolean;
  input?: string[];
  /** The model's context size in tokens (pi's `get_available_models`). */
  contextWindow?: number;
}

/** Ask a short-lived `pi --mode rpc` for its configured models. */
function listPiModels(executable: string, timeoutMs = 15000): Promise<PiModel[]> {
  return new Promise((resolve, reject) => {
    const cwd = mkdtempSync(join(tmpdir(), "kith-pi-probe-"));
    const child = spawn(executable, ["--mode", "rpc", "--no-session", "--no-extensions"], {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffer = "";
    const finish = (error: Error | null, models: PiModel[] = []) => {
      clearTimeout(timer);
      child.stdin.end();
      child.kill("SIGTERM");
      rmSync(cwd, { recursive: true, force: true });
      if (error) reject(error);
      else resolve(models);
    };
    const timer = setTimeout(() => finish(new Error("pi model listing timed out")), timeoutMs);
    child.on("error", (error) => finish(error));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try {
          const record = JSON.parse(line) as {
            id?: string;
            success?: boolean;
            error?: string;
            data?: { models?: PiModel[] };
          };
          if (record.id !== "models") continue;
          if (!record.success) finish(new Error(record.error ?? "pi model listing failed"));
          else finish(null, record.data?.models ?? []);
          return;
        } catch {
          /* not a protocol record */
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ id: "models", type: "get_available_models" })}\n`);
  });
}

async function discoverPi(config: HarnessConfig, logger: Logger): Promise<RuntimeInstallation> {
  const base = await discoverExternal("pi", config, logger);
  if (!base.available || !base.executablePath) return base;
  let models: PiModel[] = [];
  let failure: string | null = null;
  const diagnostics = ["pi detected; runs through pi RPC mode with Kith approval prompts."];
  try {
    models = await listPiModels(base.executablePath);
  } catch (error) {
    logger.warn("pi model listing failed", { error: String(error) });
    failure = error instanceof Error ? error.message : String(error);
    diagnostics.push(`Model listing failed: ${failure}`);
  }
  // pi only lists models for providers it has a login or API key for.
  const piProviders = [...new Set(models.map((model) => model.provider))];
  const stored = piStoredLogins(base.configRoot);
  const piLogins: ProviderLogin[] = piProviders.map((name) => ({
    name,
    source: stored.has(name) ? "stored" : "api-key",
    variable: null,
  }));
  const account: RuntimeAccount =
    piProviders.length > 0
      ? { state: "signed-in", identity: piProviders.join(", "), detail: null, logins: piLogins }
      : failure
        ? { state: "unknown", identity: null, detail: failure, logins: [] }
        : {
            state: "signed-out",
            identity: null,
            detail: "pi has no provider login or API key.",
            logins: [],
          };
  return {
    ...base,
    status: models.length > 0 ? "verified" : "configured-but-unverified",
    capabilities: {
      streaming: true,
      interactivePermissions: true,
      interactiveQuestions: false,
      followUpTurns: true,
      resumeSession: true,
      modelDiscovery: models.length > 0,
      accountIdentityDiscovery: false,
      resourceUsageEvents: false,
    },
    models: models.map((model) => ({
      runtime: "pi" as const,
      provider: model.provider,
      id: model.id,
      displayName: model.name ?? model.id,
      description: null,
      reasoningEfforts: model.reasoning ? PI_EFFORTS : [],
      supportsImages: (model.input ?? []).includes("image"),
      ...(Number.isInteger(model.contextWindow) && model.contextWindow! > 0
        ? { contextWindow: model.contextWindow }
        : {}),
      status: "configured-but-unverified" as const,
    })),
    account,
    diagnostics,
  };
}

/**
 * Models an ACP agent offers, read from the `models.availableModels` list it returns when a
 * session opens (the same list Kith checks before `session/set_model`). Any failure — not
 * signed in, no list, timeout — gives an empty list and the CLI's default model is used.
 */
export interface AcpModelListing {
  models: ModelOption[];
  /** Why the list could not be read: the agent's own error message. */
  error: string | null;
  /** The plan the agent says the login is on, when it says (Antigravity does). */
  plan: string | null;
}

/** A plan name from a new session's `_meta`, e.g. `{ antigravity: { tier: { name } } }`. */
export function acpPlan(session: Record<string, unknown>): string | null {
  const meta = session._meta;
  if (!meta || typeof meta !== "object") return null;
  for (const vendor of Object.values(meta as Record<string, unknown>)) {
    const tier = (vendor as { tier?: { name?: unknown } } | null)?.tier;
    if (typeof tier?.name === "string" && tier.name.trim()) return tier.name.trim();
  }
  return null;
}

export async function listAcpModels(
  runtime: AcpRuntime,
  executable: string,
  args: string[],
  timeoutMs = 30000,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AcpModelListing> {
  const cwd = mkdtempSync(join(tmpdir(), "kith-acp-models-"));
  const client = new JsonRpcClient({
    executable,
    args,
    cwd,
    env,
    jsonrpc: true,
    requestTimeoutMs: timeoutMs,
  });
  try {
    client.setServerRequestHandler(async () => null);
    client.start();
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "kith-crew", title: "Kith Crew", version: KITH_VERSION },
    });
    const session = await client.request<Record<string, unknown>>("session/new", {
      cwd,
      mcpServers: [],
    });
    const choices = sessionChoices(session);
    const efforts = choices.effort?.values.map((entry) => entry.id) ?? [];
    const models = (choices.model?.values ?? []).map((model) => ({
      runtime,
      provider: runtime,
      id: model.id,
      displayName: model.name,
      description: model.description,
      reasoningEfforts: efforts,
      supportsImages: false,
      status: "configured-but-unverified" as const,
    }));
    return { models, error: null, plan: acpPlan(session) };
  } catch (error) {
    return {
      models: [],
      error: error instanceof Error ? error.message : String(error),
      plan: null,
    };
  } finally {
    await client.stop().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
  }
}

type AcpRuntime = "copilot" | "cursor" | "antigravity" | "opencode";

async function discoverAcp(
  runtime: Exclude<AcpRuntime, "opencode">,
  config: HarnessConfig,
  logger: Logger,
): Promise<RuntimeInstallation> {
  const base = await discoverExternal(runtime, config, logger);
  if (!base.available) return base;
  return acpInstallation(runtime, base);
}

/** A found ACP agent, with the models it offers on a new session. */
async function acpInstallation(
  runtime: AcpRuntime,
  base: RuntimeInstallation,
  logins: ProviderLogin[] | null = null,
  env?: NodeJS.ProcessEnv,
): Promise<RuntimeInstallation> {
  const info = runtimeProviderInfo(runtime);
  const { models, error, plan } = base.executablePath
    ? await listAcpModels(runtime, base.executablePath, ACP_RUNTIMES[runtime].args, 30000, env)
    : { models: [], error: null, plan: null };
  const account = acpAccount(models.length, error, logins, plan);
  return {
    ...base,
    status: "configured-but-unverified",
    capabilities: {
      streaming: true,
      interactivePermissions: true,
      interactiveQuestions: false,
      followUpTurns: true,
      resumeSession: true,
      modelDiscovery: models.length > 0,
      accountIdentityDiscovery: false,
      resourceUsageEvents: false,
    },
    models,
    account,
    diagnostics: [
      `${info.label} detected; runs through the Agent Client Protocol${info.preview ? " (preview)" : ""}.`,
      models.length > 0
        ? `${models.length} models available.`
        : error
          ? `Could not open a session to list models: ${error}`
          : "The CLI offered no models; its default model is used.",
    ],
  };
}

/**
 * An ACP agent's account. Opening a session is the real test: it fails with an auth error
 * when the login is missing or stale, even if old credentials are still on disk.
 */
export function acpAccount(
  modelCount: number,
  error: string | null,
  logins: ProviderLogin[] | null,
  plan: string | null = null,
): RuntimeAccount {
  const list = logins ?? [];
  const identity =
    [list.length ? list.map((login) => login.name).join(", ") : null, plan ? `${plan} plan` : null]
      .filter(Boolean)
      .join(" · ") || null;
  if (error && isAuthError(error))
    return { state: "signed-out", identity, detail: error, logins: list };
  if (error) return { state: "unknown", identity, detail: error, logins: list };
  if (logins && logins.length === 0 && modelCount === 0)
    return {
      state: "signed-out",
      identity: null,
      detail: "No provider login or API key.",
      logins: [],
    };
  if (modelCount === 0) return { state: "unknown", identity, detail: null, logins: list };
  return { state: "signed-in", identity, detail: null, logins: list };
}

/** Ask one provider's CLI again: is it installed, which models, which login. */
export function discoverRuntime(
  runtime: RuntimeName,
  config: HarnessConfig,
  logger: Logger,
): Promise<RuntimeInstallation> {
  switch (runtime) {
    case "codex":
      return discoverCodex(config, logger);
    case "opencode":
      return discoverOpenCode(config, logger);
    case "claude":
      return discoverClaude(config, logger);
    case "pi":
      return discoverPi(config, logger);
    case "cursor":
    case "copilot":
    case "antigravity":
      return discoverAcp(runtime, config, logger);
  }
}

export async function discoverRuntimes(
  config: HarnessConfig,
  logger: Logger,
  pinnedOpenCode?: PinnedOpenCode,
): Promise<RuntimeInventory> {
  const order: RuntimeName[] = [
    "codex",
    "opencode",
    "claude",
    "cursor",
    "pi",
    "copilot",
    "antigravity",
  ];
  return {
    runtimes: await Promise.all(
      order
        .filter(isOfferedRuntime)
        .map((runtime) =>
          runtime === "opencode" && pinnedOpenCode
            ? discoverOpenCode(config, logger, undefined, pinnedOpenCode)
            : discoverRuntime(runtime, config, logger),
        ),
    ),
    refreshedAt: new Date().toISOString(),
  };
}
