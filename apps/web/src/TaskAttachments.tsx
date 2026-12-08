import {
  type RuntimeInventory,
  type RuntimeSelection,
  supportsTaskAttachmentImages,
  type TaskAttachment,
  TaskAttachmentSchema,
} from "@kith/contracts";
import { type ReactNode, useId, useRef, useState } from "react";
import { api, errorMessage } from "./api.js";
import { UiIcon } from "./components/Icons.js";

export function messageAttachments(payload: Record<string, unknown>): TaskAttachment[] {
  const result = TaskAttachmentSchema.array().safeParse(payload.attachments);
  return result.success ? result.data : [];
}

export function attachmentRequest(items: readonly TaskAttachment[]) {
  return {
    attachmentIds: items.map((file) => file.id),
    attachmentPages: Object.fromEntries(
      items.flatMap((file) => (file.page === undefined ? [] : [[file.id, file.page]])),
    ),
  };
}

export function AttachmentCapability({
  items,
  selection,
  inventory,
}: {
  items: readonly TaskAttachment[];
  selection: RuntimeSelection;
  inventory: RuntimeInventory | null | undefined;
}) {
  if (
    supportsTaskAttachmentImages(
      selection,
      inventory?.runtimes.flatMap((entry) => entry.models) ?? [],
    )
  )
    return null;
  const images = items.some((item) => item.mediaType.startsWith("image/"));
  const pdfs = items.some((item) => item.mediaType === "application/pdf");
  if (!images && !pdfs) return null;
  return (
    <p className="small muted" role="status">
      {images
        ? "This lead’s image support is unavailable. Image files can still be saved here."
        : ""}
      {images && pdfs ? " " : ""}
      {pdfs
        ? "This lead can use selectable PDF text. Scans and diagrams require a lead with image support."
        : ""}
    </p>
  );
}

export function AttachmentList({
  items,
  projectId,
  taskId,
  remove,
}: {
  items: readonly TaskAttachment[];
  projectId?: string;
  taskId?: string | undefined;
  remove?: ((id: string) => void) | undefined;
}) {
  if (!items.length) return null;
  return (
    <ul className="task-attachments" aria-label="Attachments">
      {items.map((file) => {
        const scope = taskId ? `tasks/${taskId}` : `projects/${projectId}`;
        const href = `/api/${scope}/attachments/${file.id}`;
        const query = taskId && projectId ? "staged=1&" : "";
        const download = query ? `${href}?staged=1` : href;
        return (
          <li key={file.id}>
            <a href={download} download={file.name} title={file.name}>
              {file.mediaType.startsWith("image/") ? (
                <img src={`${href}?${query}preview=image`} alt="" loading="lazy" />
              ) : (
                <UiIcon name="file" size={15} />
              )}
              <span className="attachment-name">{file.name}</span>
              {file.page && !remove ? <span>· Page {file.page}</span> : null}
            </a>
            {remove ? (
              <button
                type="button"
                className="ghost"
                aria-label={`Remove ${file.name}`}
                onClick={() => remove(file.id)}
              >
                <span aria-hidden="true">×</span>
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function AttachmentPicker({
  projectId,
  taskId,
  items,
  disabled,
  onChange,
  onUpload,
  children,
}: {
  projectId: string;
  taskId?: string | undefined;
  items: TaskAttachment[];
  disabled?: boolean | undefined;
  onChange: (update: (items: TaskAttachment[]) => TaskAttachment[]) => void;
  onUpload: (delta: number) => void;
  children: ReactNode;
}) {
  const inputId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const uploading = useRef(false);
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ file: File; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const pdfs = items.filter((file) => file.mediaType === "application/pdf");
  const add = async (files: File[]) => {
    if (!files.length || !projectId || disabled || uploading.current) return;
    const remaining = Math.max(0, 8 - items.length);
    setNotice(files.length > remaining ? "A message can have up to eight attachments." : null);
    if (!remaining) return;
    uploading.current = true;
    onUpload(1);
    setFailed(null);
    try {
      for (const file of files.slice(0, remaining)) {
        setPending(file.name);
        try {
          const result = await api.uploadAttachment(projectId, file);
          onChange((current) => [...current, result]);
        } catch (error) {
          setFailed({ file, message: errorMessage(error) });
          break;
        }
      }
    } finally {
      uploading.current = false;
      setPending(null);
      onUpload(-1);
    }
  };

  return (
    <fieldset
      aria-label="Message and attachments"
      className="attachment-picker"
      onDragOver={(event) => {
        if (!disabled && event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        const files = Array.from(event.dataTransfer.files);
        if (!files.length) return;
        event.preventDefault();
        void add(files);
      }}
      onPaste={(event) => {
        if (disabled || !event.clipboardData.files.length) return;
        event.preventDefault();
        void add(Array.from(event.clipboardData.files));
      }}
    >
      {children}
      <AttachmentList
        items={items}
        projectId={projectId}
        taskId={taskId}
        remove={
          disabled
            ? undefined
            : (id) => {
                onChange((current) => current.filter((item) => item.id !== id));
                if (!taskId) void api.discardAttachment(projectId, id).catch(() => {});
              }
        }
      />
      {!disabled
        ? pdfs.map((file) => (
            <label key={file.id} className="row small attachment-page">
              <span>Start page</span>
              {pdfs.length > 1 ? (
                <span className="attachment-name" title={file.name}>
                  {file.name}
                </span>
              ) : null}
              <input
                type="number"
                aria-label={`Start page for ${file.name}`}
                min={1}
                max={10000}
                placeholder="1"
                value={file.page ?? ""}
                onChange={(event) => {
                  const value = event.currentTarget.valueAsNumber;
                  const page =
                    Number.isInteger(value) && value >= 1 && value <= 10000 ? value : undefined;
                  onChange((current) =>
                    current.map((item) => (item.id === file.id ? { ...item, page } : item)),
                  );
                }}
              />
            </label>
          ))
        : null}
      {!disabled ? (
        <div className="row attachment-controls">
          <input
            hidden
            id={inputId}
            ref={fileInput}
            type="file"
            multiple
            accept="image/png,image/jpeg,text/*,application/pdf,.md,.log"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              void add(files);
            }}
          />
          <button
            type="button"
            className="ghost"
            onClick={() => fileInput.current?.click()}
            disabled={!projectId || Boolean(pending)}
          >
            <UiIcon name="file" size={15} /> Attach files
          </button>
          <span className="muted small">PNG, JPEG, text, or PDF</span>
        </div>
      ) : null}
      {pending ? (
        <p className="muted small" role="status">
          Uploading {pending}…
        </p>
      ) : null}
      {notice ? (
        <p className="small" role="status">
          {notice}
        </p>
      ) : null}
      {failed ? (
        <div className="row small" role="alert">
          <span>
            {failed.file.name} · {failed.message}
          </span>
          <button
            type="button"
            className="ghost"
            disabled={disabled}
            onClick={() => void add([failed.file])}
          >
            Retry
          </button>
          <button type="button" className="ghost" onClick={() => setFailed(null)}>
            Dismiss
          </button>
        </div>
      ) : null}
    </fieldset>
  );
}
