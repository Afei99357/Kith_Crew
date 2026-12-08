import type { AgentAccess, PermissionLevel, Project, VerificationCommand } from "@kith/contracts";
import { PERMISSION_LEVELS, permissionLabel } from "@kith/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../api.js";
import { permissionHint, permissionNote } from "../permissions.js";
import { relativeTime } from "../readable.js";
import { ErrorText, Field } from "../ui.js";
import { UiIcon } from "./Icons.js";
import { InfoPopover } from "./InfoPopover.js";
import { PermissionRules } from "./PermissionRules.js";

function commandText(command: VerificationCommand): string {
  if (command.argv[0]?.endsWith("bash") && command.argv[1] === "-lc" && command.argv[2]) {
    return command.argv[2];
  }
  return command.argv.join(" ");
}

function commandKind(command: string): VerificationCommand["kind"] {
  if (/\btest\b/.test(command)) return "test";
  if (/\blint\b/.test(command)) return "lint";
  if (/typecheck|\btsc\b/.test(command)) return "typecheck";
  if (/\bbuild\b/.test(command)) return "build";
  return "custom";
}

function toCommand(text: string, base?: VerificationCommand): VerificationCommand {
  return {
    name: text.trim().slice(0, 80) || "command",
    argv: ["/bin/bash", "-lc", text],
    cwd: base?.cwd ?? null,
    timeoutMs: base?.timeoutMs ?? 120000,
    required: base?.required ?? true,
    enabled: base?.enabled !== false,
    kind: commandKind(text),
  };
}

export function ProjectSettingsPanel({
  project,
  onChanged,
  onRemove,
}: {
  project: Project;
  onChanged: () => void;
  onRemove?: () => void;
}) {
  const [name, setName] = useState(project.name);
  const [baseRef, setBaseRef] = useState(project.baseRef ?? "");
  const [customRef, setCustomRef] = useState(false);
  const [branches, setBranches] = useState<Array<{ name: string; sha: string }>>([]);
  const [resolved, setResolved] = useState<{ sha: string; committedAt: string | null } | null>(
    null,
  );
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [instructions, setInstructions] = useState(project.harnessInstructions ?? "");
  const [permissionLevel, setPermissionLevel] = useState<PermissionLevel>(project.permissionLevel);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [hideSecretFiles, setHideSecretFiles] = useState(project.hideSecretFiles);
  const [savingVisibility, setSavingVisibility] = useState(false);
  const saveSecretVisibility = async (enabled: boolean) => {
    setHideSecretFiles(enabled);
    setSavingVisibility(true);
    setPermissionError(null);
    try {
      await api.updateProject(project.id, { hideSecretFiles: enabled });
      onChanged();
    } catch (caught) {
      setHideSecretFiles(project.hideSecretFiles);
      setPermissionError(errorMessage(caught));
    } finally {
      setSavingVisibility(false);
    }
  };
  useEffect(() => setHideSecretFiles(project.hideSecretFiles), [project.hideSecretFiles]);
  const [access, setAccess] = useState<AgentAccess>(project.agentAccess);
  useEffect(() => setAccess(project.agentAccess), [project.agentAccess]);
  const saveAccess = async (patch: Partial<AgentAccess>) => {
    const next = { ...access, ...patch };
    setAccess(next);
    setPermissionError(null);
    try {
      await api.updateProject(project.id, { agentAccess: next });
      onChanged();
    } catch (caught) {
      setAccess(project.agentAccess);
      setPermissionError(errorMessage(caught));
    }
  };
  const savePermission = async (level: PermissionLevel) => {
    const previous = permissionLevel;
    setPermissionLevel(level);
    setPermissionError(null);
    try {
      await api.updateProject(project.id, { permissionLevel: level });
      onChanged();
    } catch (caught) {
      setPermissionLevel(previous);
      setPermissionError(errorMessage(caught));
    }
  };
  const [commands, setCommands] = useState<VerificationCommand[]>(project.verificationCommands);
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState(JSON.stringify(project.verificationCommands, null, 2));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const initialized = useRef<string | null>(null);

  const loadBranches = useCallback(async () => {
    try {
      const listing = await api.projectBranches(project.id);
      setBranches(listing.branches);
      const ref = project.baseRef ?? listing.baseRef ?? listing.current ?? "";
      setBaseRef(ref);
      setCustomRef(Boolean(ref && !listing.branches.some((branch) => branch.name === ref)));
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [project.baseRef, project.id]);

  useEffect(() => {
    if (initialized.current === project.id) return;
    initialized.current = project.id;
    setName(project.name);
    setInstructions(project.harnessInstructions ?? "");
    setCommands(project.verificationCommands);
    setRawText(JSON.stringify(project.verificationCommands, null, 2));
    void loadBranches();
  }, [loadBranches, project]);

  useEffect(() => {
    if (!baseRef) {
      setResolved(null);
      setResolveError(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      api
        .resolveRef(project.id, baseRef)
        .then((result) => {
          if (!active) return;
          setResolved({ sha: result.sha, committedAt: result.committedAt });
          setResolveError(null);
        })
        .catch((caught) => {
          if (!active) return;
          setResolved(null);
          setResolveError(errorMessage(caught));
        });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [baseRef, project.id]);

  const isKnownBranch = useMemo(
    () => branches.some((branch) => branch.name === baseRef),
    [baseRef, branches],
  );

  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      let verificationCommands: VerificationCommand[] = commands;
      if (rawMode) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch (caught) {
          throw new Error(`Verification JSON is invalid: ${errorMessage(caught)}`);
        }
        if (!Array.isArray(parsed)) throw new Error("Verification JSON must be an array.");
        verificationCommands = (parsed as VerificationCommand[]).map((command) => ({
          ...command,
          enabled: command.enabled !== false,
        }));
      } else {
        verificationCommands = commands
          .map((command) => {
            const text = commandText(command).trim();
            return text ? toCommand(text, command) : null;
          })
          .filter((command): command is VerificationCommand => command !== null);
      }
      await api.updateProject(project.id, {
        name: name.trim(),
        baseRef: baseRef.trim() || null,
        harnessInstructions: instructions.trim() || null,
        verificationCommands,
      });
      setCommands(verificationCommands);
      setRawText(JSON.stringify(verificationCommands, null, 2));
      setSaved(true);
      onChanged();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="project-settings-page">
      <div className="settings-page-head">
        <span className="settings-page-icon">
          <UiIcon name="settings" size={24} />
        </span>
        <div>
          <h2>Project settings</h2>
          <p className="muted small">Configure repository defaults and task execution behavior.</p>
        </div>
      </div>

      <ErrorText error={error} onDismiss={() => setError(null)} />

      <section className="settings-card">
        <div className="settings-card-head">
          <UiIcon name="settings" size={22} />
          <h3>General</h3>
        </div>
        <div className="project-general-grid">
          <Field label="Project name">
            <input value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field
            label="Base Git ref"
            hint="New task worktrees start from this committed reference."
          >
            <select
              value={customRef || (baseRef && !isKnownBranch) ? "__custom__" : baseRef}
              onChange={(event) => {
                if (event.target.value === "__custom__") {
                  setCustomRef(true);
                  return;
                }
                setCustomRef(false);
                setBaseRef(event.target.value);
              }}
            >
              <option value="">Use repository default</option>
              {branches.map((branch) => (
                <option key={branch.name} value={branch.name}>
                  {branch.name}
                </option>
              ))}
              <option value="__custom__">Custom ref (tag or commit)…</option>
            </select>
          </Field>
          {customRef || (baseRef && !isKnownBranch) ? (
            <Field label="Custom ref">
              <input
                value={baseRef}
                onChange={(event) => setBaseRef(event.target.value)}
                placeholder="v1.2.0 or commit SHA"
                spellCheck={false}
              />
            </Field>
          ) : null}
        </div>
        <div className="resolved-ref">
          <div>
            <span className="muted small">Resolved commit</span>
            {resolved ? (
              <code>{resolved.sha.slice(0, 12)}</code>
            ) : resolveError ? (
              <span className="warn-text small">{resolveError}</span>
            ) : (
              <span className="muted small">—</span>
            )}
          </div>
          <div className="row">
            <span className="muted small">
              {baseRef || "repository default"}
              {resolved?.committedAt ? ` · ${relativeTime(resolved.committedAt)}` : ""}
            </span>
            {resolved ? (
              <button
                type="button"
                className="ghost icon-button"
                aria-label="Copy resolved commit"
                onClick={() => void navigator.clipboard.writeText(resolved.sha)}
              >
                <UiIcon name="copy" size={14} />
              </button>
            ) : null}
          </div>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <UiIcon name="shield" size={22} />
          <h3>Agent permissions</h3>
        </div>
        <div className={`exec-permission${permissionLevel === "full" ? " danger" : ""}`}>
          <div>
            <strong>Default for new tasks</strong>
            <small className="muted">
              {permissionHint[permissionLevel]} Each task can change this in New task → Describe.
            </small>
            <small className={permissionLevel === "full" ? "warn-text" : "muted"}>
              {permissionNote(permissionLevel)}
            </small>
          </div>
          <fieldset className="segmented" aria-label="Default agent permissions">
            {PERMISSION_LEVELS.map((level) => (
              <button
                key={level}
                type="button"
                aria-pressed={permissionLevel === level}
                className={permissionLevel === level ? "active" : ""}
                onClick={() => void savePermission(level)}
              >
                {permissionLabel[level]}
              </button>
            ))}
          </fieldset>
        </div>
        <div className="project-secret-setting row spread wrap">
          <div>
            <span className="row">
              <strong>Hide secret files from agents</strong>
              <InfoPopover label="About hiding secret files">
                <p>
                  <strong>Off (default)</strong> — Agents can read .env and similar files in folders
                  they already have access to.
                </p>
                <p>
                  <strong>On</strong> — Kith hides those files in sandboxed sessions. Agents can ask
                  you to allow access to a specific file.
                </p>
                <p>Full access sessions can read these files in either setting.</p>
              </InfoPopover>
            </span>
            <small className="muted">Changes apply when a new agent session starts.</small>
          </div>
          <label className="switch">
            <input
              type="checkbox"
              aria-label="Hide secret files from agents"
              checked={hideSecretFiles}
              disabled={savingVisibility}
              onChange={(event) => void saveSecretVisibility(event.target.checked)}
            />
            <span className="switch-track" aria-hidden="true">
              <span className="switch-thumb" />
            </span>
          </label>
        </div>
        {(
          [
            [
              "projectOnlyReads",
              "Keep agents' reads to this project",
              "Off (default): agents read the rest of the computer except credential stores, as with Codex. On: the home folder is hidden but for this project and tool caches.",
            ],
            [
              "noDevices",
              "No devices",
              "Off (default): agents can use GPUs, USB devices, audio and cameras; disks and input devices never. On: no devices.",
            ],
            [
              "noLocalServices",
              "No local services",
              "Off (default): agents reach services on this computer and the local network (a database, a model server); Kith's own server and Docker's API never. On: each local service asks first.",
            ],
          ] as const
        ).map(([key, label, help]) => (
          <div className="project-secret-setting row spread wrap" key={key}>
            <div>
              <span className="row">
                <strong>{label}</strong>
                <InfoPopover label={`About ${label}`}>
                  <p>{help}</p>
                </InfoPopover>
              </span>
              <small className="muted">Changes apply when a new agent session starts.</small>
            </div>
            <label className="switch">
              <input
                type="checkbox"
                aria-label={label}
                checked={access[key]}
                onChange={(event) => void saveAccess({ [key]: event.target.checked })}
              />
              <span className="switch-track" aria-hidden="true">
                <span className="switch-thumb" />
              </span>
            </label>
          </div>
        ))}
        <div className="project-secret-setting row spread wrap">
          <div>
            <span className="row">
              <strong>Allow local sockets</strong>
              <InfoPopover label="About Allow local sockets">
                <p>
                  Some programs run several processes that talk through local (Unix) sockets:
                  PyTorch data loading with workers, <code>datasets</code> with{" "}
                  <code>num_proc</code>. Kith's sandbox blocks these sockets, so such programs fail
                  or hang.
                </p>
                <p>
                  On also lets agents connect to services on this computer through their socket
                  files; Docker's stays blocked. Full access tasks always have them.
                </p>
              </InfoPopover>
            </span>
            <small className="muted">
              Default for new tasks. Each task can change it in New task → Describe.
            </small>
          </div>
          <label className="switch">
            <input
              type="checkbox"
              aria-label="Allow local sockets"
              checked={access.localSockets ?? false}
              onChange={(event) => void saveAccess({ localSockets: event.target.checked })}
            />
            <span className="switch-track" aria-hidden="true">
              <span className="switch-thumb" />
            </span>
          </label>
        </div>
        <ErrorText error={permissionError} />
      </section>

      <PermissionRules projectId={project.id} />

      <section className="settings-card">
        <div className="settings-card-head">
          <UiIcon name="file" size={22} />
          <h3>Project instructions</h3>
        </div>
        <p className="muted small">
          Kith shares these instructions with agents working on this project.
        </p>
        <textarea
          aria-label="Project instructions"
          rows={4}
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          placeholder="Keep changes small. Use existing components."
        />
      </section>

      <section className="settings-card">
        <div className="settings-card-head spread">
          <span className="row">
            <UiIcon name="terminal" size={22} />
            <h3>Checks before review</h3>
          </span>
          <button
            type="button"
            className="ghost small"
            onClick={() => {
              if (!rawMode) setRawText(JSON.stringify(commands, null, 2));
              setRawMode(!rawMode);
            }}
          >
            {rawMode ? "Command list" : "Edit JSON"}
          </button>
        </div>
        <p className="muted small">
          Kith runs these commands in the task workspace and shows the results in Review.
        </p>
        {rawMode ? (
          <textarea
            rows={8}
            className="mono"
            value={rawText}
            onChange={(event) => setRawText(event.target.value)}
            spellCheck={false}
          />
        ) : (
          <div className="verification-list">
            {commands.map((command, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional verification commands
              <div className="verification-row" key={index}>
                <label className="checkbox verification-enabled" title="Enable command">
                  <input
                    type="checkbox"
                    checked={command.enabled !== false}
                    onChange={(event) => {
                      const next = [...commands];
                      next[index] = { ...command, enabled: event.target.checked };
                      setCommands(next);
                    }}
                  />
                </label>
                <input
                  value={commandText(command)}
                  onChange={(event) => {
                    const next = [...commands];
                    next[index] = toCommand(event.target.value, command);
                    setCommands(next);
                  }}
                  placeholder="npm test"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="ghost icon-button"
                  aria-label="Remove verification command"
                  onClick={() => setCommands(commands.filter((_, i) => i !== index))}
                >
                  <UiIcon name="trash" size={15} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="ghost add-command"
              onClick={() => setCommands([...commands, toCommand("")])}
            >
              <UiIcon name="plus" size={15} />
              Add command
            </button>
          </div>
        )}
      </section>

      <div className="settings-save-row">
        {saved ? <span className="muted small">Saved</span> : null}
        <button type="button" className="primary" disabled={busy || !name.trim()} onClick={save}>
          {busy ? "Saving…" : "Save changes"}
        </button>
      </div>

      {onRemove ? (
        <section className="settings-card settings-danger">
          <div className="settings-card-head">
            <UiIcon name="warning" size={20} />
            <h3>Danger zone</h3>
          </div>
          <div className="row spread wrap">
            <div>
              <strong>Remove project from Kith</strong>
              <p className="muted small">
                Removes the project from Kith. Files on disk and the Git repository are not deleted.
              </p>
            </div>
            <button type="button" className="danger" disabled={busy} onClick={onRemove}>
              <UiIcon name="trash" size={16} />
              Remove project
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
