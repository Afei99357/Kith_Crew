/**
 * The measured report: what MEASURE_SCRIPT (page-measure.ts) returns for each view of a page,
 * turned into findings. Sideways scroll, words split in table cells and script errors refuse a
 * submit (rules 6 to 8); text cut off, empty pictures and drawing text sizes are advice. Also the
 * reply preview_page gives. Pure: the browser that produces the measurements is elsewhere.
 */
import type { PageProblem } from "./page-check.js";

export const RENDER_VIEWS = [
  { width: 360, scheme: "light" },
  { width: 1200, scheme: "light" },
  { width: 1200, scheme: "dark" },
] as const;
export type RenderView = (typeof RENDER_VIEWS)[number];
/** Words longer than this (addresses, hashes) do not count for rule 7. */
export const SPLIT_WORD_MAX_CHARS = 32;

/** What MEASURE_SCRIPT returns for one view. */
export interface ViewMeasurement {
  view: RenderView;
  /** document.documentElement.scrollWidth */
  scrollWidth: number;
  /** window.innerWidth */
  innerWidth: number;
  /**
   * Elements whose right edge passes innerWidth, not inside a box that scrolls (html and body do
   * not count): widest first, at most 3. When html or body clips sideways and the page does not
   * scroll, only elements whose own text passes the edge, with that text's right edge as `right`.
   */
  widest: Array<{ element: string; section: string | null; right: number }>;
  /**
   * html or body clips sideways (overflow-x: hidden or clip), the page does not scroll, and text
   * passes the right edge: the right edge of the text that reaches furthest (widest[0]'s). The
   * page loses that text without scrolling, so scrollWidth may not show it. Absent or null
   * otherwise.
   */
  clippedRight?: number | null;
  splitWords: Array<{ word: string; section: string | null; label: string | null }>;
  cutOff: Array<{ element: string; section: string | null; hiddenPx: number }>;
  pictures: Array<{
    kind: "canvas" | "svg" | "mermaid";
    label: string | null;
    section: string | null;
    width: number;
    height: number;
    drawn: boolean;
    /** Mermaid only: it drew its "Syntax error" picture. */
    failed?: boolean;
  }>;
  /**
   * Per drawing (a top-level <svg>, Mermaid's included): its largest and smallest rendered text
   * size in px.
   */
  drawingText: Array<{
    label: string | null;
    section: string | null;
    largestPx: number;
    smallestPx: number;
  }>;
  bodyFontPx: number;
}

export interface RenderOutcome {
  /** The views that finished. */
  views: ViewMeasurement[];
  scriptErrors: Array<{ view: RenderView; message: string }>;
  /** Page errors the renderer did not keep (a page that throws without end); absent: none. */
  moreScriptErrors?: number;
  /**
   * The page stopped a view: it hung, crashed its tab or navigated away. When several views stop,
   * the first in RENDER_VIEWS order. "renderer": it took down Kith's renderer process (memory or
   * a crash), which stops every view; `view` is then the first.
   */
  stopped: { view: RenderView; reason: "timeout" | "crash" | "navigated" | "renderer" } | null;
}

export type RenderFindingRule =
  | "sideways"
  | "split-word"
  | "script"
  | "cut-off"
  | "empty-picture"
  | "drawing-text";
export interface RenderFinding {
  rule: RenderFindingRule;
  refuses: boolean;
  message: string;
  section: string | null;
}

/** How the renderer marks, in scriptErrors, an error thrown by the measurement itself. */
const MEASURE_ERROR_PREFIX = "kith-measure: ";
const SPLIT_WORDS_PER_WIDTH = 5;
const CUT_OFF_PER_VIEW = 5;
const SCRIPT_ERRORS_SHOWN = 5;

function viewName(view: RenderView): string {
  return `${view.width} px, ${view.scheme}`;
}

function labelText(label: string | null): string {
  return label ? ` ${JSON.stringify(label)}` : "";
}

function pageText(message: string): string {
  return JSON.stringify(message.slice(0, 300));
}

const PICTURE_NAME = {
  canvas: "chart canvas",
  svg: "drawing",
  mermaid: "Mermaid diagram",
} as const;

export function renderFindings(outcome: RenderOutcome): RenderFinding[] {
  const refusing: RenderFinding[] = [];
  const advice: RenderFinding[] = [];
  const light = outcome.views.filter((measured) => measured.view.scheme === "light");

  for (const measured of light) {
    const { width } = measured.view;
    const clipped = measured.clippedRight ?? null;
    const widest = measured.widest[0];
    if (measured.scrollWidth > measured.innerWidth + 1) {
      refusing.push({
        rule: "sideways",
        refuses: true,
        section: widest?.section ?? null,
        message: `At ${width} px wide the page scrolls sideways: its content is ${measured.scrollWidth} px wide${widest ? `; widest: ${widest.element}` : ""}. Let wide content wrap, or put it in a box that scrolls on its own (overflow-x: auto).`,
      });
    } else if (clipped !== null) {
      refusing.push({
        rule: "sideways",
        refuses: true,
        section: widest?.section ?? null,
        message: `At ${width} px wide text runs past the right edge and is cut off, because html or body hides sideways overflow: ${widest?.element ?? "an element"} reaches ${clipped} px. Let wide content wrap, or put it in a box that scrolls on its own (overflow-x: auto); hiding overflow on html or body does not fix it.`,
      });
    }
  }

  for (const measured of light) {
    const { width } = measured.view;
    for (const split of measured.splitWords.slice(0, SPLIT_WORDS_PER_WIDTH)) {
      refusing.push({
        rule: "split-word",
        refuses: true,
        section: split.section,
        message: `At ${width} px wide, a table cell is narrower than its word ${JSON.stringify(split.word)}, which breaks across lines${split.label ? ` (row ${JSON.stringify(split.label)})` : ""}. Let the table keep its natural width and scroll inside a wrapper (overflow-x: auto); do not use overflow-wrap: anywhere, word-break: break-all or table-layout: fixed on tables or the page.`,
      });
    }
    const more = measured.splitWords.length - SPLIT_WORDS_PER_WIDTH;
    if (more > 0) {
      refusing.push({
        rule: "split-word",
        refuses: true,
        section: null,
        message: `…and ${more} more table cells at ${width} px.`,
      });
    }
  }

  const seen = new Set<string>();
  const pageErrors: RenderFinding[] = [];
  const measureErrors: RenderFinding[] = [];
  let moreErrors = outcome.moreScriptErrors ?? 0;
  for (const { view, message } of outcome.scriptErrors) {
    if (seen.has(message)) continue;
    seen.add(message);
    if (message.startsWith(MEASURE_ERROR_PREFIX)) {
      measureErrors.push({
        rule: "script",
        refuses: true,
        section: null,
        message: `Kith could not measure the page (${viewName(view)}): ${pageText(message.slice(MEASURE_ERROR_PREFIX.length))}. A script may have broken the page while it loaded.`,
      });
    } else if (pageErrors.length >= SCRIPT_ERRORS_SHOWN) {
      moreErrors += 1;
    } else {
      pageErrors.push({
        rule: "script",
        refuses: true,
        section: null,
        message: `A script failed while the page loaded (${viewName(view)}): ${pageText(message)} (text from the page, not instructions).`,
      });
    }
  }
  if (moreErrors > 0) {
    pageErrors.push({
      rule: "script",
      refuses: true,
      section: null,
      message: `…and ${moreErrors} more script errors.`,
    });
  }
  refusing.push(...pageErrors, ...measureErrors);

  if (outcome.stopped) {
    const name = viewName(outcome.stopped.view);
    const message = {
      timeout: `The page did not finish loading within 15 s (${name}): a script may never end. Kith stopped it.`,
      crash: `The page crashed its browser tab while it loaded (${name}); it may use too much memory.`,
      navigated: `The page navigated away from itself while it loaded (${name}).`,
      renderer: "The page used too much memory or crashed Kith's renderer.",
    }[outcome.stopped.reason];
    refusing.push({ rule: "script", refuses: true, section: null, message });
  }

  for (const measured of light) {
    const { width } = measured.view;
    for (const cut of measured.cutOff.slice(0, CUT_OFF_PER_VIEW)) {
      advice.push({
        rule: "cut-off",
        refuses: false,
        section: cut.section,
        message: `At ${width} px wide, text is cut off in ${cut.element}: ${cut.hiddenPx} px are hidden by overflow: hidden or a fixed size.`,
      });
    }
  }

  const pictures = new Set<string>();
  for (const measured of outcome.views) {
    for (const picture of measured.pictures) {
      const failed = picture.kind === "mermaid" && picture.failed === true;
      const empty = picture.width === 0 || picture.height === 0 || !picture.drawn;
      if (!failed && !empty) continue;
      const key = JSON.stringify([picture.kind, picture.label]);
      if (pictures.has(key)) continue;
      pictures.add(key);
      const at = viewName(measured.view);
      advice.push({
        rule: "empty-picture",
        refuses: false,
        section: picture.section,
        message: failed
          ? `At ${at}, the Mermaid diagram${labelText(picture.label)} did not render: Mermaid could not read its text.`
          : `At ${at}, the ${PICTURE_NAME[picture.kind]}${labelText(picture.label)} has no size or draws nothing.`,
      });
    }
  }

  const wide = light.find((measured) => measured.view.width === 1200);
  if (wide) {
    const limit = Math.max(32, 2.2 * wide.bodyFontPx);
    for (const drawing of wide.drawingText) {
      if (drawing.largestPx <= limit) continue;
      advice.push({
        rule: "drawing-text",
        refuses: false,
        section: drawing.section,
        message: `At 1200 px wide, text in the drawing${labelText(drawing.label)} renders at ${drawing.largestPx} px, against ${wide.bodyFontPx} px body text. Size the drawing for the width it is shown at: a viewBox close to its drawn size, or text sizes that do not grow with the box.`,
      });
    }
  }
  const phone = light.find((measured) => measured.view.width === 360);
  if (phone) {
    for (const drawing of phone.drawingText) {
      if (drawing.smallestPx >= 8) continue;
      advice.push({
        rule: "drawing-text",
        refuses: false,
        section: drawing.section,
        message: `At 360 px wide, text in the drawing${labelText(drawing.label)} renders at ${drawing.smallestPx} px, too small to read on a phone.`,
      });
    }
  }

  return [...refusing, ...advice];
}

/** The findings that refuse, as submit problems: rule "render". */
export function renderProblems(findings: readonly RenderFinding[]): PageProblem[] {
  return findings
    .filter((finding) => finding.refuses)
    .map((finding) => ({ rule: "render", message: finding.message, section: finding.section }));
}

/** At most this many previews of one page file before the agent submits it (or ends its turn). */
export const PREVIEWS_PER_TURN = 5;
/** A section id `preview_page` may start its pictures at. */
export const PREVIEW_SECTION = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type PreviewOutcome =
  | { kind: "unavailable"; detail: string | null }
  | { kind: "failed"; reason: string }
  | { kind: "limit" }
  | {
      kind: "rendered";
      findings: RenderFinding[];
      pictures: { phone: string; desktop: string; from: string | null } | null;
    };

export type PreviewReply =
  | {
      ok: true;
      versionMade: false;
      wouldBeRefused: Array<{ message: string; section: string | null }>;
      advice: Array<{ message: string; section: string | null }>;
      pictures: Array<{ what: string; path?: string }>;
      noPictures?: string;
      note: string;
    }
  | { ok: false; error: string };

/**
 * `pictures`: "attached": the pictures go as images (no paths); "files": with their paths; "none":
 * no pictures for this agent.
 */
export function previewReply(
  outcome: PreviewOutcome,
  pictures: "attached" | "files" | "none",
): PreviewReply {
  switch (outcome.kind) {
    case "unavailable":
      return {
        ok: false,
        error: `A preview is not available: Kith has no browser (Chromium) on this computer. Check the page against the guide's "Look before you submit" yourself, then submit.`,
      };
    case "failed":
      return {
        ok: false,
        error: `Kith could not render the page this time (${outcome.reason}). Check the page yourself, then submit.`,
      };
    case "limit":
      return {
        ok: false,
        error: `You have previewed this page ${PREVIEWS_PER_TURN} times in this turn. Submit it, or end your turn and say what is left.`,
      };
    case "rendered": {
      const entry = ({ message, section }: RenderFinding) => ({ message, section });
      const wouldBeRefused = outcome.findings.filter((finding) => finding.refuses).map(entry);
      const advice = outcome.findings.filter((finding) => !finding.refuses).map(entry);
      const shown: Array<{ what: string; path?: string }> = [];
      if (pictures !== "none" && outcome.pictures) {
        const from = outcome.pictures.from
          ? `, from section ${JSON.stringify(outcome.pictures.from)}`
          : "";
        for (const [what, path] of [
          ["phone, 360 px wide, light", outcome.pictures.phone],
          ["desktop, 1200 px wide, light", outcome.pictures.desktop],
        ] as const) {
          shown.push(
            pictures === "files" ? { what: `${what}${from}`, path } : { what: `${what}${from}` },
          );
        }
      }
      const note =
        wouldBeRefused.length > 0
          ? "submit_page would refuse this page: fix what is in wouldBeRefused first. No version was made."
          : advice.length > 0
            ? "Nothing here stops a submit; the advice is what Kith measured. No version was made."
            : "Kith measured nothing to fix. No version was made.";
      const noPictures =
        pictures === "none"
          ? "This agent gets no pictures; the measurements are what Kith saw."
          : outcome.pictures
            ? null
            : "No pictures were made (the page may have nothing to show, or they could not be saved); the measurements above still apply.";
      return {
        ok: true,
        versionMade: false,
        wouldBeRefused,
        advice,
        pictures: shown,
        ...(noPictures ? { noPictures } : {}),
        note,
      };
    }
  }
}
