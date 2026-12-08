import type { DirectoryListing } from "@kith/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "./api.js";
import { ErrorText, Modal } from "./ui.js";

export function DirectoryPicker({
  title,
  initialPath,
  selectLabel = "Use this directory",
  onSelect,
  onClose,
}: {
  title: string;
  initialPath?: string;
  selectLabel?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}) {
  const [pathInput, setPathInput] = useState(initialPath ?? "");
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (target?: string) => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.browseDirectory(target);
      setListing(next);
      setPathInput(next.path);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(initialPath);
  }, [initialPath, load]);

  const projectsRoot = listing?.projectsRoot ?? null;

  return (
    <Modal title={title} onClose={onClose} wide>
      <div className="stack">
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            void load(pathInput);
          }}
        >
          <input
            value={pathInput}
            onChange={(event) => setPathInput(event.target.value)}
            placeholder="/absolute/host/path — press Enter to open"
            aria-label="Directory path"
            spellCheck={false}
          />
          <button
            type="button"
            disabled={!listing?.parent || loading}
            onClick={() => void load(listing?.parent ?? undefined)}
          >
            Up one level
          </button>
        </form>

        <div className="row wrap dir-shortcuts">
          <button
            type="button"
            className="ghost"
            disabled={loading}
            onClick={() => void load(listing?.home)}
          >
            Home
          </button>
          {projectsRoot ? (
            <button
              type="button"
              className="ghost"
              disabled={loading}
              onClick={() => void load(projectsRoot)}
            >
              Projects root
            </button>
          ) : null}
          <span className="muted">{listing ? listing.path : "Loading…"}</span>
        </div>

        <ErrorText error={error} />

        {loading || (listing && listing.entries.length > 0) ? (
          <div className="dir-list" aria-live="polite">
            {loading ? <p className="empty">Loading directories…</p> : null}
            {!loading
              ? listing?.entries.map((entry) => (
                  <div className="dir-row" key={entry.path}>
                    <button
                      type="button"
                      className="dir-row-open"
                      onClick={() => {
                        setPathInput(entry.path);
                        void load(entry.path);
                      }}
                      aria-label={`Open ${entry.name}`}
                    >
                      <span className="dir-icon" aria-hidden="true">
                        ▸
                      </span>
                      <span>{entry.name}</span>
                      {entry.isSymlink ? <span className="muted small">symlink</span> : null}
                    </button>
                    <button
                      type="button"
                      className="ghost small dir-row-choose"
                      onClick={() => onSelect(entry.path)}
                    >
                      Choose
                    </button>
                  </div>
                ))
              : null}
          </div>
        ) : null}

        <div className="row end">
          <span className="muted small">
            {listing && listing.entries.length > 0
              ? `${listing.entries.length} director${listing.entries.length === 1 ? "y" : "ies"}`
              : ""}
          </span>
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            disabled={!listing || loading}
            onClick={() => listing && onSelect(listing.path)}
          >
            {selectLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
