import { type PageRuntime, runtimeProviderInfo } from "@kith/contracts";
import type { PageOptions } from "../api.js";
import { defaultEffort, reasoningLabel } from "../reasoning.js";

type PageAgentOption = PageOptions["agents"][number];

/** A page's agent: provider, model and thinking level (null: the model's own default). */
export interface PageAgentChoice {
  runtime: PageRuntime;
  model: string;
  reasoning: string | null;
}

/** The levels a model of an agent offers (none: it has no thinking levels). */
export function levelsOf(agent: PageAgentOption | undefined, model: string): string[] {
  return agent?.models.find((entry) => entry.id === model)?.reasoning ?? [];
}

/**
 * What a new task on this provider gets: the provider's default model from Settings → Providers
 * (the first model offered when it has none), and Low thinking when that model offers it,
 * otherwise the model's default.
 */
export function agentDefaults(agent: PageAgentOption): PageAgentChoice | null {
  const model =
    agent.models.find((entry) => entry.id === agent.defaultModel) ?? agent.models[0] ?? null;
  if (!model) return null;
  return {
    runtime: agent.runtime,
    model: model.id,
    reasoning: defaultEffort(model.reasoning ?? []),
  };
}

/**
 * The create screen's choice from what the user picked (null or undefined: not picked), kept to
 * what is offered now (another project offers other providers and models): a provider that is
 * not offered falls back to the first one that is, a model not offered to the provider's default,
 * and a level the model does not offer (or one picked for another model) to the model's default.
 */
export function offeredChoice(
  agents: PageAgentOption[],
  picked: {
    runtime: PageRuntime | null;
    model: string | null;
    reasoning: string | null | undefined;
  },
): PageAgentChoice | null {
  const agent = agents.find((entry) => entry.runtime === picked.runtime) ?? agents[0];
  if (!agent) return null;
  const kept = picked.model !== null && agent.models.some((entry) => entry.id === picked.model);
  const model = kept ? picked.model! : agentDefaults(agent)?.model;
  if (!model) return null;
  const levels = levelsOf(agent, model);
  const reasoning =
    kept &&
    picked.reasoning !== undefined &&
    (picked.reasoning === null || levels.includes(picked.reasoning))
      ? picked.reasoning
      : defaultEffort(levels);
  return { runtime: agent.runtime, model, reasoning };
}

/**
 * The choice after one change: another provider starts from its defaults, another model from
 * that model's default level, and a level must be one the model offers.
 */
export function changeAgent(
  options: PageOptions,
  current: PageAgentChoice,
  change: { runtime: PageRuntime } | { model: string } | { reasoning: string | null },
): PageAgentChoice | null {
  if ("runtime" in change) {
    const agent = options.agents.find((entry) => entry.runtime === change.runtime);
    return agent ? agentDefaults(agent) : null;
  }
  const agent = options.agents.find((entry) => entry.runtime === current.runtime);
  if ("model" in change) {
    if (!agent?.models.some((entry) => entry.id === change.model)) return null;
    return {
      ...current,
      model: change.model,
      reasoning: defaultEffort(levelsOf(agent, change.model)),
    };
  }
  if (change.reasoning !== null && !levelsOf(agent, current.model).includes(change.reasoning))
    return null;
  return { ...current, reasoning: change.reasoning };
}

/** "Codex · gpt-6-luna · High": the level only when the model has levels and one is chosen. */
export function agentLine(options: PageOptions | null, choice: PageAgentChoice): string[] {
  const agent = options?.agents.find((entry) => entry.runtime === choice.runtime);
  const provider = agent?.label ?? runtimeProviderInfo(choice.runtime).label;
  const model = agent?.models.find((entry) => entry.id === choice.model)?.label ?? choice.model;
  const levels = levelsOf(agent, choice.model);
  return [
    provider,
    model,
    ...(levels.length
      ? [choice.reasoning ? reasoningLabel(choice.reasoning) : "Model default"]
      : []),
  ];
}
