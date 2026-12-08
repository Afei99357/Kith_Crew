import type {
  Project,
  ProviderModelAccess,
  RuntimeInventory,
  RuntimeName,
  RuntimeProfile,
  RuntimeSelection,
} from "@kith/contracts";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api.js";
import { SelectionPicker } from "../forms.js";
import { openCodeProfile } from "../openCode.js";
import { ErrorText } from "../ui.js";

/** The runtime, account and model new agents and tasks in this project start with. */
export function ProjectDefaults({
  project,
  inventory,
  modelAccess,
  onChanged,
}: {
  project: Project;
  inventory: RuntimeInventory | null;
  modelAccess: ProviderModelAccess[];
  onChanged: () => void;
}) {
  const [profiles, setProfiles] = useState<RuntimeProfile[]>([]);
  const [globalEnabled, setGlobalEnabled] = useState<RuntimeName[]>([]);
  const [defaultSelection, setDefaultSelection] = useState<RuntimeSelection>(
    project.defaultSelection,
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const initialized = useRef<string | null>(null);

  useEffect(() => {
    if (initialized.current !== project.id) {
      initialized.current = project.id;
      setDefaultSelection(project.defaultSelection);
    }
    Promise.all([api.profiles(), api.providerSettings()])
      .then(([nextProfiles, providers]) => {
        setProfiles(nextProfiles);
        setGlobalEnabled(providers.enabled);
        const allowed = project.enabledRuntimes.filter((runtime) =>
          providers.enabled.includes(runtime),
        );
        if (allowed.length > 0 && !allowed.includes(project.defaultSelection.runtime)) {
          setDefaultSelection({
            runtime: allowed[0]!,
            profileId: null,
            provider: null,
            model: null,
            reasoningEffort: null,
          });
        }
      })
      .catch((caught) => setError(errorMessage(caught)));
  }, [project.defaultSelection, project.enabledRuntimes, project.id]);

  const effectiveRuntimes = project.enabledRuntimes.filter((runtime) =>
    globalEnabled.includes(runtime),
  );

  return (
    <div className="agent-defaults">
      <div className="row spread">
        <div>
          <strong>Project execution defaults</strong>
          <p className="muted small">
            The runtime, account and model used for new project agents and task defaults.
          </p>
        </div>
        {notice ? <span className="muted small">{notice}</span> : null}
      </div>
      <ErrorText error={error} />
      <SelectionPicker
        inventory={inventory}
        profiles={profiles}
        modelAccess={modelAccess}
        allowedRuntimes={effectiveRuntimes}
        value={defaultSelection}
        onChange={setDefaultSelection}
      />
      <div className="row end">
        <button
          type="button"
          className="primary small"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setNotice(null);
            try {
              const profile =
                defaultSelection.runtime === "opencode" &&
                profiles.some((item) => item.openCode) &&
                openCodeProfile(profiles, defaultSelection.profileId);
              if (profile) {
                await api.configureProjectOpenCode(project.id, profile.id, {
                  enabled: true,
                  model: defaultSelection.model,
                  isDefault: true,
                });
              } else {
                await api.updateProject(project.id, { defaultSelection });
              }
              setNotice("Saved.");
              onChanged();
            } catch (caught) {
              setError(errorMessage(caught));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Saving…" : "Save defaults"}
        </button>
      </div>
    </div>
  );
}
