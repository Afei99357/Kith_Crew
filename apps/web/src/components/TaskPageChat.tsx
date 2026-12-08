import {
  type TaskPageCard,
  TaskPageCardSchema,
  type TaskPageComments,
  TaskPageCommentsSchema,
} from "@kith/contracts";
import { CommentParts, commentsNote } from "../pages/PageView.js";
import { ChatBubble, ChatText } from "./chat/ChatBubble.js";

/** A `page_card` message's card, or null when its payload is not one. */
export function pageCardOf(payload: Record<string, unknown>): TaskPageCard | null {
  const card = TaskPageCardSchema.safeParse(payload);
  return card.success ? card.data : null;
}

/** The comments on one of the task's pages a user message carries, or null. */
export function pageCommentsOf(payload: Record<string, unknown>): TaskPageComments | null {
  const comments = TaskPageCommentsSchema.safeParse(payload.pageComments);
  return comments.success ? comments.data : null;
}

/** "Page · v2 · what changed": the card's second line (agent text, shown as text). */
export function pageCardLine(card: TaskPageCard): string {
  return ["Page", `v${card.version}`, card.whatChanged].filter(Boolean).join(" · ");
}

/**
 * A new version of a page the task's agents made, in the task's Chat: its title, version and
 * what changed, and Open, which shows it in the task's Pages tab.
 */
export function TaskPageCardView({
  id,
  card,
  time,
  onOpen,
}: {
  id: string;
  card: TaskPageCard;
  time: string;
  onOpen(pageId: string, version: number): void;
}) {
  return (
    <ChatBubble
      from="system"
      id={id}
      meta={
        <>
          <span className="badge badge-info">page</span>
          <span className="muted small">{time}</span>
        </>
      }
    >
      <div className="task-page-card">
        <strong className="task-page-card-title">❏ {card.title}</strong>
        <span className="muted small">{pageCardLine(card)}</span>
        <button
          type="button"
          className="link small"
          onClick={() => onOpen(card.pageId, card.version)}
        >
          Open in Pages tab ›
        </button>
      </div>
    </ChatBubble>
  );
}

/**
 * A user message with comments on one of the task's pages: each quote with its comment, then the
 * user's note (the message's own text is the summary Kith stored for lists).
 */
export function TaskPageCommentsBody({ comments }: { comments: TaskPageComments }) {
  const note = commentsNote(comments.note, comments.parts);
  return (
    <>
      <CommentParts parts={comments.parts} />
      {note ? <ChatText>{note}</ChatText> : null}
    </>
  );
}
