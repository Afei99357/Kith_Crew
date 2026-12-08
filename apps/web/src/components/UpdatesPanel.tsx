import type { UpdateStatus } from "@kith/contracts";
import { useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { ErrorText, formatTime, Panel } from "../ui.js";

/**
 * Settings → Diagnostics: Kith's version, and the daily check for a newer one (npm package only;
 * a clone is updated with Git).
 */
export function UpdatesPanel() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .updates()
      .then(setStatus)
      .catch((caught) => setError(errorMessage(caught)));
  }, []);

  const change = async (check: boolean) => {
    setSaving(true);
    setError(null);
    try {
      setStatus(await api.setUpdateCheck(check));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  if (!status) return <ErrorText error={error} />;
  const label = "Check npm once a day for a newer Kith";
  return (
    <Panel title="Kith version">
      <p>
        Kith <code>{status.current}</code>
        {status.newer ? (
          <>
            {" "}
            · <strong>{status.latest}</strong> is available. Update with{" "}
            <code>npm install -g kith-crew</code>
          </>
        ) : null}
      </p>
      {status.installedFromNpm ? (
        <>
          <label className="checkbox">
            <input
              type="checkbox"
              aria-label={label}
              checked={status.check && !status.envOff}
              disabled={saving || status.envOff}
              onChange={(event) => void change(event.target.checked)}
            />
            <span>{label}</span>
          </label>
          <p className="muted small">
            {status.envOff
              ? "Off: KITH_NO_UPDATE_CHECK=1 is set where Kith runs."
              : "Kith asks npm for the latest version number only, and never installs anything itself."}
            {status.checkedAt ? ` Last checked ${formatTime(status.checkedAt)}.` : ""}
          </p>
        </>
      ) : (
        <p className="muted small">
          Running from a copy of the repository: update it with <code>git pull</code>.
        </p>
      )}
      <ErrorText error={error} />
    </Panel>
  );
}
