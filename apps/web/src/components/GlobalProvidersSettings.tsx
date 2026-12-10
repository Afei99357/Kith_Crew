import type {
  ExecutionSettings,
  LoginHold,
  ProviderLogin,
  ProviderSettings,
  RuntimeInstallation,
  RuntimeInventory,
  RuntimeName,
  RuntimeProfile,
} from "@kith/contracts";
import {
  isSandboxedRuntime,
  MAX_WORK_SESSIONS_LABEL,
  modelAccessKey,
  runtimeProviderInfo,
} from "@kith/contracts";
import { useState } from "react";
import { api, errorMessage } from "../api.js";
import { DirectoryPicker } from "../DirectoryPicker.js";
import { defaultProfileId, holdForProfile, holdForRuntime, holdMessage } from "../loginHolds.js";
import { availableOn, installationDefault, openCodeLabel, openCodeProfiles } from "../openCode.js";
import { ErrorText, Field, Modal, Panel } from "../ui.js";
import { AgentFilesPanel } from "./AgentFilesPanel.js";
import { AvailableModels, useModelAccess } from "./AvailableModels.js";
import { ClaudeTokenLine } from "./ClaudeTokenLine.js";
import { CodeSnippet } from "./CodeSnippet.js";
import { UiIcon } from "./Icons.js";
import { InfoPopover } from "./InfoPopover.js";
import { LimitInput } from "./LimitInput.js";
import { modelSource, SearchableSelect } from "./ModelPicker.js";
import { ProviderAllowancePanel } from "./ProviderAllowancePanel.js";
import {
  ProviderCard,
  ProviderConfigGrid,
  ProviderInstallHint,
  ProviderSection,
} from "./ProviderCard.js";
import { ProviderDisclosure } from "./ProviderDisclosure.js";

/** What the Configuration files block holds, in its collapsed line. */
const CONFIG_FILES: Partial<Record<RuntimeName, string>> = {
  codex: "config.toml · AGENTS.md",
  claude: "settings.json · CLAUDE.md",
};

const modelKey = (model: { id: string; provider: string | null }) =>
  modelAccessKey(model.id, model.provider);

const ACCOUNT_CAP_INFO =
  "The most agents on this account at once: leads, workers and helpers together. Leave empty for no limit.";

export function GlobalProvidersSettings({
  inventory,
  profiles,
  settings,
  execution,
  holds,
  initialProvider,
  onChanged,
}: {
  inventory: RuntimeInventory | null;
  profiles: RuntimeProfile[];
  settings: ProviderSettings;
  execution: ExecutionSettings | null;
  holds: LoginHold[];
  /** Opens this provider, e.g. from a task held by its allowance. */
  initialProvider?: RuntimeName | undefined;
  onChanged: () => Promise<void>;
}) {
  const modelAccess = useModelAccess(null);
  const [expanded, setExpanded] = useState<RuntimeName | null>(initialProvider ?? null);
  const [editing, setEditing] = useState<RuntimeProfile | "new" | null>(null);
  const [openCodeId, setOpenCodeId] = useState<string | null>(null);
  const [addInstallation, setAddInstallation] = useState(false);
  const [executablePath, setExecutablePath] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);
  const [details, setDetails] = useState(false);
  const versions = openCodeProfiles(profiles);
  const [editingRuntime, setEditingRuntime] = useState<RuntimeName>("codex");
  const [validation, setValidation] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onChanged();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const runtimes = inventory?.runtimes ?? [];
  const ready = (installation: RuntimeInstallation) =>
    (installation.available ||
      (installation.runtime === "opencode" &&
        versions.some((profile) => profile.openCode?.installation.available))) &&
    runtimeProviderInfo(installation.runtime).executionReady;
  const enabled = runtimes.filter(
    (installation) => ready(installation) && settings.enabled.includes(installation.runtime),
  );
  const available = runtimes.filter(
    (installation) => !ready(installation) || !settings.enabled.includes(installation.runtime),
  );

  const setEnabled = (runtime: RuntimeName, on: boolean) =>
    act(() =>
      api.updateProviderSettings({
        enabled: on
          ? [...new Set([...settings.enabled, runtime])]
          : settings.enabled.filter((entry) => entry !== runtime),
      }),
    );

  const pausedLine = (hold: LoginHold, onRow = false) => (
    <div className={`provider-account-warn small login-hold${onRow ? " provider-hold" : ""}`}>
      {holdMessage(hold)}{" "}
      <button
        type="button"
        className="ghost small"
        disabled={busy}
        onClick={() => act(() => api.clearLoginHold(hold.accountKey))}
      >
        Resume now
      </button>
    </div>
  );

  const row = (detected: RuntimeInstallation, active: boolean) => {
    const isOpenCode = detected.runtime === "opencode";
    const workspaceVersion = versions.find((profile) => profile.isDefault) ?? versions[0];
    const version = isOpenCode
      ? (versions.find((profile) => profile.id === openCodeId) ?? workspaceVersion)
      : undefined;
    const installation = version?.openCode?.installation ?? detected;
    const provider = runtimeProviderInfo(installation.runtime);
    const signedOut = installation.available && installation.account.state === "signed-out";
    // A provider with no working login can be turned off but not on.
    const canToggle =
      ready(detected) &&
      (!signedOut ||
        active ||
        (isOpenCode &&
          versions.some(
            (profile) =>
              profile.openCode?.installation.available &&
              profile.openCode.installation.account.state !== "signed-out",
          )));
    const accounts = profiles.filter(
      (profile) =>
        profile.runtime === installation.runtime &&
        (!isOpenCode || (version?.openCode ? profile.id === version.id : !profile.openCode)),
    );
    const defaultId = defaultProfileId(profiles, installation.runtime);
    const defaultAccount =
      (isOpenCode ? version : accounts.find((profile) => profile.id === defaultId)) ?? null;
    const modelDefault = installationDefault(profiles, settings.defaultModels, {
      runtime: installation.runtime,
      profileId: version?.id ?? null,
    });
    const access = modelAccess.entries.find((item) => item.runtime === installation.runtime);
    const models = isOpenCode
      ? availableOn(installation.models, access?.configured ? access.available : undefined)
      : (access?.available ?? installation.models);
    const scopedAccess =
      access && isOpenCode
        ? {
            ...access,
            available: models,
            choices: availableOn(installation.models, access.choices),
          }
        : access;
    const modelValue = modelDefault
      ? `${modelDefault.provider ?? ""}/${modelDefault.model ?? ""}`
      : "/";
    // Found but its startup check failed is not the same as missing: say so and show why.
    const checkFailed = !installation.available && installation.executablePath !== null;
    const state = checkFailed
      ? { label: "Check failed", className: "badge-warn" }
      : !installation.available
        ? { label: "Not installed", className: "badge-muted" }
        : !provider.executionReady
          ? { label: "Adapter pending", className: "badge-warn" }
          : signedOut
            ? { label: "Needs sign-in", className: "badge-warn" }
            : active
              ? { label: "Enabled", className: "badge-ok" }
              : { label: "Off", className: "badge-muted" };
    const isExpanded = expanded === installation.runtime;
    const setDefaultModel = (value: string) => {
      const selected =
        value === "/" ? null : models.find((model) => `${model.provider}/${model.id}` === value);
      if (version?.openCode) {
        void act(() => api.setOpenCodeDefaultModel(version.id, selected?.id ?? null));
        return;
      }
      // Reasoning effort is chosen per task now; a stored legacy value is kept as it is.
      void act(() =>
        api.updateProviderSettings({
          defaultModels: [
            ...settings.defaultModels.filter((entry) => entry.runtime !== installation.runtime),
            {
              runtime: installation.runtime,
              provider: selected?.provider ?? null,
              model: selected?.id ?? null,
              reasoningEffort: modelDefault?.reasoningEffort ?? null,
            },
          ],
        }),
      );
    };
    const check = async () => {
      if (version?.openCode) await api.checkOpenCode(version.id);
      else await api.refreshRuntime(installation.runtime);
      await modelAccess.refresh();
    };
    const signInCommand = installation.signInCommand;
    const hold = version
      ? holdForProfile(holds, version, defaultId)
      : holdForRuntime(holds, installation.runtime, profiles);
    return (
      <ProviderCard
        key={installation.runtime}
        runtime={installation.runtime}
        label={provider.label}
        preview={provider.preview}
        state={state}
        off={!active}
        detail={
          checkFailed ? (
            (installation.diagnostics[0] ?? "Found, but Kith could not start it.")
          ) : installation.available ? (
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
          label: `Enable ${provider.label}`,
          checked: active,
          disabled: busy || !canToggle,
          onChange: (on) => void setEnabled(installation.runtime, on),
        }}
        expanded={isExpanded}
        onExpand={(open) => setExpanded(open ? installation.runtime : null)}
        notes={
          <>
            {installation.available && installation.sandboxWarning ? (
              <div className="provider-account provider-account-warn small" role="note">
                {installation.sandboxWarning}
              </div>
            ) : null}
            {/* Kith looks for agents when it starts: one installed since is found with this. */}
            {!installation.available ? (
              <div className="provider-account muted small">
                Installed it since Kith started?
                <CheckAgain onCheck={() => act(check)} />
              </div>
            ) : null}
            {installation.available && provider.executionReady ? (
              <AccountLine
                installation={installation}
                onCheck={() => act(check)}
                showSignIn={!version}
              />
            ) : null}
            {installation.available && installation.runtime === "claude" ? (
              <ClaudeTokenLine onChanged={onChanged} />
            ) : null}
            {installation.available && !isSandboxedRuntime(installation.runtime) ? (
              <div className="provider-account full-only muted small">
                Runs only with Full access (not sandboxed yet)
              </div>
            ) : null}
            {hold ? pausedLine(hold, true) : null}
          </>
        }
      >
        {isOpenCode ? (
          <ProviderSection
            title="OpenCode installations"
            action={
              <button
                type="button"
                className="pv-action"
                disabled={busy}
                onClick={() => {
                  setExecutablePath("");
                  setPathError(null);
                  setAddInstallation(true);
                }}
              >
                Add installation
              </button>
            }
          >
            {version ? (
              <>
                <div className="pv-account pv-installation-controls">
                  <label className="pv-field">
                    <span>Version to configure</span>
                    <select
                      value={version.id}
                      disabled={busy}
                      onChange={(event) => {
                        setOpenCodeId(event.target.value);
                        setDetails(false);
                      }}
                    >
                      {versions.map((item) => (
                        <option value={item.id} key={item.id}>
                          {openCodeLabel(item.openCode?.installation ?? detected)}
                          {item.isDefault ? " · Workspace default" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="pv-account-actions">
                    {!version.isDefault && (
                      <button
                        type="button"
                        className="pv-action"
                        disabled={busy || !installation.available}
                        onClick={() => act(() => api.setDefaultProfile(version.id))}
                      >
                        Make workspace default
                      </button>
                    )}
                    <button
                      type="button"
                      className="pv-action"
                      disabled={busy}
                      onClick={() => act(check)}
                    >
                      Check
                    </button>
                    <button
                      type="button"
                      className="pv-action"
                      aria-expanded={details}
                      onClick={() => setDetails(!details)}
                    >
                      Details
                    </button>
                  </div>
                </div>
                {details ? (
                  <div className="pv-installation-details pv-account-meta muted small">
                    {installation.executablePath ? (
                      <CodeSnippet
                        title="Executable path"
                        text={installation.executablePath}
                        copyLabel="Copy path"
                      />
                    ) : (
                      <div>Executable unavailable</div>
                    )}
                    {signInCommand ? (
                      <>
                        <CodeSnippet title="Sign-in command" text={signInCommand} />
                        <div>
                          Paste the whole command into a terminal and press Enter. After signing in,
                          click <strong>Check</strong>.
                        </div>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : (
              <p className="pv-sub">Add the executable for the OpenCode version you want to use.</p>
            )}
          </ProviderSection>
        ) : null}
        {active || (isOpenCode && version) ? (
          <ProviderConfigGrid
            left={
              <>
                {isOpenCode ? (
                  <div className="pv-field">
                    <span>Account</span>
                    <span className="muted small">
                      {installation.account.identity ??
                        installation.account.detail ??
                        "OpenCode account"}
                    </span>
                  </div>
                ) : (
                  <label className="pv-field">
                    <span>Default account</span>
                    <select
                      value={defaultAccount?.id ?? ""}
                      disabled={busy || accounts.length === 0}
                      onChange={(event) => act(() => api.setDefaultProfile(event.target.value))}
                    >
                      {accounts.length === 0 ? (
                        <option value="">No account discovered</option>
                      ) : null}
                      {accounts.map((profile) => (
                        <option key={profile.id} value={profile.id}>
                          {profile.detectedIdentity ??
                            profile.displayIdentity ??
                            (profile.isDefault ? "Default" : profile.label)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="pv-field">
                  <span>Default model</span>
                  <SearchableSelect
                    label={`Default model (${provider.label})`}
                    placeholder="Select a default model"
                    value={modelValue === "//" ? "/" : modelValue}
                    disabled={busy || !installation.available}
                    onChange={setDefaultModel}
                    options={[
                      // With an allowed list the runtime's own default could fall outside it,
                      // so a model must be chosen instead of guessing one.
                      ...(access?.configured ? [] : [{ value: "/", label: "Runtime default" }]),
                      ...models.map((model) => ({
                        value: `${model.provider}/${model.id}`,
                        label: modelSource(model).name,
                        group: modelSource(model).group,
                      })),
                    ]}
                  />
                  {access?.configured && (modelValue === "/" || modelValue === "//") ? (
                    <span className="pv-field-warn">Required for tasks using the default.</span>
                  ) : null}
                </div>
                <div
                  className="pv-field pv-field-inline"
                  title={
                    accounts.length > 1
                      ? `Applies to the default login${defaultAccount ? ` (${defaultAccount.label})` : ""}; set other logins under Agent accounts.`
                      : `The most ${provider.label} agents Kith runs at the same time, helper agents included.`
                  }
                >
                  <span className="pv-field-caption">
                    Max agents per account
                    <InfoPopover label="About Max agents per account" align="end">
                      <p>{ACCOUNT_CAP_INFO}</p>
                    </InfoPopover>
                  </span>
                  <LimitInput
                    label={`Max agents per account (${provider.label})`}
                    value={defaultAccount?.maxSessions ?? null}
                    placeholder="No limit"
                    allowEmpty
                    disabled={busy || !defaultAccount}
                    onCommit={(value) => {
                      if (defaultAccount)
                        void act(() =>
                          api.updateProfile(defaultAccount.id, {
                            maxSessions: value,
                          }),
                        );
                    }}
                  />
                </div>
              </>
            }
            right={
              scopedAccess ? (
                <AvailableModels
                  key={version?.id ?? installation.runtime}
                  access={scopedAccess}
                  project={false}
                  defaultModel={modelDefault?.model}
                  update={async (value) => {
                    // A default left outside the new list moves to the first allowed model.
                    if (!isOpenCode || !access) {
                      await modelAccess.update(installation.runtime, value);
                      await onChanged();
                      return;
                    }
                    const scoped = new Set(installation.models.map(modelKey));
                    const outside = access.available
                      .filter((model) => !scoped.has(modelKey(model)))
                      .map(modelKey);
                    const next = [...outside, ...(value ?? scopedAccess.choices.map(modelKey))];
                    await modelAccess.update(
                      installation.runtime,
                      value === null && next.length === access.choices.length ? null : next,
                    );
                    await onChanged();
                  }}
                />
              ) : (
                <p className="muted small">Loading models…</p>
              )
            }
          />
        ) : null}
        <ProviderAllowancePanel
          runtime={installation.runtime}
          projectId={null}
          availableModels={models}
        />
        {isOpenCode ? null : (
          <ProviderSection
            title="Agent accounts"
            action={
              provider.profileCapable ? (
                <button
                  type="button"
                  className="pv-action"
                  disabled={busy || !installation.available}
                  onClick={() => {
                    setEditingRuntime(installation.runtime);
                    setEditing("new");
                  }}
                >
                  Add account
                </button>
              ) : null
            }
          >
            {accounts.length === 0 ? (
              <p className="pv-sub">No account profile discovered.</p>
            ) : (
              <div className="pv-accounts">
                {accounts.map((profile) => {
                  const profileHold = holdForProfile(holds, profile, defaultId);
                  return (
                    <div className="pv-account" key={profile.id}>
                      <div className="pv-account-main">
                        <UiIcon name="agents" size={17} />
                        <div className="pv-account-text">
                          <div className="pv-account-name">
                            <strong>{profile.label}</strong>
                            <span
                              className={`badge ${profile.validationStatus === "verified" ? "badge-ok" : "badge-muted"}`}
                            >
                              {profile.validationStatus}
                            </span>
                          </div>
                          <div className="muted small pv-account-meta">
                            <code>{profile.nativeConfigRoot ?? "runtime default"}</code>
                            {profile.isDefault ? " · Default account" : ""}
                            {profile.detectedIdentity
                              ? ` · ${profile.detectedIdentity}`
                              : profile.displayIdentity
                                ? ` · ${profile.runtime === "codex" ? "Saved identity: " : ""}${profile.displayIdentity}`
                                : ""}
                          </div>
                        </div>
                        <div className="pv-account-actions">
                          {!profile.isDefault ? (
                            <button
                              type="button"
                              className="pv-action"
                              disabled={busy}
                              onClick={() => act(() => api.setDefaultProfile(profile.id))}
                            >
                              Use as default
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="pv-action"
                            disabled={busy}
                            onClick={() =>
                              act(async () => {
                                const result = await api.validateProfile(profile.id);
                                setValidation((current) => ({
                                  ...current,
                                  [profile.id]: result.messages,
                                }));
                              })
                            }
                          >
                            Check
                          </button>
                          <button
                            type="button"
                            className="pv-action"
                            disabled={busy}
                            onClick={() => setEditing(profile)}
                          >
                            Edit
                          </button>
                        </div>
                      </div>
                      {accounts.length > 1 ? (
                        <div className="account-cap small">
                          <span>Max agents on this account</span>
                          <InfoPopover label="About Max agents on this account" align="end">
                            <p>{ACCOUNT_CAP_INFO}</p>
                          </InfoPopover>
                          <LimitInput
                            label={`Max agents on this account (${profile.label})`}
                            value={profile.maxSessions}
                            placeholder="No limit"
                            allowEmpty
                            disabled={busy}
                            onCommit={(value) =>
                              void act(() =>
                                api.updateProfile(profile.id, {
                                  maxSessions: value,
                                }),
                              )
                            }
                          />
                        </div>
                      ) : null}
                      {profileHold ? pausedLine(profileHold) : null}
                      {validation[profile.id]?.length ? (
                        <ul className="list small">
                          {validation[profile.id]!.map((message) => (
                            <li className="muted" key={message}>
                              {message}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </ProviderSection>
        )}
        {installation.available && !version?.openCode ? (
          <ProviderDisclosure
            title="Configuration files"
            summary={CONFIG_FILES[installation.runtime] ?? `Your ${provider.label} files`}
            icon={<UiIcon name="code" size={15} />}
          >
            <AgentFilesPanel
              projectId={null}
              runtime={installation.runtime}
              scopes={["user"]}
              {...(isOpenCode
                ? {
                    onSaved: async (file) => {
                      if (file.kind !== "settings") return;
                      await check();
                      await onChanged();
                    },
                  }
                : {})}
              {...(installation.runtime === "codex" ? { initialFile: "~/.codex/config.toml" } : {})}
              intro={`In your home folder: they apply to every project, and to ${provider.label} when you run it yourself. A project's own files (such as AGENTS.md or CLAUDE.md) live in its repository.`}
              note={
                installation.runtime === "claude" ? (
                  <>
                    <strong>Kith's Claude Code agents use part of these files.</strong> They get
                    your CLAUDE.md and your model, effort, thinking, env and login settings, but not
                    your plugins, hooks or permission modes: Kith decides permissions per task.
                  </>
                ) : undefined
              }
            />
          </ProviderDisclosure>
        ) : null}
      </ProviderCard>
    );
  };

  return (
    <>
      <ErrorText error={error} />
      <Panel
        title={
          <span className="panel-title-with-icon">
            <UiIcon name="layers" size={21} />
            Providers
          </span>
        }
      >
        <p className="muted small">
          Configure the agent providers Kith can use. Enable the ones you want, and set their
          default account and model. Every project follows these defaults unless it chooses its own
          in its Agents tab. Reasoning effort is chosen per task.
        </p>
        <section className="agents-at-once">
          <div className="agents-at-once-field">
            <strong>{MAX_WORK_SESSIONS_LABEL}</strong>
            <InfoPopover label={`About ${MAX_WORK_SESSIONS_LABEL}`}>
              <p>
                Counts workers doing assigned work and leads making changes. Planning, Chat replies,
                reviews, and helper agents use separate limits.
              </p>
            </InfoPopover>
            <LimitInput
              label={MAX_WORK_SESSIONS_LABEL}
              value={execution?.maxLeadWorkerAgents ?? null}
              allowEmpty={false}
              disabled={busy || !execution}
              onCommit={(value) =>
                void act(() => api.updateSettings({ maxLeadWorkerAgents: value ?? 2 }))
              }
            />
          </div>
          <p className="muted small">Applies across all tasks and providers.</p>
        </section>
        <section className="provider-group">
          <div className="provider-group-head">
            <h3>
              Enabled providers <span className="count-badge">{enabled.length}</span>
            </h3>
            <p className="muted small">
              Providers that are available and can be used by agents in this workspace.
            </p>
          </div>
          {enabled.length === 0 ? (
            <p className="empty">No providers enabled.</p>
          ) : (
            <div className="pv-list">{enabled.map((entry) => row(entry, true))}</div>
          )}
        </section>
        <section className="provider-group provider-group-divider">
          <div className="provider-group-head">
            <h3>
              Available providers <span className="count-badge">{available.length}</span>
            </h3>
            <p className="muted small">
              Install or enable additional providers. These are currently not active in this
              workspace.
            </p>
          </div>
          <div className="pv-list">{available.map((entry) => row(entry, false))}</div>
        </section>
      </Panel>

      {addInstallation ? (
        <Modal
          title="Add OpenCode installation"
          onClose={() => {
            if (!busy) setAddInstallation(false);
          }}
        >
          <form
            className="stack"
            onSubmit={async (event) => {
              event.preventDefault();
              setBusy(true);
              setPathError(null);
              try {
                const profile = await api.addOpenCode(executablePath.trim());
                setOpenCodeId(profile.id);
                setDetails(true);
                await Promise.all([onChanged(), modelAccess.refresh()]);
                setAddInstallation(false);
              } catch (caught) {
                setPathError(errorMessage(caught));
              } finally {
                setBusy(false);
              }
            }}
          >
            <Field label="Executable path">
              <input
                required
                value={executablePath}
                onChange={(event) => setExecutablePath(event.target.value)}
                placeholder="/absolute/path/to/opencode"
                disabled={busy}
              />
            </Field>
            <ErrorText error={pathError} />
            <div className="row">
              <button type="button" disabled={busy} onClick={() => setAddInstallation(false)}>
                Cancel
              </button>
              <button type="submit" className="primary" disabled={busy || !executablePath.trim()}>
                {busy ? "Checking…" : "Add installation"}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
      {editing ? (
        <AccountEditor
          initial={editing === "new" ? null : editing}
          runtime={editing === "new" ? editingRuntime : editing.runtime}
          onClose={() => setEditing(null)}
          onSave={async (value) => {
            if (editing === "new") {
              await api.createProfile({
                runtime: value.runtime ?? editingRuntime,
                label: value.label,
                nativeConfigRoot: value.nativeConfigRoot,
                configProfile: value.configProfile,
                displayIdentity: value.displayIdentity,
              });
            } else {
              await api.updateProfile(editing.id, value);
            }
            setEditing(null);
            await onChanged();
          }}
        />
      ) : null}
    </>
  );
}

/** The sign-in hint, with Cursor's command named the way it is installed (`agent` or `cursor-agent`). */
function signInHint(installation: RuntimeInstallation): {
  command: string;
  afterwards: string | null;
} {
  const hint = runtimeProviderInfo(installation.runtime).signInHint;
  const [first = hint, ...rest] = hint.split(", then ");
  let command = first;
  if (installation.runtime === "cursor" && installation.executablePath) {
    const name = installation.executablePath.split(/[\\/]/).pop();
    if (name) command = command.replace(/^agent\b/, name);
  }
  return { command, afterwards: rest.length ? rest.join(", then ") : null };
}

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** A Check again button: Kith looks for the CLI and its login again. */
function CheckAgain({ onCheck }: { onCheck: () => Promise<void> }) {
  const [checking, setChecking] = useState(false);
  return (
    <div className="provider-account-actions">
      <button
        type="button"
        className="ghost small"
        disabled={checking}
        onClick={async () => {
          setChecking(true);
          try {
            await onCheck();
          } finally {
            setChecking(false);
          }
        }}
      >
        {checking ? "Checking…" : "Check again"}
      </button>
    </div>
  );
}

/** Steps to sign in, with a Copy command button and a Check again button that re-asks the CLI. */
function SignInSteps({
  installation,
  onCheck,
}: {
  installation: RuntimeInstallation;
  onCheck: () => Promise<void>;
}) {
  const { command, afterwards } = signInHint(installation);
  const inApp = afterwards?.match(/^type (\/\S+) and (.+)$/);
  return (
    <>
      <CodeSnippet title="Sign-in command" text={command} />
      <div>
        Paste the command into a terminal and press Enter
        {afterwards && !inApp ? `, then ${afterwards}` : ""}.
      </div>
      {inApp ? (
        <>
          <CodeSnippet title="In-app sign-in command" text={inApp[1]!} />
          <div>Enter this command in the app and {inApp[2]}.</div>
        </>
      ) : null}
      <CheckAgain onCheck={onCheck} />
    </>
  );
}

/** One tag per login: green dot for a stored login, blue for an API key (hover shows the variable). */
function LoginChips({ logins }: { logins: ProviderLogin[] }) {
  return (
    <span className="login-chips">
      {logins.map((login) => (
        <span
          key={login.name}
          className="login-chip"
          title={
            login.source === "stored"
              ? "Stored login"
              : login.variable
                ? `API key from ${login.variable}`
                : "API key"
          }
        >
          <span className={`login-dot ${login.source}`} aria-hidden="true" />
          {login.name}
          <span className="login-src">
            {login.source === "stored" ? "stored login" : "API key"}
          </span>
        </span>
      ))}
    </span>
  );
}

/** Who the provider is signed in as, or why it can't be used, in the same words for every provider. */
export function AccountLine({
  installation,
  onCheck,
  showSignIn = true,
}: {
  installation: RuntimeInstallation;
  onCheck: () => Promise<void>;
  showSignIn?: boolean;
}) {
  const { state, identity, detail, logins } = installation.account;
  if (state === "signed-out")
    return (
      <div className="provider-account provider-account-warn small">
        Not signed in{detail ? `: ${sentence(detail)}` : "."}{" "}
        {showSignIn ? <SignInSteps installation={installation} onCheck={onCheck} /> : null}
      </div>
    );
  if (state === "signed-in")
    return (
      <div className="provider-account muted small">
        {logins.length ? (
          <>
            <span className="login-label">Signed in:</span>
            <LoginChips logins={logins} />
          </>
        ) : identity ? (
          `Signed in: ${identity}`
        ) : (
          "Signed in (the CLI doesn't say which account)"
        )}
      </div>
    );
  return (
    <div className="provider-account muted small">
      {logins.length ? (
        <>
          <span className="login-label">Logins:</span>
          <LoginChips logins={logins} />{" "}
        </>
      ) : null}
      {detail
        ? `Couldn't check the login: ${sentence(detail)}`
        : "This CLI doesn't report its account."}
      {showSignIn && installation.models.length === 0 ? (
        <>
          {" "}
          No models were listed. <SignInSteps installation={installation} onCheck={onCheck} />
        </>
      ) : null}
    </div>
  );
}

interface AccountFormValue {
  runtime?: RuntimeName;
  label: string;
  nativeConfigRoot: string | null;
  configProfile: string | null;
  displayIdentity: string | null;
}

function AccountEditor({
  initial,
  runtime,
  onSave,
  onClose,
}: {
  initial: RuntimeProfile | null;
  runtime: RuntimeName;
  onSave: (value: AccountFormValue) => Promise<void>;
  onClose: () => void;
}) {
  const provider = runtimeProviderInfo(runtime);
  const [label, setLabel] = useState(initial?.label ?? "");
  const [configRoot, setConfigRoot] = useState(initial?.nativeConfigRoot ?? "");
  const [configProfile, setConfigProfile] = useState(initial?.configProfile ?? "");
  const [displayIdentity, setDisplayIdentity] = useState(initial?.displayIdentity ?? "");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      <Modal title={initial ? "Edit agent account" : "Add agent account"} onClose={onClose} wide>
        <div className="stack">
          <Field label="Agent">
            <input value={provider.label} disabled />
          </Field>
          <Field label="Name">
            <input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={`${provider.label} work`}
            />
          </Field>
          <Field label="Config folder" hint="The runtime-owned folder for this login.">
            <div className="row">
              <input
                value={configRoot}
                onChange={(event) => setConfigRoot(event.target.value)}
                placeholder={runtime === "codex" ? "~/.codex-work" : "~/.claude-work"}
                spellCheck={false}
              />
              <button type="button" className="ghost" onClick={() => setPickerOpen(true)}>
                Browse…
              </button>
            </div>
          </Field>
          <Field label="Config profile (optional)">
            <input
              value={configProfile}
              onChange={(event) => setConfigProfile(event.target.value)}
              placeholder="default"
            />
          </Field>
          <Field label="Identity (optional)">
            <input
              value={displayIdentity}
              onChange={(event) => setDisplayIdentity(event.target.value)}
              placeholder="you@example.com"
            />
          </Field>
          <ErrorText error={error} />
          <div className="row end">
            <button type="button" className="ghost" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !label.trim()}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  await onSave({
                    ...(initial ? {} : { runtime }),
                    label: label.trim(),
                    nativeConfigRoot: configRoot.trim() || null,
                    configProfile: configProfile.trim() || null,
                    displayIdentity: displayIdentity.trim() || null,
                  });
                } catch (caught) {
                  setError(errorMessage(caught));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Saving…" : initial ? "Save account" : "Add account"}
            </button>
          </div>
        </div>
      </Modal>
      {pickerOpen ? (
        <DirectoryPicker
          title="Choose config folder"
          initialPath={configRoot || undefined}
          selectLabel="Use this folder"
          onSelect={(path) => {
            setConfigRoot(path);
            setPickerOpen(false);
          }}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}
    </>
  );
}
