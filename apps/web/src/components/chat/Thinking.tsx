import { useEffect, useRef, useState } from "react";
import { thinkingText } from "../../readable.js";

/**
 * What the agent was thinking while writing a message. Open and following along while the
 * agent works; folded to one line once it finishes. Your own open/close choice wins.
 */
export function Thinking({
  text,
  live,
  folded = false,
}: {
  text: string;
  live: boolean;
  /** Stays closed (unless opened) while the agent only waits for its helpers. */
  folded?: boolean;
}) {
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? (live && !folded);
  const body = useRef<HTMLPreElement>(null);
  const words = text.trim().split(/\s+/).length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow new text while it arrives
  useEffect(() => {
    if (open && live && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [text, open, live]);
  return (
    <div className="chat-thinking">
      <button
        type="button"
        className="link small"
        aria-expanded={open}
        onClick={() => setChoice(!open)}
      >
        {open ? "▾" : "▸"} {live && !folded ? "Thinking…" : "Thinking"} · {words.toLocaleString()}{" "}
        words{folded ? " · waiting for helpers" : ""}
      </button>
      {open ? (
        <pre ref={body} className="chat-thinking-text">
          {thinkingText(text)}
        </pre>
      ) : null}
    </div>
  );
}
