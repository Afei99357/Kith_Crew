import type { PermissionLevel, RuntimeSelection } from "@kith/contracts";
import { runtimeLabel } from "../components/HelperList.js";
import { type AdvancedKey, advancedChangesSummary } from "../forms.js";
import { permissionHint } from "../permissions.js";
import { plural } from "../readable.js";

/** 1 -> "1st", 2 -> "2nd", 3 -> "3rd", 4 -> "4th", 11 -> "11th". */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  const suffix = { 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th";
  return `${n}${suffix}`;
}

type RowLabel = (row: RuntimeSelection) => string;

const providerName = (row: RuntimeSelection) => runtimeLabel(row.runtime).replace(/ Code$/, "");

/**
 * A helper row's name for the folded summary: the provider ("Claude Code" -> "Claude"), plus the
 * model when it is a plain alias such as "haiku" or when another row in `rows` has the same
 * provider, so two rows never read the same.
 */
export function helperShortLabel(row: RuntimeSelection, rows: RuntimeSelection[] = []): string {
  const name = providerName(row);
  const model = row.model?.split("/").pop();
  const shared = rows.filter((other) => providerName(other) === name).length > 1;
  if (model && (shared || /^[a-z]+$/i.test(model))) return `${name} ${model}`;
  return shared ? `${name} default model` : name;
}

/** An agent's full name for the Review: provider and model ("OpenCode · deepseek-v4.1-flash"). */
export function agentFullLabel(agent: { runtime: string; model: string | null }): string {
  const model = agent.model?.split("/").pop();
  const name = runtimeLabel(agent.runtime);
  return model ? `${name} · ${model}` : name;
}

/** The folded Helper agents row: "On · 1st choice OpenCode, 2nd Claude haiku" or "Off". */
export function helperRowSummary(
  enabled: boolean,
  rows: RuntimeSelection[],
  label: RowLabel,
): string {
  if (!enabled) return "Off";
  if (rows.length === 0) return "On · no helpers chosen";
  const parts = rows.map((row, index) =>
    index === 0 ? `1st choice ${label(row)}` : `${ordinal(index + 1)} ${label(row)}`,
  );
  return `On · ${parts.join(", ")}`;
}

export function workersSummary(enabled: boolean, count: number): string {
  return enabled ? `On · ${plural(count, "worker")}` : "Off";
}

export function skillsSummary(count: number): string {
  if (count === 0) return "None";
  return plural(count, "skill");
}

export function advancedSummary(values: Record<AdvancedKey, number>): string {
  return advancedChangesSummary(values) || "Defaults";
}

/** The Review's line under the permission level: what still asks you, or what Full access allows. */
export function permissionDetail(level: PermissionLevel): string {
  return level === "full"
    ? permissionHint.full
    : "New websites and folders outside the task's folder still ask you.";
}

/**
 * The Review line for the agent switch: "…: On (Claude Code → OpenCode)", "…: Off", or with no
 * chosen order every project agent in `names` (in its order), the default.
 */
export function workerFallbackLine(
  value: { enabled: boolean; order: string[] },
  names: Map<string, string>,
): string {
  const prefix = "Switch agents when a login runs out:";
  if (!value.enabled) return `${prefix} Off`;
  const list = (ids: string[]) => ids.map((id) => names.get(id) ?? id).join(" → ");
  if (value.order.length) return `${prefix} On (${list(value.order)})`;
  return names.size
    ? `${prefix} On · all project agents, by default (${list([...names.keys()])})`
    : `${prefix} On`;
}
