import type {
  ProjectAgent,
  ProviderModelAccess,
  ProviderModelDefault,
  RuntimeInventory,
  RuntimeProfile,
  RuntimeSelection,
  WorkerModel,
} from "@kith/contracts";
import { installationDefault, selectionModels } from "../openCode.js";
import { keepReasoning, reasoningLabel, reasoningOptions } from "../reasoning.js";
import { leadOptionLabel } from "./lead.js";

interface ModelContext {
  leadId: string | null;
  leadSelection: RuntimeSelection;
  inventory: RuntimeInventory | null;
  profiles: RuntimeProfile[];
  modelAccess: ProviderModelAccess[];
  globalDefaults: ProviderModelDefault[];
  value: Record<string, WorkerModel>;
}

/**
 * What an agent runs with in this task: its worker choice in the table, else its default
 * (the lead's task model for the lead's agent, the agent's own, or the provider's). The one rule
 * for the table and for the agent fallback list, as the server applies it.
 */
export function taskModelOf(agent: ProjectAgent, context: ModelContext) {
  const isLead = agent.id === context.leadId;
  const global = installationDefault(context.profiles, context.globalDefaults, agent);
  const base = isLead
    ? { provider: context.leadSelection.provider, model: context.leadSelection.model }
    : { provider: agent.provider, model: agent.model };
  const fallback = base.model
    ? base
    : { provider: global?.provider ?? null, model: global?.model ?? null };
  const models = selectionModels(
    context.inventory,
    context.profiles,
    agent,
    context.modelAccess.find((entry) => entry.runtime === agent.runtime)?.available,
  );
  const nameOf = (provider: string | null, model: string | null) =>
    model
      ? (models.find((entry) => entry.id === model && entry.provider === provider)?.displayName ??
        model)
      : "runtime default";
  const choice = context.value[agent.id] ?? { provider: null, model: null, reasoningEffort: null };
  const running = choice.model ? choice : fallback;
  // The lead's agent without a choice of its own keeps the lead's thinking level.
  const effort = choice.reasoningEffort ?? (isLead ? context.leadSelection.reasoningEffort : null);
  return {
    isLead,
    fallback,
    models,
    nameOf,
    choice,
    running,
    /** "GPT-6-Luna · Medium" */
    label: [nameOf(running.provider, running.model), effort ? reasoningLabel(effort) : null]
      .filter(Boolean)
      .join(" · "),
  };
}

/**
 * A model and thinking level for each of the task's workers, for this task only. "Agent default"
 * keeps the model set in the project's Agents tab (the lead's task model for the lead). An agent
 * only in the fallback list has no row: it runs with its own model.
 */
export function WorkerModelRows({
  workers,
  leadId,
  leadSelection,
  inventory,
  profiles,
  modelAccess,
  globalDefaults,
  value,
  onChange,
  disabled = false,
}: {
  workers: ProjectAgent[];
  leadId: string | null;
  leadSelection: RuntimeSelection;
  inventory: RuntimeInventory | null;
  profiles: RuntimeProfile[];
  modelAccess: ProviderModelAccess[];
  globalDefaults: ProviderModelDefault[];
  value: Record<string, WorkerModel>;
  onChange: (next: Record<string, WorkerModel>) => void;
  disabled?: boolean;
}) {
  if (!workers.length) return null;
  const set = (agentId: string, choice: WorkerModel) => {
    const next = { ...value };
    if (!choice.model && !choice.reasoningEffort) delete next[agentId];
    else next[agentId] = choice;
    onChange(next);
  };
  return (
    <div className="worker-models">
      <span className="muted small">Agent</span>
      <span className="muted small">Model</span>
      <span className="muted small">Thinking</span>
      {workers.map((agent) => {
        const { isLead, fallback, models, nameOf, choice, running } = taskModelOf(agent, {
          leadId,
          leadSelection,
          inventory,
          profiles,
          modelAccess,
          globalDefaults,
          value,
        });
        const levels = reasoningOptions(models, running.provider, running.model);
        return (
          <div className="worker-models-row" key={agent.id}>
            <span className="small">
              {agent.runtime === "opencode"
                ? leadOptionLabel(agent, workers, profiles, inventory)
                : agent.name}
              {isLead ? " (lead)" : ""}
            </span>
            <select
              aria-label={`Model for ${agent.name}`}
              value={choice.model ? `${choice.provider ?? ""}/${choice.model}` : ""}
              disabled={disabled}
              onChange={(event) => {
                const picked = models.find(
                  (entry) => `${entry.provider}/${entry.id}` === event.target.value,
                );
                set(agent.id, {
                  provider: picked?.provider ?? null,
                  model: picked?.id ?? null,
                  reasoningEffort: keepReasoning(
                    choice.reasoningEffort,
                    reasoningOptions(
                      models,
                      picked?.provider ?? fallback.provider,
                      picked?.id ?? fallback.model,
                    ),
                  ),
                });
              }}
            >
              <option value="">Agent default · {nameOf(fallback.provider, fallback.model)}</option>
              {models.map((entry) => (
                <option
                  key={`${entry.provider}/${entry.id}`}
                  value={`${entry.provider}/${entry.id}`}
                >
                  {entry.displayName}
                </option>
              ))}
            </select>
            {levels.length ? (
              <select
                aria-label={`Thinking for ${agent.name}`}
                value={choice.reasoningEffort ?? ""}
                disabled={disabled}
                onChange={(event) =>
                  set(agent.id, { ...choice, reasoningEffort: event.target.value || null })
                }
              >
                <option value="">Model default</option>
                {levels.map((level) => (
                  <option key={level} value={level}>
                    {reasoningLabel(level)}
                  </option>
                ))}
              </select>
            ) : (
              <span className="muted small">No thinking levels for this model</span>
            )}
          </div>
        );
      })}
      <small className="muted worker-models-note">
        For this task only. "Agent default" uses the model set in the project's Agents tab. Agent
        fallback switches to a worker with its choice here, and to any other agent with its own
        model.
      </small>
    </div>
  );
}
