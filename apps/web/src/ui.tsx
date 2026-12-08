import type { NeedItem, TaskStatus } from "@kith/contracts";
import { reasonHead } from "@kith/contracts";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { InstructionText } from "./components/InstructionText.js";

/** `label` replaces the status name, e.g. "changes kept" for an in-place task that is done. */
export function StatusBadge({ status, label }: { status: TaskStatus | string; label?: string }) {
  const tone =
    status === "running" || status === "preparing"
      ? "info"
      : status === "needs_attention" || status === "merge_conflict"
        ? "warn"
        : status === "failed" || status === "interrupted"
          ? "danger"
          : ["done", "awaiting_review"].includes(status)
            ? "ok"
            : "muted";
  const text = label ?? (status === "draft" ? "not started" : status.replaceAll("_", " "));
  return <span className={`badge badge-${tone}`}>{text}</span>;
}

/** The short part of a hold reason, for a badge: "Waiting for an OpenCode session". */
export const heldLabel = (reason: string) => reasonHead(reason);

/**
 * A task's status as you need to know it: a task that is paused on your permission or answer
 * shows "Waiting for you", even while its run is technically still running.
 */
export function TaskStatusBadge({
  status,
  needs,
  held,
  onOpen,
  label,
}: {
  status: TaskStatus | string;
  label?: string;
  /** The task's "needs you" items (the server's list); any makes it "Waiting for you". */
  needs?: NeedItem[];
  /** Why Kith is holding the task back (e.g. no free provider session), if it is. */
  held?: string | null;
  onOpen?: () => void;
}) {
  const waiting = Boolean(needs?.length);
  const text = !needs?.length
    ? ""
    : needs.length > 1
      ? `Waiting for you (${needs.length})`
      : needs[0]!.kind === "review"
        ? "Waiting for you · review"
        : "Waiting for you";
  if (!waiting && held)
    return (
      <span className="badge badge-muted" title={held}>
        {heldLabel(held)}
      </span>
    );
  if (!waiting) return <StatusBadge status={status} label={label} />;
  return onOpen ? (
    <button type="button" className="badge badge-warn badge-button" onClick={onOpen}>
      {text}
    </button>
  ) : (
    <span className="badge badge-warn">{text}</span>
  );
}

export function Panel({
  title,
  actions,
  children,
  className = "",
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      {(title || actions) && (
        <div className="panel-head">
          {title ? <h2>{title}</h2> : <span />}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function ErrorText({ error, onDismiss }: { error: string | null; onDismiss?: () => void }) {
  if (!error) return null;
  return (
    <div className="error-text" role="alert">
      <div className="error-message">
        <InstructionText text={error} />
      </div>
      {onDismiss ? (
        <button
          type="button"
          className="error-dismiss"
          aria-label="Dismiss error"
          onClick={onDismiss}
        >
          ×
        </button>
      ) : null}
    </div>
  );
}

/**
 * A labelled form control. Use `group` when the field holds several controls (checkbox lists,
 * a select plus an input): a wrapping <label> forwards clicks on its text or empty space to its
 * first control, which silently toggles the first checkbox.
 */
export function Field({
  label,
  children,
  hint,
  group = false,
  tag,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  group?: boolean;
  /** Small marker after the label, e.g. where the value comes from. */
  tag?: ReactNode;
}) {
  if (group)
    return (
      <fieldset className="field field-group" aria-label={label}>
        <span>
          {label}
          {tag}
        </span>
        {children}
        {hint ? <small className="muted">{hint}</small> : null}
      </fieldset>
    );
  return (
    <label className="field">
      <span>
        {label}
        {tag}
      </span>
      {children}
      {hint ? <small className="muted">{hint}</small> : null}
    </label>
  );
}

/** Fields focus can start in; buttons are left out so Enter never confirms an action by itself. */
const FIELDS =
  'input:not([disabled]):not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])';

export function Modal({
  title,
  children,
  onClose,
  wide,
  dismissible,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  /** Close on a click outside the window or on Esc (for read-only windows, not forms). */
  dismissible?: boolean;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // Focus moves into the window when it opens (unless its content already took it), so typing
  // and Esc work at once: to its first field, else the window itself.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.contains(document.activeElement)) return;
    (dialog.querySelector<HTMLElement>(FIELDS) ?? dialog).focus();
  }, []);
  useEffect(() => {
    if (!dismissible) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dismissible, onClose]);
  const dialog = (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Esc closes it; the click is a mouse shortcut
    // biome-ignore lint/a11y/noStaticElementInteractions: the backdrop only closes the window
    <div
      className="modal-backdrop"
      onClick={
        dismissible
          ? (event) => {
              if (event.target === event.currentTarget) onClose();
            }
          : undefined
      }
    >
      <div
        className={`modal ${wide ? "modal-wide" : ""}`}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        ref={dialogRef}
        aria-label={title}
      >
        <div className="panel-head">
          <h2>{title}</h2>
          <button type="button" className="ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
  // Drawn at the top of the page, not inside what opened it: a faded or clipped parent (a
  // waiting step's row) would otherwise fade the window and let the page show through.
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}

export function formatTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export function bytes(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function truncate(value: string, length = 120): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}
