import type {
  ModelOption,
  Project,
  ProjectAgent,
  ProviderModelDefault,
  RuntimeInstallation,
  RuntimeInventory,
  RuntimeName,
  RuntimeProfile,
  RuntimeSelection,
} from "@kith/contracts";
import { runtimeProviderInfo } from "@kith/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { agentFullLabel } from "../newTask/summaries.js";
import {
  availableOn,
  installationDefault,
  openCodeLabel,
  openCodeProfile,
  openCodeProfiles,
} from "../openCode.js";
import { ErrorText, Panel } from "../ui.js";
import { useHeldAgents } from "../useHeldAgents.js";
import { AvailableModels, filterInventory, useModelAccess } from "./AvailableModels.js";
import {
  DEFAULT_MAX_HELPER_AGENTS,
  HelperAgentRows,
  HelperInfo,
  HelperSwitch,
  helperSaveState,
} from "./HelperAgentRows.js";
import { UiIcon } from "./Icons.js";
import { InfoPopover } from "./InfoPopover.js";
import { modelSource, SearchableSelect } from "./ModelPicker.js";
import { ProjectDefaults } from "./ProjectDefaults.js";
import { ProviderAllowancePanel } from "./ProviderAllowancePanel.js";
import {
  ProviderCard,
  ProviderConfigGrid,
  ProviderInstallHint,
  ProviderSection,
} from "./ProviderCard.js";
import { WorkerFallbackSetting } from "./WorkerFallbackSetting.js";

export function AgentSettings({
  project,
  inventory,
  onChanged,
  initialProvider,
}: {
  project: Project;
  inventory: RuntimeInventory | null;
  onChanged: () => void;
  initialProvider?: RuntimeName | undefined;
}) {
  const modelAccess = useModelAccess(project.id);
  const [expanded, setExpanded] = useState<RuntimeName | null>(initialProvider ?? null);
  const allowedInventory = filterInventory(inventory, modelAccess.entries);
  const [agents, setAgents] = useState<ProjectAgent[]>([]);
  const [profiles, setProfiles] = useState<RuntimeProfile[]>([]);
  const [globalEnabled, setGlobalEnabled] = useState<RuntimeName[]>([]);
  const [globalDefaults, setGlobalDefaults] = useState<ProviderModelDefault[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  const [helperRows, setHelperRows] = useState<RuntimeSelection[]>(project.helperAgents);
  const heldAgents = useHeldAgents(agents);
  const versions = openCodeProfiles(profiles);

  useEffect(() => {
    setHelperRows(project.helperAgents);
  }, [project.helperAgents]);

  const effectiveRuntimes = project.enabledRuntimes.filter((runtime) =>
    globalEnabled.includes(runtime),
  );
  // Until provider settings load, which providers are on is unknown: flag nothing, save nothing.
  const knownRuntimes = providersLoaded ? effectiveRuntimes : null;
  const helperState = helperSaveState(helperRows, knownRuntimes);
  const changeHelperRows = (rows: RuntimeSelection[]) => {
    setHelperRows(rows);
    // A row on a turned-off provider can't be saved; keep it local until it is fixed or removed.
    if (!helperSaveState(rows, knownRuntimes).canSave) return;
    void act(() => api.updateProject(project.id, { helperAgents: rows }));
  };
  /** Off keeps the rows saved; on with no saved rows starts from the default lead. */
  const switchHelper = (enabled: boolean) => {
    const rows = helperRows.length ? helperRows : [project.defaultSelection];
    if (enabled) setHelperRows(rows);
    void act(() =>
      api.updateProject(
        project.id,
        enabled ? { helpersEnabled: true, helperAgents: rows } : { helpersEnabled: false },
      ),
    );
  };

  const load = useCallback(async () => {
    try {
      const [nextAgents, nextProfiles, providerSettings] = await Promise.all([
        api.projectAgents(project.id),
        api.profiles(),
        api.providerSettings(),
      ]);
      setGlobalEnabled(providerSettings.enabled);
      setProvidersLoaded(true);
      setGlobalDefaults(providerSettings.defaultModels);
      setAgents(nextAgents.filter((agent) => providerSettings.enabled.includes(agent.runtime)));
      setProfiles(nextProfiles);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      onChanged();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <ErrorText error={error} />
      <Panel>
        <ProjectDefaults
          key={JSON.stringify(project.defaultSelection)}
          project={project}
          inventory={allowedInventory}
          modelAccess={modelAccess.entries}
          onChanged={onChanged}
        />
      </Panel>
      <Panel
        title={
          <span className="panel-title-with-icon">
            <UiIcon name="layers" size={21} />
            Providers
          </span>
        }
      >
        <p className="muted small">
          Turn a provider on to make it available to this project. Account and model follow the
          global defaults in Settings → Providers unless you choose something else here; choices
          marked “custom” apply to this project only. Reasoning effort is chosen per task.
        </p>
        <div className="pv-list">
          {(allowedInventory?.runtimes ?? []).map((installation) => {
            const access = modelAccess.entries.find(
              (entry) => entry.runtime === installation.runtime,
            );
            const open = expanded === installation.runtime;
            const provider = runtimeProviderInfo(installation.runtime);
            const projectEnabled = project.enabledRuntimes.includes(installation.runtime);
            const globallyEnabled = globalEnabled.includes(installation.runtime);
            const enabled = projectEnabled && globallyEnabled;
            const isOpenCode =
              installation.runtime === "opencode" && versions.some((profile) => profile.openCode);
            const available =
              installation.available ||
              (isOpenCode && versions.some((profile) => profile.openCode?.installation.available));
            const canToggle = available && provider.executionReady && globallyEnabled;
            const agent =
              agents.find((entry) => entry.runtime === installation.runtime && entry.isDefault) ??
              agents.find((entry) => entry.runtime === installation.runtime) ??
              null;
            const state = !available
              ? { label: "Not installed", className: "badge-muted" }
              : !provider.executionReady
                ? { label: "Adapter pending", className: "badge-warn" }
                : !globallyEnabled
                  ? { label: "Globally disabled", className: "badge-muted" }
                  : enabled
                    ? { label: "Enabled", className: "badge-ok" }
                    : { label: "Off", className: "badge-muted" };
            const globalDefault = globalDefaults.find(
              (entry) => entry.runtime === installation.runtime,
            );
            return (
              <ProviderCard
                key={installation.runtime}
                runtime={installation.runtime}
                label={provider.label}
                preview={provider.preview}
                state={state}
                off={!enabled}
                detail={
                  isOpenCode ? (
                    `${versions.length} installations`
                  ) : available ? (
                    provider.executionReady ? (
                      `${installation.version ?? "installed"} · ${installation.models.length} discovered models`
                    ) : (
                      `${installation.version ?? "detected"} · execution adapter pending`
                    )
                  ) : (
                    <ProviderInstallHint hint={provider.installHint} />
                  )
                }
                toggle={{
                  label: `Enable ${provider.label} for this project`,
                  checked: enabled,
                  disabled: busy || !canToggle,
                  onChange: (on) =>
                    void act(() =>
                      api.updateProject(project.id, {
                        enabledRuntimes: on
                          ? [...project.enabledRuntimes, installation.runtime]
                          : project.enabledRuntimes.filter(
                              (runtime) => runtime !== installation.runtime,
                            ),
                      }),
                    ),
                }}
                expanded={open}
                onExpand={(next) => setExpanded(next ? installation.runtime : null)}
              >
                {isOpenCode ? (
                  <ProviderSection title="OpenCode installations">
                    {enabled ? (
                      <div className="pv-accounts">
                        {versions.map((version) => {
                          const installed = version.openCode?.installation ?? installation;
                          const instanceAgent =
                            agents.find(
                              (entry) =>
                                entry.runtime === "opencode" &&
                                openCodeProfile(profiles, entry.profileId)?.id === version.id,
                            ) ?? null;
                          const label = openCodeLabel(installed);
                          const usable =
                            installed.available && installed.account.state !== "signed-out";
                          const instanceDefault = installationDefault(profiles, globalDefaults, {
                            runtime: "opencode",
                            profileId: version.id,
                          });
                          const configure = (
                            patch: Parameters<typeof api.configureProjectOpenCode>[2],
                          ) =>
                            void act(() =>
                              api.configureProjectOpenCode(project.id, version.id, patch),
                            );
                          return (
                            <div className="pv-account" key={version.id}>
                              <div className="pv-account-main">
                                <div className="pv-account-text">
                                  <strong>{label}</strong>
                                  <div className="muted small pv-account-meta">
                                    {instanceAgent?.isDefault && instanceAgent.enabled
                                      ? "Project default"
                                      : !usable
                                        ? "Check installation in Settings"
                                        : version.isDefault
                                          ? "Workspace default"
                                          : ""}
                                  </div>
                                </div>
                                <div className="pv-account-actions">
                                  {instanceAgent?.enabled && !instanceAgent.isDefault && usable ? (
                                    <button
                                      type="button"
                                      className="pv-action"
                                      disabled={busy}
                                      aria-label={`Make ${label} the project default`}
                                      onClick={() => configure({ isDefault: true })}
                                    >
                                      Make project default
                                    </button>
                                  ) : null}
                                  <label className="switch">
                                    <input
                                      type="checkbox"
                                      aria-label={`Enable ${label} for this project`}
                                      checked={instanceAgent?.enabled ?? false}
                                      disabled={busy || (!usable && !instanceAgent?.enabled)}
                                      onChange={(event) =>
                                        configure({ enabled: event.target.checked })
                                      }
                                    />
                                    <span className="switch-track" aria-hidden="true">
                                      <span className="switch-thumb" />
                                    </span>
                                  </label>
                                </div>
                              </div>
                              <ProviderModelField
                                installation={{
                                  ...installed,
                                  models: availableOn(
                                    installed.models,
                                    access?.configured ? access.available : undefined,
                                  ),
                                }}
                                agent={instanceAgent}
                                globalDefault={instanceDefault}
                                restricted={Boolean(access?.configured)}
                                disabled={busy || !instanceAgent?.enabled || !usable}
                                onChange={(_provider, model) => configure({ model })}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="pv-sub">
                        Turn OpenCode on to enable an installation for this project.
                      </p>
                    )}
                    {access ? (
                      <AvailableModels
                        access={access}
                        project
                        update={async (value) => {
                          await modelAccess.update(installation.runtime, value);
                          await load();
                        }}
                      />
                    ) : null}
                  </ProviderSection>
                ) : (
                  <ProviderConfigGrid
                    left={
                      enabled ? (
                        <>
                          <label className="pv-field">
                            <span>Default account</span>
                            <select
                              value={agent?.profileId ?? ""}
                              disabled={busy || !agent}
                              onChange={(event) =>
                                act(() =>
                                  api.updateAgent(project.id, agent!.id, {
                                    profileId: event.target.value || null,
                                  }),
                                )
                              }
                            >
                              <optgroup label="Global default">
                                <option value="">
                                  {accountText(
                                    profiles.find(
                                      (profile) =>
                                        profile.runtime === installation.runtime &&
                                        profile.isDefault,
                                    ),
                                  )}
                                </option>
                              </optgroup>
                              <optgroup label="For this project">
                                {profiles
                                  .filter((profile) => profile.runtime === installation.runtime)
                                  .map((profile) => (
                                    <option key={profile.id} value={profile.id}>
                                      {accountText(profile)}
                                    </option>
                                  ))}
                              </optgroup>
                            </select>
                          </label>
                          <ProviderModelField
                            installation={installation}
                            agent={agent}
                            globalDefault={globalDefault}
                            restricted={Boolean(access?.configured || access?.custom)}
                            disabled={busy || !agent}
                            onChange={(providerId, model) =>
                              act(() =>
                                api.updateAgent(project.id, agent!.id, {
                                  provider: providerId,
                                  model,
                                }),
                              )
                            }
                          />
                        </>
                      ) : (
                        <p className="pv-sub">Turn {provider.label} on to set its defaults.</p>
                      )
                    }
                    right={
                      access ? (
                        <AvailableModels
                          access={access}
                          project
                          defaultModel={agent?.model ?? globalDefault?.model}
                          update={async (value) => {
                            await modelAccess.update(installation.runtime, value);
                            await load();
                          }}
                        />
                      ) : (
                        <p className="muted small">Loading models…</p>
                      )
                    }
                  />
                )}
                <ProviderAllowancePanel
                  key={`${project.id}:${installation.runtime}`}
                  runtime={installation.runtime}
                  projectId={project.id}
                  availableModels={installation.models}
                />
              </ProviderCard>
            );
          })}
        </div>
      </Panel>
      <Panel
        title={
          <span className="panel-title-with-icon">
            <UiIcon name="layers" size={21} />
            Helper agents
            <HelperInfo maxAtOnce={DEFAULT_MAX_HELPER_AGENTS} />
          </span>
        }
        actions={
          <HelperSwitch
            enabled={project.helpersEnabled}
            onChange={switchHelper}
            disabled={busy || !providersLoaded}
          />
        }
      >
        <p className="muted small">
          Read-only helpers that look things up for the lead and workers. Order sets priority;
          remove any you don't want used. The lead can still pick another.
        </p>
        {project.helpersEnabled ? (
          <HelperAgentRows
            rows={helperRows}
            onChange={changeHelperRows}
            inventory={allowedInventory}
            enabledRuntimes={knownRuntimes ?? helperRows.map((row) => row.runtime)}
            newRow={project.defaultSelection}
            disabled={busy || !providersLoaded}
          />
        ) : (
          <p className="helper-off muted small">
            Helpers are off for new tasks in this project. Your agents are kept for when you turn it
            back on.
          </p>
        )}
        {project.helpersEnabled && helperState.warning ? (
          <p className="helper-row-warning small">{helperState.warning}</p>
        ) : null}
      </Panel>
      <Panel
        title={
          <span className="panel-title-with-icon">
            <UiIcon name="refresh" size={21} />
            Agent fallback
            <InfoPopover label="About agent fallback">
              <ul>
                <li>New tasks inherit this setting. You can change it for each task.</li>
                <li>
                  When a lead or worker hits a login usage limit, Kith tries agents in the order
                  below and keeps the work already done.
                </li>
                <li>If no eligible login is available, the task waits.</li>
              </ul>
            </InfoPopover>
          </span>
        }
      >
        <WorkerFallbackSetting
          value={project.agentFallback ?? { enabled: true, order: [] }}
          workers={agents
            .filter((agent) => agent.enabled && effectiveRuntimes.includes(agent.runtime))
            .map((agent) => ({ id: agent.id, label: agentFullLabel(agent) }))}
          heldAgentIds={heldAgents}
          disabled={busy || !providersLoaded}
          onChange={(agentFallback) =>
            void act(() => api.updateProject(project.id, { agentFallback }))
          }
        />
      </Panel>
    </div>
  );
}

function ProviderModelField({
  installation,
  agent,
  globalDefault,
  restricted = false,
  disabled,
  onChange,
}: {
  installation: RuntimeInstallation;
  agent: ProjectAgent | null;
  globalDefault?: ProviderModelDefault | undefined;
  /** An allowed-model list applies: "Runtime default" runs the first allowed model. */
  restricted?: boolean;
  disabled: boolean;
  onChange: (provider: string | null, model: string | null) => void;
}) {
  const models: ModelOption[] = installation.models;
  const inherits = !agent?.model;
  const current = `${agent?.provider ?? ""}/${agent?.model ?? ""}`;
  const currentFound = models.some((model) => `${model.provider}/${model.id}` === current);
  const globalModel = globalDefault?.model
    ? (models.find(
        (model) => model.id === globalDefault.model && model.provider === globalDefault.provider,
      )?.displayName ?? globalDefault.model)
    : "Runtime default";
  // With a model list, inheriting "Runtime default" would leave nothing to run.
  const noGlobalChoice = restricted && !globalDefault?.model;
  const needsChoice = noGlobalChoice && inherits;
  // Reasoning effort is chosen per task; the agent's stored effort is left as it is.
  return (
    <div className="pv-field">
      <span>
        Default model{" "}
        {inherits ? null : (
          <em className="override-mark" title="This project overrides the global default">
            · custom
          </em>
        )}
      </span>
      <SearchableSelect
        label="Default model"
        placeholder="Select a default model"
        value={inherits ? "" : currentFound ? current : ""}
        disabled={disabled}
        onChange={(value) => {
          if (!value) {
            onChange(null, null);
            return;
          }
          const selected = models.find((model) => `${model.provider}/${model.id}` === value);
          onChange(selected?.provider ?? null, selected?.id ?? null);
        }}
        options={[
          ...(noGlobalChoice ? [] : [{ value: "", label: `Global default · ${globalModel}` }]),
          ...models.map((model) => ({
            value: `${model.provider}/${model.id}`,
            label: modelSource(model).name,
            group: modelSource(model).group,
          })),
        ]}
      />
      {needsChoice ? (
        <span className="pv-field-warn">Required for tasks using the default.</span>
      ) : null}
    </div>
  );
}

/** Short account text: the signed-in identity when known, otherwise the profile name. */
function accountText(profile: RuntimeProfile | undefined): string {
  if (!profile) return "Default";
  return (
    profile.detectedIdentity ??
    profile.displayIdentity ??
    (profile.isDefault ? "Default" : profile.label)
  );
}
