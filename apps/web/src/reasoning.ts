import type { ModelOption } from "@kith/contracts";

/**
 * Reasoning levels the selected model advertises. With "Runtime default" (no model), the
 * actual model is unknown, so offer only the levels every leveled model of the runtime
 * supports; that keeps the choice valid whichever model the CLI picks.
 */
export function reasoningOptions(
  models: ModelOption[],
  provider: string | null,
  model: string | null,
): string[] {
  if (!model) {
    const leveled = models.filter((entry) => entry.reasoningEfforts.length > 0);
    if (leveled.length === 0) return [];
    return leveled[0]!.reasoningEfforts.filter((level) =>
      leveled.every((entry) => entry.reasoningEfforts.includes(level)),
    );
  }
  const found = models.find(
    (entry) => entry.id === model && (provider === null || entry.provider === provider),
  );
  return found?.reasoningEfforts ?? [];
}

/** Keep a chosen level only if the (new) model still supports it; otherwise use the default. */
export function keepReasoning(effort: string | null, options: string[]): string | null {
  return effort && options.includes(effort) ? effort : null;
}

export function reasoningLabel(level: string): string {
  return level === "xhigh" ? "Extra high" : level.charAt(0).toUpperCase() + level.slice(1);
}

/**
 * A new task's reasoning effort until the user picks one: Low when the model offers it,
 * otherwise the model's own default (null).
 */
export function defaultEffort(options: string[]): string | null {
  return options.includes("low") ? "low" : null;
}
