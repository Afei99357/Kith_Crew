import { describe, expect, it } from "vitest";
import { connectEvents, type EventSourceLike } from "./eventStream.js";

function stream(onEvent: (event: unknown) => void) {
  let source: EventSourceLike | null = null;
  connectEvents({
    open: () => {
      source = {
        onopen: null,
        onerror: null,
        onmessage: null,
        addEventListener: () => {},
        close: () => {},
      };
      return source;
    },
    onEvent,
    onGap: () => {},
    onStatus: () => {},
    schedule: () => {},
  });
  return (data: string) => source!.onmessage!({ data });
}

describe("the live event stream", () => {
  it("ignores data that isn't an event", () => {
    const seen: unknown[] = [];
    const send = stream((event) => seen.push(event));
    expect(() => send("not json")).not.toThrow();
    send(JSON.stringify({ id: 1, type: "task.updated", payload: {} }));
    expect(seen).toHaveLength(1);
  });

  it("does not hide a screen's handler that throws as a malformed event", () => {
    const send = stream(() => {
      throw new Error("handler bug");
    });
    expect(() => send(JSON.stringify({ id: 1, type: "task.updated", payload: {} }))).toThrow(
      "handler bug",
    );
  });
});
