import type {
  GitStatus,
  Project,
  ProviderModelAccess,
  RuntimeInventory,
  RuntimeName,
  RuntimeProfile,
  RuntimeSelection,
} from "@kith/contracts";
import { runtimeProviderInfo } from "@kith/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { api, errorMessage, modelOptionsFor, type ProjectWithGit } from "./api.js";
import { HelperAgentRows, helperSaveState } from "./components/HelperAgentRows.js";
import { DirectoryPicker } from "./DirectoryPicker.js";
import { openCodeLabel, openCodeProfile, openCodeProfiles, selectionModels } from "./openCode.js";
import { slugifyProjectName } from "./projectName.js";
import { keepReasoning, reasoningLabel, reasoningOptions } from "./reasoning.js";
import { ADVANCED_DEFAULTS, type AdvancedKey } from "./taskSettingsDefaults.js";
import { ErrorText, Field, Modal } from "./ui.js";

export function defaultSelection(inventory: RuntimeInventory | null): RuntimeSelection {
  const firstRuntime = inventory?.runtimes.find((entry) => entry.available)?.runtime ?? "codex";
  const firstModel = modelOptionsFor(inventory, firstRuntime)[0];
  return {
    runtime: firstRuntime,
    profileId: null,
    provider: firstModel?.provider ?? null,
    model: firstModel?.id ?? null,
    reasoningEffort: null,
  };
}

export function SelectionPicker({
  inventory,
  profiles,
  modelAccess,
  allowedRuntimes,
  value,
  onChange,
}: {
  inventory: RuntimeInventory | null;
  profiles?: RuntimeProfile[];
  modelAccess?: ProviderModelAccess[];
  allowedRuntimes?: RuntimeName[];
  value: RuntimeSelection;
  onChange: (selection: RuntimeSelection) => void;
}) {
  const versions = openCodeProfiles(profiles ?? []);
  const isOpenCode = value.runtime === "opencode" && versions.some((profile) => profile.openCode);
  const profile = isOpenCode ? openCodeProfile(versions, value.profileId) : undefined;
  const legacy = inventory?.runtimes.find((entry) => entry.runtime === "opencode");
  const models = selectionModels(
    inventory,
    profiles ?? [],
    value,
    modelAccess?.find((entry) => entry.runtime === value.runtime && entry.configured)?.available,
  );
  const runtimeOptions = (inventory?.runtimes ?? []).filter(
    (runtime) => !allowedRuntimes || allowedRuntimes.includes(runtime.runtime),
  );
  const accounts = isOpenCode
    ? versions
    : (profiles ?? []).filter((profile) => profile.runtime === value.runtime);
  const efforts = reasoningOptions(models, value.provider, value.model);
  return (
    <div className="grid-2">
      <Field label="Runtime">
        <select
          value={value.runtime}
          onChange={(event) => {
            const runtime = event.target.value as RuntimeSelection["runtime"];
            const next =
              runtime === "opencode" ? versions.find((item) => item.isDefault) : undefined;
            const runtimeModels = selectionModels(
              inventory,
              profiles ?? [],
              { runtime, profileId: next?.id ?? null },
              modelAccess?.find((entry) => entry.runtime === runtime && entry.configured)
                ?.available,
            );
            const first = runtimeModels[0];
            onChange({
              ...value,
              runtime,
              profileId: next?.id ?? null,
              provider: first?.provider ?? null,
              model: first?.id ?? null,
              reasoningEffort: keepReasoning(
                value.reasoningEffort,
                reasoningOptions(runtimeModels, first?.provider ?? null, first?.id ?? null),
              ),
            });
          }}
        >
          {runtimeOptions.map((runtime) => {
            const versioned =
              runtime.runtime === "opencode" && versions.some((item) => item.openCode);
            const available =
              runtime.available ||
              (versioned && versions.some((item) => item.openCode?.installation.available));
            return (
              <option key={runtime.runtime} value={runtime.runtime} disabled={!available}>
                {runtimeProviderInfo(runtime.runtime).label}
                {!versioned && runtime.version ? ` · ${runtime.version}` : ""}
                {available ? "" : " (unavailable)"}
              </option>
            );
          })}
        </select>
      </Field>
      <Field label="Model">
        <select
          value={value.model ? `${value.provider ?? ""}/${value.model}` : "/"}
          onChange={(event) => {
            const selected = models.find(
              (model) => `${model.provider ?? ""}/${model.id}` === event.target.value,
            );
            onChange({
              ...value,
              provider: selected?.provider ?? null,
              model: selected?.id ?? null,
              reasoningEffort: keepReasoning(
                value.reasoningEffort,
                selected?.reasoningEfforts ?? [],
              ),
            });
          }}
        >
          <option value="/">Runtime default</option>
          {models.map((model) => (
            <option
              key={`${model.provider}/${model.id}`}
              value={`${model.provider ?? ""}/${model.id}`}
            >
              {model.provider}/{model.displayName}
            </option>
          ))}
        </select>
      </Field>
      {efforts.length > 0 ? (
        <Field label="Reasoning" hint="How much the model thinks before answering.">
          <select
            value={value.reasoningEffort ?? ""}
            onChange={(event) =>
              onChange({
                ...value,
                reasoningEffort: event.target.value || null,
              })
            }
          >
            <option value="">Model default</option>
            {efforts.map((level) => (
              <option key={level} value={level}>
                {reasoningLabel(level)}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      {profiles ? (
        <Field
          label={isOpenCode ? "Installation" : "Account"}
          hint={
            isOpenCode
              ? "OpenCode installations are configured in Settings → Providers."
              : "Global agent account used for this runtime. Accounts are managed in Settings."
          }
        >
          <select
            value={profile?.id ?? value.profileId ?? ""}
            onChange={(event) =>
              onChange({
                ...value,
                profileId: event.target.value || null,
                ...(isOpenCode ? { provider: null, model: null, reasoningEffort: null } : {}),
              })
            }
          >
            {isOpenCode && profile ? null : <option value="">Discovered / default account</option>}
            {accounts.map((profile) => {
              const identity = profile.detectedIdentity ?? profile.displayIdentity;
              return (
                <option key={profile.id} value={profile.id}>
                  {isOpenCode
                    ? openCodeLabel(profile.openCode?.installation ?? legacy)
                    : profile.label}
                  {identity ? ` · ${identity}` : ""}
                </option>
              );
            })}
          </select>
        </Field>
      ) : null}
    </div>
  );
}

export function NewProjectForm({
  initialMode = "create",
  onCreated,
  onCancel,
}: {
  initialMode?: "create" | "import";
  onCreated: (result: ProjectWithGit) => void;
  onCancel: () => void;
}) {
  const [mode, setMode] = useState<"create" | "import">(initialMode);
  const [name, setName] = useState("");
  const [parentDir, setParentDir] = useState("");
  const [folderName, setFolderName] = useState("");
  const [showFolderName, setShowFolderName] = useState(false);
  const [path, setPath] = useState("");
  const [initializeGit, setInitializeGit] = useState(true);
  const [createReadme, setCreateReadme] = useState(true);
  const [createInitialCommit, setCreateInitialCommit] = useState(true);
  // Import: Git state of the chosen folder, and whether to set Git up for it.
  const [folderGit, setFolderGit] = useState<GitStatus | null>(null);
  const [setUpGit, setSetUpGit] = useState(true);
  useEffect(() => {
    const target = path.trim();
    setFolderGit(null);
    if (mode !== "import" || !target.startsWith("/")) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .folderGit(target)
        .then((status) => {
          if (!cancelled) setFolderGit(status);
        })
        .catch(() => {});
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mode, path]);
  const importNeedsGit = folderGit ? !folderGit.isGitRepo && !folderGit.isBare : false;
  const importNeedsCommit = folderGit ? folderGit.isGitRepo && !folderGit.headSha : false;
  // A folder that is not a Git repository runs tasks as they are: initializing Git is opt-in.
  useEffect(() => {
    if (folderGit && !folderGit.isGitRepo && !folderGit.isBare) setSetUpGit(false);
  }, [folderGit]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picker, setPicker] = useState<"parent" | "import" | null>(null);

  const submit = async () => {
    const trimmedParent = parentDir.trim();
    const trimmedPath = path.trim();
    const effectiveSlug = slugifyProjectName(folderName.trim() || name.trim());
    if (mode === "create") {
      if (!trimmedParent) {
        setError("Choose or type a parent directory.");
        return;
      }
      if (!name.trim()) {
        setError("Enter a project name.");
        return;
      }
      if (!effectiveSlug) {
        setError(
          "Enter a project name or a folder name using letters, numbers, dots, underscores or hyphens.",
        );
        return;
      }
    } else if (!trimmedPath) {
      setError("Choose or type the absolute path of the repository to import.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result =
        mode === "create"
          ? await api.createProject({
              name: name.trim(),
              parentDir: trimmedParent,
              slug: effectiveSlug,
              initializeGit,
              createReadme,
              createInitialCommit,
            })
          : await api.importProject({
              path: trimmedPath,
              initializeGit: importNeedsGit && setUpGit,
              createInitialCommit: (importNeedsGit || importNeedsCommit) && setUpGit,
            });
      onCreated(result);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const trimmedParentPreview = parentDir.trim().replace(/\/+$/, "");
  const effectiveFolderPreview = slugifyProjectName(folderName.trim() || name.trim());
  const previewPath =
    trimmedParentPreview && effectiveFolderPreview
      ? `${trimmedParentPreview}/${effectiveFolderPreview}`
      : "Choose a parent directory and project name";

  return (
    <div className="stack">
      <div className="tabs">
        <button
          type="button"
          className={mode === "create" ? "active" : ""}
          onClick={() => setMode("create")}
        >
          New project
        </button>
        <button
          type="button"
          className={mode === "import" ? "active" : ""}
          onClick={() => setMode("import")}
        >
          Import existing
        </button>
      </div>
      {mode === "create" ? (
        <>
          <Field
            label="Project name"
            hint="Shown in Kith. It does not have to match the folder name."
          >
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="My Cool App"
            />
          </Field>
          <Field
            label="Parent directory (host path)"
            hint="Must already exist. Type it manually or browse the backend host filesystem."
          >
            <div className="row">
              <input
                value={parentDir}
                onChange={(event) => setParentDir(event.target.value)}
                placeholder="/home/me/Projects"
                spellCheck={false}
              />
              <button type="button" className="ghost" onClick={() => setPicker("parent")}>
                Browse…
              </button>
            </div>
          </Field>
          <p className="muted small">
            Creates: <code>{previewPath}</code>
          </p>
          <button
            type="button"
            className="link small"
            onClick={() => setShowFolderName((value) => !value)}
          >
            {showFolderName ? "Hide folder name" : "Advanced: change folder name"}
          </button>
          {showFolderName ? (
            <Field
              label="Folder name"
              hint="Defaults to the project name. Letters, numbers, dots, underscores and hyphens."
            >
              <input
                value={folderName}
                onChange={(event) => setFolderName(event.target.value)}
                placeholder={slugifyProjectName(name) || "my-cool-app"}
              />
            </Field>
          ) : null}
          <label className="checkbox">
            <input
              type="checkbox"
              checked={initializeGit}
              onChange={(event) => setInitializeGit(event.target.checked)}
            />
            Initialize Git
          </label>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={createReadme}
              onChange={(event) => setCreateReadme(event.target.checked)}
            />
            Create README.md
          </label>
        </>
      ) : (
        <>
          <Field
            label="Repository path (host path)"
            hint="Type the full path or browse the backend host filesystem."
          >
            <div className="row">
              <input
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="/home/me/Projects/existing"
                spellCheck={false}
              />
              <button type="button" className="ghost" onClick={() => setPicker("import")}>
                Browse…
              </button>
            </div>
          </Field>
          {folderGit?.isGitRepo && folderGit.headSha ? (
            <p className="muted small">
              Git repository{folderGit.branch ? ` on ${folderGit.branch}` : ""} · ready for tasks.
            </p>
          ) : null}
          {importNeedsGit || importNeedsCommit ? (
            <>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={setUpGit}
                  onChange={(event) => setSetUpGit(event.target.checked)}
                />
                {importNeedsGit
                  ? "Initialize Git and create an initial commit"
                  : "Create an initial commit"}
              </label>
              <p className={setUpGit || importNeedsGit ? "muted small" : "warn-text small"}>
                {importNeedsGit
                  ? "This folder is not a Git repository. Tasks run in it without Git: agents edit files in place, and Kith commits, diffs, merges and undoes nothing."
                  : "This repository has no commits yet."}{" "}
                {setUpGit
                  ? "The commit includes the folder's current files; nothing is pushed."
                  : importNeedsGit
                    ? "You can initialize Git later, from the project page."
                    : "Tasks cannot start until the project has a commit."}
              </p>
            </>
          ) : null}
        </>
      )}
      {picker ? (
        <DirectoryPicker
          title={
            picker === "parent"
              ? "Choose a parent directory"
              : "Choose an existing project directory"
          }
          initialPath={picker === "parent" ? parentDir : path}
          selectLabel={picker === "parent" ? "Use as parent" : "Use this directory"}
          onSelect={(selected: string) => {
            if (picker === "parent") setParentDir(selected);
            else setPath(selected);
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      ) : null}
      {mode === "create" && initializeGit ? (
        <>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={createInitialCommit}
              onChange={(event) => setCreateInitialCommit(event.target.checked)}
            />
            Create an initial commit
          </label>
          {!createInitialCommit ? (
            <p className="warn-text small">Tasks cannot start until the project has a commit.</p>
          ) : null}
        </>
      ) : null}
      <ErrorText error={error} />
      <div className="row">
        <button type="button" className="primary" disabled={busy} onClick={submit}>
          {busy ? "Working…" : mode === "create" ? "Create project" : "Import project"}
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** The New task form's Helper agents card: the task's helper choices, from the project. */
export function TaskHelperCard({
  enabled,
  rows,
  onChange,
  inventory,
  enabledRuntimes,
  newRow,
  onReset,
}: {
  enabled: boolean;
  rows: RuntimeSelection[];
  onChange: (rows: RuntimeSelection[]) => void;
  inventory: RuntimeInventory | null;
  /** null until provider settings have loaded. */
  enabledRuntimes: RuntimeName[] | null;
  /** The row "+ Add helper agent" adds: the task's lead selection. */
  newRow: RuntimeSelection;
  /** Restore the project's switch and rows. */
  onReset: () => void;
}) {
  const { warning } = helperSaveState(rows, enabledRuntimes);
  return (
    <div className="exec-helper">
      <p className="muted small">
        Order sets priority.{" "}
        <button type="button" className="source-reset" onClick={onReset}>
          reset to project default
        </button>
      </p>
      {enabled ? (
        <HelperAgentRows
          rows={rows}
          onChange={onChange}
          inventory={inventory}
          enabledRuntimes={enabledRuntimes ?? rows.map((row) => row.runtime)}
          newRow={newRow}
        />
      ) : (
        <p className="helper-off muted small">Helpers are off for this task.</p>
      )}
      {enabled && warning ? <p className="helper-row-warning small">{warning}</p> : null}
    </div>
  );
}

export { ADVANCED_DEFAULTS, type AdvancedKey } from "./taskSettingsDefaults.js";

const ADVANCED_FIELDS: {
  key: AdvancedKey;
  label: string;
  hint: string;
  min: number;
  max: number;
}[] = [
  {
    key: "maxHelperAgents",
    label: "Max helper agents",
    hint: "How many can run at once for this task.",
    min: 1,
    max: 16,
  },
  {
    key: "maxRepairs",
    label: "Max retries",
    hint: "How many times failed work may be redone.",
    min: 0,
    max: 30,
  },
  {
    key: "maxNoProgress",
    label: "No-progress rounds",
    hint: "Stops when nothing advances.",
    min: 1,
    max: 10,
  },
  {
    key: "maxWallClockMinutes",
    label: "Agent work limit (minutes)",
    hint: "Stops the task once its agents have worked this long: thinking, editing files, running commands. Kith jobs running in the background and time waiting for your answer don't count.",
    min: 1,
    max: 1440,
  },
  {
    key: "maxHelperSteps",
    label: "Max helper steps",
    hint: "After this many steps, it must answer with what it found.",
    min: 5,
    max: 200,
  },
  {
    key: "helperHangMinutes",
    label: "Helper hang limit (minutes)",
    hint: "Stop a question that's still running after this long.",
    min: 1,
    max: 120,
  },
];

/** The one baseline for Advanced settings: the field tags, the row summary and changedFromProject. */
function advancedChanged(values: Record<AdvancedKey, number>, key: AdvancedKey): boolean {
  return values[key] !== ADVANCED_DEFAULTS[key];
}

/** The values that differ from default, in the fields' order, with their names and defaults. */
export function advancedChanges(
  values: Record<AdvancedKey, number>,
): { key: AdvancedKey; label: string; value: number; defaultValue: number }[] {
  return ADVANCED_FIELDS.filter((field) => advancedChanged(values, field.key)).map((field) => ({
    key: field.key,
    label: field.label,
    value: values[field.key],
    defaultValue: ADVANCED_DEFAULTS[field.key],
  }));
}

/** "Max helper agents 2 · Agent work limit (minutes) 60" for the values that differ from default. */
export function advancedChangesSummary(values: Record<AdvancedKey, number>): string {
  return advancedChanges(values)
    .map((change) => `${change.label} ${change.value}`)
    .join(" · ");
}

/** The New task form's Advanced settings fields: the task's limits (folded by its option row). */
export function TaskAdvancedSettings({
  values,
  onChange,
  tag,
}: {
  values: Record<AdvancedKey, number>;
  onChange: (key: AdvancedKey, value: number) => void;
  /** The source tag beside a field's label (default, or changed for this task with a reset). */
  tag?: (key: AdvancedKey, changed: boolean, reset: () => void) => ReactNode;
}) {
  return (
    <div className="grid-3">
      {ADVANCED_FIELDS.map((field) => (
        <Field
          key={field.key}
          label={field.label}
          hint={field.hint}
          tag={tag?.(field.key, advancedChanged(values, field.key), () =>
            onChange(field.key, ADVANCED_DEFAULTS[field.key]),
          )}
        >
          <input
            type="number"
            min={field.min}
            max={field.max}
            value={values[field.key]}
            onChange={(event) =>
              onChange(
                field.key,
                Math.max(field.min, Math.min(field.max, Number(event.target.value) || field.min)),
              )
            }
          />
        </Field>
      ))}
    </div>
  );
}

export function ProjectModal({
  initialMode,
  onCreated,
  onCancel,
}: {
  initialMode?: "create" | "import";
  onCreated: (project: Project) => void;
  onCancel: () => void;
}) {
  return (
    <Modal title="Add project" onClose={onCancel}>
      <NewProjectForm
        initialMode={initialMode}
        onCreated={(result) => onCreated(result.project)}
        onCancel={onCancel}
      />
    </Modal>
  );
}
