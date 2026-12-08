import { sectionsMarkdown } from "./page-handoff.js";

/** The most bytes a text picture has. */
export const PREVIEW_MAX_BYTES = 8 * 1024;
/** The longest a line of text is before it is cut with an ellipsis. */
const LINE_MAX = 38;
/** The most lines taken from the first table or list. */
const BODY_LINES = 3;

/** XML text: the five markup characters escaped, characters XML cannot hold dropped. */
export function escapeXml(text: string): string {
  let out = "";
  for (const character of text) {
    const code = character.codePointAt(0)!;
    const allowed =
      code === 9 ||
      code === 10 ||
      code === 13 ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd && code !== 0xfffe && code !== 0xffff) ||
      code >= 0x10000;
    if (!allowed) continue;
    out +=
      character === "&"
        ? "&amp;"
        : character === "<"
          ? "&lt;"
          : character === ">"
            ? "&gt;"
            : character === '"'
              ? "&quot;"
              : character === "'"
                ? "&apos;"
                : character;
  }
  return out;
}

/** One line of text on one line: whitespace squeezed, cut at `LINE_MAX` characters with "…". */
function fit(text: string): string {
  const characters = Array.from(text.replace(/\s+/g, " ").trim());
  return characters.length <= LINE_MAX
    ? characters.join("")
    : `${characters
        .slice(0, LINE_MAX - 1)
        .join("")
        .trimEnd()}…`;
}

/** Markdown inline marks removed: links to their text, emphasis, code ticks, escapes. */
function plain(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\\(.)/g, "$1");
}

/** The first heading, without its `#` marks and `{#id}`. */
function firstHeading(lines: string[]): string {
  for (const line of lines) {
    const match = /^#{1,6}\s+(.*?)(?:\s*\{#[^}]*\})?\s*$/.exec(line);
    if (match) return plain(match[1]!);
  }
  return "";
}

/** Up to three lines from the first table (cells joined with " · ") or, without one, list. */
function firstBody(lines: string[]): string[] {
  const start = lines.findIndex((line) => /^\s*\|/.test(line));
  if (start >= 0) {
    const rows: string[] = [];
    for (let i = start; i < lines.length && /^\s*\|/.test(lines[i]!); i += 1) {
      const cells = lines[i]!.trim()
        .replace(/^\||\|$/g, "")
        .split("|");
      if (cells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell))) continue;
      rows.push(cells.map((cell) => plain(cell).trim()).join(" · "));
      if (rows.length === BODY_LINES) break;
    }
    return rows;
  }
  const items: string[] = [];
  for (const line of lines) {
    const match = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (!match) continue;
    items.push(plain(match[1]!));
    if (items.length === BODY_LINES) break;
  }
  return items;
}

const text = (x: number, y: number, size: number, fill: string, weight: number, value: string) =>
  value
    ? `<text x="${x}" y="${y}" font-family="sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${escapeXml(fit(value))}</text>`
    : "";

/**
 * The text picture of a version: the card's picture when Kith has no picture of the page (no
 * Chromium, or not made yet). The title, the first heading and up to three
 * lines of the first table or list, from the version's Markdown hand-off. Only escaped
 * `<text>` and plain shapes: no image, link, style rule, script or foreign content, so it is safe
 * as an `<img>`. Always at most `PREVIEW_MAX_BYTES`.
 */
export function previewSvg(
  input: { title: string; markdown: string },
  maxBytes = PREVIEW_MAX_BYTES,
): string {
  const lines = input.markdown.split("\n");
  const body = firstBody(lines);
  const build = (rows: string[]) =>
    [
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200">',
      '<rect width="320" height="200" fill="#ffffff"/>',
      '<rect x="0.5" y="0.5" width="319" height="199" fill="none" stroke="#d9d4c7"/>',
      text(16, 32, 15, "#1f2328", 700, input.title),
      text(16, 68, 13, "#1d5fbf", 600, firstHeading(lines)),
      ...rows.map((row, index) => text(16, 94 + index * 22, 12, "#5f6670", 400, row)),
      "</svg>",
    ]
      .filter(Boolean)
      .join("\n");
  let rows = body;
  let svg = build(rows);
  // Lines are short, so this holds by construction; the loop keeps it true whatever the input.
  while (Buffer.byteLength(svg) > maxBytes && rows.length > 0) {
    rows = rows.slice(0, -1);
    svg = build(rows);
  }
  return svg;
}

/**
 * The text picture of a version: the card's picture when Kith has no picture of the page (no
 * Chromium, or not made yet). Drawn from the saved version's HTML.
 */
export function previewForVersion(input: { title: string; html: string }): string {
  return previewSvg({
    title: input.title,
    markdown: sectionsMarkdown(input.html, "all", 0).markdown,
  });
}
