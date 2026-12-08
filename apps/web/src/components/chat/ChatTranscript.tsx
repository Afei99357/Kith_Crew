import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/** What a screen can tell the transcript from outside, e.g. follow the latest after sending. */
export interface ChatTranscriptControl {
  /** Follow the latest message again (the next one scrolls into view). */
  follow(): void;
  /** Stop following, e.g. before scrolling to an older message. */
  unfollow(): void;
}

/** Whether a finished older-page load ends at once: it resolved to `false` (nothing loaded). */
export function endsLoad(result: unknown): boolean {
  return result === false;
}

/**
 * A Chat's scrolling list of messages. It follows the latest message while you are at the
 * bottom, leaves your place alone while you read older ones (with a Jump to latest control),
 * and asks for the next older page when you scroll near the top, keeping what you read in place.
 */
export function ChatTranscript({
  children,
  onLoadOlder,
  live,
  pinKey,
  followKey,
  visible = true,
  control,
  className,
}: {
  children?: ReactNode;
  /**
   * Asks for the next older page, called near the top. Return nothing when there is no older
   * page. Otherwise return its promise: the load ends when `pinKey` changes (the older messages
   * arrived; your place is kept) or when the promise rejects. If the page may bring nothing,
   * resolve the promise to `false` to end the load at once; any other value waits for `pinKey`.
   */
  onLoadOlder?: () => Promise<unknown> | undefined;
  /** What is happening now, under the messages. */
  live?: ReactNode;
  /**
   * Must change whenever the list of messages changes (pass the messages array itself): the
   * transcript then follows the latest, or offers a jump to it. An empty array (or null or
   * undefined) means there are no messages, so no jump is offered.
   */
  pinKey: unknown;
  /** Changes when the live area does (null: nothing live): followed like a new message. */
  followKey?: unknown;
  /** False while the transcript is hidden (a background tab): no following until it shows. */
  visible?: boolean;
  control?: Ref<ChatTranscriptControl>;
  className?: string;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  /** Set while an older page loads: keeps the reading position and the jump button. */
  const olderLoad = useRef<{ fromBottom: number } | null>(null);
  const [showJump, setShowJump] = useState(false);

  useImperativeHandle(
    control,
    () => ({
      follow: () => {
        pinnedRef.current = true;
        setShowJump(false);
      },
      unfollow: () => {
        pinnedRef.current = false;
      },
    }),
    [],
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior });
  }, []);

  useLayoutEffect(() => {
    const transcript = scrollRef.current;
    if (!transcript || !visible) return;
    // The live work area can grow when a request arrives. Keep the latest message in view
    // when following Chat, and leave the reader's position alone while reading older messages.
    const resize = new ResizeObserver(() => {
      if (pinnedRef.current && !olderLoad.current) scrollToBottom();
    });
    resize.observe(transcript);
    return () => resize.disconnect();
  }, [visible, scrollToBottom]);

  useEffect(() => {
    if (followKey === null || followKey === undefined) return;
    if (!pinnedRef.current || olderLoad.current) return;
    const frame = requestAnimationFrame(() => scrollToBottom());
    return () => cancelAnimationFrame(frame);
  }, [followKey, scrollToBottom]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when older messages arrive
  useLayoutEffect(() => {
    const element = scrollRef.current;
    const older = olderLoad.current;
    if (!older || !element) return;
    // Older messages went in above: keep what you were reading where it was.
    element.scrollTop = element.scrollHeight - older.fromBottom;
  }, [pinKey]);

  useEffect(() => {
    if (olderLoad.current) {
      olderLoad.current = null;
      return;
    }
    if (pinnedRef.current) {
      requestAnimationFrame(() => scrollToBottom());
    } else if (
      pinKey !== null &&
      pinKey !== undefined &&
      !(Array.isArray(pinKey) && !pinKey.length)
    ) {
      setShowJump(true);
    }
  }, [pinKey, scrollToBottom]);

  return (
    <>
      <div
        className={className ? `transcript ${className}` : "transcript"}
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
          const pinned = distance < 80;
          pinnedRef.current = pinned;
          setShowJump(!pinned);
          // Near the top: the next older page loads in place, with no control of its own.
          if (element.scrollTop < 200 && onLoadOlder && !olderLoad.current) {
            olderLoad.current = { fromBottom: element.scrollHeight - element.scrollTop };
            const loading = onLoadOlder();
            if (!loading) olderLoad.current = null;
            else
              loading.then(
                (result) => {
                  if (endsLoad(result)) olderLoad.current = null;
                },
                () => {
                  olderLoad.current = null;
                },
              );
          }
        }}
      >
        {children}
        {live}
      </div>
      {showJump ? (
        <div className="chat-jump">
          <button
            type="button"
            className="jump-latest"
            onClick={() => {
              pinnedRef.current = true;
              setShowJump(false);
              scrollToBottom("smooth");
            }}
          >
            Jump to latest ↓
          </button>
        </div>
      ) : null}
    </>
  );
}
