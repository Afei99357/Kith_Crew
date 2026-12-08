import type { ReactNode } from "react";

const withClass = (base: string, className?: string) => (className ? `${base} ${className}` : base);

/**
 * One Chat message: your messages and the agents' replies as bubbles, Kith's own notes as an
 * event row. The caller supplies what goes in it (text, attachments, tool calls, thinking);
 * `meta` is the line above (who and when), `status` the line under your message.
 */
export function ChatBubble({
  from,
  meta,
  children,
  status,
  statusReading = false,
  streaming = false,
  quote,
  id,
  className,
}: {
  /** Who wrote it: you, an agent, or Kith itself (an event row rather than a bubble). */
  from: "user" | "assistant" | "system";
  meta: ReactNode;
  children?: ReactNode;
  /** A line under the bubble, e.g. where a queued message stands. */
  status?: ReactNode;
  /** The status line reads as good news (the message is being read). */
  statusReading?: boolean;
  /** Marks a reply still arriving; pair with `ChatText streaming` for the cursor. */
  streaming?: boolean;
  /** What the message answers or points at, shown above its text. */
  quote?: ReactNode;
  /** The element id, so a link can scroll to the message. */
  id?: string;
  className?: string;
}) {
  const head = (
    <>
      <div className="chat-meta">
        {meta}
        {streaming ? <span className="badge badge-info">streaming</span> : null}
      </div>
      {quote ? <div className="chat-quote">{quote}</div> : null}
    </>
  );
  const statusLine = status ? (
    <div className={`chat-status ${statusReading ? "chat-status-reading" : ""}`}>{status}</div>
  ) : null;
  if (from === "system")
    return (
      <div className={withClass("chat-event", className)} id={id}>
        {head}
        {children}
        {statusLine}
      </div>
    );
  if (from === "user")
    return (
      <div className={withClass("chat-row chat-user", className)} id={id}>
        <div className="chat-user-message">
          <div className="chat-bubble">
            {head}
            {children}
          </div>
          {statusLine}
        </div>
      </div>
    );
  return (
    <div className={withClass("chat-row chat-assistant", className)} id={id}>
      <div className="chat-bubble">
        {head}
        {children}
      </div>
      {statusLine}
    </div>
  );
}

/** A message's text; a reply still arriving ends in a blinking cursor. */
export function ChatText({
  children,
  streaming = false,
}: {
  children?: ReactNode;
  streaming?: boolean;
}) {
  return (
    <div className="chat-text">
      {children}
      {streaming ? <span className="cursor">▍</span> : null}
    </div>
  );
}
