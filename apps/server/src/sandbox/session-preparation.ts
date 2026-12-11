import { existsSync } from "node:fs";
import type { RuntimeAdapterContext, SandboxBinding } from "@kith/adapter-contract";
import {
  type AgentAccess,
  HarnessError,
  type InteractionResponse,
  isLocalService,
  isLoopback,
  type PermissionLevel,
  type PermissionRule,
  type RuntimeName,
  siteLabel,
} from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import { kithBridgePorts } from "../orchestration/command-bridge.js";
import { sandboxFolders } from "../orchestration/permission-gate.js";
import { resolveExecutable } from "../util/process.js";
import type { AgentHome } from "./agent-homes.js";
import { machineDevices } from "./machine-devices.js";
import { providerAccess } from "./provider-access.js";
import { isSandboxedRuntime, notSandboxableError, providerHome } from "./provider-homes.js";
import { localProxy } from "./proxy.js";
import {
  type SandboxAnswer,
  type SandboxDenial,
  type SandboxRequest,
  sandboxAvailable,
} from "./sandbox-manager.js";
import { type SessionSandboxOptions, sessionSandbox } from "./session-sandbox.js";

export { isLoopback };

/** The internet question's answers: no single-connection allow (a download opens many). */
export const NETWORK_RESPONSES = ["task", "always", "deny", "always_deny"];
/** A local address can mean anything; it is allowed only once, never remembered. */
export const LOOPBACK_RESPONSES = ["once", "deny"];

export interface SessionSandboxRequest {
  config: HarnessConfig;
  /** The task's permission level (Full: no sandbox). */
  level: PermissionLevel;
  runtime: RuntimeName;
  profile: Parameters<typeof providerHome>[2];
  model: string | null;
  /**
   * Kith's folder for the CLI (agent-homes): the session's provider home instead of the user's
   * own folder, which then is not writable but for its login file.
   */
  agentHome?: AgentHome;
  worktree: string;
  hideSecretFiles?: boolean;
  /** The session only reads: the worktree is read-only inside the sandbox too. */
  readOnly: boolean;
  /** A writing session's own Git folder (`orchestration/session-git.ts`). */
  sessionGit?: string;
  /** Kith's command channel: its address allowed and its folder readable, for this session only. */
  bridge: { endpoint: string; directory: string } | null;
  /** Sites allowed "for this task" earlier. */
  taskGrants: string[];
  /** Folders allowed "for this task" earlier (writable like a project folder allow rule). */
  folderGrants?: string[];
  /** Folders allowed to be read "for this task" earlier, or once for this session. */
  folderReadGrants?: string[];
  /** The user's own project folder (readable even when reads are kept to the project). */
  projectFolder?: string;
  /** The project's switches narrowing agents' access (all off: the open defaults). */
  agentAccess?: AgentAccess;
  attachmentView?: string;
  /**
   * Kith's copies of the project's page skills for this task (`taskPageSkillsDir`): readable,
   * never writable, as `attachmentView` is.
   */
  pageSkillsView?: string;
  /**
   * Kith's read-only folders for this session in its data folder, never in the task's folder:
   * its role's skill copies (`taskSkillsDir`) and the saved versions of the task's pages.
   */
  kithReads?: string[];
  /**
   * The agent's page drafts folder (`taskPageDraftsDir`): writable for a writing session,
   * readable for a read-only one. Inside Kith's data folder, which stays hidden around it.
   */
  pageDrafts?: string;
  /** The project's saved answers. */
  rules: PermissionRule[];
  /** Kith's interaction channel (the one adapters use). */
  requestInteraction: RuntimeAdapterContext["requestInteraction"];
  /** Remember a site for this task (later sessions start with it); INTERNET for any site. */
  grantForTask(host: string): void;
  /** The task may use the internet (any site), as the user answered once for the task. */
  internetAllowed?: () => boolean;
  /**
   * The task's decision about a site now (its grants and the project's rules as they are at this
   * moment, not when the session started): a site allowed after it started isn't asked again.
   */
  siteNow?: (target: {
    host: string;
    port: number | null;
    local: boolean;
  }) => "allow" | "ask" | { refuse: string };
  /** Save a project rule. */
  saveRule(rule: PermissionRule): void;
  /**
   * Remember a site denied with Deny (a page keeps it on its own list); absent: Deny refuses
   * this request only (a task).
   */
  denyForTask?(host: string): void;
  onDenied(denial: SandboxDenial & { runtime: RuntimeName }): void;
}

export const SANDBOX_MISSING_MESSAGE =
  "Kith couldn't start its sandbox: bubblewrap is missing. Install it (`sudo apt install bubblewrap`) or set this task to Full.";

async function requireSandbox(): Promise<void> {
  const available = await sandboxAvailable();
  if (!available.ok)
    throw new HarnessError(
      "SANDBOX_UNAVAILABLE",
      process.platform === "linux" && !resolveExecutable("bwrap")
        ? SANDBOX_MISSING_MESSAGE
        : `Kith couldn't start its sandbox: ${available.reason} Or set this task to Full.`,
      false,
    );
}

/**
 * Apply an answer about a site (from the sandbox question, or the stop panel's allow buttons):
 * "task" remembers it for this task, "always" and "always_deny" save a project rule, anything
 * else refuses this request only.
 */
export function siteAnswer(
  host: string,
  response: string,
  actions: Pick<SessionSandboxRequest, "grantForTask" | "saveRule" | "denyForTask">,
  /** The refusal's own reason (a question closed by its session ending), if any. */
  message?: string,
): SandboxAnswer {
  switch (response) {
    case "once":
      return { allow: true, scope: "once" };
    case "task":
      actions.grantForTask(host);
      return { allow: true, scope: "session" };
    case "always":
      actions.saveRule({ kind: "site", value: host, action: "allow" });
      return { allow: true, scope: "session" };
    case "always_deny":
      actions.saveRule({ kind: "site", value: host, action: "deny" });
      return { allow: false, reason: `The user denied ${host} for this project.` };
    case "deny":
      // Remembered only where the asker keeps denials (a page); a closed question is not one.
      if (actions.denyForTask && message === undefined) {
        actions.denyForTask(host);
        return { allow: false, reason: `The user denied ${host} for this page.` };
      }
      return { allow: false, reason: message ?? `The user denied ${host} this time.` };
    default:
      // Deny refuses this request; the sandbox does not ask again in this session only. A
      // question closed because its session ended says so instead of blaming the user.
      return { allow: false, reason: message ?? `The user denied ${host} this time.` };
  }
}

/** Why a question closed without an answer: its agent's session ended first (not the user). */
export const SESSION_ENDED = "No answer: the agent's session ended before the user answered.";

/** The task-wide grant "this task may use the internet", kept with the task's site grants. */
export const INTERNET = "*";

/**
 * Whether a task's grants open the whole internet: "the internet for this task", and no proxy on
 * this machine (behind one, each site is asked: `localProxy`).
 */
export function internetOpen(
  grants: readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (grants ?? []).includes(INTERNET) && localProxy(env) === null;
}

/**
 * Turn a sandbox question into a Kith permission interaction and its answer back. The internet
 * is one decision per task (agent access design): once the task may use it, any site is fine for
 * every session of the task, without asking. Connections to a site being asked about wait for that
 * one answer. Local addresses only reach here under "No local services".
 */
export function networkAsk(
  request: Pick<
    SessionSandboxRequest,
    | "requestInteraction"
    | "grantForTask"
    | "saveRule"
    | "internetAllowed"
    | "siteNow"
    | "denyForTask"
  > & {
    /** null: the project's check commands. */
    runtime: RuntimeName | null;
    /**
     * A page's agent: each site is its own decision ("for this page" allows that site only, not
     * the internet), asked in the page's words.
     */
    page?: boolean;
    /** Kith's environment, for its proxy settings (tests). */
    env?: NodeJS.ProcessEnv;
  },
): (question: SandboxRequest) => Promise<SandboxAnswer> {
  const asking = new Map<string, { site: string; reply: Promise<InteractionResponse> }>();
  const ask = async (question: SandboxRequest): Promise<SandboxAnswer> => {
    const { id, host, port } = question;
    const local = isLoopback(host) || isLocalService(host);
    // Behind a proxy on this machine nobody can see where a name really connects (the proxy can
    // reach Kith's own server): every site is its own decision, as for a page.
    const perSite = request.page === true || localProxy(request.env) !== null;
    if (!local && !perSite && request.internetAllowed?.()) return { allow: true, scope: "session" };
    const now = request.siteNow?.({ host, port: port ?? null, local });
    if (now === "allow") return { allow: true, scope: "session" };
    if (now && now !== "ask") return { allow: false, reason: now.refuse };
    // A local address is named with its port: the port says which local service it is.
    const site = siteLabel(host, port);
    // A task's internet question covers every site (one at a time); a page asks about each site
    // on its own, so another site's question never waits behind it.
    const key = local || perSite ? site : "internet";
    const pending = asking.get(key);
    if (pending) {
      const reply = await pending.reply;
      // Another site's question: only "the internet for this task" answers this one too; any
      // per-site answer was about that site, so this one is asked on its own.
      if (pending.site !== site) {
        if (reply.response === "task" && !perSite) return { allow: true, scope: "session" };
        return ask(question);
      }
      return answerFor(reply, local, host, site, perSite);
    }
    const who = request.runtime === null ? "A check command" : "The agent";
    const reply = request.requestInteraction({
      nativeRequestId: `sandbox-network:${id}`,
      nativeSessionId: null,
      kind: "permission",
      operation: "network",
      resource: site,
      displaySummary: local
        ? `${who} wants to reach the local service ${site}`
        : perSite
          ? `${who} wants to reach ${site}`
          : `Allow this task to use the internet? ${who} wants to reach ${site}`,
      details: {
        // Tells the web app which question this is, so it offers the sandbox's own answers.
        sandboxQuestion: "site",
        host,
        port,
        runtime: request.runtime,
        source: request.runtime === null ? "checks" : "agent",
        sandboxed: true,
        ...(local ? {} : request.page ? { page: true } : perSite ? {} : { internet: true }),
      },
      allowedResponses: local ? LOOPBACK_RESPONSES : NETWORK_RESPONSES,
    });
    asking.set(key, { site, reply });
    try {
      return answerFor(await reply, local, host, site, perSite);
    } finally {
      asking.delete(key);
    }
  };
  const answerFor = (
    reply: InteractionResponse,
    local: boolean,
    host: string,
    site: string,
    perSite: boolean,
  ): SandboxAnswer => {
    if (local)
      return reply.response === "once"
        ? { allow: true, scope: "once" }
        : { allow: false, reason: reply.message ?? `The user denied ${site} this time.` };
    // "For this task" opens the internet for the whole task, not one site ("for this page", or
    // behind a proxy on this machine: this site).
    if (reply.response === "task" && !perSite) {
      if (!request.internetAllowed?.()) request.grantForTask(INTERNET);
      return { allow: true, scope: "session" };
    }
    return siteAnswer(host, reply.response, request, reply.message);
  };
  return ask;
}

/** The project's access switches as sandbox options: devices, local services, reads, sockets. */
export function accessOptions(request: { projectFolder?: string; agentAccess?: AgentAccess }) {
  const access = request.agentAccess;
  return {
    ...(access?.noDevices ? {} : { devices: machineDevices() }),
    ...(access?.noLocalServices ? { noLocalServices: true } : {}),
    ...(access?.projectOnlyReads ? { projectOnlyReads: true } : {}),
    ...(access?.localSockets ? { localSockets: true } : {}),
  };
}

/**
 * A task's access: the project's switches, with the task's own "Allow local sockets" when it set
 * one (tasks created before it follow the project's default).
 */
export function taskAccess(
  access: AgentAccess | undefined,
  policy: { allowLocalSockets?: boolean },
): AgentAccess | undefined {
  if (policy.allowLocalSockets === undefined) return access;
  return {
    projectOnlyReads: false,
    noDevices: false,
    noLocalServices: false,
    ...access,
    localSockets: policy.allowLocalSockets,
  };
}

/**
 * The sites a session may reach (project rules and task grants, plus its own command channel
 * `bridgeEndpoint`), the sites it may not, and Kith's ports it is kept from.
 */
function networkOptions(
  request: Pick<SessionSandboxRequest, "rules" | "taskGrants" | "config">,
  bridgeEndpoint: string | null,
): Pick<SessionSandboxOptions, "allowedDomains" | "deniedDomains" | "kithPorts"> {
  const sites = request.rules.filter((rule) => rule.kind === "site");
  return {
    allowedDomains: [
      ...sites.filter((rule) => rule.action === "allow").map((rule) => rule.value),
      ...request.taskGrants.filter((grant) => grant !== INTERNET),
      ...(bridgeEndpoint ? [bridgeEndpoint] : []),
    ],
    deniedDomains: sites.filter((rule) => rule.action === "deny").map((rule) => rule.value),
    // Kith's server and every other session's command channel (each is token-protected too).
    kithPorts: [
      request.config.port,
      ...kithBridgePorts().filter((port) => `127.0.0.1:${port}` !== bridgeEndpoint),
    ],
  };
}

/**
 * The sandbox for one agent session: none at Full; at Ask and Workspace the provider must be one
 * Kith can sandbox and the sandbox must be able to start. Each failure is a HarnessError that is
 * not retried. The CLI uses the user's own provider folders and login, as at Full.
 */
export async function prepareSessionSandbox(
  request: SessionSandboxRequest,
): Promise<SandboxBinding | undefined> {
  if (request.level === "full") return undefined;
  if (!isSandboxedRuntime(request.runtime)) throw notSandboxableError(request.runtime);
  await requireSandbox();
  return sessionSandbox(sessionSandboxOptions(request));
}

/**
 * The sandbox's options for one agent session (what `prepareSessionSandbox` starts it with).
 * The folders Kith fills for the session and the session only reads (its attachments, its
 * task's page skill copies) are readable and kept read-only; the rest of Kith's data folder
 * (other tasks, its database) stays hidden.
 */
export function sessionSandboxOptions(request: SessionSandboxRequest): SessionSandboxOptions {
  const runtime = request.runtime;
  if (!isSandboxedRuntime(runtime)) throw notSandboxableError(runtime);
  const folders = sandboxFolders(
    request.rules,
    request.folderGrants ?? [],
    request.config.dataDir,
    request.folderReadGrants ?? [],
    request.worktree,
  );
  const kithViews = [
    ...(request.attachmentView ? [request.attachmentView] : []),
    ...(request.pageSkillsView ? [request.pageSkillsView] : []),
    ...(request.kithReads ?? []),
    ...(request.pageDrafts && request.readOnly ? [request.pageDrafts] : []),
  ];
  // The drafts folder is Kith's, not the project's: no folder rule decides it.
  const drafts = request.pageDrafts && !request.readOnly ? [request.pageDrafts] : [];
  return {
    runtime: request.runtime,
    ...(request.agentHome
      ? { providerHome: request.agentHome.home, ownedHome: true }
      : { providerHome: providerHome(request.config, runtime, request.profile) }),
    worktree: request.worktree,
    hideSecretFiles: request.hideSecretFiles,
    ...networkOptions(request, request.bridge?.endpoint ?? null),
    readOnlyPaths: [
      ...folders.readOnlyPaths,
      ...kithViews,
      // In an agent home your own folder is not the CLI's, yet its existing settings stay denied:
      // one may be a link to a file a project's folder covers (a dotfile repository).
      ...(request.agentHome
        ? providerAccess(runtime, request.agentHome.real).readOnlyPaths.filter((entry) =>
            existsSync(entry),
          )
        : []),
    ],
    readOnly: request.readOnly,
    // A read-only session gets no extra writable folders. The login an agent home links stays
    // writable for every session: the CLI refreshes it.
    writablePaths: [
      ...(request.readOnly ? [] : folders.writablePaths),
      ...drafts,
      ...(request.agentHome?.credentialFiles ?? []),
    ],
    ...(request.sessionGit && !request.readOnly ? { sessionGit: request.sessionGit } : {}),
    readablePaths: [
      ...kithViews,
      ...folders.readablePaths,
      ...(request.projectFolder ? [request.projectFolder] : []),
      ...(request.readOnly ? folders.writablePaths : []),
      ...(request.bridge ? [request.bridge.directory] : []),
    ],
    // Kith's own data folder (other tasks, its database) stays hidden.
    hiddenPaths: [request.config.dataDir],
    ...accessOptions(request),
    ask: networkAsk(request),
    onDenied: (denial) => request.onDenied({ ...denial, runtime: request.runtime }),
  };
}

export type CheckSandboxRequest = Omit<
  SessionSandboxRequest,
  | "runtime"
  | "profile"
  | "model"
  | "readOnly"
  | "bridge"
  | "attachmentView"
  | "pageSkillsView"
  | "kithReads"
  | "pageDrafts"
  | "onDenied"
> & { onDenied(denial: SandboxDenial): void };

/**
 * The sandbox for the project's check commands at Ask and Workspace (they run code the agent
 * wrote): the worktree writable, no provider hosts or home, project rules and task grants as for
 * agents, and the same network question on the task. None at Full.
 */
export async function prepareCheckSandbox(
  request: CheckSandboxRequest,
): Promise<SandboxBinding | undefined> {
  if (request.level === "full") return undefined;
  await requireSandbox();
  return sessionSandbox(checkSandboxOptions(request));
}

/**
 * The sandbox rules of a command that is not a provider's CLI (the project's checks, a long job):
 * the task's worktree writable, the folders the user allowed, project rules and task grants for
 * the network, the project's access switches. No provider hosts or home.
 */
export function checkSandboxOptions(request: CheckSandboxRequest): SessionSandboxOptions {
  return {
    runtime: null,
    providerHome: { root: "" },
    worktree: request.worktree,
    hideSecretFiles: request.hideSecretFiles,
    ...networkOptions(request, null),
    ...sandboxFolders(
      request.rules,
      request.folderGrants ?? [],
      request.config.dataDir,
      [
        ...(request.folderReadGrants ?? []),
        ...(request.projectFolder ? [request.projectFolder] : []),
      ],
      request.worktree,
    ),
    hiddenPaths: [request.config.dataDir],
    ...accessOptions(request),
    ask: networkAsk({ ...request, runtime: null }),
    onDenied: request.onDenied,
  };
}
