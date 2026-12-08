import type { ProjectAgent, RuntimeInventory, RuntimeProfile } from "@kith/contracts";
import { runtimeLabel } from "../components/HelperList.js";
import {
  installationDefault,
  openCodeLabel,
  openCodeProfile,
  selectionModels,
} from "../openCode.js";
import { reasoningOptions } from "../reasoning.js";
import type { NewTaskState } from "./useNewTaskState.js";

/**
 * The lead agent's choice in its dropdown: the provider ("Codex"), plus the agent's name when another
 * enabled agent has the same provider, so the two stay apart.
 */
export function leadOptionLabel(
  agent: ProjectAgent,
  agents: ProjectAgent[],
  profiles: RuntimeProfile[] = [],
  inventory: RuntimeInventory | null = null,
): string {
  if (agent.runtime === "opencode") {
    const installed =
      openCodeProfile(profiles, agent.profileId)?.openCode?.installation ??
      inventory?.runtimes.find((entry) => entry.runtime === "opencode");
    if (installed?.version) return openCodeLabel(installed);
  }
  const name = runtimeLabel(agent.runtime);
  const shared = agents.filter((other) => other.runtime === agent.runtime).length > 1;
  return shared ? `${name} (${agent.name})` : name;
}

/** The lead's agent, model choices and effective model/effort, shared by Lead agent and the Review. */
export function leadInfo(state: NewTaskState) {
  const { inventory, selection, globalDefaults, agents, agentId, profiles, modelAccess } = state;
  // The lead runs its own model, or the provider's global default when it has none.
  const inherited = selection.model
    ? undefined
    : installationDefault(profiles, globalDefaults, selection);
  const models = selectionModels(
    inventory,
    profiles,
    selection,
    modelAccess.find((entry) => entry.runtime === selection.runtime)?.available,
  );
  const levels = reasoningOptions(
    models,
    inherited?.provider ?? selection.provider,
    inherited?.model ?? selection.model,
  );
  const modelName = (provider: string | null, model: string | null) =>
    model
      ? (models.find((entry) => entry.id === model && entry.provider === provider)?.displayName ??
        model)
      : "Runtime default";
  const leadAgent = agents.find((agent) => agent.id === agentId) ?? null;
  const globalLead = installationDefault(profiles, globalDefaults, selection);
  const agentDefault = leadAgent?.model
    ? { provider: leadAgent.provider, model: leadAgent.model }
    : { provider: globalLead?.provider ?? null, model: globalLead?.model ?? null };
  return {
    inherited,
    models,
    levels,
    leadAgent,
    agentDefault,
    modelName,
    effectiveEffort: selection.reasoningEffort,
    /** The model the lead will actually run; null when the runtime picks it. */
    effectiveModel:
      (selection.model ?? agentDefault.model)
        ? modelName(
            selection.model ? selection.provider : agentDefault.provider,
            selection.model ?? agentDefault.model,
          )
        : null,
  };
}
