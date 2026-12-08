import type { DraftSummary } from "../draftSignal.js";
import { Modal } from "../ui.js";
import { UiIcon } from "./Icons.js";

/** What the draft is of: a task (New task) or a page (New page). */
export type DraftNoun = "task" | "page";

/** The "Unfinished … draft" row at the top of the Tasks and Pages lists. */
export function DraftCard({
  noun,
  draft,
  onResume,
  onDiscard,
}: {
  noun: DraftNoun;
  draft: DraftSummary;
  onResume: () => void;
  onDiscard: () => void;
}) {
  return (
    <section className="task-draft-card" aria-label={`Unfinished ${noun} draft: ${draft.title}`}>
      <UiIcon name="draft" size={19} />
      <div className="task-draft-card-text">
        <strong>Unfinished {noun} draft</strong>
        <span className="muted">
          {draft.title} · {draft.where}
        </span>
      </div>
      <div className="row task-draft-card-actions">
        <button type="button" className="ghost" onClick={onResume}>
          Resume
        </button>
        <button
          type="button"
          className="ghost"
          aria-label="Discard draft"
          title="Discard draft"
          onClick={onDiscard}
        >
          <UiIcon name="trash" size={16} />
        </button>
      </div>
    </section>
  );
}

/** The editing sign next to Tasks or Pages in the sidebar, with Resume. */
export function SidebarDraft({
  noun,
  draft,
  onResume,
}: {
  noun: DraftNoun;
  draft: DraftSummary;
  onResume: () => void;
}) {
  const label = `Unfinished ${noun} draft`;
  return (
    <details className="sidebar-draft" data-dropdown>
      <summary aria-label={label} title={label}>
        <UiIcon name="draft" size={16} />
      </summary>
      <div className="sidebar-draft-popover">
        <strong>{draft.title}</strong>
        <span className="muted small">{draft.where}</span>
        <button type="button" className="ghost" onClick={onResume}>
          Resume
        </button>
      </div>
    </details>
  );
}

/**
 * New task or New page while a draft is unfinished (`startOver`): Cancel, Resume, or Discard
 * and start over. Without `startOver` (the list's trash button): Cancel or Discard draft.
 */
export function UnfinishedDraftModal({
  noun,
  draft,
  startOver,
  onCancel,
  onResume,
  onDiscard,
}: {
  noun: DraftNoun;
  draft: DraftSummary;
  startOver: boolean;
  onCancel: () => void;
  onResume: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="task-draft-confirmation task-draft-discard">
      <Modal
        title={startOver ? `Unfinished ${noun} draft` : "Discard this draft?"}
        onClose={onCancel}
        dismissible
      >
        <div className="stack">
          <p>
            <strong>{draft.title}</strong> · {draft.where}
          </p>
          <p className="muted">
            {startOver
              ? `Resume your draft or discard it to start a blank ${noun}. Discarding can’t be undone.`
              : "This permanently clears the saved draft. You can’t undo this."}
          </p>
          <div className="row wrap end">
            <button type="button" className="ghost" onClick={onCancel}>
              Cancel
            </button>
            {startOver ? (
              <button type="button" className="primary" onClick={onResume}>
                Resume
              </button>
            ) : null}
            <button
              type="button"
              className={startOver ? "ghost danger" : "danger-fill"}
              onClick={onDiscard}
            >
              {startOver ? "Discard and start over" : "Discard draft"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
