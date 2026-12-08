import type {
  Project,
  ProjectAgent,
  ProjectAgentInput,
  ProjectAgentPatch,
  RuntimeInstallation,
  RuntimeSelection,
  ValidationResult,
} from "@kith/contracts";
import { HarnessError, runtimeProviderInfo } from "@kith/contracts";
import type { AgentRepository } from "../db/agent-repository.js";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import { ModelAccess } from "./model-access.js";
import type { RuntimeRegistry } from "./runtime-registry.js";
import type { SettingsService } from "./settings-service.js";

const COLORS = ["#6ea8fe", "#5cd07d", "#f2b84b", "#ff8fab", "#9d7bff", "#4dd0e1", "#ff9f6e"];

export class AgentService {
  readonly modelAccess: ModelAccess;
  constructor(
    private readonly agents: AgentRepository,
    private readonly repos: Repositories,
    private readonly runtimes: RuntimeRegistry,
    private readonly events: EventStore,
    private readonly settings?: SettingsService,
  ) {
    this.modelAccess = new ModelAccess(repos, agents, settings);
  }

  private globallyEnabled(runtime: ProjectAgent["runtime"]): boolean {
    const providers = this.settings?.providers();
    return providers ? providers.enabled.includes(runtime) : true;
  }

  private allowedRuntime(project: Project | null, runtime: ProjectAgent["runtime"]): boolean {
    return this.globallyEnabled(runtime) && (project?.enabledRuntimes.includes(runtime) ?? true);
  }

  /** Whether the provider is turned on globally and for this project. */
  runtimeEnabled(projectId: string, runtime: ProjectAgent["runtime"]): boolean {
    return this.allowedRuntime(this.repos.getProject(projectId), runtime);
  }

  list(projectId: string): ProjectAgent[] {
    this.ensureProjectDefault(projectId);
    return this.agents.list(projectId);
  }

  get(id: string): ProjectAgent {
    const agent = this.agents.get(id);
    if (!agent) throw new HarnessError("NOT_FOUND", "Agent not found.");
    return agent;
  }

  ensureDefaults(): void {
    for (const project of this.repos.listProjects()) this.ensureProjectDefault(project.id);
  }

  initializeProject(
    projectId: string,
    providerSettings?: {
      enabled: ProjectAgent["runtime"][];
      defaultModels: Array<{
        runtime: ProjectAgent["runtime"];
        provider: string | null;
        model: string | null;
      }>;
    },
  ): void {
    const project = this.repos.getProject(projectId);
    if (!project) return;
    const available = this.repos
      .listRuntimeInstallations()
      .filter(
        (installation) =>
          installation.available && runtimeProviderInfo(installation.runtime).executionReady,
      )
      .map((installation) => installation.runtime);
    if (
      this.repos.listRuntimeProfiles().some((profile) => profile.openCode?.installation.available)
    )
      available.push("opencode");
    // Only providers the user switched on in Settings; detecting a CLI never enables it.
    const providers = (providerSettings?.enabled ?? []).filter((runtime) =>
      available.includes(runtime),
    );
    this.repos.updateProject(projectId, {
      enabledRuntimes: providers,
    });
    if (this.agents.count(projectId) > 0) {
      this.syncProjectProviders(projectId);
      return;
    }
    if (providers.length === 0) return;
    const defaultRuntime = providers.includes(project.defaultSelection.runtime)
      ? project.defaultSelection.runtime
      : providers[0]!;
    for (const runtime of providers) {
      this.createDefaultForRuntime(projectId, runtime, runtime === defaultRuntime);
    }
    this.syncOpenCodeDefaultSelection(projectId);
    this.seedHelperAgents(projectId);
  }

  /**
   * Helper agents start on: one helper row matching the project's new default lead agent
   * (off with no rows when the project has no default agent).
   */
  private seedHelperAgents(projectId: string): void {
    const lead = this.defaultAgent(projectId);
    if (!lead) {
      this.repos.updateProject(projectId, {
        helpersEnabled: false,
        helperAgents: [],
      });
      return;
    }
    this.repos.updateProject(projectId, {
      helpersEnabled: true,
      helperAgents: [
        {
          runtime: lead.runtime,
          profileId: lead.profileId,
          provider: lead.provider,
          model: lead.model,
          reasoningEffort: lead.reasoningEffort,
        },
      ],
    });
  }

  /** Helper rows may only use providers enabled globally and in the project. */
  assertHelperAgentsAllowed(projectId: string, rows: RuntimeSelection[]): void {
    const project = this.repos.getProject(projectId);
    if (!project) throw new HarnessError("NOT_FOUND", "Project not found.");
    for (const row of rows) {
      if (!this.allowedRuntime(project, row.runtime))
        throw new HarnessError(
          "VALIDATION_ERROR",
          `${runtimeProviderInfo(row.runtime).label} is disabled globally or for this project.`,
        );
      this.runtimes.assertSelectionKnown(row);
      this.modelAccess.resolve(this.resolveSelection(row), projectId);
    }
  }

  syncProjectProviders(projectId: string): void {
    const project = this.repos.getProject(projectId);
    if (!project) return;
    for (const runtime of project.enabledRuntimes.filter((entry) => this.globallyEnabled(entry))) {
      if (this.agents.list(projectId).some((agent) => agent.runtime === runtime)) continue;
      this.createDefaultForRuntime(
        projectId,
        runtime,
        !this.agents.list(projectId).some((agent) => agent.isDefault && agent.enabled),
      );
    }
    if (!this.agents.list(projectId).some((agent) => agent.isDefault && agent.enabled)) {
      const replacement = this.agents.list(projectId).find((agent) => agent.enabled);
      if (replacement) this.agents.update(replacement.id, { isDefault: true });
    }
  }

  ensureProjectDefault(projectId: string): ProjectAgent | null {
    const project = this.repos.getProject(projectId);
    if (!project) return null;
    if (this.agents.count(projectId) > 0) return this.defaultAgent(projectId);
    const selection = project.defaultSelection;
    // No agent for a provider the user has not switched on.
    if (!this.allowedRuntime(project, selection.runtime)) return null;
    const baseName = runtimeProviderInfo(selection.runtime).label;
    let name = baseName;
    let index = 2;
    while (this.agents.findByProject(projectId, name)) {
      name = `${baseName} ${index++}`;
    }
    const created = this.agents.create({
      projectId,
      name,
      runtime: selection.runtime,
      profileId: selection.profileId,
      provider: selection.provider,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      enabled: true,
      isDefault: true,
      color: COLORS[0]!,
    });
    this.seedHelperAgents(projectId);
    return created;
  }

  configureOpenCode(
    projectId: string,
    profileId: string,
    patch: {
      enabled?: boolean | undefined;
      model?: string | null | undefined;
      isDefault?: true | undefined;
    },
  ): ProjectAgent | null {
    const project = this.repos.getProject(projectId);
    const profile = this.repos.getRuntimeProfile(profileId);
    if (!project || profile?.runtime !== "opencode")
      throw new HarnessError("NOT_FOUND", "Project or OpenCode installation not found.");
    if (!this.allowedRuntime(project, "opencode"))
      throw new HarnessError("VALIDATION_ERROR", "OpenCode is disabled for this project.");
    const current = this.agents
      .list(projectId)
      .find(
        (agent) => agent.runtime === "opencode" && this.withLogin(agent).profileId === profileId,
      );
    const enabled = patch.enabled ?? current?.enabled ?? false;
    if (!enabled && patch.isDefault)
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Enable this installation before making it the project default.",
      );
    if (!current && !enabled) return null;
    const model = patch.model === undefined ? (current?.model ?? null) : patch.model;
    const provider = model ? "opencode" : null;
    if (patch.model) {
      const catalog =
        profile.openCode?.installation.models ??
        this.repos.getRuntimeInstallation<RuntimeInstallation>("opencode")?.models;
      if (!catalog?.some((entry) => entry.id === model))
        throw new HarnessError(
          "MODEL_NOT_AVAILABLE",
          "That model is not available on this installation.",
        );
    }
    const selection = {
      runtime: "opencode" as const,
      profileId,
      provider,
      model,
      reasoningEffort: current?.reasoningEffort ?? null,
    };
    if (enabled) this.modelAccess.resolve(this.resolveSelection(selection), projectId);
    const agent =
      current ?? this.createDefaultForRuntime(projectId, "opencode", false, selection, profileId);
    const updated = this.update(agent.id, {
      enabled,
      ...(patch.model !== undefined ? { model, provider } : {}),
      ...(patch.isDefault ? { isDefault: true } : {}),
    });
    if (patch.isDefault || current?.isDefault || updated.isDefault)
      this.syncOpenCodeDefaultSelection(projectId, true);
    return updated;
  }

  private syncOpenCodeDefaultSelection(projectId: string, includeFallback = false): void {
    const lead = this.defaultAgent(projectId);
    if (
      !lead ||
      (!includeFallback &&
        (lead.runtime !== "opencode" ||
          !this.repos.getRuntimeProfile(lead.profileId ?? "")?.openCode))
    )
      return;
    this.repos.updateProject(projectId, {
      defaultSelection: {
        runtime: lead.runtime,
        profileId: this.withLogin(lead).profileId,
        provider: lead.provider,
        model: lead.model,
        reasoningEffort: lead.reasoningEffort,
      },
    });
  }

  setOpenCodeDefaultModel(profileId: string, model: string | null) {
    if (model)
      this.modelAccess.validateWorkspaceDefault({
        runtime: "opencode",
        profileId,
        provider: "opencode",
        model,
        reasoningEffort: null,
      });
    else if (this.modelAccess.policy("opencode", null))
      throw new HarnessError(
        "MODEL_NOT_AVAILABLE",
        "Choose an allowed default model for this installation.",
      );
    return this.runtimes.setOpenCodeDefaultModel(profileId, model);
  }

  async create(projectId: string, input: ProjectAgentInput): Promise<ProjectAgent> {
    const project = this.repos.getProject(projectId);
    if (!project) throw new HarnessError("NOT_FOUND", "Project not found.");
    if (!this.allowedRuntime(project, input.runtime)) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        `${runtimeProviderInfo(input.runtime).label} is disabled globally or for this project.`,
      );
    }
    if (this.agents.findByProject(projectId, input.name)) {
      throw new HarnessError("VALIDATION_ERROR", `An agent named "${input.name}" already exists.`);
    }
    const selection = this.modelAccess.resolve(this.selectionOf(input), projectId);
    const validation = await this.runtimes.validateSelection(selection);
    if (!validation.ok && validation.status === "unavailable") {
      throw new HarnessError("MODEL_NOT_AVAILABLE", validation.messages.join(" "));
    }
    const count = this.agents.count(projectId);
    const agent = this.agents.create({
      ...input,
      projectId,
      isDefault: input.isDefault || count === 0,
      color: input.color || COLORS[count % COLORS.length]!,
    });
    this.events.append("agent.created", {
      projectId,
      payload: { agentId: agent.id, name: agent.name, runtime: agent.runtime },
    });
    return agent;
  }

  update(id: string, patch: ProjectAgentPatch): ProjectAgent {
    const current = this.get(id);
    if (patch.runtime && patch.runtime !== current.runtime) {
      const project = this.repos.getProject(current.projectId);
      if (project && !this.allowedRuntime(project, patch.runtime)) {
        throw new HarnessError(
          "VALIDATION_ERROR",
          `${runtimeProviderInfo(patch.runtime).label} is disabled globally or for this project.`,
        );
      }
    }
    if (patch.name && patch.name !== current.name) {
      const duplicate = this.agents.findByProject(current.projectId, patch.name);
      if (duplicate && duplicate.id !== id) {
        throw new HarnessError(
          "VALIDATION_ERROR",
          `An agent named "${patch.name}" already exists.`,
        );
      }
    }
    if (patch.model !== undefined || patch.provider !== undefined || patch.runtime !== undefined)
      this.modelAccess.resolve(this.selectionOf({ ...current, ...patch }), current.projectId);
    this.agents.update(id, patch);
    const list = this.agents.list(current.projectId);
    if (!list.some((agent) => agent.isDefault && agent.enabled)) {
      const replacement = list.find((agent) => agent.enabled) ?? list[0];
      if (replacement) this.agents.update(replacement.id, { isDefault: true });
    }
    this.events.append("agent.updated", {
      projectId: current.projectId,
      payload: { agentId: id, fields: Object.keys(patch) },
    });
    return this.agents.get(id)!;
  }

  delete(id: string): void {
    const agent = this.get(id);
    if (this.agents.count(agent.projectId) <= 1) {
      throw new HarnessError("VALIDATION_ERROR", "A project must keep at least one agent.");
    }
    this.agents.delete(id);
    if (agent.isDefault) {
      const replacement = this.agents.list(agent.projectId).find((item) => item.enabled);
      if (replacement) this.agents.update(replacement.id, { isDefault: true });
    }
    this.events.append("agent.deleted", {
      projectId: agent.projectId,
      payload: { agentId: id, name: agent.name },
    });
  }

  cachedSelectionAvailable(selection: RuntimeSelection): boolean {
    return this.runtimes.cachedSelectionAvailable(selection);
  }

  async validateSelection(selection: RuntimeSelection): Promise<ValidationResult> {
    return this.runtimes.validateSelection(selection);
  }

  async validate(id: string): Promise<ValidationResult> {
    const agent = this.get(id);
    return this.runtimes.validateSelection(this.selectionOf(agent));
  }

  defaultAgent(projectId: string): ProjectAgent | null {
    const project = this.repos.getProject(projectId);
    const list = this.agents
      .list(projectId)
      .filter((agent) => this.allowedRuntime(project, agent.runtime));
    return (
      list.find((agent) => agent.isDefault && agent.enabled) ??
      list.find((agent) => agent.enabled) ??
      list.find((agent) => agent.runtime !== "opencode") ??
      null
    );
  }

  enabled(projectId: string): ProjectAgent[] {
    this.ensureProjectDefault(projectId);
    const project = this.repos.getProject(projectId);
    return this.agents
      .list(projectId)
      .filter((agent) => agent.enabled && this.allowedRuntime(project, agent.runtime));
  }

  private createDefaultForRuntime(
    projectId: string,
    runtime: ProjectAgent["runtime"],
    isDefault: boolean,
    modelDefault?: {
      provider: string | null;
      model: string | null;
      reasoningEffort?: string | null;
    },
    profileId = this.runtimes.defaultProfileId(runtime),
  ): ProjectAgent {
    const project = this.repos.getProject(projectId)!;
    const provider = runtimeProviderInfo(runtime);
    let name = provider.label;
    let index = 2;
    while (this.agents.findByProject(projectId, name)) name = `${provider.label} ${index++}`;
    const projectSelection =
      project.defaultSelection.runtime === runtime &&
      !this.repos.getRuntimeProfile(profileId ?? "")?.openCode
        ? project.defaultSelection
        : null;
    const selection = {
      runtime,
      profileId,
      provider: modelDefault ? modelDefault.provider : (projectSelection?.provider ?? null),
      model: modelDefault ? modelDefault.model : (projectSelection?.model ?? null),
      reasoningEffort: modelDefault?.reasoningEffort ?? projectSelection?.reasoningEffort ?? null,
    };
    return this.agents.create({
      projectId,
      name,
      runtime,
      profileId: selection.profileId,
      provider: selection.provider,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      enabled: true,
      isDefault,
      color: COLORS[this.agents.count(projectId) % COLORS.length]!,
    });
  }

  selectionOf(agent: {
    runtime: ProjectAgent["runtime"];
    profileId: string | null;
    provider: string | null;
    model: string | null;
    reasoningEffort: string | null;
  }): RuntimeSelection {
    return this.resolveSelection({
      runtime: agent.runtime,
      profileId: agent.profileId,
      provider: agent.provider,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
    });
  }

  /** The selection on its login: no profile means the runtime's default profile (one key per login). */
  withLogin<
    T extends {
      runtime: RuntimeSelection["runtime"];
      profileId: string | null;
    },
  >(input: T): T {
    return {
      ...input,
      profileId:
        input.profileId ??
        (input.runtime === "opencode"
          ? this.runtimes.legacyOpenCodeProfileId()
          : this.runtimes.defaultProfileId(input.runtime)),
    };
  }

  /**
   * Apply the provider's global default to a selection that does not choose its own model.
   * A project agent with no model inherits the global model, and its reasoning level unless it
   * sets one. A chosen model is an override and keeps its own reasoning level. A selection with
   * no profile gets the runtime's default profile, so one login always has one account key.
   */
  resolveSelection(input: RuntimeSelection, options?: { ownEffort?: boolean }): RuntimeSelection {
    const selection = this.withLogin(input);
    if (selection.model) return selection;
    const installation =
      selection.runtime === "opencode" && selection.profileId
        ? this.repos.getRuntimeProfile(selection.profileId)?.openCode
        : undefined;
    if (installation)
      return {
        ...selection,
        model: installation.defaultModel,
        provider: installation.defaultModel ? "opencode" : null,
      };
    const global = this.settings
      ?.providers()
      .defaultModels.find((entry) => entry.runtime === selection.runtime);
    if (!global) return selection;
    return {
      ...selection,
      provider: global.provider,
      model: global.model,
      // A task that owns its effort keeps it (null: the model's default); the provider's legacy
      // global effort only fills in for older tasks and agents.
      reasoningEffort: options?.ownEffort
        ? selection.reasoningEffort
        : (selection.reasoningEffort ?? global.reasoningEffort ?? null),
    };
  }

  /**
   * A task's lead selection. With `taskEffort`, the task's effort is used as is (null: the model's
   * default), never a stored global, project or agent effort.
   */
  leadSelectionOf(
    policy: { leadSelection?: RuntimeSelection; taskEffort?: boolean },
    lead: ProjectAgent,
  ): RuntimeSelection {
    if (!policy.taskEffort)
      return policy.leadSelection
        ? this.resolveSelection(policy.leadSelection)
        : this.selectionOf(lead);
    if (policy.leadSelection)
      return this.resolveSelection(policy.leadSelection, { ownEffort: true });
    return { ...this.selectionOf({ ...lead, reasoningEffort: null }), reasoningEffort: null };
  }

  listForProject(projectId: string): ProjectAgent[] {
    this.ensureProjectDefault(projectId);
    return this.agents.list(projectId);
  }
}
