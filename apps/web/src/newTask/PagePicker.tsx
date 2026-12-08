import { useEffect, useState } from "react";
import { api, errorMessage, type PageListItem } from "../api.js";
import { PageIcon } from "../pages/Pages.js";
import { relativeTime } from "../readable.js";
import { ErrorText, Modal } from "../ui.js";
import { pickerKeyDown } from "./LinearIssuePicker.js";

/** The picker's rows: preview icon, title and when it changed, and a version select. */
export function PagePickerList({
  pages,
  picked,
  versions,
  now = Date.now(),
  onPick,
  onVersion,
}: {
  pages: PageListItem[];
  picked: string | null;
  /** The version chosen per page; the newest when not chosen. */
  versions: Record<string, number>;
  now?: number;
  onPick: (id: string) => void;
  onVersion: (id: string, n: number) => void;
}) {
  return (
    <ul className="page-pick-list">
      {pages.map((page) => {
        const latest = page.latestVersion ?? 0;
        const chosen = versions[page.id] ?? latest;
        const meta = `edited ${relativeTime(page.updatedAt, now)}`;
        return (
          <li key={page.id} className={page.id === picked ? "page-pick-row on" : "page-pick-row"}>
            <button
              type="button"
              className="page-pick-open"
              aria-pressed={page.id === picked}
              onClick={() => onPick(page.id)}
            >
              <span className="page-card-icon" aria-hidden="true">
                <PageIcon />
              </span>
              <span className="stack page-pick-text">
                <strong>{page.title}</strong>
                <span className="muted small">{meta}</span>
              </span>
            </button>
            <select
              aria-label={`Version of ${page.title}`}
              value={chosen}
              onChange={(event) => {
                onPick(page.id);
                onVersion(page.id, Number(event.target.value));
              }}
            >
              {Array.from({ length: latest }, (_, index) => latest - index).map((n) => (
                <option key={n} value={n}>
                  {n === latest ? `v${n} · latest` : `v${n}`}
                </option>
              ))}
            </select>
          </li>
        );
      })}
    </ul>
  );
}

/** "Import from a page": search, pick one page and the version to work from. */
export function PagePicker({
  projectId,
  projectName,
  onCancel,
  onImport,
}: {
  projectId: string;
  projectName: string | null;
  onCancel: () => void;
  onImport: (pageId: string, version: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"project" | "all">(projectId ? "project" : "all");
  const [pages, setPages] = useState<PageListItem[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [versions, setVersions] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setPages(null);
    // This project's pages and the pages with no project; or every page.
    const load =
      scope === "project" && projectId
        ? Promise.all([api.pages(projectId), api.pages("none")]).then(([own, none]) => [
            ...own,
            ...none,
          ])
        : api.pages();
    load
      .then((found) => {
        if (active) setPages(found.filter((page) => Boolean(page.latestVersion)));
      })
      .catch((caught) => {
        if (!active) return;
        setPages([]);
        setError(errorMessage(caught));
      });
    return () => {
      active = false;
    };
  }, [projectId, scope]);

  const needle = query.trim().toLowerCase();
  const shown = (pages ?? []).filter((page) => page.title.toLowerCase().includes(needle));
  const chosen = shown.find((page) => page.id === picked) ?? null;
  const importChosen = () => {
    if (!chosen?.latestVersion) return;
    onImport(chosen.id, versions[chosen.id] ?? chosen.latestVersion);
  };

  return (
    <Modal title="Import from a page" onClose={onCancel} wide>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Esc closes the picker */}
      <div className="stack page-picker" onKeyDown={(event) => pickerKeyDown(event, onCancel)}>
        <input
          aria-label="Search pages"
          placeholder="Search pages…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="row page-picker-scope">
          {projectId ? (
            <button
              type="button"
              className={scope === "project" ? "chip chip-on" : "chip"}
              aria-pressed={scope === "project"}
              onClick={() => setScope("project")}
            >
              {projectName ?? "This project"}
            </button>
          ) : null}
          <button
            type="button"
            className={scope === "all" ? "chip chip-on" : "chip"}
            aria-pressed={scope === "all"}
            onClick={() => setScope("all")}
          >
            All projects
          </button>
        </div>
        <ErrorText error={error} onDismiss={() => setError(null)} />
        {pages === null ? (
          <p className="muted small">Loading pages…</p>
        ) : shown.length === 0 && !error ? (
          <p className="muted small">No pages with a saved version match.</p>
        ) : null}
        <PagePickerList
          pages={shown}
          picked={picked}
          versions={versions}
          onPick={setPicked}
          onVersion={(id, n) => setVersions((current) => ({ ...current, [id]: n }))}
        />
        <div className="row spread issue-picker-footer">
          <button type="button" className="ghost" onClick={onCancel}>
            ← Back
          </button>
          <button type="button" className="primary" disabled={!chosen} onClick={importChosen}>
            Import
          </button>
        </div>
      </div>
    </Modal>
  );
}
