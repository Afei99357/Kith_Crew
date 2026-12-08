import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AgentConfigContent,
  AgentConfigFile,
  AgentConfigFormat,
  AgentConfigKind,
  AgentConfigListing,
  AgentConfigScope,
  AgentConfigTracked,
  RuntimeName,
  SetAgentConfigInput,
} from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import type { Repositories } from "../db/repositories.js";
import { expandHome } from "../orchestration/task-paths.js";
import type { RuntimeRegistry } from "./runtime-registry.js";

interface CatalogEntry {
  id: string;
  runtime: RuntimeName;
  kind: AgentConfigKind;
  scope: AgentConfigScope;
  label: string;
  format: AgentConfigFormat;
  tracked: AgentConfigTracked;
  precedence: string;
  hotReload: string | null;
  docsUrl: string;
  resolve: (projectRoot: string, runtimeRoot: string) => string;
}

const CODEX_CONFIG_DOCS = "https://developers.openai.com/codex/config-reference";
const CODEX_AGENTS_DOCS = "https://developers.openai.com/codex/guides/agents-md";
const OPENCODE_CONFIG_DOCS = "https://opencode.ai/docs/config/";
const OPENCODE_RULES_DOCS = "https://opencode.ai/docs/rules/";
const CLAUDE_SETTINGS_DOCS = "https://code.claude.com/docs/en/settings";
const CLAUDE_MEMORY_DOCS = "https://code.claude.com/docs/en/memory";
const CLAUDE_MCP_DOCS = "https://code.claude.com/docs/en/mcp";
const CURSOR_CONFIG_DOCS = "https://cursor.com/docs/cli/reference/configuration";
const PI_CONFIG_DOCS =
  "https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/README.md";
const COPILOT_CONFIG_DOCS = "https://docs.github.com/en/copilot/how-tos/copilot-cli";
const COPILOT_INSTRUCTIONS_DOCS =
  "https://docs.github.com/en/copilot/customizing-copilot/adding-repository-custom-instructions-for-github-copilot";

const CATALOG: CatalogEntry[] = [
  {
    id: "codex.user.config",
    runtime: "codex",
    kind: "settings",
    scope: "user",
    label: "~/.codex/config.toml",
    format: "toml",
    tracked: "outside-repo",
    precedence:
      "User-level defaults. A trusted project’s .codex/config.toml overrides these; provider, auth and telemetry keys cannot be overridden at project scope. MCP servers live here under [mcp_servers.<id>].",
    hotReload: null,
    docsUrl: CODEX_CONFIG_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "config.toml"),
  },
  {
    id: "codex.project.config",
    runtime: "codex",
    kind: "settings",
    scope: "project",
    label: ".codex/config.toml",
    format: "toml",
    tracked: "tracked",
    precedence:
      "Applies only in projects you have trusted. Provider, auth and telemetry keys cannot be overridden here. MCP servers live here under [mcp_servers.<id>].",
    hotReload: null,
    docsUrl: CODEX_CONFIG_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".codex", "config.toml"),
  },
  {
    id: "codex.user.memory",
    runtime: "codex",
    kind: "memory",
    scope: "user",
    label: "~/.codex/AGENTS.md",
    format: "markdown",
    tracked: "outside-repo",
    precedence:
      "Global instructions, read first. Project AGENTS.md files are concatenated after and override it.",
    hotReload: null,
    docsUrl: CODEX_AGENTS_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "AGENTS.md"),
  },
  {
    id: "opencode.user.config",
    runtime: "opencode",
    kind: "settings",
    scope: "user",
    label: "~/.config/opencode/opencode.json",
    format: "jsonc",
    tracked: "outside-repo",
    precedence:
      'Global config. Merged with the project config; later configs override earlier ones only for conflicting keys. MCP servers live under the "mcp" key.',
    hotReload: "Most config changes apply to new sessions.",
    docsUrl: OPENCODE_CONFIG_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "opencode.json"),
  },
  {
    id: "opencode.project.config",
    runtime: "opencode",
    kind: "settings",
    scope: "project",
    label: "opencode.json",
    format: "jsonc",
    tracked: "tracked",
    precedence:
      'Merged over the global config per conflicting key. MCP servers live under the "mcp" key. Runs read the committed copy.',
    hotReload: "Most config changes apply to new sessions.",
    docsUrl: OPENCODE_CONFIG_DOCS,
    resolve: (projectRoot) => join(projectRoot, "opencode.json"),
  },
  {
    id: "opencode.user.memory",
    runtime: "opencode",
    kind: "memory",
    scope: "user",
    label: "~/.config/opencode/AGENTS.md",
    format: "markdown",
    tracked: "outside-repo",
    precedence:
      "Global rules. First match wins across scopes: if a project AGENTS.md exists, this global file is not read.",
    hotReload: null,
    docsUrl: OPENCODE_RULES_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "AGENTS.md"),
  },

  {
    id: "claude.user.settings",
    runtime: "claude",
    kind: "settings",
    scope: "user",
    label: "~/.claude/settings.json",
    format: "json",
    tracked: "outside-repo",
    precedence:
      "Lowest priority. Project and local settings override it key by key; permission rules merge across scopes.",
    hotReload: "Most settings apply to a running session.",
    docsUrl: CLAUDE_SETTINGS_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "settings.json"),
  },
  {
    id: "claude.project.settings",
    runtime: "claude",
    kind: "settings",
    scope: "project",
    label: ".claude/settings.json",
    format: "json",
    tracked: "tracked",
    precedence: "Overrides user settings key by key; local settings override this.",
    hotReload: "Most settings apply to a running session.",
    docsUrl: CLAUDE_SETTINGS_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".claude", "settings.json"),
  },
  {
    id: "claude.local.settings",
    runtime: "claude",
    kind: "settings",
    scope: "local",
    label: ".claude/settings.local.json",
    format: "json",
    tracked: "gitignored",
    precedence: "Highest file scope; overrides project and user settings. Git-ignored.",
    hotReload: "Most settings apply to a running session.",
    docsUrl: CLAUDE_SETTINGS_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".claude", "settings.local.json"),
  },
  {
    id: "claude.project.mcp",
    runtime: "claude",
    kind: "mcp",
    scope: "project",
    label: ".mcp.json",
    format: "json",
    tracked: "tracked",
    precedence:
      "Project-scoped MCP servers under mcpServers, shared through version control. Each requires approval before use.",
    hotReload: null,
    docsUrl: CLAUDE_MCP_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".mcp.json"),
  },
  {
    id: "claude.user.memory",
    runtime: "claude",
    kind: "memory",
    scope: "user",
    label: "~/.claude/CLAUDE.md",
    format: "markdown",
    tracked: "outside-repo",
    precedence: "Every CLAUDE.md that loads is concatenated, this user file first.",
    hotReload: null,
    docsUrl: CLAUDE_MEMORY_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "CLAUDE.md"),
  },
  {
    id: "claude.project.memory",
    runtime: "claude",
    kind: "memory",
    scope: "project",
    label: "CLAUDE.md",
    format: "markdown",
    tracked: "tracked",
    precedence:
      "Concatenated after the user file. Claude does not read AGENTS.md directly; import it here.",
    hotReload: null,
    docsUrl: CLAUDE_MEMORY_DOCS,
    resolve: (projectRoot) => join(projectRoot, "CLAUDE.md"),
  },
  {
    id: "cursor.user.settings",
    runtime: "cursor",
    kind: "settings",
    scope: "user",
    label: "~/.cursor/cli-config.json",
    format: "json",
    tracked: "outside-repo",
    precedence: "Global Cursor Agent CLI settings: permissions, display, model and sandbox.",
    hotReload: null,
    docsUrl: CURSOR_CONFIG_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "cli-config.json"),
  },
  {
    id: "cursor.project.settings",
    runtime: "cursor",
    kind: "settings",
    scope: "project",
    label: ".cursor/cli.json",
    format: "json",
    tracked: "tracked",
    precedence:
      "Project-level permissions only. Other Cursor CLI settings stay in the global cli-config.json.",
    hotReload: null,
    docsUrl: CURSOR_CONFIG_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".cursor", "cli.json"),
  },
  {
    id: "cursor.user.mcp",
    runtime: "cursor",
    kind: "mcp",
    scope: "user",
    label: "~/.cursor/mcp.json",
    format: "json",
    tracked: "outside-repo",
    precedence: "User-scoped MCP servers for Cursor Agent CLI.",
    hotReload: null,
    docsUrl: CURSOR_CONFIG_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "mcp.json"),
  },
  {
    id: "cursor.project.mcp",
    runtime: "cursor",
    kind: "mcp",
    scope: "project",
    label: ".cursor/mcp.json",
    format: "json",
    tracked: "tracked",
    precedence: "Project-scoped MCP servers shared through version control.",
    hotReload: null,
    docsUrl: CURSOR_CONFIG_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".cursor", "mcp.json"),
  },
  {
    id: "pi.user.settings",
    runtime: "pi",
    kind: "settings",
    scope: "user",
    label: "~/.pi/agent/settings.json",
    format: "jsonc",
    tracked: "outside-repo",
    precedence:
      "Global Pi settings for all projects. The project .pi/settings.json overrides it by key.",
    hotReload: null,
    docsUrl: PI_CONFIG_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "settings.json"),
  },
  {
    id: "pi.project.settings",
    runtime: "pi",
    kind: "settings",
    scope: "project",
    label: ".pi/settings.json",
    format: "jsonc",
    tracked: "tracked",
    precedence: "Project settings override global Pi settings by key.",
    hotReload: null,
    docsUrl: PI_CONFIG_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".pi", "settings.json"),
  },
  {
    id: "pi.user.memory",
    runtime: "pi",
    kind: "memory",
    scope: "user",
    label: "~/.pi/agent/AGENTS.md",
    format: "markdown",
    tracked: "outside-repo",
    precedence: "Global instructions loaded by Pi for every project.",
    hotReload: null,
    docsUrl: PI_CONFIG_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "AGENTS.md"),
  },
  {
    id: "copilot.user.config",
    runtime: "copilot",
    kind: "settings",
    scope: "user",
    label: "~/.copilot/config.json",
    format: "json",
    tracked: "outside-repo",
    precedence: "The CLI's persisted settings, including the model chosen with /model.",
    hotReload: null,
    docsUrl: COPILOT_CONFIG_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "config.json"),
  },
  {
    id: "copilot.user.mcp",
    runtime: "copilot",
    kind: "mcp",
    scope: "user",
    label: "~/.copilot/mcp-config.json",
    format: "json",
    tracked: "outside-repo",
    precedence: "MCP servers every Copilot CLI session starts with.",
    hotReload: null,
    docsUrl: COPILOT_CONFIG_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "mcp-config.json"),
  },
  {
    id: "copilot.project.settings",
    runtime: "copilot",
    kind: "settings",
    scope: "project",
    label: ".github/copilot/settings.json",
    format: "json",
    tracked: "tracked",
    precedence: "Repository settings, read over the user config.",
    hotReload: null,
    docsUrl: COPILOT_CONFIG_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".github", "copilot", "settings.json"),
  },
  {
    id: "copilot.local.settings",
    runtime: "copilot",
    kind: "settings",
    scope: "local",
    label: ".github/copilot/settings.local.json",
    format: "json",
    tracked: "gitignored",
    precedence: "Personal settings layer over repository settings; not committed.",
    hotReload: null,
    docsUrl: COPILOT_CONFIG_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".github", "copilot", "settings.local.json"),
  },
  {
    id: "copilot.user.memory",
    runtime: "copilot",
    kind: "memory",
    scope: "user",
    label: "~/.copilot/copilot-instructions.md",
    format: "markdown",
    tracked: "outside-repo",
    precedence: "Personal instructions applied to every repository.",
    hotReload: null,
    docsUrl: COPILOT_INSTRUCTIONS_DOCS,
    resolve: (_projectRoot, runtimeRoot) => join(runtimeRoot, "copilot-instructions.md"),
  },
  {
    id: "copilot.project.memory",
    runtime: "copilot",
    kind: "memory",
    scope: "project",
    label: ".github/copilot-instructions.md",
    format: "markdown",
    tracked: "tracked",
    precedence: "Repository instructions, read alongside AGENTS.md.",
    hotReload: null,
    docsUrl: COPILOT_INSTRUCTIONS_DOCS,
    resolve: (projectRoot) => join(projectRoot, ".github", "copilot-instructions.md"),
  },
];

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function isWritable(path: string): boolean {
  let target = existsSync(path) ? path : dirname(path);
  while (!existsSync(target) && target !== dirname(target)) {
    target = dirname(target);
  }
  try {
    accessSync(target, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export class AgentConfigService {
  constructor(
    private readonly repos: Repositories,
    private readonly runtimes: RuntimeRegistry,
  ) {}

  /** A project's agent config files: its own (project, local) and your personal ones. */
  async list(projectId: string): Promise<AgentConfigListing> {
    return this.listAt(this.projectRoot(projectId));
  }

  /** Your personal agent config files (in your home folder), without a project. */
  async listPersonal(): Promise<AgentConfigListing> {
    return this.listAt(null);
  }

  async read(projectId: string, fileId: string): Promise<AgentConfigContent> {
    return this.readAt(this.projectRoot(projectId), fileId);
  }

  async readPersonal(fileId: string): Promise<AgentConfigContent> {
    return this.readAt(null, fileId);
  }

  async write(
    projectId: string,
    fileId: string,
    input: SetAgentConfigInput,
  ): Promise<AgentConfigContent> {
    return this.writeAt(this.projectRoot(projectId), fileId, input);
  }

  async writePersonal(fileId: string, input: SetAgentConfigInput): Promise<AgentConfigContent> {
    return this.writeAt(null, fileId, input);
  }

  private projectRoot(projectId: string): string {
    const project = this.repos.getProject(projectId);
    if (!project) throw new HarnessError("NOT_FOUND", "Project not found.");
    return project.canonicalPath;
  }

  /** Without a project (`root` null) only your personal files exist. */
  private async listAt(root: string | null): Promise<AgentConfigListing> {
    const files: AgentConfigFile[] = [];
    for (const entry of CATALOG) {
      if (root === null && entry.scope !== "user") continue;
      const path = await this.pathFor(root ?? homedir(), entry);
      const exists = existsSync(path);
      const content = exists ? readFileSync(path, "utf8") : "";
      files.push({
        id: entry.id,
        runtime: entry.runtime,
        kind: entry.kind,
        scope: entry.scope,
        label: entry.label,
        path,
        format: entry.format,
        tracked: entry.tracked,
        exists,
        size: exists ? statSync(path).size : 0,
        version: exists ? hashContent(content) : null,
        writable: isWritable(path),
        precedence: entry.precedence,
        hotReload: entry.hotReload,
        docsUrl: entry.docsUrl,
      });
    }
    return { files };
  }

  private async readAt(root: string | null, fileId: string): Promise<AgentConfigContent> {
    const entry = this.entry(fileId);
    if (root === null && entry.scope !== "user")
      throw new HarnessError("NOT_FOUND", "Agent config file not found.");
    const path = await this.pathFor(root ?? homedir(), entry);
    const exists = existsSync(path);
    const content = exists ? readFileSync(path, "utf8") : "";
    return {
      id: entry.id,
      path,
      exists,
      content,
      version: exists ? hashContent(content) : null,
    };
  }

  private async writeAt(
    root: string | null,
    fileId: string,
    input: SetAgentConfigInput,
  ): Promise<AgentConfigContent> {
    const current = await this.readAt(root, fileId);
    if (input.version !== current.version) {
      throw new HarnessError(
        "VERSION_CONFLICT",
        "This file changed on disk. Reload it before saving.",
        false,
        { currentVersion: current.version },
      );
    }
    const path = current.path;
    if (!isWritable(path)) {
      throw new HarnessError("VALIDATION_ERROR", `This file is not writable: ${path}`);
    }
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temporary, input.content, "utf8");
    renameSync(temporary, path);
    return this.readAt(root, fileId);
  }

  private entry(fileId: string): CatalogEntry {
    const entry = CATALOG.find((item) => item.id === fileId);
    if (!entry) throw new HarnessError("NOT_FOUND", "Agent config file not found.");
    return entry;
  }

  private async pathFor(projectRoot: string, entry: CatalogEntry): Promise<string> {
    const runtimeRoot = await this.runtimes.configRoot(entry.runtime);
    return entry.resolve(projectRoot, expandHome(runtimeRoot ?? homedir()));
  }
}
