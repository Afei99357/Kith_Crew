import { PageIcon } from "../pages/Pages.js";
import type { FolderPlace, LinkedPage, ProjectSuggestionNote } from "./pageImport.js";

/** "Page sections the lead gets": one tick per section, all on after import. */
export function LinkedPageSections({
  linked,
  hint,
  blockKept,
  busy = false,
  onToggle,
}: {
  linked: LinkedPage;
  /** The description is the page's, filled from the page and not edited, and sections are now unticked. */
  hint: boolean;
  /** The description was edited so that Kith could not find the page text in it to update. */
  blockKept: boolean;
  busy?: boolean;
  onToggle: (id: string, on: boolean) => void;
}) {
  const last = linked.ticked.length === 1;
  return (
    <div className="field page-sections">
      <span>
        <strong>Page sections the lead gets</strong>{" "}
        <span className="muted small">all by default</span>
      </span>
      <div className="page-card">
        <span className="page-card-icon" aria-hidden="true">
          <PageIcon />
        </span>
        <div className="stack">
          <small className="muted">
            Untick a section to leave it out, e.g. run only data prep first.
          </small>
          <div className="page-secs">
            {linked.sections.map((section) => {
              const on = linked.ticked.includes(section.id);
              return (
                <label key={section.id} className={on ? "page-sec" : "page-sec off"}>
                  <input
                    type="checkbox"
                    disabled={busy || (on && last)}
                    checked={on}
                    onChange={(event) => onToggle(section.id, event.target.checked)}
                  />
                  {section.title}
                </label>
              );
            })}
          </div>
          {linked.cut ? (
            <small className="warn-text">
              Long page: some text was cut (see page v{linked.version}, section {linked.cut}).
            </small>
          ) : null}
          {hint ? (
            <small className="warn-text">
              The description was filled from the page. Check it still says what you want after
              changing the parts included.
            </small>
          ) : null}
          {blockKept ? (
            <small className="warn-text">
              The page text in the description was changed, so the sections stay as they were.
            </small>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** "Also opens": the page's folders, opened read-only for the task, each with Allow writing. */
export function AlsoOpens({
  folders,
  allowWrite,
  places,
  full,
  onAllowWrite,
}: {
  folders: string[];
  allowWrite: string[];
  places: Record<string, FolderPlace>;
  /** At Full access nothing is fenced: the list only tells the lead which folders matter. */
  full: boolean;
  onAllowWrite: (folder: string, on: boolean) => void;
}) {
  if (folders.length === 0) return null;
  return (
    <div className="also-opens">
      <div>
        <strong>Also opens</strong> <span className="muted small">· folders from the page</span>
      </div>
      <small className="muted">
        {full
          ? "At Full access agents can reach every folder; these tell the lead which folders matter."
          : "Agents can’t see your home folder. These folders are opened for this task in advance, so it won’t stop to ask."}
      </small>
      {folders.map((folder) => {
        const place = places[folder]?.kind ?? "none";
        const allowed = allowWrite.includes(folder);
        return (
          <div key={folder} className="also-folder">
            <span aria-hidden="true">📁</span>
            <code>{folder}</code>
            {place === "missing" ? (
              <span className="folder-tag">no longer exists · skipped</span>
            ) : place === "in-project" ? (
              <span className="folder-tag folder-tag-in">in the project</span>
            ) : (
              <span className="row also-write">
                <span className={allowed ? "folder-tag folder-tag-w" : "folder-tag folder-tag-ro"}>
                  {allowed ? "may write · allowed" : "read-only"}
                </span>
                <label className="small">
                  <input
                    type="checkbox"
                    aria-label={`Allow writing to ${folder}`}
                    checked={allowed}
                    onChange={(event) => onAllowWrite(folder, event.target.checked)}
                  />
                  Allow writing
                </label>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Where the page's folders live, as suggestions: Kith never switches the project by itself.
 * A folder in the chosen project gets a ✓ line instead.
 */
export function ProjectSuggestionNotes({
  notes,
  inProject,
  projectName,
  busy,
  onAdd,
  onSwitch,
  onKeep,
}: {
  notes: ProjectSuggestionNote[];
  /** Page folders inside the chosen project. */
  inProject: string[];
  projectName: string;
  busy: boolean;
  onAdd: (repoRoot: string) => void;
  onSwitch: (projectId: string) => void;
  onKeep: (key: string) => void;
}) {
  return (
    <>
      {notes.map((note) => (
        <div key={note.key} className="page-suggestion" role="status">
          {note.place.kind === "add" ? (
            <span>
              ⚑ The page’s folder <code>{note.folder}</code> is inside the Git repo{" "}
              <code>{note.place.repoRoot}</code>, which isn’t a Kith project yet.
            </span>
          ) : (
            <span>
              ⚑ The page’s folder <code>{note.folder}</code> is in the Kith project{" "}
              <b>{note.place.project.name}</b>.
            </span>
          )}
          <div className="row wrap">
            {note.place.kind === "add" ? (
              <button
                type="button"
                className="small"
                disabled={busy}
                onClick={() => note.place.kind === "add" && onAdd(note.place.repoRoot)}
              >
                {`Add ${note.place.repoRoot} as a project and work there`}
              </button>
            ) : (
              <button
                type="button"
                className="small"
                disabled={busy}
                onClick={() =>
                  note.place.kind === "other-project" && onSwitch(note.place.project.id)
                }
              >
                {`Work in ${note.place.project.name} instead`}
              </button>
            )}
            <button type="button" className="small ghost" onClick={() => onKeep(note.key)}>
              {`Keep ${projectName}`}
            </button>
          </div>
        </div>
      ))}
      {inProject.map((folder) => (
        <div key={folder} className="page-in-project small">
          ✓ Includes the page’s folder <code>{folder}</code>
        </div>
      ))}
    </>
  );
}

/**
 * The page text in the description is no longer whole: Create waits until it is. A stray fence
 * line is named (Put back does not remove it); Put back is offered when the page text changed.
 */
export function PageTextChanged({
  busy,
  issue,
  onPutBack,
}: {
  busy: boolean;
  issue: { stray: boolean; changed: boolean };
  onPutBack: () => void;
}) {
  return (
    <div className="row wrap page-text-changed" role="status">
      {issue.stray ? (
        <span className="warn-text">Remove the extra KITH PAGE TEXT line to create the task.</span>
      ) : null}
      {issue.changed ? (
        <>
          <span className="warn-text">
            The page text in the description was changed. Put it back to create the task.
          </span>
          <button type="button" className="small" disabled={busy} onClick={onPutBack}>
            Put the page text back
          </button>
        </>
      ) : null}
    </div>
  );
}

/** Unlink after the page text was changed: removing it is asked first. */
export function UnlinkPageConfirm({
  onConfirm,
  onCancel,
}: {
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="row wrap page-text-changed" role="alertdialog" aria-label="Unlink the page">
      <span className="warn-text">
        You changed the page text in the description. Unlink removes it, with your changes in it.
      </span>
      <button type="button" className="small danger" onClick={onConfirm}>
        Remove and unlink
      </button>
      <button type="button" className="small ghost" onClick={onCancel}>
        Keep the link
      </button>
    </div>
  );
}
