import { PAGE_ATTACHMENTS_MAX, type PageAttachment } from "@kith/contracts";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { api, errorMessage, pageAttachmentUrl } from "../api.js";

/** What the file pickers offer: what Kith takes (PNG, JPEG, text, PDF). */
const ACCEPT = "image/png,image/jpeg,text/*,application/pdf,.md,.csv,.json,.log";

/** A size as people read it: 214 KB, 1.2 MB. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isImage(file: Pick<PageAttachment, "mediaType">): boolean {
  return file.mediaType === "image/png" || file.mediaType === "image/jpeg";
}

/** The line under a file's name: its kind and size. */
export function attachmentHint(file: PageAttachment): string {
  const kind = isImage(file) ? "Image" : file.mediaType === "application/pdf" ? "PDF" : "Text";
  return `${kind} · ${formatBytes(file.bytes)}`;
}

/**
 * The files attached to a message (sent, or waiting to be sent): a thumbnail for an image, the
 * name, the kind and size; ✕ to remove one that is not sent yet. `pageId` null: uploaded before
 * the page exists.
 */
export function PageAttachmentCards({
  pageId,
  items,
  onRemove,
}: {
  pageId: string | null;
  items: readonly PageAttachment[];
  onRemove?: ((id: string) => void) | undefined;
}) {
  if (!items.length) return null;
  return (
    <ul className="page-atts" aria-label="Attachments">
      {items.map((file) => {
        const href = pageAttachmentUrl(pageId, file.id);
        return (
          <li className="page-att" key={file.id}>
            <a className="page-att-link" href={href} download={file.name} title={file.name}>
              {isImage(file) ? (
                <img className="page-att-thumb" src={href} alt="" loading="lazy" />
              ) : (
                <span className="page-att-thumb page-att-badge" aria-hidden="true">
                  {file.mediaType === "application/pdf" ? "PDF" : "TXT"}
                </span>
              )}
              <span className="page-att-text">
                <b className="attachment-name">{file.name}</b>
                <span className="pages-hint">{attachmentHint(file)}</span>
              </span>
            </a>
            {onRemove ? (
              <button
                type="button"
                className="ghost page-att-remove"
                aria-label={`Remove ${file.name}`}
                onClick={() => onRemove(file.id)}
              >
                ✕
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Uploads for one message: what is attached, what is uploading, and what failed. */
export interface PageUploads {
  items: PageAttachment[];
  uploading: string | null;
  problem: string | null;
  add(files: File[]): void;
  remove(id: string): void;
  /** After the message was sent: the files went with it. */
  clear(sent: readonly string[]): void;
  dismiss(): void;
}

/** Uploads files for a page's next message (`pageId` null: for a page not made yet). */
export function usePageUploads(
  pageId: string | null,
  /** Files already uploaded, as a resumed New page draft has them. */
  initial: readonly PageAttachment[] = [],
): PageUploads {
  const [items, setItems] = useState<PageAttachment[]>(() => [...initial]);
  const [uploading, setUploading] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Another page opened here: its own files, none of the last page's.
  const [owner, setOwner] = useState(pageId);
  if (owner !== pageId) {
    setOwner(pageId);
    setItems([]);
    setProblem(null);
  }
  const busy = useRef(false);
  const count = useRef(0);
  count.current = items.length;
  const add = useCallback(
    (files: File[]) => {
      if (!files.length || busy.current) return;
      const room = Math.max(0, PAGE_ATTACHMENTS_MAX - count.current);
      setProblem(
        files.length > room
          ? `A message can have up to ${PAGE_ATTACHMENTS_MAX} attachments.`
          : null,
      );
      if (!room) return;
      busy.current = true;
      void (async () => {
        try {
          for (const file of files.slice(0, room)) {
            setUploading(file.name);
            try {
              const stored = await api.uploadPageAttachment(pageId, file);
              setItems((current) => [...current, stored]);
            } catch (error) {
              setProblem(`${file.name} · ${errorMessage(error)}`);
              break;
            }
          }
        } finally {
          busy.current = false;
          setUploading(null);
        }
      })();
    },
    [pageId],
  );
  return {
    items,
    uploading,
    problem,
    add,
    remove: (id) => {
      setItems((current) => current.filter((item) => item.id !== id));
      void api.discardPageAttachment(pageId, id).catch(() => {});
    },
    clear: (sent) => setItems((current) => current.filter((item) => !sent.includes(item.id))),
    dismiss: () => setProblem(null),
  };
}

/** The files a drop or a paste carries, if any. */
export function droppedFiles(transfer: DataTransfer | null): File[] {
  return transfer ? Array.from(transfer.files) : [];
}

/** A hidden file picker opened by its child button. */
function FilePicker({
  onFiles,
  children,
}: {
  onFiles(files: File[]): void;
  children: (open: () => void) => ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        hidden
        ref={input}
        type="file"
        multiple
        accept={ACCEPT}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          onFiles(files);
        }}
      />
      {children(() => input.current?.click())}
    </>
  );
}

/** Uploading, or why an upload failed. */
export function UploadStatus({ uploads }: { uploads: PageUploads }) {
  return (
    <>
      {uploads.uploading ? (
        <p className="muted small" role="status">
          Uploading {uploads.uploading}…
        </p>
      ) : null}
      {uploads.problem ? (
        <div className="row small page-att-problem" role="alert">
          <span>{uploads.problem}</span>
          <button type="button" className="ghost" onClick={uploads.dismiss}>
            Dismiss
          </button>
        </div>
      ) : null}
    </>
  );
}

/**
 * The create screen's attachments, inside the request card: the files, then the drop zone (drop,
 * paste a screenshot, or browse).
 */
export function PageAttachmentDrop({
  uploads,
  disabled = false,
}: {
  uploads: PageUploads;
  disabled?: boolean;
}) {
  return (
    <fieldset
      aria-label="Attach files"
      className="pages-drop"
      onDragOver={(event) => {
        if (!disabled && event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        const files = droppedFiles(event.dataTransfer);
        if (!files.length) return;
        event.preventDefault();
        if (!disabled) uploads.add(files);
      }}
    >
      <PageAttachmentCards pageId={null} items={uploads.items} onRemove={uploads.remove} />
      <div className="pages-dz">
        <FilePicker onFiles={uploads.add}>
          {(open) => (
            <>
              ＋ Attach files · drop or paste here ·{" "}
              <button
                type="button"
                className="link"
                disabled={disabled || Boolean(uploads.uploading)}
                onClick={open}
              >
                browse
              </button>
            </>
          )}
        </FilePicker>
        <div className="pages-hint">
          Copied into Kith and kept with this page · PNG, JPEG, text or PDF · images need a model
          that can see them
        </div>
      </div>
      <UploadStatus uploads={uploads} />
    </fieldset>
  );
}

/** The Chat composer's 📎: attach a file (a screenshot can be pasted into the box too). */
export function AttachButton({
  onFiles,
  disabled = false,
}: {
  onFiles(files: File[]): void;
  disabled?: boolean;
}) {
  return (
    <FilePicker onFiles={onFiles}>
      {(open) => (
        <button
          type="button"
          className="small page-attach-button"
          title="Attach a file or paste a screenshot"
          aria-label="Attach a file"
          disabled={disabled}
          onClick={open}
        >
          📎
        </button>
      )}
    </FilePicker>
  );
}
