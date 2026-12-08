import type { RuntimeInventory, RuntimeName, RuntimeSelection } from "@kith/contracts";
import { runtimeProviderInfo } from "@kith/contracts";
import { modelOptionsFor } from "../api.js";
import { keepReasoning, reasoningLabel, reasoningOptions } from "../reasoning.js";
import { InfoPopover } from "./InfoPopover.js";
import { PriorityActions } from "./PriorityActions.js";

export { DEFAULT_MAX_HELPER_AGENTS } from "../taskSettingsDefaults.js";

/** The helpers on/off switch beside a "Helper agents" title. */
export function HelperSwitch({
  enabled,
  onChange,
  disabled = false,
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="switch" title="Helpers on or off">
      <input
        type="checkbox"
        aria-label="Helper agents on"
        checked={enabled}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
    </label>
  );
}

/** The ⓘ beside "Helper agents": what they can do and how many run at once. */
export function HelperInfo({ maxAtOnce }: { maxAtOnce: number }) {
  return (
    <InfoPopover label="About helper agents">
      <ul>
        <li>They never edit files. New websites still ask you first.</li>
        <li>Cheap models (haiku, gpt-6-luna, deepseek flash) are usually enough.</li>
        <li>{`Up to ${maxAtOnce} run at once per task (change it in Advanced settings).`}</li>
      </ul>
    </InfoPopover>
  );
}

/** 1 -> "1st", 2 -> "2nd", 11 -> "11th", 21 -> "21st". */
export function ordinal(n: number): string {
  const lastTwo = n % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return `${n}th`;
  const suffix = { 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th";
  return `${n}${suffix}`;
}

/** Move the row at `index` one place up (-1) or down (+1); out-of-range moves change nothing. */
export function moveHelperRow(
  rows: RuntimeSelection[],
  index: number,
  direction: -1 | 1,
): RuntimeSelection[] {
  const target = index + direction;
  if (index < 0 || index >= rows.length || target < 0 || target >= rows.length) return rows;
  const next = [...rows];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** True when a row uses a provider that is not turned on; such rows cannot be saved. */
export function helperRowTurnedOff(row: RuntimeSelection, enabled: RuntimeName[]): boolean {
  return !enabled.includes(row.runtime);
}

export const TURNED_OFF_WARNING =
  "Changes here aren't saved until every row's provider is turned on: change or remove the rows marked “Provider turned off”.";

/**
 * Whether helper rows can be saved. `enabled` is null until provider settings have loaded:
 * nothing is saved or flagged then, since which providers are on is not known yet.
 */
export function helperSaveState(
  rows: RuntimeSelection[],
  enabled: RuntimeName[] | null,
): { canSave: boolean; warning: string | null } {
  if (!enabled) return { canSave: false, warning: null };
  const blocked = rows.some((row) => helperRowTurnedOff(row, enabled));
  return { canSave: !blocked, warning: blocked ? TURNED_OFF_WARNING : null };
}

export function HelperAgentRows({
  rows,
  onChange,
  inventory,
  enabledRuntimes,
  newRow,
  disabled = false,
}: {
  /** At least one row: helper agents are turned off with their switch, not by removing rows. */
  rows: RuntimeSelection[];
  onChange: (rows: RuntimeSelection[]) => void;
  inventory: RuntimeInventory | null;
  enabledRuntimes: RuntimeName[];
  /** The row "+ Add helper agent" adds (the default lead). */
  newRow: RuntimeSelection;
  disabled?: boolean;
}) {
  const runtimes = (inventory?.runtimes ?? []).filter((entry) =>
    enabledRuntimes.includes(entry.runtime),
  );
  const update = (index: number, row: RuntimeSelection) =>
    onChange(rows.map((entry, at) => (at === index ? row : entry)));

  return (
    <div className="helper-rows">
      {rows.map((row, index) => {
        const turnedOff = helperRowTurnedOff(row, enabledRuntimes);
        const models = modelOptionsFor(inventory, row.runtime);
        const efforts = reasoningOptions(models, row.provider, row.model);
        const label = `Helper agent ${index + 1}`;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity besides position
          <div className={`helper-row helper-choice-row${turnedOff ? " is-off" : ""}`} key={index}>
            <span className="helper-row-number">{`${ordinal(index + 1)} choice`}</span>
            <select
              aria-label={`${label} provider`}
              value={row.runtime}
              disabled={disabled}
              onChange={(event) => {
                const runtime = event.target.value as RuntimeName;
                const first = modelOptionsFor(inventory, runtime)[0];
                update(index, {
                  runtime,
                  profileId: null,
                  provider: first?.provider ?? null,
                  model: first?.id ?? null,
                  reasoningEffort: null,
                });
              }}
            >
              {turnedOff ? (
                <option value={row.runtime}>{runtimeProviderInfo(row.runtime).label}</option>
              ) : null}
              {runtimes.map((entry) => (
                <option key={entry.runtime} value={entry.runtime}>
                  {runtimeProviderInfo(entry.runtime).label}
                </option>
              ))}
            </select>
            <select
              aria-label={`${label} model`}
              value={row.model ? `${row.provider ?? ""}/${row.model}` : "/"}
              disabled={disabled}
              onChange={(event) => {
                const selected = models.find(
                  (model) => `${model.provider ?? ""}/${model.id}` === event.target.value,
                );
                update(index, {
                  ...row,
                  provider: selected?.provider ?? null,
                  model: selected?.id ?? null,
                  reasoningEffort: keepReasoning(
                    row.reasoningEffort,
                    selected?.reasoningEfforts ?? [],
                  ),
                });
              }}
            >
              <option value="/">Runtime default</option>
              {models.map((model) => (
                <option
                  key={`${model.provider}/${model.id}`}
                  value={`${model.provider ?? ""}/${model.id}`}
                >
                  {model.provider}/{model.displayName}
                </option>
              ))}
            </select>
            <select
              aria-label={`${label} reasoning`}
              value={row.reasoningEffort ?? ""}
              disabled={disabled || efforts.length === 0}
              onChange={(event) =>
                update(index, {
                  ...row,
                  reasoningEffort: event.target.value || null,
                })
              }
            >
              <option value="">Model default</option>
              {efforts.map((level) => (
                <option key={level} value={level}>
                  {reasoningLabel(level)}
                </option>
              ))}
            </select>
            <PriorityActions
              up={{
                label: "Move up (tried earlier)",
                disabled: disabled || index === 0,
                run: () => onChange(moveHelperRow(rows, index, -1)),
              }}
              down={{
                label: "Move down (tried later)",
                disabled: disabled || index === rows.length - 1,
                run: () => onChange(moveHelperRow(rows, index, 1)),
              }}
              remove={{
                label: "Remove",
                title: rows.length === 1 ? "Turn helpers off with the switch instead" : "Remove",
                disabled: disabled || rows.length === 1,
                run: () => onChange(rows.filter((_, at) => at !== index)),
              }}
            />
            {turnedOff ? (
              <span className="helper-row-warning small">Provider turned off</span>
            ) : null}
          </div>
        );
      })}
      <button
        type="button"
        className="ghost small helper-row-add"
        disabled={disabled}
        onClick={() => onChange([...rows, { ...newRow }])}
      >
        + Add helper agent
      </button>
    </div>
  );
}
