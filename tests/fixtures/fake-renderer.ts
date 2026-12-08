import type { PageRendererStatus } from "@kith/contracts";
import type { LibraryRelease } from "../../apps/server/src/pages/page-libraries.js";
import {
  RENDER_VIEWS,
  type RenderOutcome,
  type ViewMeasurement,
} from "../../apps/server/src/pages/page-render-report.js";
import {
  type PageRenderer,
  RenderFailure,
  type RenderRequest,
  type RenderResult,
  type ThumbnailResult,
} from "../../apps/server/src/pages/page-renderer.js";

/** A tiny JPEG (SOI, APP0, EOI): what the fake renderer gives as pictures and thumbnails. */
export const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

function view(index: number, over: Partial<ViewMeasurement> = {}): ViewMeasurement {
  const measured = RENDER_VIEWS[index]!;
  return {
    view: measured,
    scrollWidth: measured.width,
    innerWidth: measured.width,
    widest: [],
    splitWords: [],
    cutOff: [],
    pictures: [],
    drawingText: [],
    bodyFontPx: 16,
    ...over,
  };
}

/** Every view measured, nothing wrong. */
export function cleanOutcome(): RenderOutcome {
  return { views: RENDER_VIEWS.map((_, index) => view(index)), scriptErrors: [], stopped: null };
}

/** The page scrolls sideways at `width` (light). */
export function sidewaysOutcome(width: 360 | 1200): RenderOutcome {
  const outcome = cleanOutcome();
  const index = RENDER_VIEWS.findIndex((v) => v.width === width && v.scheme === "light");
  outcome.views[index] = view(index, {
    scrollWidth: width + 600,
    widest: [{ element: "div.wide", section: "details", right: width + 600 }],
  });
  return outcome;
}

/** A renderer that answers from its fields and records what it was asked. */
export class FakeRenderer implements PageRenderer {
  available = true;
  outcome: RenderOutcome = cleanOutcome();
  failWith: string | null = null;
  thumbnailResult: Buffer | null = FAKE_JPEG;
  /** Without a thumbnail: whether its own render failed ("page") or Kith's ("kith"). */
  thumbnailFault: "page" | "kith" = "page";
  /** When set, a render waits for it (after it is recorded). */
  gate: Promise<void> | null = null;
  requests: RenderRequest[] = [];
  /** Thumbnails made. */
  thumbnails = 0;
  /** Thumbnails asked for, made or not. */
  thumbnailsAsked = 0;
  closed = false;

  async status(): Promise<PageRendererStatus> {
    return this.available
      ? { available: true, detail: null }
      : { available: false, detail: "Chromium is not installed." };
  }

  async render(request: RenderRequest): Promise<RenderResult | null> {
    if (!this.available) return null;
    this.requests.push(request);
    if (this.gate) await this.gate;
    if (this.failWith !== null) throw new RenderFailure(this.failWith);
    return {
      outcome: this.outcome,
      pictures: request.pictures ? { phone: FAKE_JPEG, desktop: FAKE_JPEG } : null,
      thumbnail: request.thumbnail ? FAKE_JPEG : null,
    };
  }

  async thumbnail(
    load: () => { html: string; libraries: readonly LibraryRelease[] },
  ): Promise<ThumbnailResult> {
    this.thumbnailsAsked += 1;
    if (!this.available) return { jpeg: null, pageFault: false };
    load();
    this.thumbnails += 1;
    return this.thumbnailResult
      ? { jpeg: this.thumbnailResult }
      : { jpeg: null, pageFault: this.thumbnailFault === "page" };
  }

  knownUnavailable(): boolean {
    return !this.available;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
