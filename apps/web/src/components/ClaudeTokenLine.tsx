import { useEffect, useState } from "react";
import { api, type ClaudeTokenStatus } from "../api.js";

/**
 * Claude Code's sign-in token for Kith's sessions (macOS): Claude Code keeps its own login in the
 * Keychain, which Kith's sandbox keeps closed to agents, so Kith's sessions sign in with a token
 * from `claude setup-token` instead. Shown only where Kith uses one.
 */
export function ClaudeTokenLine({ onChanged }: { onChanged: () => Promise<void> }) {
  const [status, setStatus] = useState<ClaudeTokenStatus | null>(null);
  const [token, setToken] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.claudeToken().then(setStatus, () => setStatus(null));
  }, []);
  if (!status?.used) return null;
  const act = async (run: () => Promise<ClaudeTokenStatus>) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await run());
      setToken("");
      setEditing(false);
      await onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  const form = (
    <form
      className="claude-token-form"
      onSubmit={(event) => {
        event.preventDefault();
        void act(() => api.saveClaudeToken(token));
      }}
    >
      <input
        type="password"
        aria-label="Sign-in token"
        placeholder="Paste the token"
        autoComplete="off"
        spellCheck={false}
        value={token}
        onChange={(event) => setToken(event.target.value)}
        disabled={busy}
      />
      <button type="submit" className="small" disabled={busy || !token.trim()}>
        {busy ? "Checking…" : "Save"}
      </button>
      {editing ? (
        <button type="button" className="ghost small" onClick={() => setEditing(false)}>
          Cancel
        </button>
      ) : null}
    </form>
  );
  return (
    <div className="provider-account small claude-token">
      {status.saved && !editing ? (
        <>
          <span className="muted">
            Kith's agents sign in with your Claude Code token
            {status.savedAt ? ` (saved ${new Date(status.savedAt).toLocaleDateString()})` : ""}.
          </span>{" "}
          <button type="button" className="ghost small" onClick={() => setEditing(true)}>
            Replace
          </button>
          <button
            type="button"
            className="ghost small"
            disabled={busy}
            onClick={() => void act(() => api.clearClaudeToken())}
          >
            Remove
          </button>
        </>
      ) : (
        <>
          <div>Paste the token from claude setup-token:</div>
          {form}
          <div className="muted">
            Your own Claude Code login (in the Keychain) is never read or changed. The token lasts
            about a year and is kept encrypted in Kith's data folder. Sessions signed in with it
            can't use Remote Control or claude.ai connectors.
          </div>
        </>
      )}
      {error ? <div className="error-text">{error}</div> : null}
    </div>
  );
}
