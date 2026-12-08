import type { EventEnvelope } from "@kith/contracts";
import { useEffect, useRef, useState } from "react";
import { connectEvents, type EventSourceLike } from "./eventStream.js";

/**
 * Kith's live events. `onGap` fires when the stream may have missed events (a dropped-events
 * warning, or a reconnect): pages then catch up from their watermark.
 */
export function useKithEvents(
  onEvent: (event: EventEnvelope) => void,
  onGap?: (reason: "warning" | "reconnect") => void,
): {
  connected: boolean;
  lastEventId: number;
} {
  const [connected, setConnected] = useState(false);
  const [lastEventId, setLastEventId] = useState(0);
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;
  const gapRef = useRef(onGap);
  gapRef.current = onGap;

  useEffect(() => {
    const stop = connectEvents({
      open: (url) => new EventSource(url) as unknown as EventSourceLike,
      onEvent: (event) => handlerRef.current(event),
      onGap: (reason) => gapRef.current?.(reason),
      onStatus: (open, id) => {
        setConnected(open);
        setLastEventId(id);
      },
    });
    return () => {
      stop();
      setConnected(false);
    };
  }, []);

  return { connected, lastEventId };
}
