import { z } from "zod";
import { AgentFallbackSchema, EnginePolicyInputSchema } from "./orchestration.js";
import {
  PAGE_COMMENT_MAX,
  PAGE_COMMENTS_MAX,
  type Page,
  PagePartCommentSchema,
  SECTION_ID,
} from "./pages.js";

import {
  RUNTIME_NAMES,
  type RuntimeName,
  RuntimeNameSchema,
  RuntimeSelectionSchema,
} from "./runtime-selection.js";

export {
  RUNTIME_NAMES,
  type RuntimeName,
  RuntimeNameSchema,
  type RuntimeSelection,
  RuntimeSelectionSchema,
} from "./runtime-selection.js";

export interface RuntimeProviderInfo {
  id: RuntimeName;
  label: string;
  executable: string;
  installHint: string;
  docsUrl: string;
  profileCapable: boolean;
  executionReady: boolean;
  /** Runs through a generic adapter that has not yet been verified against the live CLI. */
  preview?: boolean;
  /**
   * Not offered: Kith does not discover it or list it anywhere (its adapter stays, so it can come
   * back by removing the flag).
   */
  hidden?: boolean;
  /** How to sign in from a terminal: a command, optionally followed by ", then …". */
  signInHint: string;
}

export const RUNTIME_PROVIDERS: RuntimeProviderInfo[] = [
  {
    id: "codex",
    signInHint: "codex login",
    label: "Codex",
    executable: "codex",
    installHint: "npm i -g @openai/codex",
    docsUrl: "https://developers.openai.com/codex/cli/",
    profileCapable: true,
    executionReady: true,
  },
  {
    id: "opencode",
    signInHint: "opencode auth login",
    label: "OpenCode",
    executable: "opencode",
    installHint: "https://opencode.ai",
    docsUrl: "https://opencode.ai/docs/",
    profileCapable: false,
    executionReady: true,
  },
  {
    id: "claude",
    signInHint: "claude auth login",
    label: "Claude Code",
    executable: "claude",
    installHint: "npm i -g @anthropic-ai/claude-code",
    docsUrl: "https://code.claude.com/docs/en/settings",
    profileCapable: true,
    executionReady: true,
  },
  {
    id: "cursor",
    signInHint: "agent login",
    label: "Cursor",
    executable: "cursor-agent",
    installHint: "curl https://cursor.com/install -fsS | bash",
    docsUrl: "https://cursor.com/docs/cli/reference/configuration",
    profileCapable: false,
    executionReady: true,
    preview: true,
  },
  {
    id: "pi",
    signInHint: "pi, then type /login and pick a provider",
    label: "pi",
    executable: "pi",
    installHint: "https://github.com/badlogic/pi-mono",
    docsUrl: "https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/README.md",
    profileCapable: false,
    executionReady: true,
  },
  {
    id: "copilot",
    signInHint: "copilot login",
    label: "GitHub Copilot CLI",
    executable: "copilot",
    installHint: "npm i -g @github/copilot",
    docsUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli",
    profileCapable: false,
    executionReady: true,
    preview: true,
  },
  {
    id: "antigravity",
    signInHint: "agy, then sign in in the browser it opens",
    label: "Antigravity CLI",
    executable: "agy",
    installHint: "see antigravity.google/docs/cli (Google's successor to Gemini CLI)",
    docsUrl: "https://antigravity.google/docs/cli/acp/",
    profileCapable: false,
    executionReady: true,
    preview: false,
    // Hidden (2026-11-20): it keeps its login in the system keyring, so it cannot run in Kith's
    // sandbox, and its lead is not held read-only. Gemini models run sandboxed through OpenCode
    // or pi instead.
    hidden: true,
  },
];

/** The providers Kith offers (discovers and lists): every provider not marked hidden. */
export const OFFERED_PROVIDERS = RUNTIME_PROVIDERS.filter((provider) => !provider.hidden);

export function isOfferedRuntime(runtime: string): boolean {
  return OFFERED_PROVIDERS.some((provider) => provider.id === runtime);
}

export function runtimeProviderInfo(runtime: RuntimeName): RuntimeProviderInfo {
  return RUNTIME_PROVIDERS.find((provider) => provider.id === runtime) ?? RUNTIME_PROVIDERS[0]!;
}

export const RuntimeValidationStatusSchema = z.enum([
  "verified",
  "configured-but-unverified",
  "unavailable",
]);
export type RuntimeValidationStatus = z.infer<typeof RuntimeValidationStatusSchema>;

export const RuntimeCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  interactivePermissions: z.boolean(),
  interactiveQuestions: z.boolean(),
  followUpTurns: z.boolean(),
  resumeSession: z.boolean(),
  modelDiscovery: z.boolean(),
  accountIdentityDiscovery: z.boolean(),
  resourceUsageEvents: z.boolean(),
});
export type RuntimeCapabilities = z.infer<typeof RuntimeCapabilitiesSchema>;

export const ModelOptionSchema = z.object({
  runtime: RuntimeNameSchema,
  provider: z.string(),
  id: z.string(),
  displayName: z.string(),
  description: z.string().nullable().default(null),
  reasoningEfforts: z.array(z.string()).default([]),
  supportsImages: z.boolean().default(false),
  /** The model's context size in tokens, when the runtime lists it (pi does). */
  contextWindow: z.number().int().positive().optional(),
  status: RuntimeValidationStatusSchema,
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

/** One login a multi-provider CLI (OpenCode, pi) has: a stored login or an API key. */
export const ProviderLoginSchema = z.object({
  name: z.string(),
  source: z.enum(["stored", "api-key"]),
  /** The environment variable an API key comes from, when known. Never the key itself. */
  variable: z.string().nullable().default(null),
});
export type ProviderLogin = z.infer<typeof ProviderLoginSchema>;

/**
 * Who a provider is signed in as. Every provider reports this the same way:
 * `signed-out` means Kith confirmed there is no working login (the provider can't be used),
 * `unknown` means the CLI doesn't say. `detail` carries the CLI's own reason when a check failed.
 */
export const RuntimeAccountSchema = z.object({
  state: z.enum(["signed-in", "signed-out", "unknown"]),
  identity: z.string().nullable().default(null),
  detail: z.string().nullable().default(null),
  logins: z.array(ProviderLoginSchema).default([]),
});
export type RuntimeAccount = z.infer<typeof RuntimeAccountSchema>;

export const RuntimeInstallationSchema = z.object({
  runtime: RuntimeNameSchema,
  available: z.boolean(),
  executablePath: z.string().nullable(),
  signInCommand: z.string().optional(),
  version: z.string().nullable(),
  configRoot: z.string().nullable(),
  status: RuntimeValidationStatusSchema,
  capabilities: RuntimeCapabilitiesSchema,
  models: z.array(ModelOptionSchema),
  account: RuntimeAccountSchema.default({
    state: "unknown",
    identity: null,
    detail: null,
    logins: [],
  }),
  diagnostics: z.array(z.string()).default([]),
  /** What Kith's sandbox leaves open for this agent here, shown as a warning (OpenCode on macOS). */
  sandboxWarning: z.string().optional(),
  discoveredAt: z.string(),
});
export type RuntimeInstallation = z.infer<typeof RuntimeInstallationSchema>;

export const RuntimeInventorySchema = z.object({
  runtimes: z.array(RuntimeInstallationSchema),
  refreshedAt: z.string(),
});
export type RuntimeInventory = z.infer<typeof RuntimeInventorySchema>;

export const RuntimeProfileSchema = z.object({
  id: z.string(),
  runtime: RuntimeNameSchema,
  label: z.string(),
  nativeConfigRoot: z.string().nullable(),
  configProfile: z.string().nullable(),
  /** A separately managed OpenCode binary and its most recent probe. */
  openCode: z
    .object({
      executable: z.string(),
      installation: RuntimeInstallationSchema,
      defaultModel: z.string().nullable(),
    })
    .optional(),
  displayIdentity: z.string().nullable(),
  /** Identity reported by a probe of this account’s native configuration. */
  detectedIdentity: z.string().optional(),
  validationStatus: RuntimeValidationStatusSchema,
  isDefault: z.boolean().default(false),
  /** At most this many sessions at once on this login; null = no cap. */
  maxSessions: z.number().int().min(1).max(16).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>;

/** Providers whose CLI runs in Kith's sandbox at Ask and Workspace. */
export const SANDBOXED_RUNTIMES = ["codex", "claude", "opencode", "pi"] as const;
export type SandboxedRuntime = (typeof SANDBOXED_RUNTIMES)[number];
export function isSandboxedRuntime(runtime: string): runtime is SandboxedRuntime {
  return (SANDBOXED_RUNTIMES as readonly string[]).includes(runtime);
}

/** pi's model argument: `provider/model` when the selection names a provider apart. */
export function piModelArg(provider: string | null, model: string): string {
  return provider && !model.includes("/") ? `${provider}/${model}` : model;
}

export const AgentConfigFormatSchema = z.enum(["json", "jsonc", "markdown", "toml", "yaml"]);
export type AgentConfigFormat = z.infer<typeof AgentConfigFormatSchema>;

export const AgentConfigScopeSchema = z.enum(["user", "project", "local"]);
export type AgentConfigScope = z.infer<typeof AgentConfigScopeSchema>;

export const AgentConfigKindSchema = z.enum(["settings", "memory", "mcp"]);
export type AgentConfigKind = z.infer<typeof AgentConfigKindSchema>;

export const AgentConfigTrackedSchema = z.enum(["tracked", "gitignored", "outside-repo"]);
export type AgentConfigTracked = z.infer<typeof AgentConfigTrackedSchema>;

export const AgentConfigFileSchema = z.object({
  id: z.string(),
  runtime: RuntimeNameSchema,
  kind: AgentConfigKindSchema,
  scope: AgentConfigScopeSchema,
  label: z.string(),
  path: z.string(),
  format: AgentConfigFormatSchema,
  tracked: AgentConfigTrackedSchema,
  exists: z.boolean(),
  size: z.number().int().nonnegative(),
  version: z.string().nullable(),
  writable: z.boolean(),
  precedence: z.string(),
  hotReload: z.string().nullable(),
  docsUrl: z.string().url(),
});
export type AgentConfigFile = z.infer<typeof AgentConfigFileSchema>;

export const AgentConfigListingSchema = z.object({
  files: z.array(AgentConfigFileSchema),
});
export type AgentConfigListing = z.infer<typeof AgentConfigListingSchema>;

export const AgentConfigContentSchema = z.object({
  id: z.string(),
  path: z.string(),
  exists: z.boolean(),
  content: z.string(),
  version: z.string().nullable(),
});
export type AgentConfigContent = z.infer<typeof AgentConfigContentSchema>;

export const SetAgentConfigInputSchema = z.object({
  content: z.string().max(2_000_000),
  version: z.string().nullable(),
});
export type SetAgentConfigInput = z.infer<typeof SetAgentConfigInputSchema>;

export const ValidationResultSchema = z.object({
  ok: z.boolean(),
  status: RuntimeValidationStatusSchema,
  messages: z.array(z.string()),
});
export type ValidationResult = z.infer<typeof ValidationResultSchema>;

export const DirectoryEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  isSymlink: z.boolean(),
});
export type DirectoryEntry = z.infer<typeof DirectoryEntrySchema>;

export const DirectoryListingSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  home: z.string(),
  projectsRoot: z.string().nullable(),
  entries: z.array(DirectoryEntrySchema),
});
export type DirectoryListing = z.infer<typeof DirectoryListingSchema>;

export const GitStatusSchema = z.object({
  isGitRepo: z.boolean(),
  isBare: z.boolean(),
  isNested: z.boolean(),
  isWorktree: z.boolean(),
  branch: z.string().nullable(),
  headSha: z.string().nullable(),
  detached: z.boolean(),
  dirty: z.boolean(),
  untrackedCount: z.number(),
  changedCount: z.number(),
  gitCommonDir: z.string().nullable(),
  repoRoot: z.string().nullable(),
});
export type GitStatus = z.infer<typeof GitStatusSchema>;

export const VerificationCommandSchema = z.object({
  name: z.string().min(1).max(80),
  argv: z.array(z.string().min(1)).min(1).max(64),
  cwd: z.string().nullable().default(null),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(30 * 60 * 1000)
    .default(120000),
  required: z.boolean().default(true),
  enabled: z.boolean().default(true),
  kind: z.enum(["test", "lint", "typecheck", "build", "custom"]).default("custom"),
});
export type VerificationCommand = z.infer<typeof VerificationCommandSchema>;

export const ProjectAgentSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  runtime: RuntimeNameSchema,
  profileId: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  enabled: z.boolean(),
  isDefault: z.boolean(),
  color: z.string(),
  sortOrder: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectAgent = z.infer<typeof ProjectAgentSchema>;

export const ProjectAgentInputSchema = z.object({
  name: z.string().min(1).max(80),
  runtime: RuntimeNameSchema,
  profileId: z.string().nullable().default(null),
  provider: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  reasoningEffort: z.string().nullable().default(null),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#6ea8fe"),
});
export type ProjectAgentInput = z.infer<typeof ProjectAgentInputSchema>;

export const ProjectAgentPatchSchema = ProjectAgentInputSchema.partial();
export type ProjectAgentPatch = z.infer<typeof ProjectAgentPatchSchema>;

export const PermissionLevelSchema = z.enum(["ask", "workspace", "full"]);
export type PermissionLevel = z.infer<typeof PermissionLevelSchema>;

/** Permission levels from the most to the least restricted. */
export const PERMISSION_LEVELS: readonly PermissionLevel[] = PermissionLevelSchema.options;

/** Whether going from one level to another gives the agents more freedom. */
export const loosens = (from: PermissionLevel, to: PermissionLevel): boolean =>
  PERMISSION_LEVELS.indexOf(to) > PERMISSION_LEVELS.indexOf(from);

/** The permission levels' names, everywhere Kith shows or tells them. */
export const permissionLabel: Record<PermissionLevel, string> = {
  ask: "Ask before changes",
  workspace: "Auto-approve in the task's folder",
  full: "Full access",
};

/** Task states in which a started task's work is not over: its permissions can still change. */
const PERMISSIONS_CHANGEABLE_STATUSES: readonly TaskStatus[] = [
  "queued",
  "preparing",
  "running",
  "needs_attention",
  "stopped",
  "interrupted",
];

/**
 * Whether a started task's permission level can change now: while it is running, paused or
 * waiting for you; not before it starts (its settings are edited instead) or once it finished.
 */
export const permissionsChangeable = (task: {
  status: string;
  archivedAt: string | null;
}): boolean =>
  !task.archivedAt && (PERMISSIONS_CHANGEABLE_STATUSES as readonly string[]).includes(task.status);

/** One change of a running task's permission level, as recorded in its history. */
export const PermissionChangeSchema = z.object({
  id: z.number().int(),
  from: PermissionLevelSchema,
  to: PermissionLevelSchema,
  at: z.string(),
  /** Questions that were waiting for you and the new level answered. */
  allowed: z.number().int().nonnegative(),
});
export type PermissionChange = z.infer<typeof PermissionChangeSchema>;

/** The level one writing session of a task ran under: the lead's own (workerId null) or a worker's. */
export const TurnLevelSchema = z.object({
  attemptId: z.string(),
  workerId: z.string().nullable(),
  level: PermissionLevelSchema,
});
export type TurnLevel = z.infer<typeof TurnLevelSchema>;

/**
 * A saved "Always…" answer for a project: a site (sandbox host pattern) or a folder,
 * allowed or denied without asking.
 */
export const PermissionRuleSchema = z.object({
  /** `file`: a secret file allowed to be read, by its path inside the project (`.env`). */
  kind: z.enum(["site", "folder", "file"]),
  value: z.string().min(1),
  action: z.enum(["allow", "deny"]),
  /** A folder allow for reading only (absent: writable). */
  access: z.literal("read").optional(),
});
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;
/** Which saved rule to remove: rules are unique per kind and value. */
export const PermissionRuleKeySchema = PermissionRuleSchema.pick({
  kind: true,
  value: true,
});
export type PermissionRuleKey = z.infer<typeof PermissionRuleKeySchema>;

/**
 * Per-project switches that narrow what agents may use (agent access design); all off by
 * default, which matches Claude Code and Codex.
 */
export const AgentAccessSchema = z.object({
  /** Agents read only the task, the project and tool folders; the rest of the home is hidden. */
  projectOnlyReads: z.boolean().default(false),
  /** No devices (GPU, USB, camera, audio) in the sandbox. */
  noDevices: z.boolean().default(false),
  /** Local addresses (localhost, the local network) ask like the internet. */
  noLocalServices: z.boolean().default(false),
  /**
   * The default for new tasks' "Allow local sockets": programs may use local (Unix) sockets, as
   * multiprocessing needs (PyTorch data loading with workers, `datasets` with num_proc).
   */
  localSockets: z.boolean().optional(),
});
export type AgentAccess = z.infer<typeof AgentAccessSchema>;

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  canonicalPath: z.string(),
  gitCommonDir: z.string().nullable(),
  isGitRepo: z.boolean(),
  baseRef: z.string().nullable(),
  defaultSelection: RuntimeSelectionSchema,
  harnessInstructions: z.string().nullable(),
  verificationCommands: z.array(VerificationCommandSchema).default([]),
  skillDefaults: z.array(z.string()).default([]),
  /**
   * The skills ticked for new pages of this project; null when the user never set them: the
   * built-in page skills.
   */
  pageSkillIds: z.array(z.string()).nullable().default(null),
  selectedSkills: z.array(z.string()).default([]),
  enabledRuntimes: z.array(RuntimeNameSchema).default(["codex", "opencode"]),
  /** Task folders this project keeps; null follows the Kith-wide number (Settings → Resources). */
  worktreeRetention: z.number().int().min(0).max(100).nullable().default(null),
  worktreeSetupScript: z.string().max(20000).nullable().default(null),
  worktreeCleanupScript: z.string().max(20000).nullable().default(null),
  permissionLevel: PermissionLevelSchema.default("ask"),
  /** Helpers on/off for new tasks; off keeps the rows saved. */
  helpersEnabled: z.boolean().default(true),
  /** Helper agent rows new tasks start with, in order of preference; at least one while on. */
  helperAgents: z.array(RuntimeSelectionSchema).max(16).default([]),
  agentFallback: AgentFallbackSchema.optional(),
  hideSecretFiles: z.boolean().default(false),
  agentAccess: AgentAccessSchema.default({
    projectOnlyReads: false,
    noDevices: false,
    noLocalServices: false,
  }),
  /** The project's folder no longer exists on disk (deleted or moved outside Kith). */
  folderMissing: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const CreateProjectInputSchema = z.object({
  name: z.string().min(1).max(120),
  parentDir: z.string().min(1),
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-zA-Z0-9._-]+$/),
  initializeGit: z.boolean().default(true),
  createReadme: z.boolean().default(true),
  createInitialCommit: z.boolean().default(true),
  defaultSelection: RuntimeSelectionSchema.optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

export const ImportProjectInputSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  path: z.string().min(1),
  initializeGit: z.boolean().default(false),
  createInitialCommit: z.boolean().default(false),
  defaultSelection: RuntimeSelectionSchema.optional(),
});
export type ImportProjectInput = z.infer<typeof ImportProjectInputSchema>;

export const ProjectPatchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  baseRef: z.string().nullable().optional(),
  defaultSelection: RuntimeSelectionSchema.optional(),
  harnessInstructions: z.string().nullable().optional(),
  verificationCommands: z.array(VerificationCommandSchema).optional(),
  skillDefaults: z.array(z.string()).optional(),
  selectedSkills: z.array(z.string()).optional(),
  enabledRuntimes: z.array(RuntimeNameSchema).optional(),
  worktreeRetention: z.number().int().min(0).max(100).nullable().optional(),
  worktreeSetupScript: z.string().max(20000).nullable().optional(),
  worktreeCleanupScript: z.string().max(20000).nullable().optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  helpersEnabled: z.boolean().optional(),
  helperAgents: z.array(RuntimeSelectionSchema).max(16).optional(),
  agentFallback: AgentFallbackSchema.optional(),
  hideSecretFiles: z.boolean().optional(),
  agentAccess: AgentAccessSchema.optional(),
});
export type ProjectPatch = z.infer<typeof ProjectPatchSchema>;

export const TaskStatusSchema = z.enum([
  "draft",
  "queued",
  "preparing",
  "running",
  "needs_attention",
  "stopped",
  "awaiting_review",
  "interrupted",
  "failed",
  "cancelled",
  "done",
  "merge_conflict",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const PrioritySchema = z.number().int().min(0).max(4);
export type Priority = z.infer<typeof PrioritySchema>;

export const TaskModeSchema = z.enum(["direct", "planned"]);
export type TaskMode = z.infer<typeof TaskModeSchema>;

export const TaskCompletionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("merged"), head: z.string(), branch: z.string().nullable() }),
  z.object({
    kind: z.literal("kept"),
    commit: z.string().nullable(),
    repository: z.string().optional(),
    path: z.string().optional(),
    tree: z.string().optional(),
    committed: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("already_satisfied") }),
]);
export type TaskCompletion = z.infer<typeof TaskCompletionSchema>;

export const TaskSchema = z.object({
  engineVersion: z.enum(["legacy", "lead-v1"]).optional(),
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  prompt: z.string(),
  acceptanceCriteria: z.string().nullable(),
  baseRef: z.string().nullable(),
  selection: RuntimeSelectionSchema,
  mode: TaskModeSchema.default("direct"),
  supervisionEnabled: z.boolean().default(false),
  agentId: z.string().nullable().default(null),
  selectedSkillIds: z.array(z.string()).default([]),
  selectedSkills: z.array(z.string()).default([]),
  priority: PrioritySchema,
  status: TaskStatusSchema,
  completion: TaskCompletionSchema.nullable().optional(),
  archivedAt: z.string().nullable().default(null),
  revision: z.number().int(),
  activeAttemptId: z.string().nullable(),
  worktreeId: z.string().nullable(),
  lastResultSummary: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

export const CreateTaskInputSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1).max(200),
  prompt: z.string().min(1),
  acceptanceCriteria: z.string().nullable().optional(),
  baseRef: z.string().nullable().optional(),
  selection: RuntimeSelectionSchema.optional(),
  mode: TaskModeSchema.default("direct"),
  supervisionEnabled: z.boolean().optional(),
  agentId: z.string().nullable().optional(),
  selectedSkillIds: z.array(z.string()).optional(),
  selectedSkills: z.array(z.string()).default([]),
  priority: PrioritySchema.default(2),
});
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

export const TaskPatchSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  prompt: z.string().min(1).optional(),
  acceptanceCriteria: z.string().nullable().optional(),
  baseRef: z.string().nullable().optional(),
  selection: RuntimeSelectionSchema.optional(),
  mode: TaskModeSchema.optional(),
  supervisionEnabled: z.boolean().optional(),
  agentId: z.string().nullable().optional(),
  selectedSkillIds: z.array(z.string()).optional(),
  selectedSkills: z.array(z.string()).optional(),
  priority: PrioritySchema.optional(),
});
export type TaskPatch = z.infer<typeof TaskPatchSchema>;

export const AttemptStateSchema = z.enum([
  "starting",
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);
export type AttemptState = z.infer<typeof AttemptStateSchema>;

export const AttemptSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  subtaskId: z.string().nullable().default(null),
  runtime: RuntimeNameSchema,
  profileId: z.string().nullable(),
  model: z.string().nullable(),
  nativeSessionId: z.string().nullable(),
  nativeThreadId: z.string().nullable(),
  state: AttemptStateSchema,
  pid: z.number().int().nullable(),
  processStartedAtMs: z.number().int().nullable(),
  processGroupId: z.number().int().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  exitSignal: z.string().nullable(),
  error: z.string().nullable(),
  /**
   * The permission level a writing session (the lead implementing a step, or a worker) started
   * under; null for read-only sessions (the lead's planning turns, helpers) and Kith's own runs.
   */
  permissionLevel: PermissionLevelSchema.nullable().default(null),
});
export type Attempt = z.infer<typeof AttemptSchema>;

export const WorktreeStateSchema = z.enum(["creating", "ready", "needs_reconciliation", "removed"]);
export type WorktreeState = z.infer<typeof WorktreeStateSchema>;

export const WorktreeSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  path: z.string(),
  branch: z.string(),
  baseSha: z.string(),
  state: WorktreeStateSchema,
  createdAt: z.string(),
  verifiedAt: z.string().nullable(),
  /** When the folder was removed (cleaned up); null while it exists or for older removals. */
  removedAt: z.string().nullable().optional(),
  /** Produced files (not tool caches) the folder held when removed; null when not known. */
  removedOutputs: z.number().int().nullable().optional(),
  /** Of those, how many had never reached the project; null when not known. */
  removedUnplaced: z.number().int().nullable().optional(),
});
export type Worktree = z.infer<typeof WorktreeSchema>;

export const WorktreeDetailSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  taskTitle: z.string(),
  taskStatus: TaskStatusSchema,
  taskAgentId: z.string().nullable(),
  branch: z.string(),
  path: z.string(),
  state: WorktreeStateSchema,
  createdAt: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  dirty: z.boolean(),
  changedCount: z.number().int(),
  untrackedCount: z.number().int(),
  protected: z.boolean(),
  reclaimable: z.boolean(),
});
export type WorktreeDetail = z.infer<typeof WorktreeDetailSchema>;

export const WorktreeSummarySchema = z.object({
  total: z.number().int(),
  active: z.number().int(),
  needsReview: z.number().int(),
  uncommitted: z.number().int(),
  totalBytes: z.number().int(),
});
export type WorktreeSummary = z.infer<typeof WorktreeSummarySchema>;

export const ProjectWorktreesSchema = z.object({
  worktrees: z.array(WorktreeDetailSchema),
  summary: WorktreeSummarySchema,
});
export type ProjectWorktrees = z.infer<typeof ProjectWorktreesSchema>;

export const WorktreeReclaimResultSchema = z.object({
  removed: z.array(z.string()),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
  reclaimedBytes: z.number().int(),
});
export type WorktreeReclaimResult = z.infer<typeof WorktreeReclaimResultSchema>;

export const InteractionKindSchema = z.enum(["permission", "question"]);
export type InteractionKind = z.infer<typeof InteractionKindSchema>;

export const InteractionStatusSchema = z.enum([
  "pending",
  "responding",
  "resolved",
  "expired",
  "stale",
]);
export type InteractionStatus = z.infer<typeof InteractionStatusSchema>;

export const InteractionSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  attemptId: z.string(),
  nativeSessionId: z.string().nullable(),
  nativeRequestId: z.string(),
  kind: InteractionKindSchema,
  operation: z.string(),
  resource: z.string().nullable(),
  displaySummary: z.string(),
  details: z.record(z.string(), z.unknown()),
  allowedResponses: z.array(z.string()),
  status: InteractionStatusSchema,
  reply: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type Interaction = z.infer<typeof InteractionSchema>;

export const InteractionResponseSchema = z.object({
  // task / deny / always_deny: answers to the sandbox's network question.
  response: z.enum([
    "once",
    "task",
    "always",
    "reject",
    "deny",
    "always_deny",
    "answer",
    "accept",
    "decline",
  ]),
  message: z.string().optional(),
  answers: z.array(z.array(z.string())).optional(),
});
export type InteractionResponse = z.infer<typeof InteractionResponseSchema>;

/** One line of a task's permission record: what was asked, and how it was answered. */
export interface PermissionRecordEntry {
  at: string;
  what: string;
  answer: string;
  /** "you": the user answered; "remembered": Kith reused the user's "for this task" answer;
   * "change": the user's change of the task's permission level answered it. */
  by: "you" | "remembered" | "change";
  /** What kind of thing was allowed or denied, for a compact row. */
  topic?: "command" | "internet" | "site" | "folder" | "file" | "other";
  /** Its subject: the command, the site, the folders. */
  subject?: string;
}

export const EventTypeSchema = z.enum([
  "project.created",
  "project.imported",
  "project.updated",
  "project.removed",
  "runtime.discovered",
  "runtime.validation_failed",
  "runtime.account_updated",
  "task.created",
  "task.archived",
  "task.unarchived",
  "task.updated",
  "task.queued",
  "task.preparing",
  "task.running",
  "task.needs_attention",
  "task.awaiting_review",
  "task.failed",
  "task.stopped",
  "task.interrupted",
  "task.cancelled",
  "message.queued",
  "message.delivered",
  "task.accepted",
  "task.merged",
  "task.completed_no_changes",
  "task.changes_kept",
  "task.merge_conflict",
  "task.removed",
  "worktree.create_requested",
  "worktree.created",
  "worktree.reconciled",
  "worktree.setup_completed",
  "worktree.setup_failed",
  "worktree.cleanup_completed",
  "worktree.cleanup_failed",
  "worktree.removed",
  "worktree.reclaimed",
  "worktree.kept",
  "attempt.started",
  "attempt.exited",
  "attempt.recovered",
  "agent.message.delta",
  "agent.message.completed",
  "agent.reasoning.delta",
  "agent.tool.started",
  "agent.tool.completed",
  "agent.turn.started",
  "session.started",
  "session.stopped",
  "session.closed",
  "agent.turn.completed",
  "agent.turn.failed",
  "agent.session.created",
  "interaction.requested",
  "interaction.responded",
  "interaction.expired",
  "git.diff_updated",
  "git.merge_completed",
  "git.merge_failed",
  "resource.limit_exceeded",
  "plan.requested",
  "plan.proposed",
  "plan.invalid",
  "plan.started",
  "plan.revised",
  "plan.cancelled",
  "supervisor.cycle_started",
  "supervisor.decision",
  "supervisor.attempt_failed",
  "supervisor.failed",
  "supervisor.needs_attention",
  "supervisor.completed",
  "subtask.ready",
  "subtask.claimed",
  "subtask.started",
  "subtask.waiting_permission",
  "subtask.implementation_finished",
  "verification.started",
  "verification.skipped",
  "verification.passed",
  "verification.failed",
  "subtask.repair_started",
  "subtask.verified",
  "subtask.blocked",
  "budget.exhausted",
  "parent.verification_started",
  "parent.ready_for_review",
  "task.resumed",
  "graph.reconciled",
  "skills.discovered",
  "skills.selection_changed",
  "skills.created",
  "skills.updated",
  "skills.deleted",
  "skills.imported",
  "skills.snapshot_created",
  "skills.provisioned",
  "skills.collision",
  "skills.unprovisioned",
  "agent.created",
  "agent.updated",
  "agent.deleted",
  "subtask.agent_assigned",
  "webhook.created",
  "webhook.updated",
  "webhook.deleted",
  "webhook.delivered",
  "webhook.delivery_failed",
  "tracker.post_failed",
  "workflow.started",
  "workflow.paused",
  "workflow.resumed",
  "workflow.done",
  "workflow.task_started",
  "workflow.task_start_failed",
  "process.output",
  "process.exited",
  "page.updated",
  "page.message",
  "page.version",
  "warning",
  "error",
]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const EventEnvelopeSchema = z.object({
  id: z.number().int(),
  timestamp: z.string(),
  type: EventTypeSchema,
  taskId: z.string().nullable(),
  attemptId: z.string().nullable(),
  projectId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
});
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

export const ChangeFileSchema = z.object({
  path: z.string(),
  oldPath: z.string().nullable().default(null),
  status: z.enum(["added", "modified", "deleted", "renamed", "untracked", "conflicted"]),
  additions: z.number().int().nullable(),
  deletions: z.number().int().nullable(),
  binary: z.boolean(),
});

export type ChangeFile = z.infer<typeof ChangeFileSchema>;

export const CommitEntrySchema = z.object({
  sha: z.string(),
  subject: z.string(),
  author: z.string(),
  committedAt: z.string(),
});

export type CommitEntry = z.infer<typeof CommitEntrySchema>;

export const TaskChangeSetSchema = z.object({
  workingTreeDirty: z.boolean().optional(),
  snapshot: z
    .object({
      capturedAt: z.string(),
      dirty: z.boolean(),
      committedHead: z.string().nullable(),
      untrackedContentsOmitted: z.boolean(),
    })
    .optional(),
  baseSha: z.string().nullable(),
  headSha: z.string().nullable(),
  branch: z.string().nullable(),
  files: z.array(ChangeFileSchema),
  /** New files in the task's folder that no step committed: shown, never merged. */
  left: z.array(ChangeFileSchema).optional(),
  commits: z.array(CommitEntrySchema),
  patch: z.string(),
  hasChanges: z.boolean(),
  warnings: z.array(z.string()),
});
export type TaskChangeSet = z.infer<typeof TaskChangeSetSchema>;

export const DiffFilePatchSchema = z.object({
  path: z.string(),
  oldPath: z.string().nullable(),
  status: ChangeFileSchema.shape.status,
  additions: z.number().int().nullable(),
  deletions: z.number().int().nullable(),
  binary: z.boolean(),
  patch: z.string(),
  truncated: z.boolean(),
});
export type DiffFilePatch = z.infer<typeof DiffFilePatchSchema>;

export const CommitDetailSchema = CommitEntrySchema.extend({
  body: z.string(),
  files: z.array(ChangeFileSchema),
  patch: z.string(),
  additions: z.number().int(),
  deletions: z.number().int(),
  truncated: z.boolean(),
});
export type CommitDetail = z.infer<typeof CommitDetailSchema>;

export const WorktreeFileEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(["file", "directory"]),
  size: z.number().int().nonnegative(),
});
export type WorktreeFileEntry = z.infer<typeof WorktreeFileEntrySchema>;

export const WorktreeFileListingSchema = z.object({
  path: z.string(),
  entries: z.array(WorktreeFileEntrySchema),
});
export type WorktreeFileListing = z.infer<typeof WorktreeFileListingSchema>;

export const WorktreeFileContentSchema = z.object({
  path: z.string(),
  /** The file's full location on the Kith machine, for opening it outside Kith. */
  absolutePath: z.string().default(""),
  size: z.number().int().nonnegative(),
  content: z.string(),
  encoding: z.enum(["utf8", "binary"]),
  truncated: z.boolean(),
});
export type WorktreeFileContent = z.infer<typeof WorktreeFileContentSchema>;

export const MergeWorkspaceStateSchema = z.object({
  path: z.string(),
  dirty: z.boolean(),
  changes: z.array(z.object({ path: z.string(), status: z.string() })),
  truncated: z.boolean(),
});
export type MergeWorkspaceState = z.infer<typeof MergeWorkspaceStateSchema>;

/** Where merging a branch into the task clashes: per file, the incoming and task sides. */
export const MergeConflictSchema = z.object({
  path: z.string(),
  regions: z.array(z.object({ line: z.number(), incoming: z.string(), task: z.string() })),
});
export type MergeConflict = z.infer<typeof MergeConflictSchema>;

export const MergePreflightSchema = z.object({
  taskWorkspace: MergeWorkspaceStateSchema.optional(),
  destinationWorkspace: MergeWorkspaceStateSchema.optional(),
  taskBranch: z.string(),
  destinationBranch: z.string(),
  destinationDirty: z.boolean(),
  /** The branch your project folder has checked out (null: detached or unknown). A merge into
   * another branch happens in a temporary checkout and leaves your folder alone. */
  projectBranch: z.string().nullable().optional(),
  divergent: z.boolean(),
  fastForwardPossible: z.boolean(),
  conflictPredicted: z.boolean(),
  /** The clashing regions when a conflict is predicted. */
  conflicts: z.array(MergeConflictSchema).default([]),
  messages: z.array(z.string()),
});
export type MergePreflight = z.infer<typeof MergePreflightSchema>;

export const ProviderModelDefaultSchema = z.object({
  runtime: RuntimeNameSchema,
  provider: z.string().nullable(),
  model: z.string().nullable(),
  reasoningEffort: z.string().nullable().default(null),
});
export type ProviderModelDefault = z.infer<typeof ProviderModelDefaultSchema>;

export const ProviderSettingsSchema = z.object({
  enabled: z.array(RuntimeNameSchema),
  defaultModels: z.array(ProviderModelDefaultSchema).default([]),
});
export type ProviderSettings = z.infer<typeof ProviderSettingsSchema>;

export const LoginHoldSchema = z.object({
  accountKey: z.string(),
  until: z.string().nullable(),
  reason: z.string(),
  createdAt: z.string(),
});
export type LoginHold = z.infer<typeof LoginHoldSchema>;

export const ExecutionSettingsSchema = z.object({
  memoryReserveMb: z.number().int().min(0),
  /** Lead and worker agent sessions running at once across all tasks and providers. */
  maxLeadWorkerAgents: z.number().int().min(1).max(16).default(2),
  /** Task folders each project keeps; older finished ones are removed when a new one is made. */
  worktreeRetention: z.number().int().min(0).max(100).default(10),
});
export type ExecutionSettings = z.infer<typeof ExecutionSettingsSchema>;

/** `GET /api/settings/updates`: Kith's version and the update notice (npm package only). */
export const UpdateStatusSchema = z.object({
  current: z.string(),
  /** False in a clone, which is updated with Git: no notice. */
  installedFromNpm: z.boolean(),
  /** The user's setting: ask npm once a day. */
  check: z.boolean(),
  /** KITH_NO_UPDATE_CHECK=1 turns it off whatever the setting. */
  envOff: z.boolean(),
  /** The latest version npm named at the last check; null: never asked. */
  latest: z.string().nullable(),
  checkedAt: z.string().nullable(),
  newer: z.boolean(),
});
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;
export const UpdateSettingsPatchSchema = z.object({ check: z.boolean() }).strict();

export const ResourceProcessSchema = z.object({
  pid: z.number().int(),
  ppid: z.number().int(),
  name: z.string(),
  cpuPercent: z.number(),
  rssBytes: z.number(),
  taskId: z.string().nullable(),
  attemptId: z.string().nullable(),
});
export type ResourceProcess = z.infer<typeof ResourceProcessSchema>;

/** One GPU on this machine. Numbers are null when Kith can't read them; `note` says why. */
export const GpuInfoSchema = z.object({
  /** PCI address on Linux ("0000:03:00.0"); an index elsewhere. */
  slot: z.string(),
  name: z.string(),
  vendor: z.enum(["amd", "nvidia", "intel", "apple", "other"]),
  busyPercent: z.number().nullable(),
  memoryUsedBytes: z.number().nullable(),
  memoryTotalBytes: z.number().nullable(),
  note: z.string().nullable(),
});
export type GpuInfo = z.infer<typeof GpuInfoSchema>;

/** Kith's disk use, measured in the background; `measuredAt` is null until the first measurement. */
export const DiskUsageSchema = z.object({
  measuredAt: z.string().nullable(),
  totalBytes: z.number(),
  /** Each project's task folders, with their agents' folders. Largest first. */
  projects: z.array(
    z.object({
      projectId: z.string(),
      name: z.string(),
      folders: z.number().int(),
      bytes: z.number(),
    }),
  ),
  /** The database with its write-ahead files. */
  databaseBytes: z.number(),
  backups: z.object({ count: z.number().int(), bytes: z.number() }),
  /** Logs, skills and the rest of Kith's data folder. */
  otherBytes: z.number(),
});
export type DiskUsage = z.infer<typeof DiskUsageSchema>;

export const ResourceSnapshotSchema = z.object({
  sampledAt: z.string(),
  cpuPercent: z.number(),
  loadAverage: z.tuple([z.number(), z.number(), z.number()]),
  cpuCount: z.number().int(),
  memoryTotalBytes: z.number(),
  memoryAvailableBytes: z.number(),
  memoryUsedBytes: z.number(),
  swapTotalBytes: z.number(),
  swapFreeBytes: z.number(),
  activeTasks: z.number().int(),
  queuedTasks: z.number().int(),
  processes: z.array(ResourceProcessSchema),
  /** False where Kith can't list processes (it reads them from Linux's /proc). */
  processesAvailable: z.boolean().optional(),
  gpus: z.array(GpuInfoSchema).optional(),
});
export type ResourceSnapshot = z.infer<typeof ResourceSnapshotSchema>;

export const ModelAccessUpdateSchema = z.object({
  models: z.array(z.string().min(1).max(1024)).max(1000).nullable(),
});
export const modelAccessKey = (model: string, provider: string | null): string =>
  JSON.stringify([provider, model]);
export interface ProviderModelAccess {
  runtime: RuntimeName;
  custom: boolean;
  configured: boolean;
  available: ModelOption[];
  choices: ModelOption[];
}

export const AllowanceMetricSchema = z.enum(["cost", "tokens"]);
export type AllowanceMetric = z.infer<typeof AllowanceMetricSchema>;
export const AllowanceChangeSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set"),
    metric: AllowanceMetricSchema,
    model: z.string().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(1_000_000_000_000).nullable(),
  }),
  z.object({
    action: z.literal("refill"),
    metric: AllowanceMetricSchema,
    model: z.string().min(1).max(500).optional(),
  }),
]);
export type AllowanceChange = z.infer<typeof AllowanceChangeSchema>;

/** Cost allowance amounts use cents when configured and USD when displayed. */
export interface AllowanceBalance {
  limit: number | null;
  used: number;
  remaining: number | null;
  unpricedRecords: number;
  enforced: boolean;
  /** A cost limit from before enforcement: a refill starts a verified, enforced window. */
  refillToEnforce: boolean;
}

export interface ProviderAllowances {
  workspace: Record<AllowanceMetric, AllowanceBalance>;
  project: Record<AllowanceMetric, AllowanceBalance> | null;
  modelCosts: Array<{ model: string; balance: AllowanceBalance }>;
  lifetime: UsageTotals;
  modelRates: Array<{
    model: string;
    /** Per-million rates, or only a source when the provider's SDK priced the work itself. */
    rates: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      source: string;
    };
    estimateUsd: number;
  }>;
}

export const UsageGroupSchema = z.enum(["project", "task", "agent", "provider"]);
export type UsageGroup = z.infer<typeof UsageGroupSchema>;

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedApiCostUsd: number | null;
  unpricedRecords: number;
  records: number;
}

export interface ProviderUsageSummary {
  totals: UsageTotals;
  rows: Array<UsageTotals & { id: string; label: string; targetId: string | null }>;
}

export const ErrorCodeSchema = z.enum([
  "INVALID_PROJECT_PATH",
  "GIT_NOT_INITIALIZED",
  "GIT_NO_BASE_COMMIT",
  "GIT_WORKTREE_CONFLICT",
  "PROFILE_NOT_AUTHENTICATED",
  "MODEL_NOT_AVAILABLE",
  "RUNTIME_CAPABILITY_UNAVAILABLE",
  "TASK_ALREADY_RUNNING",
  "INVALID_STATE_TRANSITION",
  "INTERACTION_STALE",
  "INTERACTION_ALREADY_RESOLVED",
  "VERSION_CONFLICT",
  "SCRIPT_FAILED",
  "RESOURCE_LIMIT_UNAVAILABLE",
  "SANDBOX_UNAVAILABLE",
  "MERGE_CONFLICT",
  "RECOVERY_REQUIRES_ATTENTION",
  "NOT_FOUND",
  "VALIDATION_ERROR",
  "UNAUTHORIZED_ORIGIN",
  "PAYLOAD_TOO_LARGE",
  "INTERNAL_ERROR",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
    retryable: z.boolean(),
    correlationId: z.string().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export class HarnessError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    retryable = false,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }

  toApiError(correlationId?: string): ApiError {
    return {
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        ...(this.details ? { details: this.details } : {}),
        ...(correlationId ? { correlationId } : {}),
      },
    };
  }
}

const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  draft: ["queued"],
  queued: ["preparing", "cancelled"],
  preparing: ["running", "failed", "cancelled", "interrupted"],
  running: ["needs_attention", "awaiting_review", "interrupted", "failed", "cancelled", "stopped"],
  needs_attention: ["running", "cancelled", "interrupted", "failed", "stopped"],
  stopped: ["queued", "running", "cancelled", "failed", "interrupted"],
  awaiting_review: ["queued", "done", "merge_conflict", "cancelled"],
  done: [],
  merge_conflict: ["awaiting_review", "done"],
  interrupted: ["queued", "cancelled", "stopped"],
  failed: ["queued", "cancelled"],
  cancelled: ["queued"],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) {
    throw new HarnessError(
      "INVALID_STATE_TRANSITION",
      `Invalid task transition: ${from} -> ${to}`,
      false,
      { from, to },
    );
  }
}

export function nextTaskStatuses(from: TaskStatus): readonly TaskStatus[] {
  return TASK_TRANSITIONS[from] ?? [];
}

export const VerificationResultSchema = z.enum(["passed", "failed", "error", "skipped"]);
export type VerificationResult = z.infer<typeof VerificationResultSchema>;

export const VerificationRunSchema = z.object({
  id: z.string(),
  parentTaskId: z.string(),
  subtaskId: z.string().nullable(),
  assignmentId: z.string().nullable().optional(),
  commandRef: z.string(),
  commandDisplay: z.string(),
  exitCode: z.number().int().nullable(),
  result: VerificationResultSchema,
  startedAt: z.string(),
  endedAt: z.string(),
  stdoutDigest: z.string().nullable(),
  stdoutExcerpt: z.string(),
  stderrDigest: z.string().nullable(),
  stderrExcerpt: z.string(),
  artifactPath: z.string().nullable(),
});
export type VerificationRun = z.infer<typeof VerificationRunSchema>;

export const SkillScopeSchema = z.enum(["global", "project"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

/** The roles a skill can be for. */
export const SkillRoleSchema = z.enum(["lead", "worker", "helper"]);
export type SkillRole = z.infer<typeof SkillRoleSchema>;

export const SkillSchema = z.object({
  id: z.string(),
  projectId: z.string().nullable(),
  scope: SkillScopeSchema,
  name: z.string(),
  description: z.string(),
  directory: z.string(),
  contentHash: z.string(),
  /** Comes with Kith (the page and task skills): not edited in place; duplicate it to edit. */
  builtIn: z.boolean().default(false),
  /** The roles it is for (`kith-roles`); absent or null: every role. */
  roles: z.array(SkillRoleSchema).min(1).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Skill = z.infer<typeof SkillSchema>;

/** The built-in skill for pages: ticked for new pages. */
export const BUILT_IN_PAGE_SKILL_NAMES = ["kith-pages"] as const;

/** The built-in skills for tasks: preselected for new tasks in every project, once. */
export const BUILT_IN_TASK_SKILL_NAMES = [
  "kith-planning",
  "kith-reviewing",
  "kith-test-first",
  "kith-root-cause",
  "kith-prove-it",
  "kith-research",
] as const;

/** Which built-ins a skill belongs to: pages or tasks; null for a skill that is not built-in. */
export function builtInKind(skill: Pick<Skill, "builtIn" | "name">): "pages" | "tasks" | null {
  if (!skill.builtIn) return null;
  if ((BUILT_IN_PAGE_SKILL_NAMES as readonly string[]).includes(skill.name)) return "pages";
  if ((BUILT_IN_TASK_SKILL_NAMES as readonly string[]).includes(skill.name)) return "tasks";
  return null;
}

export const SkillDetailSchema = SkillSchema.extend({
  body: z.string(),
  files: z.array(z.string()),
});
export type SkillDetail = z.infer<typeof SkillDetailSchema>;

export const SkillListSchema = z.object({
  skills: z.array(SkillSchema),
  legacyUnmappedNames: z.array(z.string()).default([]),
  /** Built-in skills kept out of the library by the user's own skill of the same name. */
  blockedBuiltIns: z.array(z.string()).default([]),
});
export type SkillList = z.infer<typeof SkillListSchema>;

export const TaskSkillSnapshotSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  skillId: z.string(),
  name: z.string(),
  projectId: z.string().nullable(),
  contentHash: z.string(),
  snapshotDirectory: z.string(),
  provisionedPaths: z.array(z.string()),
  createdAt: z.string(),
});
export type TaskSkillSnapshot = z.infer<typeof TaskSkillSnapshotSchema>;

export const TaskMessageRoleSchema = z.enum(["user", "assistant", "system"]);
export type TaskMessageRole = z.infer<typeof TaskMessageRoleSchema>;

export const TaskMessageKindSchema = z.enum([
  "message",
  "plan",
  "subtask",
  "verification",
  "permission",
  "session",
  "error",
  "note",
  /** A new version of a page the task's agents made (pageId, version, title, whatChanged). */
  "page_card",
]);
export type TaskMessageKind = z.infer<typeof TaskMessageKindSchema>;

export const TaskMessageStatusSchema = z.enum([
  "queued",
  "sent",
  "streaming",
  "delivered",
  "failed",
  "interrupted",
  "pending",
  "resolved",
]);
export type TaskMessageStatus = z.infer<typeof TaskMessageStatusSchema>;

export const TaskAttachmentSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  mediaType: z.enum(["image/png", "image/jpeg", "text/plain", "application/pdf"]),
  bytes: z.number().int().positive(),
  page: z.number().int().min(1).max(10000).optional(),
});

export type TaskAttachment = z.infer<typeof TaskAttachmentSchema>;
export const DocumentReadCoverageSchema = z.object({
  attachmentId: TaskAttachmentSchema.shape.id,
  filename: z.string(),
  totalPages: z.number().int().positive(),
  textPages: z.array(z.number().int().positive()),
  imagePages: z.array(z.number().int().positive()),
});
export type DocumentReadCoverage = z.infer<typeof DocumentReadCoverageSchema>;

export const TaskAttachmentIdsSchema = z.array(TaskAttachmentSchema.shape.id).max(8);
export const TaskAttachmentPagesSchema = z.record(
  TaskAttachmentSchema.shape.id,
  TaskAttachmentSchema.shape.page.unwrap(),
);
export type TaskAttachmentPages = z.infer<typeof TaskAttachmentPagesSchema>;

export function supportsTaskAttachmentImages(
  selection: { runtime: RuntimeName; model: string | null },
  models: readonly ModelOption[],
): boolean {
  if (selection.runtime !== "codex" && selection.runtime !== "claude") return false;
  const model = models.find(
    (entry) => entry.runtime === selection.runtime && entry.id === selection.model,
  );
  return model?.supportsImages ?? selection.runtime === "claude";
}

export const TaskMessageSchema = z.object({
  seq: z.number().int(),
  id: z.string(),
  taskId: z.string(),
  sessionId: z.string().nullable(),
  attemptId: z.string().nullable(),
  role: TaskMessageRoleSchema,
  kind: TaskMessageKindSchema,
  agentId: z.string().nullable().default(null),
  agentName: z.string().nullable().default(null),
  text: z.string(),
  /** What the agent was thinking while writing this message, when its provider sends it. */
  reasoning: z.string().default(""),
  payload: z.record(z.string(), z.unknown()),
  status: TaskMessageStatusSchema,
  dedupeKey: z.string().nullable(),
  createdAt: z.string(),
  deliveredAt: z.string().nullable(),
});
export type TaskMessage = z.infer<typeof TaskMessageSchema>;

export const AgentSessionStateSchema = z.enum(["active", "stopped", "closed", "interrupted"]);
export type AgentSessionState = z.infer<typeof AgentSessionStateSchema>;

export const AgentSessionSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runtime: RuntimeNameSchema,
  model: z.string().nullable(),
  nativeSessionId: z.string().nullable(),
  nativeThreadId: z.string().nullable(),
  state: AgentSessionStateSchema,
  createdAt: z.string(),
  closedAt: z.string().nullable(),
  lastActivityAt: z.string(),
});
export type AgentSession = z.infer<typeof AgentSessionSchema>;

export const WebhookKindSchema = z.enum(["slack.v1", "discord.v1"]);
export type WebhookKind = z.infer<typeof WebhookKindSchema>;

export const WebhookProfileSchema = z.enum(["minimal", "standard"]);
export type WebhookProfile = z.infer<typeof WebhookProfileSchema>;

export const WebhookPresetSchema = z.enum(["attention", "all", "custom"]);
export type WebhookPreset = z.infer<typeof WebhookPresetSchema>;

export const WebhookTaskEventTypeSchema = z.enum([
  "task.needs_attention",
  "task.awaiting_review",
  "task.failed",
  "task.merged",
  "task.completed_no_changes",
  "task.changes_kept",
  "task.cancelled",
]);
export type WebhookTaskEventType = z.infer<typeof WebhookTaskEventTypeSchema>;

export const WebhookEventTypeSchema = z.enum([
  "task.needs_attention",
  "task.awaiting_review",
  "task.failed",
  "task.merged",
  "task.completed_no_changes",
  "task.changes_kept",
  "task.cancelled",
  "webhook.test",
]);
export type WebhookEventType = z.infer<typeof WebhookEventTypeSchema>;

export const WebhookLastTestSchema = z.enum([
  "none",
  "success",
  "transient_failure",
  "permanent_failure",
]);
export type WebhookLastTest = z.infer<typeof WebhookLastTestSchema>;

export const WebhookSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  kind: WebhookKindSchema,
  profile: WebhookProfileSchema,
  preset: WebhookPresetSchema,
  events: z.array(WebhookTaskEventTypeSchema),
  graceSeconds: z.union([z.literal(0), z.literal(60), z.literal(180), z.literal(600)]),
  enabled: z.boolean(),
  paused: z.boolean(),
  urlHost: z.string().nullable(),
  hasSecret: z.boolean(),
  lastTest: WebhookLastTestSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Webhook = z.infer<typeof WebhookSchema>;

export const WebhookInputSchema = z.object({
  name: z.string().min(1).max(100),
  kind: WebhookKindSchema,
  url: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "Webhook URL must use HTTPS."),
  secret: z.string().max(500).nullable().default(null),
  profile: WebhookProfileSchema.default("minimal"),
  preset: WebhookPresetSchema.default("attention"),
  events: z.array(WebhookTaskEventTypeSchema).default([]),
  graceSeconds: z.union([z.literal(0), z.literal(60), z.literal(180), z.literal(600)]).default(180),
  enabled: z.boolean().default(false),
});
export type WebhookInput = z.infer<typeof WebhookInputSchema>;

export const WebhookPatchSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  url: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "Webhook URL must use HTTPS.")
    .optional(),
  secret: z.string().max(500).nullable().optional(),
  profile: WebhookProfileSchema.optional(),
  preset: WebhookPresetSchema.optional(),
  events: z.array(WebhookTaskEventTypeSchema).optional(),
  graceSeconds: z.union([z.literal(0), z.literal(60), z.literal(180), z.literal(600)]).optional(),
  enabled: z.boolean().optional(),
  paused: z.boolean().optional(),
});
export type WebhookPatch = z.infer<typeof WebhookPatchSchema>;

export const WebhookDeliverySchema = z.object({
  id: z.string(),
  webhookId: z.string(),
  eventId: z.number().int(),
  eventType: WebhookEventTypeSchema,
  taskId: z.string().nullable(),
  status: z.enum(["pending", "delivering", "delivered", "retrying", "failed", "paused"]),
  attempts: z.number().int(),
  responseStatus: z.number().int().nullable(),
  responseExcerpt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>;

export * from "./assignment-dependencies.js";
export * from "./lead-questions.js";
export * from "./orchestration.js";
export * from "./task-history.js";
export * from "./timeline-render.js";

/** A project's Linear connection as the UI sees it. The API key never leaves the server. */
export const LinearConnectionSchema = z.object({
  connected: z.boolean(),
  workspace: z.string().nullable(),
  teamId: z.string().nullable(),
  teamKey: z.string().nullable(),
  teamName: z.string().nullable(),
  /** Move the issue to the team's first "completed" status when Kith merges the task. */
  moveToDoneOnMerge: z.boolean(),
});
export type LinearConnection = z.infer<typeof LinearConnectionSchema>;

export const LinearConnectInputSchema = z.object({
  apiKey: z.string().min(10).optional(),
  teamId: z.string().min(1).optional(),
  moveToDoneOnMerge: z.boolean().optional(),
});
export type LinearConnectInput = z.infer<typeof LinearConnectInputSchema>;

export const LinearTeamSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
});
export type LinearTeam = z.infer<typeof LinearTeamSchema>;

export const LinearIssueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  url: z.string(),
  state: z.string(),
  stateType: z.string(),
  /** Issues that block this one ("blocked by" in Linear). */
  blockedBy: z.array(z.object({ id: z.string(), identifier: z.string() })),
  /** The Kith task already created from this issue, if any. */
  kithTaskId: z.string().nullable(),
  project: z.object({ id: z.string(), name: z.string() }).nullable(),
  cycle: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type LinearIssue = z.infer<typeof LinearIssueSchema>;

/** What the issue picker can filter by: the team's projects and cycles. */
export const LinearFiltersSchema = z.object({
  projects: z.array(z.object({ id: z.string(), name: z.string() })),
  cycles: z.array(z.object({ id: z.string(), name: z.string(), current: z.boolean() })),
});
export type LinearFilters = z.infer<typeof LinearFiltersSchema>;

/** The tracker issue a task was created from. */
export const TaskIssueLinkSchema = z.object({
  taskId: z.string(),
  provider: z.literal("linear"),
  issueId: z.string(),
  identifier: z.string(),
  title: z.string(),
  url: z.string(),
});
export type TaskIssueLink = z.infer<typeof TaskIssueLinkSchema>;

/** A named order for running some of a project's tasks: each starts after its prerequisites merge. */
export const TaskWorkflowItemSchema = z.object({
  taskId: z.string(),
  /** Tasks whose result must be available before this one starts. */
  after: z.array(z.string()),
  startBlock: z.string().optional(),
});
export type TaskWorkflowItem = z.infer<typeof TaskWorkflowItemSchema>;

export const TaskWorkflowSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  state: z.enum(["draft", "running", "paused", "done"]),
  items: z.array(TaskWorkflowItemSchema),
  /** Its started tasks that you paused (their lead is paused); tasks after them wait. */
  pausedTaskIds: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TaskWorkflow = z.infer<typeof TaskWorkflowSchema>;

/** One lead task to create. */
export const CreateLeadTaskInputSchema = z.object({
  task: CreateTaskInputSchema,
  attachmentIds: TaskAttachmentIdsSchema.optional(),
  attachmentPages: TaskAttachmentPagesSchema.optional(),
  policy: EnginePolicyInputSchema,
  /** Create the task from this Linear issue (id or key) and post progress back to it. */
  linearIssueId: z.string().min(1).optional(),
  /**
   * Create the task from this version of a page: the task is linked to it and may read the
   * page's folders; `allowWrite` (each one of the page's folders) may also be written.
   */
  page: z
    .object({
      pageId: z.string().min(1),
      version: z.number().int().positive(),
      sections: z.union([z.array(z.string().regex(SECTION_ID)).min(1).max(100), z.literal("all")]),
      allowWrite: z.array(z.string().min(1)).max(100).optional(),
    })
    .optional(),
});
export type CreateLeadTaskInput = z.infer<typeof CreateLeadTaskInputSchema>;

/** What a task created from a page is linked to. `deleted`: the page is gone since. */
export interface TaskPageLink {
  pageId: string;
  /** The page's title, or null when the page was deleted. */
  title: string | null;
  version: number;
  sections: string[] | "all";
  deleted?: true;
}

/** A page a task's agent made, as the task's Pages tab lists it. */
export interface TaskMadePage extends Page {
  /** The plan step whose session made it; null when the lead's own turn made it. */
  stepId: string | null;
  latestVersion: number | null;
}

/** `GET /api/tasks/:id/pages`: the page the task started from, and the pages it made. */
export interface TaskPagesList {
  startedFrom: TaskPageLink | null;
  /** Newest first. */
  made: TaskMadePage[];
}

/**
 * `POST /api/tasks/:id/page-comments`: comments on a page the task made, sent to the task's Chat.
 * `version` is the version shown; each part keeps the version it was chosen on (same page).
 */
export const TaskPageCommentsInputSchema = z
  .object({
    pageId: z.string().min(1).max(100),
    version: z.number().int().positive(),
    text: z.string().max(PAGE_COMMENT_MAX).default(""),
    parts: z.array(PagePartCommentSchema).max(PAGE_COMMENTS_MAX).default([]),
    /** One id per batch, kept until it is sent: a retry after a lost answer replays it. */
    requestId: z.string().min(1).max(128).optional(),
  })
  .refine((input) => input.parts.length > 0, "Send at least one comment on a part of the page.");
export type TaskPageCommentsInput = z.infer<typeof TaskPageCommentsInputSchema>;

/** What a task's user message carries when it holds comments on one of the task's pages. */
export const TaskPageCommentsSchema = z.object({
  pageId: z.string(),
  /** The version shown when the comments were sent. */
  version: z.number().int().positive(),
  /** The page's title then (agent text). */
  title: z.string(),
  parts: z.array(PagePartCommentSchema),
  /** The user's general note (the message's text is a summary Kith writes). */
  note: z.string().default(""),
});
export type TaskPageComments = z.infer<typeof TaskPageCommentsSchema>;

/** A `page_card` message's payload: a new version of a page the task made. */
export const TaskPageCardSchema = z.object({
  pageId: z.string(),
  version: z.number().int().positive(),
  /** Agent text, at most 120 characters. */
  title: z.string(),
  /** Agent text, at most 200 characters. */
  whatChanged: z.string(),
  stepId: z.string().nullable(),
});
export type TaskPageCard = z.infer<typeof TaskPageCardSchema>;

/** Several lead tasks created at once (all or none), optionally as one workflow. */
export const CreateLeadTasksInputSchema = z.object({
  tasks: z
    .array(CreateLeadTaskInputSchema.omit({ policy: true }))
    .min(1)
    .max(50),
  policy: EnginePolicyInputSchema,
  /** `after[i]` lists the indexes of the tasks task i waits for. */
  workflow: z
    .object({ name: z.string(), after: z.array(z.array(z.number().int().min(0))) })
    .nullable(),
});
export type CreateLeadTasksInput = z.infer<typeof CreateLeadTasksInputSchema>;
/** What a client sends: fields with defaults may be left out. */
export type CreateLeadTasksRequest = z.input<typeof CreateLeadTasksInputSchema>;
export type CreateLeadTasksResult = { tasks: Task[]; workflow: TaskWorkflow | null };

/** Two-way chat (Slack, Discord): Kith posts what needs you; you act with buttons or replies. */
export const ChatPlatformSchema = z.enum(["discord", "slack"]);
export type ChatPlatform = z.infer<typeof ChatPlatformSchema>;

/** A chat connection as the UI sees it; tokens never leave the server. */
export const ChatConnectionSchema = z.object({
  platform: ChatPlatformSchema,
  enabled: z.boolean(),
  configured: z.boolean(),
  channelId: z.string().nullable(),
  allowedUserIds: z.array(z.string()),
  /** Address for "Open in Kith" links (e.g. a Tailscale address); none leaves links out. */
  linkBase: z.string().nullable(),
  showCommands: z.boolean(),
  status: z.enum(["off", "connecting", "connected", "error"]),
  error: z.string().nullable(),
});
export type ChatConnection = z.infer<typeof ChatConnectionSchema>;

export const ChatConnectionInputSchema = z.object({
  enabled: z.boolean().optional(),
  /** Discord: the bot token. Slack: the bot token (xoxb-…). */
  botToken: z.string().min(10).optional(),
  /** Slack only: the app-level token for Socket Mode (xapp-…). */
  appToken: z.string().min(10).optional(),
  channelId: z.string().min(1).max(64).optional(),
  allowedUserIds: z.array(z.string().min(1).max(64)).max(50).optional(),
  linkBase: z.string().max(500).nullable().optional(),
  showCommands: z.boolean().optional(),
});
export type ChatConnectionInput = z.infer<typeof ChatConnectionInputSchema>;
export * from "./hold-time.js";
export * from "./hosts.js";
export * from "./workflow-order.js";

export interface AllowanceHold {
  runtime: RuntimeName;
  /** Where the limit lives: a workspace-wide model limit has scope "model". */
  scope: "workspace" | "project" | "model";
  model: string | null;
  metric: "tokens" | "cost";
  /** "reached": refill or raise it. "unverified": billing or price can't be checked. */
  kind: "reached" | "unverified";
}

/** Reads the allowance hold behind a waiting reason written by the server's turn gate. */
export function parseAllowanceHold(reason: string | null | undefined): AllowanceHold | null {
  const match = reason?.match(
    /^Waiting: (.+?)(?: reached its | has an active |'s )(workspace|project|(.+?) model) (token allowance|dollar limit)/,
  );
  if (!match) return null;
  const runtime = RUNTIME_NAMES.find((name) => runtimeProviderInfo(name).label === match[1]);
  if (!runtime) return null;
  return {
    runtime,
    scope: match[3] ? "model" : (match[2] as "workspace" | "project"),
    model: match[3] ?? null,
    metric: match[4] === "token allowance" ? "tokens" : "cost",
    kind: reason!.includes(" reached its ") ? "reached" : "unverified",
  };
}
export * from "./pages.js";
