import type { PageAccess, PageAccessEntry, PageWebsitesMode } from "@kith/contracts";
import { Fragment, type ReactNode, useState } from "react";
import { DirectoryPicker } from "../DirectoryPicker.js";

/** The websites modes, in the menu's order, with their names and lines. */
export const WEBSITES_MODES: ReadonlyArray<{
  mode: PageWebsitesMode;
  label: string;
  short: string;
  hint: string;
}> = [
  {
    mode: "ask",
    label: "Ask each new site",
    short: "Ask",
    hint: "The agent waits for your answer in the Chat.",
  },
  { mode: "none", label: "No websites", short: "None", hint: "Only its model service." },
  { mode: "any", label: "Allow any site", short: "Any", hint: "Sites you denied stay denied." },
];

/** The warning under "Allow any site". */
export const ANY_SITE_WARNING =
  "Any website the agent opens could tell it to send your files somewhere. Kith won't ask first.";

/** Said when a change is made while the agent works. */
export const NEXT_TURN_NOTE = "Applies from the agent's next turn.";

export interface PageWebsitesActions {
  setMode(mode: PageWebsitesMode): void;
  remove(entry: PageAccessEntry): void;
  /** Opens where the "Always" rules are kept: the project's settings, or Settings → Pages. */
  openRules(): void;
}

/**
 * The page's websites: the mode, the sites allowed and denied for this page (each removable),
 * and where the "Always" rules are kept.
 */
export function PageWebsitesSection({
  access,
  hasProject,
  running,
  busy,
  actions,
}: {
  access: PageAccess;
  hasProject: boolean;
  /** A turn is running: a change applies from the next one. */
  running: boolean;
  busy?: boolean;
  actions: PageWebsitesActions;
}) {
  // Under a proxy "Allow any site" is off: a page set to it asks about each new site.
  const shownMode =
    access.websitesMode === "any" && access.anySiteOff ? "ask" : access.websitesMode;
  return (
    <div className="page-access-section stack">
      <fieldset className="page-websites-modes">
        <legend>Websites</legend>
        {WEBSITES_MODES.map((entry) => (
          <label
            key={entry.mode}
            className={`page-websites-mode${shownMode === entry.mode ? " is-chosen" : ""}`}
          >
            <input
              type="radio"
              name="page-websites-mode"
              value={entry.mode}
              checked={shownMode === entry.mode}
              disabled={busy || (entry.mode === "any" && access.anySiteOff !== null)}
              onChange={() => actions.setMode(entry.mode)}
            />
            <span className="page-websites-mode-text">
              <span className="page-websites-mode-label">{entry.label}</span>
              <span className="page-websites-mode-hint muted small">{entry.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {access.anySiteOff ? (
        <p className="page-websites-warning small" role="note">
          {access.anySiteOff}
        </p>
      ) : null}
      {shownMode === "any" ? (
        <p className="page-websites-warning small" role="note">
          {ANY_SITE_WARNING}
        </p>
      ) : null}
      {running ? <p className="muted small">{NEXT_TURN_NOTE}</p> : null}
      <AccessList
        title="Allowed for this page"
        values={access.sitesAllowed}
        empty="None yet."
        busy={busy}
        onRemove={(value) => actions.remove({ kind: "site", value, action: "allow" })}
      />
      <AccessList
        title="Denied for this page"
        values={access.sitesDenied}
        empty="None."
        busy={busy}
        onRemove={(value) => actions.remove({ kind: "site", value, action: "deny" })}
      />
      <p className="small">
        Always rules:{" "}
        <button type="button" className="link" onClick={actions.openRules}>
          {hasProject ? "Project settings →" : "Settings → Pages →"}
        </button>
      </p>
    </div>
  );
}

/** One list of the page's answers, each with ✕ to remove it. */
export function AccessList({
  title,
  values,
  empty,
  busy,
  onRemove,
}: {
  title: string;
  values: string[];
  empty: string;
  busy?: boolean;
  onRemove: (value: string) => void;
}) {
  return (
    <div className="page-access-list">
      <h4 className="small">{title}</h4>
      {values.length === 0 ? (
        <p className="muted small">{empty}</p>
      ) : (
        <ul>
          {values.map((value) => (
            <li key={value}>
              <code>{value}</code>
              <button
                type="button"
                className="ghost small"
                aria-label={`Remove ${value} from ${title.toLowerCase()}`}
                disabled={busy}
                onClick={() => onRemove(value)}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface PageFoldersActions {
  add(path: string): void;
  remove(path: string): void;
  /** Removes a folder from the page's denied list: the agent may ask for it again. */
  removeDenied(path: string): void;
}

/**
 * The folders the page's agent reads: the project folder (fixed), the added ones (each with ✕),
 * Add folder…, then `children` (Page settings puts Look here first there), then the folders
 * denied for this page (each with ✕). Never written.
 */
export function PageFoldersSection(props: PageFoldersProps) {
  const [picking, setPicking] = useState(false);
  return (
    <>
      <PageFoldersList {...props} onAddFolder={() => setPicking(true)} />
      {picking ? (
        <DirectoryPicker
          title="Add a folder the agent may read"
          selectLabel="Add this folder"
          onSelect={(path) => {
            setPicking(false);
            props.actions.add(path);
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </>
  );
}

export interface PageFoldersProps {
  projectFolder: string | null;
  folders: string[];
  denied: string[];
  running: boolean;
  busy?: boolean;
  actions: PageFoldersActions;
  children?: ReactNode;
}

/** A path that wraps after a slash rather than inside a folder's name. */
export function FolderPath({ path }: { path: string }) {
  const parts = path.split("/");
  return (
    <code>
      {parts.map((part, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed path
        <Fragment key={index}>
          {index > 0 ? (
            <>
              /<wbr />
            </>
          ) : null}
          {part}
        </Fragment>
      ))}
    </code>
  );
}

/** PageFoldersSection as shown (the folder picker's state lives in the section). */
export function PageFoldersList({
  projectFolder,
  folders,
  denied,
  running,
  busy,
  actions,
  children,
  onAddFolder,
}: PageFoldersProps & { onAddFolder(): void }) {
  return (
    <div className="page-folders">
      <h3>Folders</h3>
      <p className="muted small">The agent reads these, never writes them.</p>
      <ul className="page-folders-list">
        {projectFolder ? (
          <li>
            <span aria-hidden="true">📁</span>
            <span className="page-folders-path">
              <FolderPath path={projectFolder} />
              <span className="muted small">Project folder</span>
            </span>
          </li>
        ) : null}
        {folders.map((folder) => (
          <li key={folder}>
            <span aria-hidden="true">📁</span>
            <span className="page-folders-path">
              <FolderPath path={folder} />
            </span>
            <button
              type="button"
              className="ghost small"
              aria-label={`Remove ${folder} from the folders the agent reads`}
              disabled={busy}
              onClick={() => actions.remove(folder)}
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
      {!projectFolder && folders.length === 0 ? (
        <p className="muted small">No folders: the agent reads only what you attach.</p>
      ) : null}
      <div>
        <button type="button" className="small" disabled={busy} onClick={onAddFolder}>
          Add folder…
        </button>
      </div>
      {running ? <p className="muted small">{NEXT_TURN_NOTE}</p> : null}
      {children}
      <AccessList
        title="Denied for this page"
        values={denied}
        empty="None."
        busy={busy}
        onRemove={actions.removeDenied}
      />
    </div>
  );
}

/** Where Page settings opens from the permissions line: Websites, or Folders. */
export type PageAccessTarget = "websites" | "folders";

/** What the permissions line under the agent line says, from the page's access data. */
export interface PageAccessSummary {
  /** The websites part: "Ask each new site", "none" or "any site ⚠". */
  websites: string;
  /** Sites allowed for this page (shown while it asks about each new site); 0 hides the chip. */
  allowed: number;
  /** The folders part: "project only", "project + 2", "2 folders" or "none". */
  folders: string;
  /** A website or folder question waits for the user. */
  waiting: boolean;
  /** Where Page settings opens: Folders when a folder question waits, Websites otherwise. */
  target: PageAccessTarget;
  /** The line's accessible name. */
  label: string;
}

/** A page's question is about a folder (otherwise about a website). */
export function isFolderQuestion(question: { details: Record<string, unknown> }): boolean {
  return question.details.sandboxQuestion === "folder";
}

/** The permissions line's parts. */
export function pageAccessSummary({
  access,
  folders,
  projectFolder,
  question,
}: {
  access: PageAccess;
  folders: string[];
  projectFolder: string | null;
  question: { details: Record<string, unknown> } | null;
}): PageAccessSummary {
  // Under a proxy "Allow any site" is off: the page asks about each new site.
  const mode = access.websitesMode === "any" && access.anySiteOff ? "ask" : access.websitesMode;
  const websites = mode === "ask" ? "Ask each new site" : mode === "none" ? "none" : "any site ⚠";
  const allowed = mode === "ask" ? access.sitesAllowed.length : 0;
  const added = folders.length;
  const foldersText = projectFolder
    ? added
      ? `project + ${added}`
      : "project only"
    : added
      ? `${added} folder${added === 1 ? "" : "s"}`
      : "none";
  const waiting = question !== null;
  const target: PageAccessTarget = question && isFolderQuestion(question) ? "folders" : "websites";
  const sites = [
    mode === "ask" ? "ask each new site" : mode === "none" ? "none" : "any site",
    allowed ? `${allowed} allowed` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const label =
    `Page permissions: Websites ${sites}; Folders ${foldersText}` +
    `${waiting ? "; 1 waiting for you" : ""}. Open Page settings.`;
  return { websites, allowed, folders: foldersText, waiting, target, label };
}

/**
 * The page's permissions under the agent line: websites (with the sites allowed for this page),
 * folders, and a question waiting. Clicking it opens Page settings at Websites (Folders when a
 * folder question waits).
 */
export function PageAccessLine({
  summary,
  onOpen,
}: {
  summary: PageAccessSummary;
  onOpen(target: PageAccessTarget): void;
}) {
  return (
    <button
      type="button"
      className="page-access-line"
      aria-label={summary.label}
      title="Open Page settings"
      onClick={() => onOpen(summary.target)}
    >
      <span>
        <span className="page-access-key">Websites:</span> {summary.websites}
      </span>
      {summary.allowed ? <span className="page-access-chip">{summary.allowed} allowed</span> : null}
      <span className="page-access-sep" aria-hidden="true">
        ·
      </span>
      <span>
        <span className="page-access-key">Folders:</span> {summary.folders}
      </span>
      {summary.waiting ? (
        <>
          <span className="page-access-sep" aria-hidden="true">
            ·
          </span>
          <span className="page-access-waiting">1 waiting for you</span>
        </>
      ) : null}
    </button>
  );
}
