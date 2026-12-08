import { PAGE_LIMITS, type PageSummary, PageSummarySchema } from "@kith/contracts";
import { pageHashes, type SectionHash } from "./page-changes.js";
import {
  allElements,
  attr,
  type Document,
  type Element,
  liveElements,
  pageSections,
  parsePage,
  type SectionRange,
  sectionRanges,
  textOf,
} from "./page-html.js";
import { isLibraryScript, libraryMarker, markerId, PAGE_LIBRARIES } from "./page-libraries.js";
import { elementRefersOutside } from "./page-refs.js";
import { scanSecrets } from "./secret-scan.js";

export type PageProblem = {
  /**
   * `candidate`: the submitted file is not a regular file inside the page's work folder.
   * `render`: Kith's browser measured a break of rules 6 to 8.
   */
  rule: "size" | "summary" | "sections" | "external" | "secret" | "candidate" | "render";
  message: string;
  section: string | null;
};

export type PageCheck =
  | {
      ok: true;
      summary: PageSummary;
      sections: SectionHash[];
      rest: string;
      /** The ids of the libraries the page's markers name, each once, in page order. */
      libraries: string[];
    }
  | { ok: false; problems: PageProblem[] };

function sectionOf(element: Element, ranges: SectionRange[]): string | null {
  const at = element.sourceCodeLocation?.startOffset;
  if (at === undefined) return null;
  // Sections are in page order and do not overlap: binary search.
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const range = ranges[mid] as SectionRange;
    if (at < range.start) high = mid - 1;
    else if (at >= range.end) low = mid + 1;
    else return range.id;
  }
  return null;
}

const SECTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** What the page uses to make its decoded text readable to the secret scan: text and attribute values. */
function decodedText(
  document: Document,
  ranges: SectionRange[],
): { text: string; ranges: SectionRange[] } {
  const parts: string[] = [];
  const mapped: SectionRange[] = [];
  let length = 0;
  const add = (piece: string, section: string | null) => {
    if (piece === "") return;
    const start = length;
    parts.push(piece, "\n");
    length += piece.length + 1;
    if (section === null) return;
    const last = mapped[mapped.length - 1];
    if (last && last.id === section && last.end === start) last.end = length;
    else mapped.push({ id: section, start, end: length });
  };
  for (const element of allElements(document)) {
    const section = sectionOf(element, ranges);
    for (const { value } of element.attrs) add(value, section);
    // Script and style text is read as written, so the raw scan has it already.
    if (element.tagName === "script" || element.tagName === "style") continue;
    for (const child of element.childNodes) {
      if ("value" in child && child.nodeName === "#text") add(child.value, section);
    }
  }
  return { text: parts.join(""), ranges: mapped };
}

function readSummary(document: Document): { summary: PageSummary } | { problem: PageProblem } {
  const bad = (message: string) => ({
    problem: { rule: "summary" as const, message, section: null },
  });
  const scripts = [...liveElements(document)].filter(
    (e) =>
      e.tagName === "script" &&
      attr(e, "id") === "kith-page" &&
      attr(e, "type")?.trim().toLowerCase() === "application/json",
  );
  if (scripts.length !== 1 || !scripts[0]) {
    return bad(
      scripts.length === 0
        ? 'The page needs one <script type="application/json" id="kith-page"> with its summary.'
        : 'The page has more than one <script type="application/json" id="kith-page">.',
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(textOf(scripts[0]));
  } catch {
    return bad("The kith-page summary is not valid JSON.");
  }
  const parsed = PageSummarySchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return bad(
      `The kith-page summary is not valid: ${issue?.path.join(".") || "(root)"}: ${issue?.message}`,
    );
  }
  return { summary: parsed.data };
}

/** The summary of a page that passed the check (a saved version), or null. */
export function pageSummary(html: string): PageSummary | null {
  const read = readSummary(parsePage(html));
  return "summary" in read ? read.summary : null;
}

export interface PageCheckOptions {
  knownSecrets: string[];
  /** Texts the user said are not secrets. */
  allowedSecrets?: string[];
  /** The same, kept as sha256 (hex) of the text (a page's stored overrides). */
  allowedSecretHashes?: string[];
  /**
   * Kith's own code only: called once per secret problem with the text that matched and the
   * section the problem names. The text is never put in a problem.
   */
  onSecret?: (secret: { kind: string; section: string | null; text: string }) => void;
  /** The libraries a marker may name. Default: the built-in ones. */
  libraries?: readonly string[];
}

/** The rules a page must pass before it is saved. Never includes a secret's value. */
export function checkPage(html: string, options: PageCheckOptions): PageCheck {
  if (Buffer.byteLength(html) > PAGE_LIMITS.maxBytes) {
    return {
      ok: false,
      problems: [
        {
          rule: "size",
          message: `The page is larger than ${PAGE_LIMITS.maxBytes / (1024 * 1024)} MB.`,
          section: null,
        },
      ],
    };
  }
  const document = parsePage(html);
  const ranges = sectionRanges(document);
  const problems: PageProblem[] = [];
  const allowed = options.allowedSecrets ?? [];
  const hashes = { allowedHashes: options.allowedSecretHashes ?? [] };

  // A page's own words are never copied into a message unless they are a plain section id with
  // no secret in it: a section id can be anything the agent wrote.
  const safeId = (id: string | null): string | null =>
    id !== null &&
    SECTION_ID.test(id) &&
    scanSecrets(id, options.knownSecrets, allowed, [], hashes).length === 0
      ? id
      : null;
  const tagName = (tag: string) =>
    /^[a-z][a-z0-9]{0,15}$/.test(tag) &&
    scanSecrets(tag, options.knownSecrets, allowed, [], hashes).length === 0
      ? `<${tag}>`
      : "An element";
  const named = (id: string) => safeId(id) ?? "a section id";
  const known = new Set<string>(options.libraries ?? PAGE_LIBRARIES.map((library) => library.id));
  const used = new Set<string>();
  // Kith inserts libraries only for markers outside <template> and <noscript>.
  const liveIds = new Set(liveElements(document));

  const read = readSummary(document);
  if ("problem" in read) problems.push(read.problem);
  else {
    const { summary } = read;
    const ids = pageSections(document).flatMap((s) => attr(s, "id") ?? []);
    if (ids.length !== summary.sections.length || ids.some((id, i) => id !== summary.sections[i])) {
      problems.push({
        rule: "sections",
        message: `The sections in the page (${ids.map(named).join(", ") || "none"}) must match the summary's sections (${summary.sections.map(named).join(", ")}), in the same order.`,
        section: null,
      });
    }
    for (const list of [summary.doneWhen, summary.openQuestions]) {
      for (const item of list ?? []) {
        if (item.section !== null && !summary.sections.includes(item.section)) {
          problems.push({
            rule: "summary",
            message: `An item names the section "${named(item.section)}", which the summary does not list.`,
            section: null,
          });
        }
      }
    }
  }

  for (const element of allElements(document)) {
    if (element.tagName === "noscript") {
      problems.push({
        rule: "external",
        message:
          "<noscript> is not allowed: a browser reads its content differently from Kith's check.",
        section: safeId(sectionOf(element, ranges)),
      });
      continue;
    }
    if (isLibraryScript(element)) {
      const id = markerId(element, html);
      if (id === null || !known.has(id)) {
        // The id is the agent's text: never copied into the message.
        problems.push({
          rule: "external",
          message: `A library marker must be written exactly as ${[...known].map((library) => libraryMarker(library)).join(" or ")}: lowercase, double quotes, one space, empty, no other attribute, not inside SVG.`,
          section: safeId(sectionOf(element, ranges)),
        });
        continue;
      }
      if (liveIds.has(element)) used.add(id);
    }
    if (elementRefersOutside(element)) {
      problems.push({
        rule: "external",
        message: `${tagName(element.tagName)} refers outside the page; a page may only use #… links, blob: and data: images.`,
        section: safeId(sectionOf(element, ranges)),
      });
    }
  }

  const decoded = decodedText(document, ranges);
  const seen = new Set<string>();
  // Each finding with the text it matched, kept here and handed only to onSecret.
  const findings: Array<{ kind: string; section: string | null; text: string }> = [];
  const scan = { ...hashes, onMatch: (match: (typeof findings)[number]) => findings.push(match) };
  scanSecrets(html, options.knownSecrets, allowed, ranges, scan);
  scanSecrets(decoded.text, options.knownSecrets, allowed, decoded.ranges, scan);
  for (const finding of findings) {
    const section = safeId(finding.section);
    const key = `${finding.kind}\0${section}`;
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push({
      rule: "secret",
      message: `The page contains what looks like a secret (${finding.kind}).`,
      section,
    });
    options.onSecret?.({ kind: finding.kind, section, text: finding.text });
  }

  if (problems.length > 0 || "problem" in read) return { ok: false, problems };
  // Last: hashing normalises the parsed text in place.
  return { ok: true, summary: read.summary, ...pageHashes(document), libraries: [...used] };
}
