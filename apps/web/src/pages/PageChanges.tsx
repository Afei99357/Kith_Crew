import type { PageChangesView } from "@kith/contracts";

/**
 * What changed since the version before: each changed section's Markdown as a word diff, shown
 * as text nodes only (the page's words are never markup). Above the frame; the frame is untouched.
 */
export function ChangesPanel({ changes, onClose }: { changes: PageChangesView; onClose(): void }) {
  return (
    <aside className="page-changes" aria-label={`Changes since v${changes.from}`}>
      <div className="page-changes-head">
        <strong>Changes since v{changes.from}</strong>
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>
      {changes.sections.length === 0 && !changes.pageWide ? (
        <p className="muted small">No section changed.</p>
      ) : null}
      {changes.sections.map((section) => (
        <section className="page-changes-section" key={`${section.status}:${section.id}`}>
          <div className="page-changes-title">
            <span>{section.title}</span>
            <span className="badge badge-muted">{section.status}</span>
          </div>
          <div className="page-changes-diff">
            {section.diff.map((part, index) =>
              part.op === "add" ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: parts have no identity of their own
                <ins key={index}>{part.text}</ins>
              ) : part.op === "del" ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: parts have no identity of their own
                <del key={index}>{part.text}</del>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: parts have no identity of their own
                <span key={index}>{part.text}</span>
              ),
            )}
          </div>
        </section>
      ))}
      {changes.pageWide ? <p className="muted small">Page-wide changes outside sections</p> : null}
      {changes.cut ? (
        <p className="muted small">Some sections are too long to compare word by word.</p>
      ) : null}
    </aside>
  );
}
