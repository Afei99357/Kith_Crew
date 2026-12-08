import { type AllowanceHold, runtimeProviderInfo } from "@kith/contracts";
import { useState } from "react";
import { api, errorMessage } from "../api.js";
import type { Navigate } from "../types.js";

/** A held turn's allowance, said plainly, with the way to raise or refill it. */
export function AllowanceHoldNotice({
  hold,
  reason,
  projectId,
  navigate,
}: {
  hold: AllowanceHold;
  reason: string;
  projectId: string;
  navigate: Navigate;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const provider = runtimeProviderInfo(hold.runtime).label;
  const what = hold.metric === "tokens" ? "token allowance" : "dollar limit";
  const where =
    hold.scope === "project"
      ? "this project's"
      : hold.scope === "model"
        ? `the workspace ${hold.model} model`
        : "the workspace";
  const title =
    hold.kind === "reached"
      ? `${provider} reached ${where} ${what}`
      : `${provider} can't check ${where} ${what}`;
  const openSettings = () =>
    hold.scope === "project"
      ? navigate({ name: "project", id: projectId, tab: "agents", provider: hold.runtime })
      : navigate({ name: "settings", provider: hold.runtime });
  const refill = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.changeAllowance(hold.runtime, hold.scope === "project" ? projectId : null, {
        action: "refill",
        metric: hold.metric,
        ...(hold.model ? { model: hold.model } : {}),
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  // Refilling cannot fix unknown billing or an unpriced model; only a reached limit or an
  // unverified window since the last refill.
  const canRefill = hold.kind === "reached" || reason.includes("Refresh it");
  return (
    <div className="allowance-hold" role="alert">
      <div className="allowance-hold-text">
        <strong>{title}</strong>
        <span className="small">
          {reason.replace(/^Waiting: /, "")} New turns wait until then; work already running
          finishes. You can pause or cancel while waiting.
        </span>
        {error ? <span className="warn-text small">{error}</span> : null}
      </div>
      <div className="allowance-hold-actions">
        {canRefill ? (
          <button type="button" className="primary small" disabled={busy} onClick={refill}>
            Refresh now
          </button>
        ) : null}
        <button type="button" className="ghost small" onClick={openSettings}>
          {hold.scope === "project" ? "Project allowance settings" : "Allowance settings"}
        </button>
      </div>
    </div>
  );
}
