import type {
  AllowanceBalance,
  AllowanceChange,
  AllowanceMetric,
  ModelOption,
  ProviderAllowances,
  RuntimeName,
} from "@kith/contracts";
import { useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { ErrorText, Modal } from "../ui.js";
import { UiIcon } from "./Icons.js";
import { ProviderDisclosure } from "./ProviderDisclosure.js";

const count = new Intl.NumberFormat();
const dollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
const render = (metric: AllowanceMetric, amount: number) =>
  metric === "cost" ? dollars.format(amount) : count.format(amount);

/** The other allowance this one counts toward, as one secondary line. */
function BalanceLine({
  metric,
  title,
  balance,
}: {
  metric: AllowanceMetric;
  title: string;
  balance: AllowanceBalance;
}) {
  return (
    <div className="pv-allowance-line pv-allowance-secondary">
      <span>{title}</span>
      <span>
        {balance.limit === null
          ? "Unlimited"
          : balance.unpricedRecords > 0
            ? `${render(metric, balance.limit)} limit · coverage incomplete`
            : `${render(metric, balance.remaining ?? 0)} of ${render(metric, balance.limit)} left`}
      </span>
    </div>
  );
}

function usageLabel(metric: AllowanceMetric, balance: AllowanceBalance) {
  if (balance.unpricedRecords > 0 && balance.used === 0) return "Unavailable";
  return `${render(metric, balance.used)}${balance.unpricedRecords > 0 ? " (partial)" : ""}`;
}

function AllowanceEditor({
  metric,
  balance,
  workspace,
  change,
  busy,
}: {
  metric: AllowanceMetric;
  balance: AllowanceBalance;
  workspace?: AllowanceBalance | undefined;
  change(value: AllowanceChange): Promise<boolean>;
  busy: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? (balance.limit === null ? "" : String(balance.limit));
  const amount = metric === "cost" ? Math.round(Number(value) * 100) : Number(value);
  const legal =
    value.trim() !== "" &&
    Number.isSafeInteger(amount) &&
    amount > 0 &&
    amount <= 1_000_000_000_000;
  const cancel = () => {
    setDraft(null);
    setEditing(false);
  };
  const apply = async (action: AllowanceChange) => {
    if (await change(action)) cancel();
  };
  const remaining =
    workspace?.remaining == null
      ? balance.remaining
      : balance.remaining === null
        ? workspace.remaining
        : Math.min(workspace.remaining, balance.remaining);
  const isCost = metric === "cost";
  const label = isCost ? "Estimated API cost allowance" : "Token allowance";
  const limited = balance.limit !== null;
  const reached = limited && balance.remaining === 0;
  const progress =
    balance.limit !== null && balance.unpricedRecords === 0
      ? Math.min(100, (balance.used / balance.limit) * 100)
      : null;
  const canSet = isCost || balance.enforced;
  // One visible state per panel, so each case reads differently at a glance.
  const unsupported = !isCost && !balance.enforced;
  const unverified = isCost && balance.enforced && limited && balance.unpricedRecords > 0;
  const state = unsupported
    ? { key: "unsupported", text: "Unsupported" }
    : isCost && !balance.enforced
      ? { key: "reporting", text: "Reporting only" }
      : reached
        ? { key: "exhausted", text: "Exhausted" }
        : unverified
          ? { key: "held", text: "Held · unverified" }
          : limited
            ? { key: "active", text: "Enforced" }
            : null;

  return (
    <section
      className={`pv-allowance${reached ? " allowance-reached" : ""}${state ? ` pv-state-${state.key}` : ""}`}
      aria-label={label}
    >
      <header className="pv-allowance-head">
        <div className="pv-allowance-title">
          <h5>{isCost ? "API cost" : "Tokens"}</h5>
          {state ? (
            <span className={`pv-state pv-state-tag-${state.key}`}>{state.text}</span>
          ) : null}
        </div>
        {editing || unsupported ? null : (
          <button
            type="button"
            className="pv-action"
            disabled={busy || !canSet}
            onClick={() => setEditing(true)}
          >
            {limited ? "Edit limit" : "Set limit"}
          </button>
        )}
      </header>
      <div className="pv-allowance-value">{unsupported ? "—" : usageLabel(metric, balance)}</div>
      {unsupported ? null : (
        <div className="pv-allowance-line">
          <span>{isCost ? "Recorded API usage" : "Tokens used"}</span>
          <span className={reached ? "warn-text" : undefined}>
            {!limited
              ? "Unlimited"
              : reached
                ? balance.enforced
                  ? "Exhausted"
                  : "Limit reached"
                : balance.remaining === null
                  ? "Remaining unavailable"
                  : `${render(metric, balance.remaining)} of ${render(metric, balance.limit!)} left`}
          </span>
        </div>
      )}
      {limited && progress !== null ? (
        <progress aria-label={`${label} used since refresh`} max={100} value={progress} />
      ) : null}
      {editing ? (
        <div className="pv-allowance-edit">
          {isCost ? (
            <ModelCostInput
              label="Estimated API cost limit (USD)"
              value={value}
              onChange={setDraft}
            />
          ) : (
            <span className="limit-unit-input">
              <input
                type="number"
                aria-label="Token limit"
                min={1}
                step={1}
                value={value}
                onChange={(event) => setDraft(event.target.value)}
              />
              <span aria-hidden="true">tokens</span>
            </span>
          )}
          <button
            type="button"
            className="ghost small allowance-save"
            disabled={busy || !legal}
            onClick={() => void apply({ action: "set", metric, limit: amount })}
          >
            Save
          </button>
          {limited ? (
            <>
              <button
                type="button"
                className="ghost small allowance-refill"
                disabled={busy}
                aria-label={`Refresh ${isCost ? "cost" : "token"} allowance`}
                onClick={() => void apply({ action: "refill", metric })}
              >
                <UiIcon name="refresh" size={14} />{" "}
                {balance.refillToEnforce ? "Refresh to enforce" : "Refresh"}
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={busy}
                onClick={() => {
                  const scope = workspace ? "project's" : "workspace";
                  const what = isCost ? "estimated API cost allowance" : "token allowance";
                  if (
                    window.confirm(
                      `Make the ${scope} ${what} Unlimited? Its ${render(metric, balance.limit!)} limit is removed and new work is no longer held by it. Usage history is kept.`,
                    )
                  )
                    void apply({ action: "set", metric, limit: null });
                }}
              >
                Set Unlimited
              </button>
            </>
          ) : null}
          <button type="button" className="ghost small" onClick={cancel}>
            Cancel
          </button>
        </div>
      ) : null}
      {workspace && !unsupported ? (
        <BalanceLine metric={metric} title="Workspace allowance" balance={workspace} />
      ) : null}
      {workspace &&
      workspace.unpricedRecords === 0 &&
      balance.unpricedRecords === 0 &&
      remaining !== null ? (
        <p className="pv-sub">
          This project has {render(metric, remaining)} {metric === "tokens" ? "tokens " : ""}
          available
          {workspace.remaining !== null &&
          (balance.remaining === null || workspace.remaining <= balance.remaining)
            ? " under the workspace allowance."
            : " under the project allowance."}
        </p>
      ) : null}
      {isCost || unsupported ? null : <p className="pv-sub">Subscription and API-key runs</p>}
      {unsupported ? (
        <p className="pv-sub">Reliable token accounting is unavailable for this provider.</p>
      ) : isCost && !balance.enforced ? (
        <p className="pv-warn allowance-note">
          {balance.refillToEnforce
            ? "This limit's history predates enforcement and can't be verified. Use Edit limit → Refresh to enforce it."
            : "Billing cannot be verified. Limits are not enforced."}
        </p>
      ) : unverified ? (
        <p className="pv-warn allowance-note">
          API-key turns are held: usage since the last refresh has no verified price. Use Edit limit
          → Refresh to start a verified window.
        </p>
      ) : null}
    </section>
  );
}

function ModelCostInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
}) {
  return (
    <span className="model-cost-input">
      <span aria-hidden="true">$</span>
      <input
        type="number"
        aria-label={label}
        min={0.01}
        step={0.01}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </span>
  );
}

function ModelLimitRow({
  model,
  balance,
  change,
  busy,
}: {
  model: string;
  balance: AllowanceBalance;
  change(value: AllowanceChange): Promise<boolean>;
  busy: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? String(balance.limit ?? "");
  const cents = Math.round(Number(value) * 100);
  const apply = async (action: AllowanceChange) => {
    if (await change(action)) setDraft(null);
  };
  return (
    <tr>
      <th scope="row">{model}</th>
      <td data-label="Estimated cost used">{usageLabel("cost", balance)}</td>
      <td data-label="Cost limit">
        <div className="row wrap">
          <ModelCostInput
            label={`Cost limit for ${model} in USD`}
            value={value}
            onChange={setDraft}
          />
          <button
            type="button"
            className="ghost small"
            disabled={
              busy || !Number.isSafeInteger(cents) || cents <= 0 || cents > 1_000_000_000_000
            }
            onClick={() => void apply({ action: "set", metric: "cost", model, limit: cents })}
          >
            Save
          </button>
        </div>
      </td>
      <td data-label="Remaining">
        {balance.remaining === null ? "Unavailable" : dollars.format(balance.remaining)}
      </td>
      <td>
        <div className="row wrap allowance-model-actions">
          <button
            type="button"
            className="ghost small"
            disabled={busy}
            aria-label={`Refresh ${model} allowance`}
            onClick={() => void apply({ action: "refill", metric: "cost", model })}
          >
            <UiIcon name="refresh" size={14} />{" "}
            {balance.refillToEnforce ? "Refresh to enforce" : "Refresh"}
          </button>
          <button
            type="button"
            className="ghost small priority-remove"
            disabled={busy}
            aria-label={`Remove cost limit for ${model}`}
            onClick={() => {
              if (
                window.confirm(
                  `Remove the cost limit for ${model}? New ${model} work is no longer held by it. Usage history is kept.`,
                )
              )
                void apply({ action: "set", metric: "cost", model, limit: null });
            }}
          >
            <UiIcon name="trash" size={14} /> Remove
          </button>
        </div>
      </td>
    </tr>
  );
}

export function ProviderAllowancePanel({
  runtime,
  projectId,
  availableModels,
}: {
  runtime: RuntimeName;
  projectId: string | null;
  availableModels: ModelOption[];
}) {
  const [data, setData] = useState<ProviderAllowances | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [addingModel, setAddingModel] = useState(false);
  const [model, setModel] = useState("");
  const [limit, setLimit] = useState("");
  const [ratesOpen, setRatesOpen] = useState(false);
  useEffect(() => {
    let active = true;
    const load = () =>
      void api
        .allowances(runtime, projectId)
        .then((next) => {
          if (active) setData(next);
        })
        .catch((error) => {
          if (active) setError(String(error));
        });
    load();
    const timer = window.setInterval(load, 10000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [runtime, projectId]);

  const change = async (value: AllowanceChange) => {
    setBusy(true);
    setError(null);
    try {
      setData(await api.changeAllowance(runtime, projectId, value));
      setAddingModel(false);
      setLimit("");
      setModel("");
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const used = data?.lifetime;
  const balance = data?.project ?? data?.workspace;
  const eligible = [...new Map(availableModels.map((item) => [item.id, item])).values()].filter(
    (item) => !data?.modelCosts.some((entry) => entry.model === item.id),
  );
  const cents = Math.round(Number(limit) * 100);
  const lifetime = used?.records
    ? `${count.format(used.inputTokens + used.outputTokens)} tokens · ${
        used.estimatedApiCostUsd === null
          ? used.unpricedRecords
            ? "cost unavailable"
            : "no API cost"
          : `${dollars.format(used.estimatedApiCostUsd)}${used.unpricedRecords ? " (partial)" : ""} estimated`
      }`
    : "none recorded";
  return (
    <section className="pv-section provider-allowances">
      <div className="pv-section-head">
        <h4 className="pv-title">{projectId ? "Project allowances" : "Usage allowances"}</h4>
      </div>
      <p className="pv-sub">
        {projectId
          ? "Project usage also counts toward the workspace allowance."
          : "Shared across all projects using this provider."}
      </p>
      <ErrorText error={error} />
      {data && balance ? (
        <>
          <div className="pv-allowance-grid">
            {(["cost", "tokens"] as const).map((metric) => (
              <AllowanceEditor
                key={metric}
                metric={metric}
                balance={balance[metric]}
                workspace={projectId ? data.workspace[metric] : undefined}
                busy={busy}
                change={change}
              />
            ))}
          </div>
          <div className="pv-allowance-foot">
            <span>Lifetime usage: {lifetime}</span>
            <button type="button" className="link pv-link" onClick={() => setRatesOpen(true)}>
              Model rates
            </button>
          </div>
          {ratesOpen ? (
            <Modal title="Model rates" onClose={() => setRatesOpen(false)} dismissible>
              <div className="stack">
                <p className="muted small">
                  Estimated API cost uses recorded rates per million tokens.
                </p>
                {data.modelRates.length ? (
                  data.modelRates.map(({ model, rates, estimateUsd }) => (
                    <div
                      key={`${model}:${JSON.stringify(rates)}`}
                      className="row spread wrap small"
                    >
                      <span>
                        {model} ·{" "}
                        {rates.input === undefined
                          ? rates.source
                          : `${dollars.format(rates.input)} input · ${dollars.format(rates.cacheRead ?? 0)} cached input · ${dollars.format(rates.output ?? 0)} output`}
                      </span>
                      <span>
                        {dollars.format(estimateUsd)} estimated
                        {rates.source.startsWith("https://") ? (
                          <>
                            {" · "}
                            <a href={rates.source} target="_blank" rel="noreferrer">
                              Rate source
                            </a>
                          </>
                        ) : null}
                      </span>
                    </div>
                  ))
                ) : (
                  <p className="muted small">No priced API usage recorded.</p>
                )}
              </div>
            </Modal>
          ) : null}
          {!projectId ? (
            <ProviderDisclosure
              title="Individual model usage limits"
              summary={
                data.modelCosts.length
                  ? `${data.modelCosts.length} model limit${data.modelCosts.length === 1 ? "" : "s"}`
                  : "No limits configured"
              }
            >
              <p className="muted small">
                Optional workspace cost allowances for specific models. All models still share the
                provider allowance.
              </p>
              {data.modelCosts.length ? (
                <table className="allowance-model-table" aria-label="Individual model usage limits">
                  <thead>
                    <tr>
                      <th scope="col">Model</th>
                      <th scope="col">Estimated cost used</th>
                      <th scope="col">Cost limit (USD)</th>
                      <th scope="col">Remaining</th>
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.modelCosts.map(({ model, balance }) => (
                      <ModelLimitRow
                        key={model}
                        model={model}
                        balance={balance}
                        busy={busy}
                        change={change}
                      />
                    ))}
                  </tbody>
                </table>
              ) : null}
              {addingModel ? (
                <div className="row wrap allowance-add-model">
                  <select
                    aria-label="Model for individual cost limit"
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                  >
                    <option value="">Choose a model</option>
                    {eligible.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.displayName}
                      </option>
                    ))}
                  </select>
                  <ModelCostInput
                    label="Individual cost limit in USD"
                    value={limit}
                    onChange={setLimit}
                  />
                  <button
                    type="button"
                    className="ghost small"
                    disabled={
                      busy ||
                      !model ||
                      !Number.isSafeInteger(cents) ||
                      cents <= 0 ||
                      cents > 1_000_000_000_000
                    }
                    onClick={() =>
                      void change({ action: "set", metric: "cost", model, limit: cents })
                    }
                  >
                    Save limit
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setAddingModel(false)}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="ghost small"
                  disabled={!eligible.length}
                  onClick={() => setAddingModel(true)}
                >
                  <UiIcon name="plus" size={14} /> Add model limit
                </button>
              )}
            </ProviderDisclosure>
          ) : null}
        </>
      ) : (
        <p className="muted small">Loading allowances…</p>
      )}
    </section>
  );
}
