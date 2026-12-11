import { homedir } from "node:os";
import path from "node:path";
import type { RuntimeName } from "@kith/contracts";
import { customProviderUrls } from "../adapters/acp/opencode-billing.js";
import { PROVIDER_CONFIG_PATHS } from "../orchestration/task-paths.js";
import { readJsonc } from "../util/jsonc.js";

/**
 * The user's own folders for a provider CLI (see providerHome): `root` is CODEX_HOME for Codex,
 * CLAUDE_CONFIG_DIR (or ~/.claude) for Claude, PI_CODING_AGENT_DIR for pi and OpenCode's config
 * folder for OpenCode.
 */
export interface ProviderHome {
  root: string;
  /** Claude without CLAUDE_CONFIG_DIR: ~/.claude.json, kept next to ~/.claude and rewritten every run. */
  stateFile?: string;
  /** OpenCode's own folders under the XDG data, config, cache and state folders. */
  opencode?: { data: string; config: string; cache: string; state: string };
  /**
   * A page session's home (pi): the page model's provider. Only its model servers are reached
   * (OpenCode's service only for an OpenCode model); null: a model of no provider.
   */
  pageProvider?: string | null;
}

/**
 * What a provider CLI needs from the sandbox, measured in the Task 1 spike
 * (docs/archive/sandbox-spike.md).
 */
export interface ProviderAccess {
  /** Model-service hosts the CLI must reach; allowed without asking. */
  allowedDomains: string[];
  /** Telemetry/update hosts; blocked silently so they never reach the user as questions. */
  deniedDomains: string[];
  /** The CLI's own state (sessions, logs, databases, auth refresh). Folders are created if missing. */
  writablePaths: string[];
  /**
   * Behaviour-changing paths inside the writable state (settings, hooks, instructions, skills,
   * plugins); kept read-only. In Kith's agent homes (agent-homes) every one exists and is
   * protected; in the user's real folders only the ones that exist, as Kith never creates anything
   * there (see sandbox-manager buildConfig).
   */
  readOnlyPaths: string[];
  /** Environment added to the CLI's. Never one that moves the CLI to another folder. */
  env: Record<string, string>;
}

const NONE: ProviderAccess = {
  allowedDomains: [],
  deniedDomains: [],
  writablePaths: [],
  readOnlyPaths: [],
  env: {},
};

/** pi's providers served by OpenCode's service (opencode.ai). */
export const OPENCODE_PROVIDERS = new Set(["opencode", "opencode-go"]);

/** The host names of these URLs; anything that is not a URL is left out. */
function hostsOf(urls: unknown[]): string[] {
  const hosts = urls.flatMap((url) => {
    if (typeof url !== "string") return [];
    try {
      return [new URL(url).hostname];
    } catch {
      return [];
    }
  });
  return [...new Set(hosts.filter(Boolean))];
}

/**
 * The hosts of the model servers you defined yourself in pi's models.json (`providers.*.baseUrl`),
 * e.g. a local model on another machine: pi's own model servers, like OpenCode's service.
 */
export function piCustomModelHosts(root: string): string[] {
  const parsed = readJsonc(path.join(root, "models.json")) as {
    providers?: Record<string, { baseUrl?: unknown }>;
  } | null;
  return hostsOf(Object.values(parsed?.providers ?? {}).map((provider) => provider?.baseUrl));
}

/**
 * The hosts of the model servers you defined yourself in OpenCode's opencode.json(c)
 * (`provider.*.options.baseURL` or `providers.*.settings.baseURL`), e.g. a local model: OpenCode's own model servers.
 */
export function openCodeCustomModelHosts(configDir: string): string[] {
  return hostsOf([...customProviderUrls(configDir).values()]);
}

/**
 * The full URLs of the model servers defined in a provider home (OpenCode's opencode.json(c)
 * `baseURL`s, Pi's models.json `baseUrl`s), with their ports; none for the other CLIs. A page home
 * holds only the page model's provider, so for a page these are its own model servers.
 */
export function modelServerUrls(runtime: RuntimeName | null, home: ProviderHome): string[] {
  if (runtime === "opencode")
    return [...customProviderUrls(home.opencode?.config ?? home.root).values()];
  if (runtime === "pi") {
    const parsed = readJsonc(path.join(home.root, "models.json")) as {
      providers?: Record<string, { baseUrl?: unknown }>;
    } | null;
    return Object.values(parsed?.providers ?? {}).flatMap((provider) =>
      typeof provider?.baseUrl === "string" ? [provider.baseUrl] : [],
    );
  }
  return [];
}

/** What the provider CLI may reach and change in its own folders (`home`, see ProviderHome). */
export function providerAccess(runtime: RuntimeName | null, home: ProviderHome): ProviderAccess {
  // null: not a provider CLI (the project's check commands): no hosts, no state, no home.
  if (runtime === null) return NONE;
  const root = home.root;
  const at = (...parts: string[]) => path.join(root, ...parts);
  switch (runtime) {
    case "codex":
      // The root itself must be writable: its SQLite databases (goals, logs, state, threads)
      // create -wal/-shm/lock files next to them, and auth.json is refreshed by rename.
      return {
        ...NONE,
        // chatgpt.com: ChatGPT login; api.openai.com: API-key login; *.oaiusercontent.com:
        // ChatGPT file/asset content Codex fetches in the background (part of its model service).
        allowedDomains: ["chatgpt.com", "api.openai.com", "*.oaiusercontent.com"],
        writablePaths: [root],
        readOnlyPaths: [
          at("config.toml"),
          at("hooks.json"),
          at("AGENTS.md"),
          at("AGENTS.override.md"),
          at("rules"),
          at("prompts"),
          at("skills"),
          at("plugins"),
        ],
      };
    case "claude":
      // The root holds history, transcripts (projects/), shell snapshots, todos, credentials
      // and `.claude.json` (rewritten on every run), so it stays writable.
      return {
        allowedDomains: ["api.anthropic.com"],
        // Updates, telemetry and claude.ai connectors (mcp-proxy: asked dozens of times per turn
        // in the Task 3 live run); Kith does not offer claude.ai connectors in the sandbox.
        deniedDomains: [
          "downloads.claude.ai",
          "http-intake.logs.us5.datadoghq.com",
          "mcp-proxy.anthropic.com",
        ],
        writablePaths: [root, ...(home.stateFile ? [home.stateFile] : [])],
        readOnlyPaths: [
          at("settings.json"),
          at("settings.local.json"),
          at("CLAUDE.md"),
          at("hooks"),
          at("agents"),
          at("commands"),
          at("plugins"),
          at("skills"),
          at("output-styles"),
        ],
        env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      };
    case "opencode": {
      const dirs = home.opencode ?? {
        data: at("data"),
        config: root,
        cache: at("cache"),
        state: at("state"),
      };
      const cfg = (...parts: string[]) => path.join(dirs.config, ...parts);
      return {
        ...NONE,
        // opencode.ai: OpenCode Go; models.opencode.ai / models.dev: model catalog.
        // Plus the model servers you defined in opencode.json (your own, e.g. a local one).
        allowedDomains: [
          "opencode.ai",
          "models.opencode.ai",
          "models.dev",
          ...openCodeCustomModelHosts(dirs.config),
        ],
        // State, cache and config folders must be writable or it exits at start (EROFS creating
        // the state folder, `cache/opencode/bin`, `config/opencode/.gitignore`, measured in
        // Task 3). Its settings, instructions and add-on folders stay read-only; packages it
        // installs (cache, config node_modules) are a residual.
        writablePaths: [dirs.data, dirs.state, dirs.cache, dirs.config],
        readOnlyPaths: [
          cfg("opencode.json"),
          cfg("opencode.jsonc"),
          // Its older settings file, still loaded.
          cfg("config.json"),
          cfg("AGENTS.md"),
          ...["agent", "agents", "command", "commands", "mode", "modes", "plugin", "plugins"].map(
            (name) => cfg(name),
          ),
          ...["tool", "tools", "skill", "skills"].map((name) => cfg(name)),
        ],
      };
    }
    case "pi":
      // PI_CODING_AGENT_DIR holds auth.json (refreshed), models-store.json and sessions, so the
      // root stays writable; settings, custom models, instructions and add-ons are read-only.
      return {
        ...NONE,
        // opencode.ai: OpenCode Go (measured); the model servers you defined in models.json (your
        // own, e.g. a local one) too. Other configured providers are asked.
        allowedDomains: [
          ...(home.pageProvider === undefined || OPENCODE_PROVIDERS.has(home.pageProvider ?? "")
            ? ["opencode.ai"]
            : []),
          ...piCustomModelHosts(root),
        ],
        // pi's update/changelog check (asked repeatedly in the Task 3 live run).
        deniedDomains: ["pi.dev"],
        writablePaths: [root],
        // Everything pi's docs list as loaded from its folder (docs/configuration.md there):
        // settings, MCP servers (commands it starts), custom models, instructions and system
        // prompts, keybindings and add-ons. Its downloaded tools (bin/) and add-on cache
        // (tmp/extensions/) are written by pi itself, so they stay writable.
        readOnlyPaths: [
          at("settings.json"),
          at("mcp.json"),
          at("models.json"),
          at("keybindings.json"),
          ...["AGENTS.md", "AGENTS.MD", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.MD"].map(
            (name) => at(name),
          ),
          at("SYSTEM.md"),
          at("APPEND_SYSTEM.md"),
          at("extensions"),
          at("skills"),
          at("prompts"),
          at("themes"),
        ],
      };
    default:
      // Not measured yet: the user is asked for every host and the CLI gets no state folder.
      return NONE;
  }
}

/**
 * What a sandboxed session may read in your home folder without asking, besides the task's folder
 * and its own temp folder: the toolchains code needs to run (compilers, interpreters, package
 * caches), each named. Everything else in your home is hidden, your Git settings too (Kith passes
 * your Git name and email to the session instead).
 */
const TOOLCHAIN_READS = [
  ".local/bin",
  ".local/lib",
  ...["uv", "pnpm", "mise", "nodejs", "pipx", "virtualenvs"].map((name) => `.local/share/${name}`),
  ...[
    "pip",
    "uv",
    "pnpm",
    "yarn",
    "go-build",
    "node-gyp",
    "ms-playwright",
    "deno",
    "bun",
    "pre-commit",
    "matplotlib",
    "fontconfig",
  ].map((name) => `.cache/${name}`),
  // Cargo's installed tools and downloaded crates; not its config (registry tokens).
  ".cargo/bin",
  ".cargo/registry",
  ".cargo/git",
  ".rustup",
  ".npm",
  ".nvm",
  ".pyenv",
  ".bun",
  ".deno",
  "go/pkg",
  ".go",
  ".m2/repository",
  ".gradle/caches",
];

interface HomeReads {
  /** Hidden: your home folder, and what inside the readable parts is not for the agent. */
  denyRead: string[];
  /** Readable again inside it: toolchains, Git settings and the agent's own provider folders. */
  allowRead: string[];
}

/**
 * What a sandboxed session may read of your home folder (agent access design). By default
 * everything but the credential stores (Kith's list, other agents' logins): agents find data,
 * models, environments and tools themselves, as with Codex. With "Keep agents' reads to this
 * project" (`projectOnly`), the home folder is hidden but for the toolchains, Git settings and the
 * agent's own provider folders; the sandbox adds the task's folders and the project. `hidden` adds
 * folders to keep hidden inside the readable parts (Kith's own data folder).
 */
export function homeReads(
  home: ProviderHome | null,
  hidden: string[] = [],
  userHome: string = homedir(),
  projectOnly = false,
): HomeReads {
  const own = home
    ? [home.root, home.stateFile, ...Object.values(home.opencode ?? {})].filter(
        (entry): entry is string => !!entry,
      )
    : [];
  const overlaps = (a: string, b: string) => {
    const rel = path.relative(a, b);
    return rel === "" || !rel.startsWith("..") || !path.relative(b, a).startsWith("..");
  };
  // The agents' own logins: each is readable only by its own agent.
  const logins = PROVIDER_CONFIG_PATHS.map((entry) => path.join(userHome, entry));
  const others = logins.filter((login) => !own.some((root) => overlaps(root, login)));
  if (!projectOnly)
    return {
      denyRead: [
        ...CREDENTIAL_LOCATIONS.map((entry) => path.join(userHome, entry)).filter(
          (entry) => !own.some((root) => overlaps(root, entry)),
        ),
        ...others,
        ...hidden,
      ],
      allowRead: own,
    };
  return {
    denyRead: [userHome, ...others, ...hidden],
    allowRead: [...TOOLCHAIN_READS.map((entry) => path.join(userHome, entry)), ...own],
  };
}

/** Your keys, credential stores and histories: an agent is never given these, not even once. */
const CREDENTIAL_LOCATIONS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".config/gcloud",
  ".kube",
  ".docker/config.json",
  ".netrc",
  ".git-credentials",
  ".config/gh",
  ".config/hub",
  ".config/git/credentials",
  ".npmrc",
  ".pypirc",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".terraform.d/credentials.tfrc.json",
  ".vault-token",
  ".password-store",
  ".local/share/keyrings",
  ".local/share/kwalletd",
  ".config/op",
  ".mozilla",
  ".config/google-chrome",
  ".config/chromium",
  ".config/BraveSoftware",
  ".config/microsoft-edge",
  ".pki",
  ".gem/credentials",
  ".m2/settings.xml",
  ".gradle/gradle.properties",
  ".config/containers/auth.json",
  ".s3cfg",
  ".config/rclone",
  ".config/sops",
  ".config/age",
  ".config/Bitwarden CLI",
  ".thunderbird",
  // Clipboard history (passwords copied there).
  ".local/share/klipper",
  ".bash_history",
  ".zsh_history",
  ".local/share/fish",
  ".python_history",
  ".psql_history",
  ".mysql_history",
  // Its token only: downloaded models in ~/.cache/huggingface stay readable.
  ".cache/huggingface/token",
  ".cache/huggingface/stored_tokens",
  ...PROVIDER_CONFIG_PATHS,
];

/**
 * The credential location a folder is, is in, or holds (so allowing it would expose one), or
 * null. Such a folder is never opened to an agent: Kith refuses instead of asking.
 */
export function credentialLocation(folder: string, userHome: string = homedir()): string | null {
  const target = path.resolve(folder);
  for (const entry of CREDENTIAL_LOCATIONS) {
    const location = path.join(userHome, entry);
    const rel = path.relative(location, target);
    const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    const holds = !path.relative(target, location).startsWith("..");
    if (inside || holds) return location;
  }
  return null;
}
