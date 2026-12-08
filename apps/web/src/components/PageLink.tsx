/**
 * "Linked to page · <title> · v<n>" in the New task dialog, like a linked Linear issue: Open ↗
 * shows the page in a new tab, Unlink ✕ drops the link (the fields stay as they are).
 */
export function PageLink({
  pageId,
  title,
  version,
  onUnlink,
}: {
  pageId: string;
  title: string;
  version: number;
  onUnlink?: () => void;
}) {
  return (
    <div className="linked-page small row spread">
      <span>
        <b>Linked to page</b> · {title} · <b>v{version}</b>
      </span>
      <span className="row">
        <a href={`#page/${encodeURIComponent(pageId)}`} target="_blank" rel="noreferrer">
          Open ↗
        </a>
        {onUnlink ? (
          <button type="button" className="link" onClick={onUnlink}>
            Unlink ✕
          </button>
        ) : null}
      </span>
    </div>
  );
}
