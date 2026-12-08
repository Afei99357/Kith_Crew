import {
  type ModelOption,
  modelAccessKey,
  type ProviderModelAccess,
  type RuntimeInventory,
  type RuntimeName,
} from "@kith/contracts";
import { useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "../api.js";
import { ErrorText, Modal } from "../ui.js";
import { groupModels, modelSource } from "./ModelPicker.js";

export function useModelAccess(projectId: string | null) {
  const [snapshot, setSnapshot] = useState<{
    projectId: string | null;
    models: ProviderModelAccess[];
  } | null>(null);
  useEffect(() => {
    let current = true;
    void api
      .modelAccess(projectId)
      .then((models) => {
        if (current) setSnapshot({ projectId, models });
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [projectId]);
  return {
    entries: snapshot?.projectId === projectId ? snapshot.models : [],
    refresh: async () => setSnapshot({ projectId, models: await api.modelAccess(projectId) }),
    update: async (runtime: RuntimeName, models: string[] | null) => {
      setSnapshot({ projectId, models: await api.updateModelAccess(runtime, projectId, models) });
    },
  };
}

export function filterInventory(
  inventory: RuntimeInventory | null,
  access: ProviderModelAccess[],
): RuntimeInventory | null {
  if (!inventory || !access.some((entry) => entry.configured)) return inventory;
  return {
    ...inventory,
    runtimes: inventory.runtimes.map((entry) => {
      const policy = access.find((item) => item.runtime === entry.runtime);
      return policy?.configured
        ? {
            ...entry,
            models: entry.models.filter((model) =>
              policy.available.some(
                (allowed) => allowed.id === model.id && allowed.provider === model.provider,
              ),
            ),
          }
        : entry;
    }),
  };
}

const CHIP_LIMIT = 6;

/**
 * The last selected list per provider (and project), kept in this browser so switching to
 * "All discovered" and back restores it instead of starting from every model.
 */
const listKey = (runtime: string, project: boolean) =>
  `kith.lastModelList.${runtime}.${project ? "project" : "workspace"}`;
function rememberList(key: string, models: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(models));
  } catch {}
}
function recallList(key: string): string[] | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : null;
  } catch {
    return null;
  }
}
/** Rows drawn per group in the dialog before "Show all"; search narrows long groups. */
const GROUP_ROWS = 60;

export function AvailableModels({
  access,
  project,
  defaultModel,
  update,
}: {
  access: ProviderModelAccess;
  project: boolean;
  defaultModel?: string | null | undefined;
  update(models: string[] | null): Promise<void>;
}) {
  const [editing, setEditing] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = access.available.map((model) => modelAccessKey(model.id, model.provider));
  // The workspace allows everything until a list is saved; a project inherits until customized.
  const allowsAll = project ? !access.custom && !access.configured : !access.configured;
  const memory = listKey(access.runtime, project);
  const save = async (models: string[] | null) => {
    setBusy(true);
    setError(null);
    try {
      // Leaving a selected list for "all": keep it to restore later.
      if (models === null && !allowsAll) rememberList(memory, selected);
      if (models) rememberList(memory, models);
      await update(models);
      setEditing(null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  const openEditor = () => {
    setError(null);
    const choices = new Set(
      access.choices.map((model) => modelAccessKey(model.id, model.provider)),
    );
    const previous = allowsAll ? (recallList(memory)?.filter((key) => choices.has(key)) ?? []) : [];
    setEditing(previous.length ? previous : selected);
  };
  const locked = busy || (project && !access.custom);
  const chips = [...access.available].sort(
    (a, b) => Number(b.id === defaultModel) - Number(a.id === defaultModel),
  );

  return (
    <div className="provider-model-access">
      <div className="pv-section-head">
        <h4 className="pv-title">Available models</h4>
        <button
          type="button"
          className="pv-action"
          disabled={locked || !access.choices.length}
          onClick={openEditor}
        >
          Manage
        </button>
      </div>
      {project ? (
        <fieldset className="pv-model-mode" aria-label="Project model availability">
          <label className="checkbox">
            <input
              type="radio"
              checked={!access.custom}
              disabled={busy}
              onChange={() => void save(null)}
            />
            Use global models
          </label>
          <label className="checkbox">
            <input
              type="radio"
              checked={access.custom}
              disabled={busy || !selected.length}
              onChange={() => void save(selected)}
            />
            Customize for this project
          </label>
        </fieldset>
      ) : (
        <fieldset className="pv-segment" aria-label="Workspace model availability">
          <button
            type="button"
            aria-pressed={allowsAll}
            className={allowsAll ? "on" : ""}
            disabled={busy}
            onClick={() => !allowsAll && void save(null)}
          >
            All discovered ({access.choices.length})
          </button>
          <button
            type="button"
            aria-pressed={!allowsAll}
            className={allowsAll ? "" : "on"}
            disabled={busy || !access.choices.length}
            onClick={() => {
              if (!allowsAll) return;
              const choices = new Set(
                access.choices.map((model) => modelAccessKey(model.id, model.provider)),
              );
              const previous = recallList(memory)?.filter((key) => choices.has(key)) ?? [];
              // Back to the list saved before: restore it; the first time, choose in the dialog.
              if (previous.length) void save(previous);
              else openEditor();
            }}
          >
            Only selected
          </button>
        </fieldset>
      )}
      {!access.choices.length ? (
        <p className="muted small">No models discovered.</p>
      ) : allowsAll ? (
        <div className="pv-model-box">
          <p className="pv-model-count">
            <strong>{access.available.length}</strong> / {access.choices.length} models allowed
            {project ? " · follows the workspace" : ""}
          </p>
          <SourceSummary models={access.available} />
        </div>
      ) : (
        <div className="pv-model-box">
          <p className="pv-model-count">
            <strong>{access.available.length}</strong> / {access.choices.length} models allowed
            {project && !access.custom ? " · follows the workspace" : ""}
          </p>
          <div className="pv-model-chips">
            {chips.slice(0, CHIP_LIMIT).map((model) => (
              <span
                className={`pv-chip${model.id === defaultModel ? " pv-chip-default" : ""}`}
                key={modelAccessKey(model.id, model.provider)}
                title={model.displayName}
              >
                {modelSource(model).name}
                {model.id === defaultModel ? " · Default" : ""}
              </span>
            ))}
            {chips.length > CHIP_LIMIT ? (
              <button
                type="button"
                className="pv-chip pv-chip-more"
                disabled={locked}
                onClick={openEditor}
              >
                +{chips.length - CHIP_LIMIT} more
              </button>
            ) : null}
          </div>
        </div>
      )}
      <p className="pv-sub">
        {allowsAll && !project
          ? "All discovered models, including ones the provider adds later."
          : project
            ? "Only allowed models appear in this project's task options."
            : "Only allowed models appear in task creation."}
      </p>
      {editing === null ? (
        <ErrorText error={error} />
      ) : (
        <ModelDialog
          choices={access.choices}
          initial={editing}
          defaultModel={defaultModel}
          project={project}
          busy={busy}
          error={error}
          onCancel={() => setEditing(null)}
          onSave={(models) => void save(models)}
        />
      )}
    </div>
  );
}

const SOURCE_COLORS = ["#6ea8fe", "#4fc1a6", "#b58cf2", "#e7b25a", "#ef7f8a", "#8fb3c8"];

/** Sources and their model counts: one bar and a two-column legend, whatever the count. */
function SourceSummary({ models }: { models: ModelOption[] }) {
  const groups = groupModels(models).sort((a, b) => b.items.length - a.items.length);
  if (groups.length < 2) return null;
  const color = (index: number) => SOURCE_COLORS[index % SOURCE_COLORS.length];
  return (
    <>
      <div className="pv-source-bar" aria-hidden="true">
        {groups.map(({ group, items }, index) => (
          <span key={group} style={{ flexGrow: items.length, background: color(index) }} />
        ))}
      </div>
      <ul className="pv-source-legend">
        {groups.map(({ group, items }, index) => (
          <li key={group}>
            <span className="pv-source-dot" style={{ background: color(index) }} />
            {group} · {items.length}
          </li>
        ))}
      </ul>
    </>
  );
}

function ModelDialog({
  choices,
  initial,
  defaultModel,
  project,
  busy,
  error,
  onCancel,
  onSave,
}: {
  choices: ModelOption[];
  initial: string[];
  defaultModel?: string | null | undefined;
  project: boolean;
  busy: boolean;
  error: string | null;
  onCancel(): void;
  onSave(models: string[] | null): void;
}) {
  const [picked, setPicked] = useState(() => new Set(initial));
  const [search, setSearch] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const keyOf = (model: ModelOption) => modelAccessKey(model.id, model.provider);
  const groups = useMemo(() => groupModels(choices), [choices]);
  // With a long list, only the first source starts open so every group stays in view.
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(choices.length > GROUP_ROWS ? groups.slice(1).map((entry) => entry.group) : []),
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const query = search.trim().toLowerCase();
  const toggle = (keys: string[], on: boolean) =>
    setPicked((current) => {
      const next = new Set(current);
      for (const key of keys) {
        if (on) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  // Leaving the default out moves it to the first selected model in Kith's order (the server
  // does the same when the list is saved).
  const defaultKept = choices.some(
    (model) => model.id === defaultModel && picked.has(keyOf(model)),
  );
  const firstPicked = choices.find((model) => picked.has(keyOf(model)));
  const movedTo =
    defaultModel && !defaultKept && firstPicked ? modelSource(firstPicked).name : null;
  const flip = (set: Set<string>, value: string) => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  };
  return (
    <Modal title="Available models" onClose={onCancel} wide>
      <div className="stack">
        <div className="row spread wrap">
          <span className="muted small">
            {picked.size} of {choices.length} selected
          </span>
          <label className="checkbox small">
            <input
              type="checkbox"
              checked={selectedOnly}
              onChange={(event) => setSelectedOnly(event.target.checked)}
            />
            Selected only
          </label>
        </div>
        <input
          aria-label="Search models"
          placeholder="Search models"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <div className="model-dialog-list">
          {groups.map(({ group, items }) => {
            const visible = items.filter(
              ({ model, name }) =>
                (!selectedOnly || picked.has(keyOf(model))) &&
                `${group} ${name}`.toLowerCase().includes(query),
            );
            if (!visible.length) return null;
            const keys = items.map(({ model }) => keyOf(model));
            const count = keys.filter((key) => picked.has(key)).length;
            const open = query !== "" || selectedOnly || !collapsed.has(group);
            const all = expanded.has(group) || query !== "";
            return (
              <div className="model-dialog-group" key={group}>
                <div className="model-dialog-group-head">
                  <input
                    type="checkbox"
                    aria-label={`Select all ${group} models`}
                    checked={count === keys.length}
                    ref={(element) => {
                      if (element) element.indeterminate = count > 0 && count < keys.length;
                    }}
                    onChange={() => toggle(keys, count < keys.length)}
                  />
                  <button
                    type="button"
                    className="model-dialog-group-name"
                    aria-expanded={open}
                    onClick={() => setCollapsed(flip(collapsed, group))}
                  >
                    {open ? "▾" : "▸"} {group}
                  </button>
                  <span className="muted small">
                    {count} / {keys.length}
                  </span>
                </div>
                {open ? (
                  <>
                    {(all ? visible : visible.slice(0, GROUP_ROWS)).map(({ model, name }) => {
                      const key = keyOf(model);
                      const checked = picked.has(key);
                      const isDefault = model.id === defaultModel;
                      return (
                        <label className="model-dialog-row" key={key}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggle([key], !checked)}
                          />
                          <span>{name}</span>
                          {isDefault ? <span className="pv-model-tag">Default</span> : null}
                        </label>
                      );
                    })}
                    {!all && visible.length > GROUP_ROWS ? (
                      <button
                        type="button"
                        className="link model-dialog-more"
                        onClick={() => setExpanded(flip(expanded, group))}
                      >
                        Show all {visible.length}
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>
            );
          })}
        </div>
        {movedTo ? (
          <p className="muted small">
            The default model isn't selected: it will change to {movedTo}, the first selected model.
          </p>
        ) : null}
        <ErrorText error={error} />
        <div className="row spread wrap">
          <button type="button" className="link" disabled={busy} onClick={() => onSave(null)}>
            {project ? "Use global models" : `Allow all ${choices.length}`}
          </button>
          <div className="row">
            <button type="button" className="ghost" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || picked.size === 0}
              onClick={() => onSave([...picked])}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
