import type { LinearConnection, LinearTeam, Project } from "@kith/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { ErrorText, Field, Panel } from "../ui.js";

/** Connect a project to one Linear team, so tasks can start from its issues. */
export function LinearSettings({ project }: { project: Project }) {
  const [connection, setConnection] = useState<LinearConnection | null>(null);
  const [teams, setTeams] = useState<LinearTeam[]>([]);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.linear(project.id);
      setConnection(next);
      if (next.connected) setTeams(await api.linearTeams(project.id));
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (input: Parameters<typeof api.connectLinear>[1]) => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.connectLinear(project.id, input);
      setConnection(result.connection);
      setTeams(result.teams);
      setApiKey("");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm("Disconnect Linear from this project? Existing task links stay.")) return;
    await api.disconnectLinear(project.id);
    setTeams([]);
    await load();
  };

  return (
    <Panel
      title="Linear"
      actions={
        connection?.connected ? (
          <button type="button" className="ghost" onClick={() => void disconnect()}>
            Disconnect
          </button>
        ) : null
      }
    >
      <div className="stack">
        <p className="muted small">
          Start tasks from Linear issues. Kith posts progress back to the issue: started, waiting
          for input, ready for review, and merged. Your API key stays on this machine, encrypted;
          agents never see it.
        </p>
        <ErrorText error={error} onDismiss={() => setError(null)} />
        {connection?.connected ? (
          <>
            <p className="small">
              Connected to <strong>{connection.workspace}</strong>
              {connection.teamKey ? (
                <>
                  {" "}
                  · team <strong>{connection.teamName}</strong> ({connection.teamKey})
                </>
              ) : null}
            </p>
            <div className="grid-3">
              <Field label="Team" hint="New tasks can start from this team's open issues.">
                <select
                  value={connection.teamId ?? ""}
                  disabled={busy}
                  onChange={(event) => void save({ teamId: event.target.value })}
                >
                  {connection.teamId ? null : <option value="">Choose a team</option>}
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name} ({team.key})
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={connection.moveToDoneOnMerge}
                disabled={busy}
                onChange={(event) => void save({ moveToDoneOnMerge: event.target.checked })}
              />
              <span>Move the issue to Done when Kith merges the task</span>
            </label>
          </>
        ) : null}
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            if (apiKey.trim()) void save({ apiKey: apiKey.trim() });
          }}
        >
          <input
            type="password"
            autoComplete="off"
            placeholder={
              connection?.connected ? "Replace API key (lin_api_…)" : "Linear API key (lin_api_…)"
            }
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
          <button type="submit" className="primary" disabled={busy || !apiKey.trim()}>
            {busy ? "Checking…" : connection?.connected ? "Replace" : "Connect"}
          </button>
        </form>
        {connection?.connected ? null : (
          <p className="muted small">
            Create a key in Linear: Settings → Security &amp; access → Personal API keys.
          </p>
        )}
      </div>
    </Panel>
  );
}
