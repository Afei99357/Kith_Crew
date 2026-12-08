import type { ReactNode } from "react";

export const COMPOSER_HINT = "Enter to send · Shift+Enter for a new line";

/**
 * What a key press in the composer does: Enter sends (once, not again while held, and only while
 * Send is on; otherwise it does nothing), Shift+Enter and Enter while an input method composes a
 * word make a new line as usual.
 */
export function composerKey(
  key: {
    key: string;
    shiftKey: boolean;
    isComposing: boolean;
    repeat: boolean;
  },
  sendable = true,
): "send" | "hold" | "type" {
  if (key.key !== "Enter" || key.shiftKey || key.isComposing) return "type";
  return key.repeat || !sendable ? "hold" : "send";
}

/** The message box under a Chat: the text, a hint, and Send. */
export function ChatComposer({
  value,
  onChange,
  onSend,
  disabled = false,
  busy = false,
  canSend,
  placeholder,
  hint = COMPOSER_HINT,
  before,
  after,
  actions,
  wrap,
  sendLabel = "Send",
}: {
  value: string;
  onChange(value: string): void;
  onSend(): void;
  /** Nothing can be typed or sent. */
  disabled?: boolean;
  /** Something is being sent: typing and Send wait. */
  busy?: boolean;
  /**
   * Whether Send (and Enter) is on. The default looks only at the text (some text, nothing
   * disabled or busy); a screen that can send attachments alone passes its own.
   */
  canSend?: boolean;
  placeholder?: string;
  hint?: ReactNode;
  before?: ReactNode;
  after?: ReactNode;
  /** Buttons before Send, e.g. Stop. */
  actions?: ReactNode;
  /** Wraps the text box, e.g. in a drop zone for attachments. */
  wrap?: (textarea: ReactNode) => ReactNode;
  sendLabel?: string;
}) {
  const sendable = canSend ?? (!disabled && !busy && value.trim().length > 0);
  const textarea = (
    <textarea
      rows={3}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        const action = composerKey(
          {
            key: event.key,
            shiftKey: event.shiftKey,
            isComposing: event.nativeEvent.isComposing,
            repeat: event.repeat,
          },
          sendable,
        );
        if (action === "type") return;
        event.preventDefault();
        if (action === "send") onSend();
      }}
      disabled={busy || disabled}
      placeholder={placeholder}
    />
  );
  return (
    <div className="composer">
      {before}
      {wrap ? wrap(textarea) : textarea}
      {after}
      <div className="row spread">
        <span className="muted small">{hint}</span>
        <div className="row">
          {actions}
          <button type="button" className="primary" disabled={!sendable} onClick={() => onSend()}>
            {sendLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
