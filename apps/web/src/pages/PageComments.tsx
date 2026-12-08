import { PAGE_COMMENT_MAX, type PagePart } from "@kith/contracts";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { type FrameStore, useFrameState } from "./frameStore.js";
import {
  type PageComment,
  type PageScreenActions,
  PENDING_MAX,
  type PendingComment,
  quoteLength,
} from "./PageView.js";
import {
  type Box,
  clampRect,
  MARKER_SIZE,
  markerSpots,
  partName,
  placeFloating,
  type Side,
  sendCommentsLabel,
  visibleArea,
} from "./pageOverlay.js";

/**
 * What the user chose in the page, with its section's heading (the page's text). Where it is
 * lives in the frame store.
 */
export interface FrameSelection {
  part: PagePart;
  title: string | null;
}

const EMPTY: Box = { x: 0, y: 0, width: 0, height: 0 };

/**
 * The part of the frame the user sees, followed as Kith's window scrolls or resizes and as the
 * frame's box changes size. Before it is measured (or with no window) it is empty.
 */
function useVisibleArea(wrap: RefObject<HTMLElement | null>): Box {
  const [area, setArea] = useState<Box>(EMPTY);
  useLayoutEffect(() => {
    const element = wrap.current;
    if (!element) return;
    const measure = () => {
      const next = visibleArea(element.getBoundingClientRect(), {
        width: window.innerWidth,
        height: window.innerHeight,
      });
      setArea((current) =>
        current.x === next.x &&
        current.y === next.y &&
        current.width === next.width &&
        current.height === next.height
          ? current
          : next,
      );
    };
    measure();
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => {
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [wrap]);
  return area;
}

/**
 * A control floating over the frame beside `anchor`, placed (once measured) on the first side
 * of `order` where it fits, never outside the visible part of the frame.
 */
function Floating({
  anchor,
  area,
  order,
  className,
  label,
  dialog = false,
  children,
}: {
  anchor: Box | null;
  area: Box;
  order: readonly Side[];
  className: string;
  label?: string;
  /** The editor is a dialog; the Ask Kith button is just a button. */
  dialog?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const next = { width: element.offsetWidth, height: element.offsetHeight };
      setSize((current) =>
        current && current.width === next.width && current.height === next.height ? current : next,
      );
    };
    measure();
    // Re-placed when it changes size by itself (the user resizes the textarea).
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, []);
  const spot = size && area.width > 0 ? placeFloating(anchor, size, area, order) : null;
  return (
    <div
      ref={ref}
      className={`page-float ${className}`}
      {...(dialog ? { role: "dialog", "aria-label": label } : {})}
      data-side={spot?.side}
      // Until measured it is invisible but focusable (the editor takes focus as it opens).
      style={spot ? { left: spot.x, top: spot.y } : { left: 0, top: 0, opacity: 0 }}
    >
      {children}
    </div>
  );
}

const Sparkle = () => (
  <svg className="page-sparkle" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
    <path
      d="M6 1.5 7.2 5 10.5 6.2 7.2 7.4 6 10.9 4.8 7.4 1.5 6.2 4.8 5zM12 9l.6 1.7 1.7.6-1.7.6L12 13.6l-.6-1.7-1.7-.6 1.7-.6z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Kith's layer over the page frame, in Kith's own document (the page cannot reach it): the Ask
 * Kith button beside a selection, the editor, the numbered markers of pending comments and the
 * brief outline of a revealed one. Only its controls take the pointer; the page underneath keeps
 * its layout and scroll.
 */
export function FrameOverlay({
  store,
  selection,
  comment,
  pending,
  shown,
  busy,
  canComment,
  actions,
}: {
  store: FrameStore;
  selection: FrameSelection | null;
  comment: PageComment | null;
  pending: PendingComment[];
  shown: number;
  busy: boolean;
  canComment: boolean;
  actions: PageScreenActions;
}) {
  const { selection: selectionRect, editor, anchors, flash } = useFrameState(store);
  // The layer covers the frame exactly: its box is the frame's.
  const layer = useRef<HTMLDivElement | null>(null);
  const area = useVisibleArea(layer);
  // The editor stays where it opened (the page cannot move it under the user's pointer).
  const editorAnchor = clampRect(editor, area);
  const rect = selectionRect === "none" ? null : selectionRect;
  const selectionBox = clampRect(rect, area);
  const flashBox = flash !== null ? clampRect(anchors.get(flash) ?? null, area) : null;
  // The button shows only beside its selection, in view: never floating away from it. (Before
  // the layer is measured, e.g. rendered on a server, it is drawn unplaced.)
  const showButton =
    canComment &&
    comment === null &&
    selection !== null &&
    rect !== null &&
    (area.width === 0 || selectionBox !== null);
  return (
    <div className="page-overlay" ref={layer}>
      {markerSpots(pending, shown, anchors, area).map((spot) => (
        <button
          key={spot.id}
          type="button"
          className={`page-marker${flash === spot.n ? " on" : ""}`}
          style={{ left: spot.x, top: spot.y, width: MARKER_SIZE, height: MARKER_SIZE }}
          aria-label={`Pending comment ${spot.n}: show it`}
          onClick={() => actions.revealPending(spot.id, "marker")}
        >
          {spot.n}
        </button>
      ))}
      {flashBox ? (
        <div
          className="page-flash"
          style={{
            left: flashBox.x - 3,
            top: flashBox.y - 3,
            width: flashBox.width + 6,
            height: flashBox.height + 6,
          }}
        />
      ) : null}
      {showButton ? (
        <Floating
          anchor={selectionBox}
          area={area}
          order={["above", "below", "right", "left"]}
          className="page-ask-button"
        >
          <button type="button" onClick={actions.askKith}>
            <Sparkle /> Ask Kith
          </button>
        </Floating>
      ) : null}
      {comment ? (
        <Floating
          anchor={editorAnchor}
          area={area}
          order={["right", "left", "below", "above"]}
          className="page-ask"
          label="Ask Kith"
          dialog
        >
          <AskEditor
            comment={comment}
            busy={busy}
            full={pending.length >= PENDING_MAX}
            actions={actions}
          />
        </Floating>
      ) : null}
    </div>
  );
}

/**
 * The editor for a message on the chosen part: Add to list keeps it as a pending comment, Send
 * now sends it alone. Editing a pending comment: Save, or Send now (sends that one).
 */
export function AskEditor({
  comment,
  busy,
  full,
  actions,
}: {
  comment: PageComment;
  busy: boolean;
  /** The pending list holds as many comments as one message can carry. */
  full: boolean;
  actions: PageScreenActions;
}) {
  const field = useRef<HTMLTextAreaElement | null>(null);
  // Focus moves to the editor once, when it opens; a new part later does not take it.
  useEffect(() => field.current?.focus(), []);
  const empty = !comment.text.trim();
  const editing = comment.editId !== undefined;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      actions.cancelComment();
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!empty && !busy) actions.sendComment();
    }
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape anywhere in the editor closes it
    <div className="page-ask-body" onKeyDown={onKeyDown}>
      <div className="page-ask-head">
        <span className="page-ask-title">
          <Sparkle /> Ask Kith
        </span>
        <button
          type="button"
          className="ghost page-ask-close"
          aria-label="Close"
          onClick={actions.cancelComment}
        >
          ✕
        </button>
      </div>
      <div className="page-ask-where muted">
        Selected content · {partName(comment.part, comment.title)}
        {/* A long quote rides along with the message: its length shows. */}
        {quoteLength(comment.part.text) ? (
          <span className="quote-length"> · {quoteLength(comment.part.text)}</span>
        ) : null}
      </div>
      <blockquote className="page-ask-quote" title={comment.part.text}>
        <span className="page-ask-quote-text">“{comment.part.text}”</span>
      </blockquote>
      <textarea
        ref={field}
        aria-label="Your message"
        placeholder="Ask a question or request a change..."
        value={comment.text}
        maxLength={PAGE_COMMENT_MAX}
        onChange={(event) => actions.setComment(event.target.value)}
      />
      <div className="page-ask-actions">
        <button
          type="button"
          disabled={empty || (!editing && full)}
          title={
            !editing && full
              ? `The list holds ${PENDING_MAX} comments: send them first.`
              : undefined
          }
          onClick={actions.addComment}
        >
          {editing ? "Save" : "Add to list"}
        </button>
        <button
          type="button"
          className="primary"
          disabled={empty || busy}
          title="Ctrl+Enter"
          onClick={actions.sendComment}
        >
          Send now
        </button>
      </div>
    </div>
  );
}

/**
 * The comments waiting to be sent together, numbered as their markers. Above the Chat's
 * composer (which sends them); with its own note and Send where there is no composer (a task's
 * page). It is bounded and scrolls inside.
 */
export function PendingComments({
  pending,
  shown,
  store,
  busy,
  actions,
  note,
}: {
  pending: PendingComment[];
  shown: number | null;
  /** Only the highlight of the comment being revealed comes from here. */
  store: FrameStore;
  busy: boolean;
  actions: PageScreenActions;
  /** Where there is no composer: the general note, with a Send button. */
  note?: string;
}) {
  const [open, setOpen] = useState(true);
  const { flash } = useFrameState(store);
  if (!pending.length) return null;
  return (
    <section className="page-pending" aria-label="Pending comments">
      <button
        type="button"
        className="page-pending-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span>Pending comments ({pending.length})</span>
        <span className="page-pending-chevron" aria-hidden="true">
          {open ? "⌃" : "⌄"}
        </span>
      </button>
      {open ? (
        <ol className="page-pending-list">
          {pending.map((item, index) => (
            <PendingRow
              key={item.id}
              item={item}
              n={index + 1}
              shown={shown}
              on={flash === index + 1}
              busy={busy}
              actions={actions}
            />
          ))}
        </ol>
      ) : null}
      {note !== undefined ? (
        <div className="page-pending-bar">
          <input
            aria-label="General note"
            placeholder="Add a general instruction (optional)..."
            value={note}
            maxLength={PAGE_COMMENT_MAX}
            onChange={(event) => actions.setNote(event.target.value)}
          />
          <button type="button" className="primary" disabled={busy} onClick={actions.sendPending}>
            {sendCommentsLabel(pending.length)}
          </button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * One pending comment: its number, where it is, its words; go to, edit, remove. Edit opens the
 * floating editor at its part when the part is in view, else edits here. While the list is
 * being sent (`busy`) it cannot change: the change would be lost with the sent item.
 */
function PendingRow({
  item,
  n,
  shown,
  on,
  busy,
  actions,
}: {
  item: PendingComment;
  n: number;
  shown: number | null;
  on: boolean;
  busy: boolean;
  actions: PageScreenActions;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const save = () => {
    if (editing !== null) actions.editPending(item.id, editing);
    setEditing(null);
  };
  const other = item.part.version !== shown;
  return (
    <li className={`page-pending-item${on ? " on" : ""}`} data-pending-id={item.id}>
      <span className="page-pending-n">{n}</span>
      <div className="page-pending-text">
        <div className="page-pending-where" title={`v${item.part.version}: “${item.part.text}”`}>
          {partName(item.part, item.title)}
          {other ? <span className="muted"> · v{item.part.version}</span> : null}
        </div>
        {editing === null ? (
          <p className="page-pending-comment">{item.comment}</p>
        ) : (
          <div className="page-pending-edit">
            <textarea
              aria-label="Edit comment"
              value={editing}
              maxLength={PAGE_COMMENT_MAX}
              onChange={(event) => setEditing(event.target.value)}
            />
            <div className="row">
              <button type="button" disabled={busy || !editing.trim()} onClick={save}>
                Save
              </button>
              <button type="button" className="ghost" onClick={() => setEditing(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
      <div className="page-pending-actions">
        <button
          type="button"
          className="ghost"
          aria-label={`Go to comment ${n}`}
          title="Go to"
          onClick={() => actions.revealPending(item.id, "list")}
        >
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <g fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="8" cy="8" r="4.5" />
              <path d="M8 1v3M8 12v3M1 8h3M12 8h3" />
            </g>
          </svg>
        </button>
        <button
          type="button"
          className="ghost"
          aria-label={`Edit comment ${n}`}
          title="Edit"
          disabled={busy}
          // The floating editor at its part when the part is in view; else edited here.
          onClick={() => {
            if (actions.openPending(item.id) === "inline") setEditing(item.comment);
          }}
        >
          ✎
        </button>
        <button
          type="button"
          className="ghost"
          aria-label={`Remove comment ${n}`}
          title="Remove"
          disabled={busy}
          onClick={() => actions.removePending(item.id)}
        >
          ✕
        </button>
      </div>
    </li>
  );
}
