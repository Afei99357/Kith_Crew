import {
  HarnessError,
  type ModelOption,
  modelAccessKey,
  type ProviderModelAccess,
  type RuntimeInstallation,
  type RuntimeName,
  type RuntimeSelection,
} from "@kith/contracts";
import type { AgentRepository } from "../db/agent-repository.js";
import type { Repositories } from "../db/repositories.js";
import type { SettingsService } from "./settings-service.js";

export class ModelAccess {
  constructor(
    private readonly repos: Repositories,
    private readonly agents: AgentRepository,
    private readonly settings?: SettingsService,
  ) {}

  private key(runtime: RuntimeName, projectId: string | null) {
    return `model-access:${projectId ?? "workspace"}:${runtime}`;
  }

  private saved(runtime: RuntimeName, projectId: string | null): string[] | null {
    return this.repos.getSetting<string[] | null>(this.key(runtime, projectId), null);
  }

  private discovered(runtime: RuntimeName): ModelOption[] {
    const models = this.repos.getRuntimeInstallation<RuntimeInstallation>(runtime)?.models ?? [];
    if (runtime !== "opencode") return models;
    const additional = this.repos
      .listRuntimeProfiles()
      .flatMap((profile) => profile.openCode?.installation.models ?? []);
    return [
      ...new Map(
        [...models, ...additional].map((model) => [
          modelAccessKey(model.id, model.provider),
          model,
        ]),
      ).values(),
    ];
  }

  private includes(keys: readonly string[], model: string, provider: string | null) {
    return provider === null
      ? keys.some((key) => (JSON.parse(key) as [string | null, string])[1] === model)
      : keys.includes(modelAccessKey(model, provider));
  }

  policy(runtime: RuntimeName, projectId: string | null) {
    const workspace = this.saved(runtime, null);
    const project = projectId ? this.saved(runtime, projectId) : null;
    if (!workspace || !project) return project ?? workspace;
    return project.filter((model) => workspace.includes(model));
  }

  snapshot(projectId: string | null): ProviderModelAccess[] {
    if (projectId && !this.repos.getProject(projectId))
      throw new HarnessError("NOT_FOUND", "Project not found.");
    return this.repos.listRuntimeInstallations().map(({ runtime }) => {
      const models = this.discovered(runtime);
      const workspace = this.saved(runtime, null);
      const keys = this.policy(runtime, projectId);
      const allowed = (policy: string[] | null) =>
        models.filter(
          (model) => !policy || policy.includes(modelAccessKey(model.id, model.provider)),
        );
      return {
        runtime,
        custom: this.saved(runtime, projectId) !== null,
        configured: keys !== null,
        available: allowed(keys),
        choices: projectId ? allowed(workspace) : models,
      };
    });
  }

  update(runtime: RuntimeName, projectId: string | null, keys: string[] | null) {
    const project = projectId ? this.repos.getProject(projectId) : null;
    if (projectId && !project) throw new HarnessError("NOT_FOUND", "Project not found.");
    const models = this.discovered(runtime).map((model) =>
      modelAccessKey(model.id, model.provider),
    );
    const workspace = projectId ? this.saved(runtime, null) : null;
    if (
      keys &&
      (!keys.length ||
        keys.some((key) => !models.includes(key) || (workspace && !workspace.includes(key))))
    )
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Select at least one discovered model allowed by the workspace.",
      );
    if (!projectId && keys) {
      for (const entry of this.repos.listProjects()) {
        const custom = this.saved(runtime, entry.id);
        if (custom && !custom.some((key) => keys.includes(key)))
          throw new HarnessError(
            "VALIDATION_ERROR",
            `Allow a model used by ${entry.name} before removing its last available model.`,
          );
      }
    }
    this.repos.setSetting(this.key(runtime, projectId), keys === null ? null : [...new Set(keys)]);
    this.followAllowed(runtime, projectId);
    return this.snapshot(projectId);
  }

  /** The models a selection can run, in the order Kith lists them. */
  private catalog(runtime: RuntimeName, profileId: string | null): ModelOption[] {
    const managed =
      runtime === "opencode" && profileId
        ? this.repos.getRuntimeProfile(profileId)?.openCode
        : undefined;
    if (managed) return managed.installation.models;
    return runtime === "opencode"
      ? (this.repos.getRuntimeInstallation<RuntimeInstallation>("opencode")?.models ?? [])
      : this.discovered(runtime);
  }

  /** The first model of a catalog that a list allows, in Kith's order. */
  private firstAllowed(catalog: ModelOption[], allowed: readonly string[]) {
    return catalog.find((model) => allowed.includes(modelAccessKey(model.id, model.provider)));
  }

  /**
   * After an allowed list changes, every default it governs is a model on the list: a default
   * that is missing or now left out moves to the first allowed model in Kith's order (no
   * default under a list would make "Runtime default" agents unusable). You can change it after.
   */
  private followAllowed(runtime: RuntimeName, projectId: string | null) {
    const workspaceKeys = this.saved(runtime, null);
    if (!projectId && workspaceKeys && this.settings) {
      const providers = this.settings.providers();
      const current = providers.defaultModels.find((entry) => entry.runtime === runtime);
      if (!current?.model || !this.includes(workspaceKeys, current.model, current.provider)) {
        const first = this.firstAllowed(this.catalog(runtime, null), workspaceKeys);
        if (first)
          this.settings.updateProviders({
            defaultModels: [
              ...providers.defaultModels.filter((entry) => entry.runtime !== runtime),
              { runtime, provider: first.provider, model: first.id, reasoningEffort: null },
            ],
          });
      }
    }
    if (!projectId && workspaceKeys && runtime === "opencode") {
      for (const profile of this.repos.listRuntimeProfiles()) {
        const managed = profile.openCode;
        if (!managed) continue;
        if (managed.defaultModel && this.includes(workspaceKeys, managed.defaultModel, "opencode"))
          continue;
        const first = this.firstAllowed(managed.installation.models, workspaceKeys);
        if (first)
          this.repos.updateRuntimeProfile(profile.id, {
            openCode: { ...managed, defaultModel: first.id },
          });
      }
    }
    const workspaceDefault = this.settings
      ?.providers()
      .defaultModels.find((entry) => entry.runtime === runtime);
    const projects = projectId ? [this.repos.getProject(projectId)!] : this.repos.listProjects();
    for (const project of projects) {
      const allowed = this.policy(runtime, project.id);
      if (!allowed) continue;
      for (const agent of this.agents
        .list(project.id)
        .filter((item) => item.enabled && item.runtime === runtime)) {
        const managed = agent.profileId
          ? this.repos.getRuntimeProfile(agent.profileId)?.openCode
          : undefined;
        const fallback = managed
          ? { model: managed.defaultModel, provider: "opencode" }
          : workspaceDefault;
        const current = agent.model ? agent : fallback;
        if (current?.model && this.includes(allowed, current.model, current.provider ?? null))
          continue;
        const first = this.firstAllowed(this.catalog(runtime, agent.profileId), allowed);
        if (first) this.agents.update(agent.id, { model: first.id, provider: first.provider });
      }
    }
  }

  validateWorkspaceDefault(selection: RuntimeSelection): void {
    this.resolve(selection, null);
    for (const project of this.repos.listProjects()) {
      if (!this.saved(selection.runtime, project.id)) continue;
      if (
        !this.agents
          .list(project.id)
          .some(
            (agent) =>
              agent.enabled &&
              agent.runtime === selection.runtime &&
              !agent.model &&
              (selection.runtime !== "opencode" ||
                agent.profileId === selection.profileId ||
                (!selection.profileId &&
                  !this.repos.getRuntimeProfile(agent.profileId ?? "")?.openCode)),
          )
      )
        continue;
      try {
        this.resolve(selection, project.id);
      } catch (error) {
        if (!(error instanceof HarnessError) || error.code !== "MODEL_NOT_AVAILABLE") throw error;
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Choose a project default for ${project.name} or allow this model there first.`,
        );
      }
    }
  }

  /**
   * The selection a session actually runs, with the provider of an allowed model filled in.
   * A selection that is not allowed (including "Runtime default" under an allowed list) is
   * returned unchanged; the turn gate holds it with the reason instead of guessing a model.
   */
  pin(selection: RuntimeSelection, projectId: string | null): RuntimeSelection {
    try {
      return this.resolve(selection, projectId);
    } catch (error) {
      if (error instanceof HarnessError && error.code === "MODEL_NOT_AVAILABLE") return selection;
      throw error;
    }
  }

  resolve(selection: RuntimeSelection, projectId: string | null): RuntimeSelection {
    const keys = this.policy(selection.runtime, projectId);
    if (!keys) return selection;
    const managed =
      selection.runtime === "opencode" && selection.profileId
        ? this.repos.getRuntimeProfile(selection.profileId)?.openCode
        : undefined;
    const catalog =
      managed?.installation.models ??
      (selection.runtime === "opencode"
        ? (this.repos.getRuntimeInstallation<RuntimeInstallation>("opencode")?.models ?? [])
        : this.discovered(selection.runtime));
    const models = catalog.filter((model) =>
      keys.includes(modelAccessKey(model.id, model.provider)),
    );
    // With an allowed list, "Runtime default" is not guessed from list order: the runtime's
    // own default may be outside the list, so a default model must be chosen.
    if (!selection.model)
      throw new HarnessError(
        "MODEL_NOT_AVAILABLE",
        "Runtime default can't be used while this provider has an allowed model list. Choose a default model in its provider settings.",
      );
    const model = models.find(
      (entry) =>
        entry.id === selection.model &&
        (!selection.provider || entry.provider === selection.provider),
    );
    if (!model)
      throw new HarnessError(
        "MODEL_NOT_AVAILABLE",
        `${selection.model ?? "The default model"} is outside this provider's available model list.`,
      );
    return { ...selection, model: model.id, provider: model.provider };
  }
}
