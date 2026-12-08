import {
  type FrameAnchor,
  type FrameRect,
  type KithToFrameMessage,
  type PagePart,
  parseFrameMessage,
  SECTION_ID,
} from "@kith/contracts";

/** The part of the page the user chose, as the frame tells it; Kith adds the version shown. */
export type ChosenPart = Omit<PagePart, "version">;

/**
 * The origin a browser reports for messages from the page frame. The frame is sandboxed without
 * `allow-same-origin`, so its origin is opaque and arrives as the string "null" whatever server
 * it came from; what proves the sender is `event.source` (the frame's own window).
 */
export const FRAME_ORIGIN = "null";

/** What the page frame can tell Kith. Every message from it is untrusted text. */
export interface FrameHandlers {
  /** The page's script failed; the text is the frame's, at most `PAGE_LIMITS.frameTextMax`. */
  onError?(message: string): void;
  /**
   * The user chose a part of the page (or the page says so: it is the page's text), with its box
   * in the frame's view when the frame gave one (untrusted: clamp it before use).
   */
  onSelect?(part: ChosenPart, rect: FrameRect | null, heading: string | null): void;
  /** The choice was dismissed (or the page says so). */
  onDeselect?(): void;
  /** The choice's box after the frame scrolled or resized; null when it is gone. */
  onPosition?(rect: FrameRect | null): void;
  /** Where the tracked comments' parts are now (null: not found or not shown). */
  onAnchors?(items: { n: number; rect: FrameRect | null }[]): void;
}

/**
 * Where a version is served: the page server, a separate origin from Kith's app. A section is
 * the address's fragment: the browser scrolls the frame there and never sends it to the server,
 * and Kith does not touch the page.
 */
export function frameSrc(pagesOrigin: string, pageId: string, n: number, section?: string): string {
  const fragment = section && SECTION_ID.test(section) ? `#${section}` : "";
  return `${pagesOrigin}/p/${encodeURIComponent(pageId)}/v/${n}${fragment}`;
}

/** Where an open draft card's draft is served (by its sha256), as a version is. */
export function draftFrameSrc(pagesOrigin: string, pageId: string, sha256: string): string {
  return `${pagesOrigin}/p/${encodeURIComponent(pageId)}/draft/${encodeURIComponent(sha256)}`;
}

/** Where the frame's messages arrive: the app's window (a stand-in in tests). */
interface MessageTarget {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

/** Where the user is, as Kith's own window sees it when a chosen part arrives. */
export interface FrameUserState {
  /** The frame has focus (a click or selection in the page gives it focus). */
  frameFocused: boolean;
  /** The user's pointer is over the frame element in Kith's window. */
  pointerOver: boolean;
}

/**
 * Whether a chosen part from the frame counts. A page can post one at any time, and for a few
 * seconds after a click in it can take focus back; only Kith's own pointer events (which a page
 * cannot fire or steer) show the user is in the page. So a part counts only with both.
 */
export function acceptsSelect(state: FrameUserState): boolean {
  return state.frameFocused && state.pointerOver;
}

/** Set while Kith itself gives the frame focus (e.g. after closing the comment box). */
let kithFocusing = false;

/** Gives the page focus on Kith's behalf (it is not the page taking it). */
export function focusFrame(frame: HTMLIFrameElement | null): void {
  if (!frame) return;
  kithFocusing = true;
  try {
    frame.focus();
  } finally {
    kithFocusing = false;
  }
}

/** How long after Tab in Kith the frame may take focus (the user tabbing into the page). */
const TAB_IN_MS = 1000;

/**
 * Whether Kith takes focus back from the frame: it took focus while the user's pointer was
 * elsewhere and the user did not Tab into it. That is the page focusing itself (a browser lets
 * it for a few seconds after a click in it), not the user.
 */
export function takesFocusBack(state: FrameUserState & { tabbedIn: boolean }): boolean {
  return state.frameFocused && !state.pointerOver && !state.tabbedIn;
}

/**
 * Follows the user around the frame element, in Kith's own document: whether the pointer is over
 * it, and focus. When the page takes focus by itself, focus goes back where it was.
 */
function trackFrameUser(frame: HTMLIFrameElement) {
  let pointerOver = frame.matches(":hover");
  let lastTab = Number.NEGATIVE_INFINITY;
  let lastFocused: Element | null =
    document.activeElement !== frame ? document.activeElement : null;
  const state = (): FrameUserState => ({
    frameFocused: document.activeElement === frame,
    pointerOver,
  });
  const enter = () => {
    pointerOver = true;
  };
  const leave = () => {
    pointerOver = false;
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.key === "Tab") lastTab = Date.now();
  };
  const focusin = (event: FocusEvent) => {
    if (event.target !== frame && event.target instanceof Element) lastFocused = event.target;
  };
  // Focus moving into the frame shows in Kith's window only as a blur.
  const blur = () => {
    if (kithFocusing) return;
    const tabbedIn = Date.now() - lastTab < TAB_IN_MS;
    if (!takesFocusBack({ ...state(), tabbedIn })) return;
    // After the blur has finished: focus given back during it does not hold.
    setTimeout(() => {
      if (lastFocused instanceof HTMLElement && lastFocused.isConnected) lastFocused.focus();
      else frame.blur();
    }, 0);
  };
  frame.addEventListener("pointerenter", enter);
  frame.addEventListener("pointerleave", leave);
  frame.addEventListener("pointercancel", leave);
  document.addEventListener("keydown", keydown, true);
  document.addEventListener("focusin", focusin, true);
  window.addEventListener("blur", blur);
  return {
    state,
    stop: () => {
      frame.removeEventListener("pointerenter", enter);
      frame.removeEventListener("pointerleave", leave);
      frame.removeEventListener("pointercancel", leave);
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("focusin", focusin, true);
      window.removeEventListener("blur", blur);
    },
  };
}

/**
 * Listens for the frame's messages: only from the frame's own window with its opaque origin,
 * only what `parseFrameMessage` accepts, and a chosen part only while `acceptsSelect`.
 * Returns a function that stops listening.
 */
export function listenToFrame(
  frame: HTMLIFrameElement,
  handlers: FrameHandlers,
  target: MessageTarget = window,
  /** Where the user is now; by default followed on the frame element. */
  userState?: () => FrameUserState,
): () => void {
  const tracker = userState ? null : trackFrameUser(frame);
  const state = userState ?? tracker!.state;
  const listener = (event: MessageEvent) => {
    if (!frame.contentWindow || event.source !== frame.contentWindow) return;
    if (event.origin !== FRAME_ORIGIN) return;
    const message = parseFrameMessage(event.data);
    if (!message) return;
    switch (message.type) {
      case "error":
        handlers.onError?.(message.message);
        break;
      case "select":
        // Not while the user is elsewhere: a page cannot open the box or swap the quote while
        // the user types in Kith.
        if (!acceptsSelect(state())) break;
        handlers.onSelect?.(
          { section: message.section, label: message.label, text: message.text },
          message.rect ?? null,
          message.heading ?? null,
        );
        break;
      // Only boxes: they move Kith's buttons and markers, which stay inside the frame's box.
      case "deselect":
        handlers.onDeselect?.();
        break;
      case "position":
        handlers.onPosition?.(message.rect);
        break;
      case "anchors":
        handlers.onAnchors?.(message.items);
        break;
      default:
        break;
    }
  };
  target.addEventListener("message", listener);
  return () => {
    target.removeEventListener("message", listener);
    tracker?.stop();
  };
}

function tell(frame: HTMLIFrameElement | null, message: KithToFrameMessage): void {
  // The frame's origin is opaque, so no narrower target origin can match it.
  frame?.contentWindow?.postMessage(message, "*");
}

/** Asks the frame to follow these comments' parts and report where they are. */
export function trackAnchors(frame: HTMLIFrameElement | null, anchors: FrameAnchor[]): void {
  tell(frame, { type: "track", anchors });
}

/** Asks the frame to scroll comment `n`'s part into view. */
export function revealAnchor(frame: HTMLIFrameElement | null, n: number): void {
  tell(frame, { type: "reveal", n });
}

/** Asks the frame to drop its selection (the comment on it was added or sent). */
export function clearFrameSelection(frame: HTMLIFrameElement | null): void {
  tell(frame, { type: "clear" });
}

/** Opens the print dialog for the page in the frame (the user can save it as a PDF there). */
export function printFrame(frame: HTMLIFrameElement | null): void {
  tell(frame, { type: "print" });
}
