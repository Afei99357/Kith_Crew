import { resolve } from "node:path";
import {
  HarnessError,
  PAGE_RUNTIMES,
  type PageRuntime,
  type RuntimeName,
  runtimeProviderInfo,
} from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import { type CommandBridge, kithBridgePorts } from "../orchestration/command-bridge.js";
import { readRefusal } from "../orchestration/permission-gate.js";
import { modelServerUrls, type ProviderHome } from "../sandbox/provider-access.js";
import { isSandboxedRuntime, notSandboxableError } from "../sandbox/provider-homes.js";
import type { SandboxSessionOptions } from "../sandbox/sandbox-manager.js";
import {
  type AddressResolver,
  modelServerAllows,
  PAGE_DENIED_RESOLVED_ADDRESSES,
  type PageWebsites,
} from "./page-access.js";
import { type PageProviderHome, pageEnvKeep, pageProviderHome } from "./page-home.js";

export interface PageSandboxInput {
  config: HarnessConfig;
  runtime: RuntimeName;
  /** The page: its sessions get its own provider home. */
  pageId: string;
  /** The page's own work folder (`<pagesRoot>/<pageId>/work`): the only folder it writes. */
  workDir: string;
  /** The project folder, the added folders and the page's attachments folder: read, never written. */
  readFolders: string[];
  hideSecretFiles: boolean;
  /** Folders hidden inside the read folders (the page's denied folders and deny rules). */
  hiddenFolders?: string[];
  argv: string[];
  env: NodeJS.ProcessEnv;
  /** A stand-in for the folder of the account the page uses (tests). */
  realProviderRoot?: string;
  /** The folders of the account the page uses: the page home reaches its login. */
  realProviderHome?: ProviderHome;
  /** The page's model: OpenCode's and pi's homes get only its provider's login and settings. */
  model?: string;
  /** The major version of the account's OpenCode, when Kith knows it. */
  openCodeMajor?: string;
  /**
   * The websites the page allows, denies and asks about (pageWebsites); absent: none but the model
   * service, every question answered with deny ("No websites").
   */
  websites?: PageWebsites | null;
}

export const PAGE_DENIAL =
  "A page session reaches nothing but its model service; Kith refused this without asking.";

/** Why a page session is refused a local address, whatever its websites mode. */
export const PAGE_LOCAL_DENIAL =
  "A page session reaches no local service (this computer or its network); Kith refused this without asking.";

/**
 * The one fixed sandbox of a page session. It takes no permission level: a page session is
 * sandboxed even when its project is at Full access. It reads the project and the added folders,
 * writes only the page's work folder (and its private temp folder), reaches no Kith server, no
 * local service and no local socket. Websites: by the page's mode (`websites`, see pageWebsites);
 * without it, no site but the provider's own and every question is answered with deny.
 * The rest of the home folder and Kith's data folder (but for the work folder) stay hidden.
 *
 * The CLI runs in the page's own provider home (pageProviderHome), never the user's `~/.codex`,
 * `~/.claude`, `~/.claude.json` or OpenCode's folders: of those, only the credential file the home
 * links to can be read or written (a CLI refreshes its token in place); OpenCode's and pi's homes hold
 * Kith's copy of the login of the page model's provider instead, and reaches no file of the
 * user's. The adapter must be given the same home (`profileConfigRoot`, and OpenCode's folders).
 *
 * Not a pure function: it prepares the page home (creates its folders, may write a login the last
 * session refreshed back to the user's file, see syncPageCredentials) and throws "Sign in to …
 * first" when the user has no login.
 */
export function pageSandboxOptions(input: PageSandboxInput): SandboxSessionOptions {
  return pageSandbox(input).options;
}

/** pageSandboxOptions, with the page home it prepared (its login is synced after the session). */
export function pageSandbox(input: PageSandboxInput): {
  options: SandboxSessionOptions;
  page: PageProviderHome;
} {
  const { config, runtime } = input;
  if (!isSandboxedRuntime(runtime)) throw notSandboxableError(runtime);
  if (!(PAGE_RUNTIMES as readonly string[]).includes(runtime))
    throw new HarnessError(
      "RUNTIME_CAPABILITY_UNAVAILABLE",
      `${runtimeProviderInfo(runtime).label} can't make pages yet. Pick ${pageRuntimeLabels()}.`,
      false,
      { runtime },
    );
  const page = pageProviderHome(config, runtime as PageRuntime, input.pageId, {
    ...(input.realProviderRoot ? { realRoot: input.realProviderRoot } : {}),
    ...(input.realProviderHome ? { realHome: input.realProviderHome } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.openCodeMajor ? { openCodeMajor: input.openCodeMajor } : {}),
    env: input.env,
  });
  const options: SandboxSessionOptions = {
    runtime,
    providerHome: page.home,
    worktree: input.workDir,
    cwd: input.workDir,
    argv: input.argv,
    env: pageSessionEnv({ ...input.env, ...page.env }, pageEnvKeep(page)),
    hideSecretFiles: input.hideSecretFiles,
    // The home folder is hidden but for the project, the added folders (readablePaths), the
    // page home and toolchains, as "Keep agents' reads to this project" does.
    projectOnlyReads: true,
    // Never a folder Kith refuses to open to an agent (a page made before folders were checked),
    // but for this page's own attachments folder, which Kith keeps in its data folder.
    readablePaths: input.readFolders.filter(
      (folder) =>
        resolve(folder) === resolve(config.dataDir, "pages", input.pageId, "attachments") ||
        readRefusal(folder, config.dataDir) === null,
    ),
    // The user's login file, through the page home's link: nothing else of the user's provider
    // folder (which the home wall hides). None for OpenCode and pi: their homes hold Kith's copy.
    writablePaths: page.credentialFiles,
    hiddenPaths: [config.dataDir, ...(input.hiddenFolders ?? [])],
    allowedDomains: input.websites?.allowedDomains ?? [],
    deniedDomains: input.websites?.deniedDomains ?? [],
    // A name that resolves to this computer's network is refused where the sandbox dials it, in
    // every mode (a site allowed earlier that now points at a router, a name that rebinds).
    deniedResolvedAddresses: PAGE_DENIED_RESOLVED_ADDRESSES,
    kithPorts: [config.port, config.pagesPort, ...kithBridgePorts()],
    localSockets: false,
    // Local services (a database, a model server, a command channel opened later) are not
    // reachable without a question either, and every question is answered with deny.
    noLocalServices: true,
    ask: input.websites?.ask ?? (async () => ({ allow: false, reason: PAGE_DENIAL })),
  };
  return { options, page };
}

/**
 * The page session's own model servers stay reachable on the local network: their host names are
 * resolved now and exactly those addresses, at the servers' ports, are excepted from the private
 * ranges the page sandbox refuses (in every websites mode). Nothing else is opened.
 */
export async function withModelServers(
  options: SandboxSessionOptions,
  resolve?: AddressResolver,
): Promise<SandboxSessionOptions> {
  const allows = await modelServerAllows(
    modelServerUrls(options.runtime, options.providerHome),
    resolve,
  );
  return allows.length ? { ...options, modelServerAddresses: allows } : options;
}

/** "Codex, Claude Code, OpenCode or pi". */
export function pageRuntimeLabels(): string {
  const labels = PAGE_RUNTIMES.map((runtime) => runtimeProviderInfo(runtime).label);
  return `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}`;
}

/**
 * A page session whose CLI takes Kith's tools from a command channel (OpenCode's MCP server, pi's
 * extension and its channel client): the
 * session's own command channel is the one local address it reaches (every other channel, Kith
 * and the page server stay refused, and no question is asked), and the channel's folder (its
 * client, tool server and token) is read, never written.
 */
export function withPageCommandChannel(
  options: SandboxSessionOptions,
  bridge: Pick<CommandBridge, "endpoint" | "directory">,
): SandboxSessionOptions {
  const own = Number(bridge.endpoint.split(":").at(-1));
  return {
    ...options,
    allowedDomains: [...options.allowedDomains, bridge.endpoint],
    kithPorts: [...new Set([...(options.kithPorts ?? []), ...kithBridgePorts()])].filter(
      (port) => port !== own,
    ),
    readablePaths: [...(options.readablePaths ?? []), bridge.directory],
  };
}

/**
 * What every page session's CLI keeps of Kith's environment: the basics of a shell, the locale,
 * the terminal, certificates and the Git name and email (as the sandbox gives every session).
 */
const PAGE_BASE_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TERM",
  "COLORTERM",
  "TZ",
  "NO_COLOR",
  "FORCE_COLOR",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

/**
 * The environment of a page session's CLI, an allowlist: the base variables above (and LC_*),
 * and the variables the page's runtime keeps (`keep`, pageEnvKeep: its own folders, its provider
 * settings that hold no secret, the key its login is, and its adapter's own variables by name;
 * a name ending in `*` is a prefix). Nothing else of Kith's environment or of what the adapter
 * passed: no password, token, credential URL, Git configuration, proxy, or another runtime's
 * settings. Tasks keep their own rules.
 */
export function pageSessionEnv(env: NodeJS.ProcessEnv, keep: readonly string[]): NodeJS.ProcessEnv {
  const prefixes = keep.filter((name) => name.endsWith("*")).map((name) => name.slice(0, -1));
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) =>
        value !== undefined &&
        (PAGE_BASE_ENV.has(name) ||
          name.startsWith("LC_") ||
          keep.includes(name) ||
          prefixes.some((prefix) => name.startsWith(prefix))),
    ),
  );
}
