import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatBubble, ChatText } from "./components/chat/ChatBubble.js";
import { ChatComposer, composerKey } from "./components/chat/ChatComposer.js";
import { ChatTranscript, endsLoad } from "./components/chat/ChatTranscript.js";
import { Thinking } from "./components/chat/Thinking.js";

const key = (fields: Partial<Parameters<typeof composerKey>[0]> = {}) => ({
  key: "Enter",
  shiftKey: false,
  isComposing: false,
  repeat: false,
  ...fields,
});

describe("Chat components on their own", () => {
  it("a user bubble shows its quote above the text, then its status line", () => {
    const html = renderToStaticMarkup(
      createElement(
        ChatBubble,
        {
          from: "user",
          id: "m1",
          meta: "You · 9:01",
          quote: "the header",
          status: "✓ Read",
          statusReading: true,
        },
        createElement(ChatText, null, "Make it blue."),
      ),
    );
    expect(html).toBe(
      '<div class="chat-row chat-user" id="m1"><div class="chat-user-message">' +
        '<div class="chat-bubble"><div class="chat-meta">You · 9:01</div>' +
        '<div class="chat-quote">the header</div>' +
        '<div class="chat-text">Make it blue.</div></div>' +
        '<div class="chat-status chat-status-reading">✓ Read</div></div></div>',
    );
  });

  it("a streaming reply carries the badge and the cursor; Kith's notes are event rows", () => {
    const reply = renderToStaticMarkup(
      createElement(
        ChatBubble,
        {
          from: "assistant",
          meta: "Claude",
          streaming: true,
          className: "extra",
        },
        createElement(ChatText, { streaming: true }, "Writing"),
      ),
    );
    expect(reply).toBe(
      '<div class="chat-row chat-assistant extra"><div class="chat-bubble">' +
        '<div class="chat-meta">Claude<span class="badge badge-info">streaming</span></div>' +
        '<div class="chat-text">Writing<span class="cursor">▍</span></div></div></div>',
    );
    const note = renderToStaticMarkup(
      createElement(ChatBubble, { from: "system", meta: "plan" }, "Approved"),
    );
    expect(note).toBe('<div class="chat-event"><div class="chat-meta">plan</div>Approved</div>');
  });

  it("Enter sends once, Shift+Enter and composing type a new line", () => {
    expect(composerKey(key())).toBe("send");
    expect(composerKey(key({ repeat: true }))).toBe("hold");
    expect(composerKey(key({ shiftKey: true }))).toBe("type");
    expect(composerKey(key({ isComposing: true }))).toBe("type");
    expect(composerKey(key({ key: "a" }))).toBe("type");
  });

  it("Enter does nothing while Send is off; Shift+Enter still types", () => {
    expect(composerKey(key(), false)).toBe("hold");
    expect(composerKey(key({ shiftKey: true }), false)).toBe("type");
  });

  it("the composer's Enter calls onSend; Shift+Enter does not", () => {
    const onSend = vi.fn();
    // The textarea's key handler, read from the rendered element tree.
    const composer = ChatComposer({ value: "Hi", onChange: () => {}, onSend });
    const find = (node: unknown): { props: Record<string, unknown> } | null => {
      if (!node || typeof node !== "object") return null;
      const element = node as { type?: unknown; props?: Record<string, unknown> };
      if (element.type === "textarea") return element as { props: Record<string, unknown> };
      const children = element.props?.children;
      for (const child of Array.isArray(children) ? children : [children]) {
        const found = find(child);
        if (found) return found;
      }
      return null;
    };
    const onKeyDown = find(composer)!.props.onKeyDown as (event: unknown) => void;
    const press = (fields: Partial<Parameters<typeof composerKey>[0]>) => {
      const preventDefault = vi.fn();
      const { isComposing, ...rest } = key(fields);
      onKeyDown({ ...rest, nativeEvent: { isComposing }, preventDefault });
      return preventDefault;
    };
    expect(press({ shiftKey: true })).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(press({})).toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("the composer's Enter does not send while Send is off", () => {
    const onSend = vi.fn();
    const composer = ChatComposer({ value: "", onChange: () => {}, onSend });
    const textarea = (
      composer.props.children as Array<{ type?: unknown; props: Record<string, unknown> }>
    ).find((child) => child?.type === "textarea")!;
    const preventDefault = vi.fn();
    (textarea.props.onKeyDown as (event: unknown) => void)({
      key: "Enter",
      shiftKey: false,
      repeat: false,
      nativeEvent: { isComposing: false },
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("the composer renders its hint, actions and Send; Send waits for text", () => {
    const html = (value: string) =>
      renderToStaticMarkup(
        createElement(ChatComposer, {
          value,
          onChange: () => {},
          onSend: () => {},
          placeholder: "Ask about this page…",
          actions: createElement("button", { type: "button" }, "Stop"),
          sendLabel: "Ask",
        }),
      );
    expect(html("")).toBe(
      '<div class="composer"><textarea rows="3" placeholder="Ask about this page…"></textarea>' +
        '<div class="row spread"><span class="muted small">Enter to send · Shift+Enter for a new line</span>' +
        '<div class="row"><button type="button">Stop</button>' +
        '<button type="button" class="primary" disabled="">Ask</button></div></div></div>',
    );
    expect(html("Hi")).toContain('<button type="button" class="primary">Ask</button>');
  });

  it("an older-page load ends at once only when it resolves to false", () => {
    expect(endsLoad(false)).toBe(true);
    for (const value of [undefined, null, true, 0, "", {}]) expect(endsLoad(value)).toBe(false);
  });

  it("the transcript renders its messages, then the live slot", () => {
    const html = renderToStaticMarkup(
      createElement(
        ChatTranscript,
        {
          pinKey: [1],
          live: createElement("div", { className: "chat-now" }, "Working"),
          className: "page-chat",
        },
        createElement("p", null, "First"),
        createElement("p", null, "Second"),
      ),
    );
    expect(html).toBe(
      '<div class="transcript page-chat"><p>First</p><p>Second</p>' +
        '<div class="chat-now">Working</div></div>',
    );
  });

  it("thinking shows folded once finished", () => {
    expect(renderToStaticMarkup(createElement(Thinking, { text: "one two", live: false }))).toBe(
      '<div class="chat-thinking"><button type="button" class="link small" aria-expanded="false">' +
        "▸ Thinking · 2 words</button></div>",
    );
  });
});
