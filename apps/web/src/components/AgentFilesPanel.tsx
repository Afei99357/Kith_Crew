import type {
  AgentConfigFile,
  AgentConfigListing,
  AgentConfigScope,
  RuntimeName,
} from "@kith/contracts";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { ApiError, api, errorMessage } from "../api.js";
import { ErrorText } from "../ui.js";

const SCOPE_LABELS: Record<AgentConfigScope, string> = {
  user: "Yours (this machine)",
  project: "Project (committed)",
  local: "Local (not committed)",
};

const TRACKED_LABELS: Record<AgentConfigFile["tracked"], string> = {
  tracked: "Tracked",
  gitignored: "Git-ignored",
  "outside-repo": "Outside repo",
};

const KIND_LABELS: Record<string, string> = {
  settings: "Settings",
  mcp: "MCP servers",
  memory: "Memory",
};

/**
 * One provider's personal config files (in your home folder) and an editor for them, shown in
 * Settings → Providers. With a projectId it shows that project's files instead.
 */
export function AgentFilesPanel({
  projectId,
  runtime,
  scopes,
  title,
  intro,
  note,
  initialFile,
  onSaved,
}: {
  projectId: string | null;
  runtime: RuntimeName;
  scopes: AgentConfigScope[];
  title?: string;
  intro: string;
  note?: ReactNode;
  initialFile?: string;
  onSaved?: (file: AgentConfigFile) => Promise<void>;
}) {
  const [listing, setListing] = useState<AgentConfigListing | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [version, setVersion] = useState<string | null>(null);
  const [path, setPath] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const scopeKey = scopes.join(",");

  const loadListing = useCallback(async () => {
    try {
      const next = await api.agentConfig(projectId);
      setListing(next);
      setError(null);
      const mine = next.files.filter(
        (file) => file.runtime === runtime && scopeKey.split(",").includes(file.scope),
      );
      setSelectedId((current) =>
        current && mine.some((file) => file.id === current)
          ? current
          : (mine.find((file) => file.label === initialFile)?.id ?? mine[0]?.id ?? null),
      );
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [projectId, runtime, scopeKey, initialFile]);

  useEffect(() => {
    void loadListing();
  }, [loadListing]);

  const loadFile = useCallback(
    async (fileId: string) => {
      try {
        const file = await api.agentConfigFile(projectId, fileId);
        setContent(file.content);
        setVersion(file.version);
        setPath(file.path);
        setDirty(false);
        setNotice(null);
        setError(null);
      } catch (caught) {
        setError(errorMessage(caught));
      }
    },
    [projectId],
  );

  useEffect(() => {
    if (selectedId) void loadFile(selectedId);
  }, [selectedId, loadFile]);

  const files = (listing?.files ?? []).filter(
    (file) => file.runtime === runtime && scopes.includes(file.scope),
  );
  const selected = files.find((file) => file.id === selectedId) ?? null;
  if (listing && files.length === 0) return null;

  const selectFile = (file: AgentConfigFile) => {
    if (dirty && !window.confirm("Discard unsaved changes?")) return;
    setSelectedId(file.id);
  };

  return (
    <div className="agent-files">
      {title ? <strong>{title}</strong> : null}
      <p className="muted small">{intro}</p>
      <ErrorText error={error} />
      {notice ? <p className="muted small">{notice}</p> : null}
      <div className="agent-config-grid">
        <nav className="agent-config-nav">
          {Object.keys(KIND_LABELS).map((kind) => {
            const group = files.filter((file) => file.kind === kind);
            if (group.length === 0) return null;
            return (
              <section key={kind}>
                <p className="eyebrow">{KIND_LABELS[kind]}</p>
                <ul className="list">
                  {group.map((file) => (
                    <li key={file.id}>
                      <button
                        type="button"
                        className={`link agent-config-file ${selectedId === file.id ? "selected" : ""}`}
                        onClick={() => selectFile(file)}
                      >
                        <span className="mono small">{file.label}</span>
                        {!file.exists ? <span className="badge badge-muted">absent</span> : null}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </nav>
        <div className="agent-config-editor">
          {note ? <div className="agent-files-note">{note}</div> : null}
          {selected ? (
            <>
              <div className="row spread">
                <div>
                  <strong className="mono small">{selected.label}</strong>
                  <div className="muted small">
                    {SCOPE_LABELS[selected.scope]} · {TRACKED_LABELS[selected.tracked]} ·{" "}
                    {selected.format}
                  </div>
                </div>
                <a className="link small" href={selected.docsUrl} target="_blank" rel="noreferrer">
                  Docs
                </a>
              </div>
              <p className="muted small">{selected.precedence}</p>
              {selected.hotReload ? <p className="muted small">{selected.hotReload}</p> : null}
              <textarea
                className="code-editor"
                value={content}
                onChange={(event) => {
                  setContent(event.target.value);
                  setDirty(true);
                  setNotice(null);
                }}
                spellCheck={false}
                rows={14}
                aria-label={`Edit ${selected.label}`}
              />
              <div className="row spread">
                <span className="muted small">
                  {selected.exists ? `${selected.size} bytes` : "File does not exist yet"}
                  {dirty ? " · unsaved changes" : ""}
                </span>
                <div className="row">
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy || !dirty}
                    onClick={() => {
                      if (selectedId) void loadFile(selectedId);
                    }}
                  >
                    Reload
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !dirty}
                    onClick={async () => {
                      if (!selectedId) return;
                      setBusy(true);
                      setError(null);
                      try {
                        const saved = await api.saveAgentConfigFile(projectId, selectedId, {
                          content,
                          version,
                        });
                        setContent(saved.content);
                        setVersion(saved.version);
                        setDirty(false);
                        setNotice("Saved.");
                        await loadListing();
                        await onSaved?.(selected).catch((caught) => {
                          const message = errorMessage(caught);
                          setError(`File saved, but model discovery could not refresh. ${message}`);
                        });
                      } catch (caught) {
                        if (caught instanceof ApiError && caught.code === "VERSION_CONFLICT") {
                          setError("This file changed on disk. Reload before saving.");
                          await loadListing();
                        } else {
                          setError(errorMessage(caught));
                        }
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {busy ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
              <p className="muted small mono">{path}</p>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
