import type {
  ExecutionSettings,
  LoginHold,
  ProviderSettings,
  RuntimeName,
  RuntimeProfile,
} from "@kith/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { ChatSettings } from "../components/ChatSettings.js";
import { GlobalProvidersSettings } from "../components/GlobalProvidersSettings.js";
import { UiIcon } from "../components/Icons.js";
import { PageHeader } from "../components/PageHeader.js";
import { PageLibrariesSettings } from "../components/PageLibrariesSettings.js";
import { PageRendererPanel } from "../components/PageRendererStatus.js";
import { PageRules } from "../components/PermissionRules.js";
import { ResourcesSettings } from "../components/ResourcesSettings.js";
import { Tabs } from "../components/Tabs.js";
import { UpdatesPanel } from "../components/UpdatesPanel.js";
import type { PageProps } from "../types.js";
import { EmptyState, ErrorText, formatTime, Panel } from "../ui.js";

export type SettingsTab = "providers" | "integrations" | "diagnostics" | "resources" | "pages";

export function SettingsPage({
  data,
  navigate,
  provider,
  initialTab,
  library,
}: PageProps & {
  provider?: RuntimeName | undefined;
  initialTab?: SettingsTab | undefined;
  /** Pages → Libraries: the library an agent asked for, highlighted. */
  library?: string | undefined;
}) {
  const [profiles, setProfiles] = useState<RuntimeProfile[]>([]);
  const [providerSettings, setProviderSettings] = useState<ProviderSettings | null>(null);
  const [execution, setExecution] = useState<ExecutionSettings | null>(null);
  const [holds, setHolds] = useState<LoginHold[]>([]);
  const [diagnostics, setDiagnostics] = useState<Record<string, unknown> | null>(null);
  const [tab, setTab] = useState<SettingsTab>(initialTab ?? "providers");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [nextProfiles, nextProviderSettings, nextDiagnostics, nextExecution, nextHolds] =
        await Promise.all([
          api.profiles(),
          api.providerSettings(),
          api.diagnostics(),
          api.settings(),
          api.loginHolds(),
        ]);
      setExecution(nextExecution);
      setHolds(nextHolds);
      setProfiles(nextProfiles);
      setProviderSettings(nextProviderSettings);
      setDiagnostics(nextDiagnostics);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
      data.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack settings-page">
      <PageHeader
        title="Settings"
        actions={
          <button
            type="button"
            className="primary project-action"
            disabled={busy}
            onClick={() => act(() => api.refreshRuntimes())}
          >
            <UiIcon name="refresh" size={16} />
            Refresh integrations
          </button>
        }
      />

      <Tabs
        ariaLabel="Settings sections"
        active={tab}
        onChange={setTab}
        tabs={[
          { id: "providers", label: "Providers", icon: <UiIcon name="layers" size={16} /> },
          { id: "integrations", label: "Integrations", icon: <UiIcon name="webhooks" size={16} /> },
          { id: "diagnostics", label: "Diagnostics", icon: <UiIcon name="tasks" size={16} /> },
          { id: "resources", label: "Resources", icon: <UiIcon name="chip" size={16} /> },
          { id: "pages", label: "Pages", icon: <UiIcon name="file" size={16} /> },
        ]}
      />

      <ErrorText error={error} />

      <div className={tab === "providers" ? "stack" : "tab-hidden"}>
        {providerSettings ? (
          <GlobalProvidersSettings
            inventory={data.inventory}
            profiles={profiles}
            settings={providerSettings}
            execution={execution}
            holds={holds}
            initialProvider={provider}
            onChanged={async () => {
              await reload();
              data.refresh();
            }}
          />
        ) : (
          <Panel title="Providers">
            <EmptyState>Loading providers…</EmptyState>
          </Panel>
        )}
      </div>

      {tab === "diagnostics" ? <UpdatesPanel /> : null}

      <Panel title="Diagnostics" className={tab === "diagnostics" ? "" : "tab-hidden"}>
        {diagnostics ? (
          <div className="kv">
            {Object.entries(diagnostics).map(([key, value]) => (
              <div className="kv-row" key={key}>
                <span>{key}</span>
                <code>{typeof value === "object" ? JSON.stringify(value) : String(value)}</code>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState>Loading diagnostics…</EmptyState>
        )}
        <p className="muted">
          Event stream: live updates for open screens, kept so a screen can catch up after
          reconnecting. The oldest are dropped automatically; task history is kept separately.
        </p>
        <p className="muted">
          Exported diagnostics are metadata-only; credentials and prompt bodies are excluded.
        </p>
        <p className="muted">
          Last event #{data.recent.at(-1)?.id ?? 0} at {formatTime(data.recent.at(-1)?.timestamp)}
        </p>
      </Panel>

      {tab === "resources" ? <ResourcesSettings data={data} /> : null}

      {tab === "pages" ? (
        <>
          <PageRendererPanel />
          <PageRules kind="site" />
          <PageRules kind="folder" />
          <PageLibrariesSettings highlight={library} />
        </>
      ) : null}

      <div className={tab === "integrations" ? "" : "tab-hidden"}>
        <ChatSettings />
      </div>

      <Panel title="Integrations" className={tab === "integrations" ? "" : "tab-hidden"}>
        <p className="muted small">
          One-way notifications (Slack and Discord webhooks) and Linear are set up per project. Open
          a project and choose its Integrations tab.
        </p>
        <div className="card-grid">
          {data.projects.map((project) => (
            <button
              type="button"
              key={project.id}
              className="card"
              onClick={() => navigate({ name: "project", id: project.id })}
            >
              <strong>{project.name}</strong>
              <span className="muted small">Manage project integrations</span>
            </button>
          ))}
        </div>
      </Panel>
    </div>
  );
}
