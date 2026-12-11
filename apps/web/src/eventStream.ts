import type { EventEnvelope } from "@kith/contracts";

export interface EventSourceLike {
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((message: { data: string }) => void) | null;
  addEventListener: (type: string, listener: (message: { data: string }) => void) => void;
  close: () => void;
}

/** How long to wait before reconnecting after the stream drops. */
const RECONNECT_MS = 1000;

/**
 * Kith's live event stream. Events are prompts: durable history is read from the paged routes.
 * A dropped connection reconnects from the last event seen (`since=<id>`), never from 0. Anything
 * the stream may have missed is reported as a gap (`onGap`) so pages catch up from their
 * watermark: the server's `warning` (events dropped for a slow consumer) and every reconnect
 * (events may have aged out of retention while disconnected).
 */
export function connectEvents(options: {
  open: (url: string) => EventSourceLike;
  onEvent: (event: EventEnvelope) => void;
  onGap: (reason: "warning" | "reconnect") => void;
  onStatus: (connected: boolean, lastEventId: number) => void;
  schedule?: (fn: () => void, ms: number) => void;
}): () => void {
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  let source: EventSourceLike | null = null;
  let disposed = false;
  let since = 0;
  let connections = 0;
  const connect = () => {
    if (disposed) return;
    const current = options.open(`/api/events?since=${since}`);
    source = current;
    const reconnect = connections++ > 0;
    current.onopen = () => {
      options.onStatus(true, since);
      if (reconnect) options.onGap("reconnect");
    };
    current.onerror = () => {
      options.onStatus(false, since);
      // Reopen ourselves from the last id seen; the browser's own retry would reuse the URL.
      current.close();
      if (source === current) {
        source = null;
        schedule(connect, RECONNECT_MS);
      }
    };
    current.onmessage = (message) => {
      let event: EventEnvelope;
      try {
        event = JSON.parse(message.data) as EventEnvelope;
      } catch {
        return; // not an event: ignored
      }
      if (event.id > since) {
        since = event.id;
        options.onStatus(true, since);
      }
      // A handler that throws is a bug in a screen: it reaches the console, not a silent catch.
      options.onEvent(event);
    };
    current.addEventListener("warning", () => options.onGap("warning"));
  };
  connect();
  return () => {
    disposed = true;
    source?.close();
    source = null;
  };
}
