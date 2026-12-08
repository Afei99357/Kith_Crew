import {
  type ProviderUsageSummary,
  type RuntimeName,
  runtimeProviderInfo,
  type UsageGroup,
  type UsageTotals,
} from "@kith/contracts";
import { useEffect, useState } from "react";
import { api } from "../api.js";
import type { PageProps } from "../types.js";
import { EmptyState, ErrorText, Field, Panel } from "../ui.js";

const groups: { id: Exclude<UsageGroup, "provider">; label: string; heading: string }[] = [
  { id: "project", label: "Projects", heading: "Project" },
  { id: "task", label: "Tasks", heading: "Task" },
  { id: "agent", label: "Agents", heading: "Agent" },
];

const count = new Intl.NumberFormat();
const dollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });

function cost(usage: UsageTotals) {
  if (usage.estimatedApiCostUsd === null) return usage.unpricedRecords ? "Unavailable" : "—";
  const estimate = usage.estimatedApiCostUsd;
  return estimate > 0 && estimate < 0.01 ? "<$0.01" : dollars.format(estimate);
}

export function UsagePage({ data, navigate }: PageProps) {
  const [runtime, setRuntime] = useState<RuntimeName>("codex");
  const [group, setGroup] = useState<UsageGroup>("project");
  const [days, setDays] = useState(0);
  const [result, setResult] = useState<ProviderUsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runtimes = new Set<RuntimeName>([
    "codex",
    "claude",
    ...(data.inventory?.runtimes.map((r) => r.runtime) ?? []),
  ]);

  useEffect(() => {
    let active = true;
    setResult(null);
    setError(null);
    const load = () => {
      const since = days === 0 ? 0 : Date.now() - days * 86400000;
      void api
        .usage({ runtime, group, since })
        .then((next) => {
          if (active) {
            setResult(next);
            setError(null);
          }
        })
        .catch((caught: unknown) => {
          if (active) setError(String(caught));
        });
    };
    load();
    const timer = window.setInterval(load, 10000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [runtime, group, days]);

  return (
    <div className="stack usage-page">
      <div>
        <h1>Usage</h1>
        <p className="muted small">Work run through Kith</p>
      </div>
      <div className="row spread wrap">
        <Field label="Provider">
          <select
            value={runtime}
            onChange={(event) => setRuntime(event.target.value as RuntimeName)}
          >
            {[...runtimes].map((value) => (
              <option key={value} value={value}>
                {runtimeProviderInfo(value).label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Date range">
          <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
            <option value="0">All time</option>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
          </select>
        </Field>
      </div>
      <ErrorText error={error} />
      <div className="stat-grid">
        <div className="stat">
          <span>Input tokens</span>
          <strong>{result?.totals.records ? count.format(result.totals.inputTokens) : "—"}</strong>
        </div>
        <div className="stat">
          <span>Output tokens</span>
          <strong>{result?.totals.records ? count.format(result.totals.outputTokens) : "—"}</strong>
        </div>
        <div className="stat">
          <span>Estimated API cost</span>
          <strong>{result ? cost(result.totals) : "—"}</strong>
          <small className="muted">
            API-key runs only{result?.totals.unpricedRecords ? " · Partial coverage" : ""}
          </small>
        </div>
      </div>
      <Panel title="Usage breakdown">
        <fieldset className="segmented" aria-label="Group usage">
          {groups.map((item) => (
            <button
              key={item.id}
              type="button"
              className={group === item.id ? "active" : ""}
              aria-pressed={group === item.id}
              onClick={() => setGroup(item.id)}
            >
              {item.label}
            </button>
          ))}
        </fieldset>
        {result?.rows.length ? (
          <div className="usage-table">
            <table className="table">
              <thead>
                <tr>
                  <th>{groups.find((item) => item.id === group)?.heading}</th>
                  <th>Input tokens</th>
                  <th>Output tokens</th>
                  <th>Total tokens</th>
                  <th>Est. API cost</th>
                </tr>
              </thead>
              <tbody>
                {result.rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      {row.targetId && group !== "agent" ? (
                        <button
                          type="button"
                          className="link"
                          onClick={() => {
                            const id = row.targetId!;
                            navigate(
                              group === "project"
                                ? { name: "project", id, tab: "agents", provider: runtime }
                                : { name: "task", id },
                            );
                          }}
                        >
                          {row.label}
                        </button>
                      ) : (
                        row.label
                      )}
                    </td>
                    <td>{count.format(row.inputTokens)}</td>
                    <td>{count.format(row.outputTokens)}</td>
                    <td>{count.format(row.inputTokens + row.outputTokens)}</td>
                    <td>
                      {cost(row)}
                      {row.estimatedApiCostUsd !== null && row.unpricedRecords ? " · Partial" : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState>
            {result
              ? "No token usage recorded for this provider in this period."
              : "Loading usage…"}
          </EmptyState>
        )}
        <p className="muted small">
          Totals include reported subscription tokens and begin when Kith started tracking usage.
        </p>
      </Panel>
    </div>
  );
}

export function TaskUsage({ taskId }: { taskId: string }) {
  const [rows, setRows] = useState<ProviderUsageSummary["rows"]>([]);
  useEffect(() => {
    let active = true;
    const load = () =>
      void api
        .usage({ taskId, group: "provider" })
        .then((next) => {
          if (active) setRows(next.rows);
        })
        .catch(() => {});
    load();
    const timer = window.setInterval(load, 10000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [taskId]);
  if (!rows.length) return null;
  return (
    <div>
      {rows.map((row) => (
        <p className="small muted" key={row.id}>
          {runtimeProviderInfo(row.id as RuntimeName).label} · {count.format(row.inputTokens)} input
          · {count.format(row.outputTokens)} output · Est. API cost {cost(row)}
        </p>
      ))}
    </div>
  );
}
