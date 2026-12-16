import type { PermissionLevel, ProjectAgent, RuntimeSelection } from "@kith/contracts";
import { type AdvancedKey, advancedChangesSummary } from "../forms.js";

/** The settings slice of the New task form's state (everything on "How it runs" and "Where"). */
export type NewTaskSettings = {
  agentId: string | null;
  selection: RuntimeSelection;
  workspace: "isolated" | "project";
  baseRef: string;
  permissionLevel: PermissionLevel;
  /** "Allow local sockets". */
  localSockets: boolean;
  continueAutomatically: boolean;
  helpersEnabled: boolean;
  helperAgents: RuntimeSelection[];
  /** Ids of the agents the lead may delegate to. */
  workers: string[];
  skillIds: string[];
  advanced: Record<AdvancedKey, number>;
  /** The user picked the lead's reasoning effort instead of the model-based default. */
  effortChosen?: boolean;
};

export type ProjectDefaults = {
  agent: ProjectAgent | null;
  baseRef: string;
  permissionLevel: PermissionLevel;
  localSockets: boolean;
  helpersEnabled: boolean;
  helperAgents: RuntimeSelection[];
  skillIds: string[];
  /** Where a task works unless the user picks otherwise: the project folder when the project
   * offers no isolated workspace (no Git, or no commit yet). */
  workspace: "isolated" | "project";
};

export type ChangedFlags = {
  lead: boolean;
  workspace: boolean;
  baseRef: boolean;
  permission: boolean;
  localSockets: boolean;
  planCheck: boolean;
  helpers: boolean;
  workers: boolean;
  skills: boolean;
  advanced: boolean;
};

const sameRow = (a: RuntimeSelection, b: RuntimeSelection) =>
  a.runtime === b.runtime &&
  a.profileId === b.profileId &&
  a.provider === b.provider &&
  a.model === b.model &&
  a.reasoningEffort === b.reasoningEffort;

const sameRows = (a: RuntimeSelection[], b: RuntimeSelection[]) =>
  a.length === b.length && a.every((row, index) => sameRow(row, b[index]!));

const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** Which settings differ from the project's defaults, for the "Changed" tags. */
export function changedFromProject(
  state: NewTaskSettings,
  defaults: ProjectDefaults,
): ChangedFlags {
  const agent = defaults.agent;
  const { selection } = state;
  const modelChanged =
    !!agent &&
    ((selection.model ?? null) !== (agent.model ?? null) ||
      (selection.model !== null && (selection.provider ?? null) !== (agent.provider ?? null)));
  // Effort is the task's own: it counts as changed once the user picks one.
  const effortChanged =
    state.effortChosen ??
    (!!agent && (selection.reasoningEffort ?? null) !== (agent.reasoningEffort ?? null));
  return {
    lead: (!!agent && state.agentId !== agent.id) || modelChanged || effortChanged,
    workspace: state.workspace !== defaults.workspace,
    baseRef: state.workspace === "isolated" && state.baseRef.trim() !== defaults.baseRef.trim(),
    permission: state.permissionLevel !== defaults.permissionLevel,
    localSockets: state.localSockets !== defaults.localSockets,
    planCheck: state.continueAutomatically,
    helpers:
      state.helpersEnabled !== defaults.helpersEnabled ||
      (state.helpersEnabled && !sameRows(state.helperAgents, defaults.helperAgents)),
    workers: state.workers.length > 0,
    skills: !sameIds(state.skillIds, defaults.skillIds),
    advanced: advancedChangesSummary(state.advanced) !== "",
  };
}
