import type {
  ModelOption,
  ProviderModelDefault,
  RuntimeInstallation,
  RuntimeInventory,
  RuntimeProfile,
  RuntimeSelection,
} from "@kith/contracts";
import { modelAccessKey } from "@kith/contracts";
import { modelOptionsFor } from "./api.js";

export function openCodeProfiles(profiles: RuntimeProfile[]) {
  const legacy = profiles.find((profile) => profile.runtime === "opencode" && !profile.openCode);
  return [...(legacy ? [legacy] : []), ...profiles.filter((profile) => profile.openCode)];
}

export function openCodeProfile(profiles: RuntimeProfile[], id: string | null) {
  return id
    ? profiles.find((profile) => profile.runtime === "opencode" && profile.id === id)
    : openCodeProfiles(profiles).find((profile) => !profile.openCode);
}

export function openCodeLabel(installation: RuntimeInstallation | undefined) {
  const version = installation?.version?.match(/\d+\.\d+\.\d+(?:[-+][\w.+-]+)?/)?.[0];
  return version ? `OpenCode v${version}` : "OpenCode";
}

export function availableOn(models: ModelOption[], available: ModelOption[] | undefined) {
  if (!available) return models;
  const keys = new Set(available.map(({ id, provider }) => modelAccessKey(id, provider)));
  return models.filter(({ id, provider }) => keys.has(modelAccessKey(id, provider)));
}

export function selectionModels(
  inventory: RuntimeInventory | null,
  profiles: RuntimeProfile[],
  selection: Pick<RuntimeSelection, "runtime" | "profileId">,
  allowed?: ModelOption[],
) {
  const managed =
    selection.runtime === "opencode" && openCodeProfile(profiles, selection.profileId)?.openCode;
  return availableOn(
    managed ? managed.installation.models : modelOptionsFor(inventory, selection.runtime),
    allowed,
  );
}

export function installationDefault(
  profiles: RuntimeProfile[],
  defaults: ProviderModelDefault[],
  selection: Pick<RuntimeSelection, "runtime" | "profileId">,
): ProviderModelDefault | undefined {
  const managed =
    selection.runtime === "opencode" && openCodeProfile(profiles, selection.profileId)?.openCode;
  return managed
    ? {
        runtime: "opencode",
        model: managed.defaultModel,
        provider: managed.defaultModel ? "opencode" : null,
        reasoningEffort: null,
      }
    : defaults.find((entry) => entry.runtime === selection.runtime);
}
