import { useRef } from "react";
import { PriorityActions } from "./PriorityActions.js";

export type WorkerFallbackValue = { enabled: boolean; order: string[] };

export function AgentFallbackSwitch({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const label = "Switch agents when a login runs out";
  return (
    <label className="switch" title={label}>
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
    </label>
  );
}

type FallbackRow = { id: string; label: string };

/**
 * The agents a switch tries, in order. None chosen: every project agent, in the order Kith tries
 * them (the default). Moving or removing one saves the list as a chosen order.
 */
export function fallbackRows(value: WorkerFallbackValue, workers: FallbackRow[]) {
  const byId = new Map(workers.map((worker) => [worker.id, worker]));
  const chosen = value.order.flatMap((id) => byId.get(id) ?? []);
  const usingDefault = !chosen.length;
  const rows = usingDefault ? workers : chosen;
  const unused = usingDefault ? [] : workers.filter((worker) => !value.order.includes(worker.id));
  return { chosen, usingDefault, rows, unused };
}

/** The shown list without one agent, saved as a chosen order. */
export function removeFromFallback(
  value: WorkerFallbackValue,
  rows: FallbackRow[],
  id: string,
): WorkerFallbackValue {
  return { ...value, order: rows.map((entry) => entry.id).filter((entry) => entry !== id) };
}

export function WorkerFallbackSetting({
  value,
  workers,
  heldAgentIds,
  onChange,
  disabled = false,
  showToggle = true,
}: {
  value: WorkerFallbackValue;
  workers: FallbackRow[];
  heldAgentIds: Map<string, string>;
  onChange: (value: WorkerFallbackValue) => void;
  disabled?: boolean;
  showToggle?: boolean;
}) {
  const { chosen, usingDefault, rows, unused } = fallbackRows(value, workers);
  const list = useRef<HTMLOListElement>(null);
  const move = (index: number, by: -1 | 1) => {
    const order = rows.map((row) => row.id);
    const target = index + by;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target]!, order[index]!];
    onChange({ ...value, order });
    // A button that just became disabled drops focus: hand it to the row's other button.
    const buttons = () =>
      list.current?.querySelectorAll<HTMLButtonElement>(`li:nth-child(${target + 1}) button`);
    requestAnimationFrame(() => {
      const [up, down] = Array.from(buttons() ?? []);
      const pressed = by === -1 ? up : down;
      if (pressed?.disabled) (by === -1 ? down : up)?.focus();
      else pressed?.focus();
    });
  };
  return (
    <div className="worker-fallback">
      {showToggle ? (
        <div className="exec-toggle">
          <div className="worker-fallback-head">
            <strong>Switch agents when a login runs out</strong>
            <small className="muted">
              If a lead or worker reaches its usage limit, the next eligible agent continues in the
              same worktree.
            </small>
          </div>
          <AgentFallbackSwitch
            checked={value.enabled}
            disabled={disabled}
            onChange={(enabled) => onChange({ enabled, order: chosen.map((row) => row.id) })}
          />
        </div>
      ) : null}
      {value.enabled ? (
        <div className="field">
          <span>Try in this order:</span>
          {usingDefault && rows.length ? (
            <small className="muted">All project agents, by default.</small>
          ) : null}
          <ol ref={list} className="fallback-order" aria-label="Try in this order">
            {rows.map((row, index) => {
              const held = heldAgentIds.get(row.id);
              return (
                <li key={row.id} className={held ? "fallback-held" : undefined}>
                  <span className="fallback-num">{index + 1}</span>
                  <span className="fallback-label">{row.label}</span>
                  {held ? (
                    <span className="fallback-note">skipped now · {held} login used up</span>
                  ) : null}
                  <PriorityActions
                    up={{
                      label: `Move ${row.label} up`,
                      disabled: disabled || index === 0,
                      run: () => move(index, -1),
                    }}
                    down={{
                      label: `Move ${row.label} down`,
                      disabled: disabled || index === rows.length - 1,
                      run: () => move(index, 1),
                    }}
                    remove={{
                      label: `Remove ${row.label} from the switch order`,
                      disabled,
                      run: () => onChange(removeFromFallback(value, rows, row.id)),
                    }}
                  />
                </li>
              );
            })}
          </ol>
          {unused.length ? (
            <select
              aria-label="Add an agent"
              value=""
              disabled={disabled}
              onChange={(event) =>
                onChange({ ...value, order: [...value.order, event.target.value] })
              }
            >
              <option value="" disabled>
                + Add agent
              </option>
              {unused.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.label}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
