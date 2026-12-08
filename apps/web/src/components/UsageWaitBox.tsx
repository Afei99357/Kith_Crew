import { formatHoldTime, type UsageWait } from "@kith/contracts";
import { useState } from "react";
import { api, errorMessage } from "../api.js";
import { usageWaitLine, usageWaitTitle, usageWaitTried } from "../usageWait.js";

/** Show what is waiting and let the user choose who continues that work. */
export function UsageWaitBox({
  taskId,
  waits,
  onSwitchAgents,
}: {
  taskId: string;
  waits: UsageWait[];
  onSwitchAgents?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!waits.length) return null;
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="usage-wait" role="status">
      <strong className="usage-wait-title">⚠ {usageWaitTitle(waits)}</strong>
      {waits.map((wait) => {
        const alternatives = wait.alternatives ?? [];
        const choose = (agentId: string) =>
          void act(() => api.switchWaitingAgent(taskId, wait, agentId));
        return (
          <div key={wait.workerId ?? "lead"} className="usage-wait-part">
            <p>{usageWaitLine(wait)}</p>
            {usageWaitTried(wait) ? <p className="muted">{usageWaitTried(wait)}</p> : null}
            {/* Waiting is what happens by default: say so first, plainly. */}
            <p>
              {wait.until ? (
                <>
                  <strong>Kith continues by itself at {formatHoldTime(wait.until)}.</strong> You
                  don't need to do anything.
                </>
              ) : (
                <strong>
                  {wait.provider} didn't say when it resets: click "Try {wait.provider} now" once
                  your quota is back.
                </strong>
              )}
              {wait.who === "worker" ? " Other steps keep running." : ""}
            </p>
            <div className="row wrap">
              <button
                type="button"
                className="small"
                disabled={busy}
                onClick={() => void act(() => api.clearLoginHold(wait.accountKey))}
                title={`Use this if your ${wait.provider} quota is back early.`}
              >
                Try {wait.provider} now
              </button>
              <small className="muted">if your quota is back early</small>
            </div>
            {alternatives.length ? (
              <div className="usage-wait-switch">
                <small className="muted">Don't want to wait? Continue now with:</small>
                <div className="row wrap">
                  {alternatives.map((agent) => (
                    <button
                      key={agent.agentId}
                      type="button"
                      className="small"
                      disabled={busy || !agent.available}
                      onClick={() => choose(agent.agentId)}
                    >
                      {agent.label}
                      {agent.available
                        ? ""
                        : agent.until
                          ? ` · resets at ${formatHoldTime(agent.until)}`
                          : " · login used up"}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
      {onSwitchAgents ? (
        <button type="button" className="link usage-wait-settings" onClick={onSwitchAgents}>
          Agent fallback settings
        </button>
      ) : null}
      {error ? <small className="warn-text">{error}</small> : null}
    </div>
  );
}
