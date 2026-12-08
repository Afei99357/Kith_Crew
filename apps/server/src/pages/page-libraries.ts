import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Element, liveElements, parsePage } from "./page-html.js";

/** A file of a library as Kith keeps it: byte for byte as published in the npm package. */
export interface LibraryFile {
  file: string;
  sha256: string;
}

/**
 * The libraries a page may use. A page loads nothing from the internet: it writes a marker,
 * `<script data-kith-lib="<id>"></script>`, and Kith puts its pinned copy in place of the marker
 * when it serves or downloads the page: the library's styles, its code, then Kith's own start
 * script if it has one. Stored versions keep the marker.
 *
 * Each release is the newest one published at least two weeks before it was pinned (a fresh
 * release has not had time for a bad publish to be noticed, and this code runs in every page).
 */
export const PAGE_LIBRARIES = [
  {
    id: "chartjs",
    name: "Chart.js",
    version: "4.6.1",
    published: "2026-10-22",
    pinned: "2026-11-25",
    license: "MIT",
    licenseFile: "chartjs-4.6.1.LICENSE.md",
    use: "charts drawn on a <canvas> with new Chart(canvas, config)",
    styles: [],
    /** From `chart.js`: `dist/chart.umd.min.js`. */
    scripts: [
      {
        file: "chartjs-4.6.1.min.js",
        sha256: "87364cc2b2a76a6684929e7d6b80b18a897794db38400caff1fcf1791c6925d2",
      },
    ],
    fonts: [],
    start: null,
  },
  {
    id: "mermaid",
    name: "Mermaid",
    version: "12.3.0",
    published: "2026-11-03",
    pinned: "2026-11-25",
    license: "MIT",
    licenseFile: "mermaid-12.3.0.LICENSE",
    use: 'diagrams from text in <pre class="mermaid">, started by Kith in strict mode: labels are plain text and click callbacks do nothing; a `click … href` link can navigate the frame, like any link in the page (the frame\'s own walls still apply)',
    styles: [],
    /** From `mermaid`: `dist/mermaid.min.js`. */
    scripts: [
      {
        file: "mermaid-12.3.0.min.js",
        sha256: "336df803d87a38b70a01e736e666c8f7601d2ce42f5e47c8fafe5d721074b9a3",
      },
    ],
    fonts: [],
    /**
     * Kith's, not the page's: labels are text and nothing in a diagram runs. `secure` lists the
     * keys a diagram's own `%%{init}%%` directive may not change: Mermaid 12's defaults plus
     * `htmlLabels` and `flowchart`, so a diagram cannot turn HTML labels back on. One exception
     * Mermaid makes itself: a label with `$$…$$` math is drawn as an HTML label even so, and
     * strict mode still sanitises it. The page's own script can call `mermaid.initialize` again;
     * that runs no more than the page's script already can, inside the page's policy.
     */
    start:
      'mermaid.initialize({ startOnLoad: true, securityLevel: "strict", htmlLabels: false, flowchart: { htmlLabels: false }, secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "htmlLabels", "flowchart"] })',
  },
  {
    id: "katex",
    name: "KaTeX",
    version: "0.19.1",
    published: "2026-10-23",
    pinned: "2026-11-25",
    license: "MIT",
    licenseFile: "katex-0.19.1.LICENSE",
    use: "math from TeX with katex.render(tex, element)",
    /** From `katex`: `dist/katex.min.css`, its fonts put inside it (`dist/fonts/*.woff2`). */
    styles: [
      {
        file: "katex-0.19.1.min.css",
        sha256: "00e0b094171b07f58422075f469b4feac2b2f7bce1aeec943c08da4d697f4dcf",
      },
    ],
    /** From `katex`: `dist/katex.min.js`. */
    scripts: [
      {
        file: "katex-0.19.1.min.js",
        sha256: "fa140498b8cfc8302cbe5e7cb1bdbc1f952bc38b3fa258ede09e73edbf9a74bc",
      },
    ],
    fonts: [
      {
        file: "katex-0.19.1-fonts/KaTeX_AMS-Regular.woff2",
        sha256: "0cdd387c9590a1a9f9794560022dbb59654a7d86f187aa0c81495ad42d3a7308",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Caligraphic-Bold.woff2",
        sha256: "de7701e42cf1f4cf0b766c03fb27977207eee2f4fd5d76fa82188406da43ea4c",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Caligraphic-Regular.woff2",
        sha256: "5d53e70ad607c2352162dec9e0923fb54ecdafaccbf604cd8dcf7d00facb989b",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Fraktur-Bold.woff2",
        sha256: "74444efd593c005e3f4573b44524704c0af0a937fe911cca9e94068d0d140d3f",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Fraktur-Regular.woff2",
        sha256: "51814d270d06ff0255dba0799994fa4d8c84d11f09951d47595f4abb1f3602dc",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Main-Bold.woff2",
        sha256: "0f60d1b897938ec918c8ce073092411baf9438f6739465693ff18b0f9d20b021",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Main-BoldItalic.woff2",
        sha256: "99cd42a3c072d918f2f44984a807cf7aa16e13545fd0875fc07c6c65f99e715b",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Main-Italic.woff2",
        sha256: "97479ca6cce906abc961ecac96faa5f9ca2e61b8e7670d475826bcdee9a7c267",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Main-Regular.woff2",
        sha256: "c2342cd8b869e01752a9321dc17213fc40d4d04c79688c1d43f2cf316abd7866",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Math-BoldItalic.woff2",
        sha256: "dc47344dbb6cb5b655c8460d561f4df5f501b90c804ad3c6cec65fe322351ab1",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Math-Italic.woff2",
        sha256: "7af58c5ec8f132a2ddde9027c6d7814decce4d3b822a11192a42a20e2e973264",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_SansSerif-Bold.woff2",
        sha256: "e99ae51144bf1232efcc1bfe5add36262c6866b0faab24fa75740e1b98577a62",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_SansSerif-Italic.woff2",
        sha256: "00b26ac825e2095056396e0553b8ac26d3f8ad158c3826e28b4c45b385c4714a",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_SansSerif-Regular.woff2",
        sha256: "68e8c73ef42afd3ccec58bf0fba302cce448938e7fc020a5e31f8a952eee1342",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Script-Regular.woff2",
        sha256: "036d4e95149b69ff9bcc0cd55771efeb25ffa3947293e69acd78d5ac328c684b",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Size1-Regular.woff2",
        sha256: "6b47c40166b6dbe21a5dfca7718413f2147fd2399be1ba605d8ad39cedf25dfe",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Size2-Regular.woff2",
        sha256: "d04c54219f9eaec6d4d4fd42dfb28785975a4794d6b2fc71e566b9cd6db842dd",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Size3-Regular.woff2",
        sha256: "73d591271b1604960cb10bb90fee021670af7297017e0e98480b332d11f51995",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Size4-Regular.woff2",
        sha256: "a4af7d414440a1c1790825cfb700cf9cf43b0f2c4b04f0ebc523011ad9853ec0",
      },
      {
        file: "katex-0.19.1-fonts/KaTeX_Typewriter-Regular.woff2",
        sha256: "71d517d67827787cfabdf186914cc3358eda539e37931941f2b2fd4a21f68c0b",
      },
    ],
    start: null,
  },
  {
    id: "highlightjs",
    name: "highlight.js",
    version: "11.12.0",
    published: "2026-08-12",
    pinned: "2026-11-25",
    license: "BSD-3-Clause",
    licenseFile: "highlightjs-11.12.0.LICENSE",
    use: 'code colouring for common languages with <pre><code class="language-python"> and hljs.highlightAll()',
    /**
     * From `@highlightjs/cdn-assets` (the `highlight.js` package has no single browser file):
     * `styles/github.min.css`, and `styles/github-dark.min.css` for a dark screen.
     */
    styles: [
      {
        file: "highlightjs-11.12.0-github.min.css",
        sha256: "3a9a5def8b9c311e5ae43abde85c63133185eed4f0d9f67fea4b00a8308cf066",
      },
      {
        file: "highlightjs-11.12.0-github-dark.min.css",
        sha256: "9f208d022102b1d0c7aebfecd8e42ca7997d5de636649d2b31ea63093d809019",
        dark: true,
      },
    ],
    /** From `@highlightjs/cdn-assets`: `highlight.min.js` (core and the common languages). */
    scripts: [
      {
        file: "highlightjs-11.12.0.min.js",
        sha256: "8ab71eb09c51f501e5e25157d9cff100e46cc29bcbfc744d0b746d451fca7f53",
      },
    ],
    fonts: [],
    start: null,
  },
] as const;

export type PageLibrary = (typeof PAGE_LIBRARIES)[number];
export type PageLibraryId = PageLibrary["id"];

/** Found from this module, so it works the same under tsx and from a copy of `apps/server`. */
export const PAGE_LIBS_DIR = fileURLToPath(new URL("../../assets/page-libs/", import.meta.url));

export const LIBRARY_ATTRIBUTE = "data-kith-lib";

/** A library id: lowercase letters, digits and hyphens, starting with a letter. */
export const LIBRARY_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** A style file; `dark` ones apply only on a dark screen. */
export interface LibraryStyle extends LibraryFile {
  dark?: boolean;
}

/**
 * One release of a library as Kith puts it in a page: a built-in one (shipped in
 * `assets/page-libs/`) or one the user added in Settings (kept in `<dataDir>/page-libs/`).
 */
export interface LibraryRelease {
  id: string;
  name: string;
  version: string;
  builtIn: boolean;
  /** The license, as a note shown to the user and the agent. */
  license: string;
  /** What it is for, told to the agent. */
  use: string;
  styles: readonly LibraryStyle[];
  scripts: readonly LibraryFile[];
  /** Built-in only: fonts put inside the styles. */
  fonts: readonly LibraryFile[];
  /** Built-in only: Kith's own start script. */
  start: string | null;
  /** The folder its files are in, ending in `/`. */
  dir: string;
}

/**
 * A release as Kith records it: with each page version that uses it (so the version keeps it),
 * and for a library the user added. Its files are found from where it came from: a built-in one
 * in Kith's assets, another in `<dataDir>/page-libs/<id>/<version>/`.
 */
export type LibraryEntry = Omit<
  LibraryRelease,
  "fonts" | "start" | "dir" | "styles" | "scripts"
> & {
  styles: LibraryStyle[];
  scripts: LibraryFile[];
};

/** The entry Kith records for a release. */
export function libraryEntry(release: LibraryRelease): LibraryEntry {
  return {
    id: release.id,
    name: release.name,
    version: release.version,
    builtIn: release.builtIn,
    license: release.license,
    use: release.use,
    styles: release.styles.map((style) => ({ ...style })),
    scripts: release.scripts.map((script) => ({ ...script })),
  };
}

/** A built-in library as a release, its files in `dir`. */
export function builtInRelease(library: PageLibrary, dir = PAGE_LIBS_DIR): LibraryRelease {
  return {
    id: library.id,
    name: library.name,
    version: library.version,
    builtIn: true,
    license: library.license,
    use: library.use,
    styles: library.styles,
    scripts: library.scripts,
    fonts: library.fonts,
    start: library.start,
    dir,
  };
}

/** The built-in libraries, as releases. */
export const BUILT_IN_RELEASES: readonly LibraryRelease[] = PAGE_LIBRARIES.map((library) =>
  builtInRelease(library),
);

export function libraryMarker(id: string): string {
  return `<script ${LIBRARY_ATTRIBUTE}="${id}"></script>`;
}

function libraryById(id: string): PageLibrary | undefined {
  return PAGE_LIBRARIES.find((library) => library.id === id);
}

/** True for a `<script>` that carries the library attribute, valid or not. */
export function isLibraryScript(element: Element): boolean {
  return element.tagName === "script" && element.attrs.some((a) => a.name === LIBRARY_ATTRIBUTE);
}

const MARKER = /^<script data-kith-lib="([a-z][a-z0-9-]{0,39})"><\/script>$/;

/**
 * The library id a marker names, or null when the element is not exactly a marker. The marker is
 * judged on its source text, which must be `libraryMarker(id)` character for character (an HTML
 * `<script>`, not one inside SVG). Judging the parsed element instead would accept spellings
 * (`<SCRIPT …>`, `&#99;hartjs`, a repeated attribute) that the insertion would then have to find
 * the same way. Whether the id is on Kith's list is for the caller.
 */
export function markerId(element: Element, html: string): string | null {
  if (element.tagName !== "script" || element.namespaceURI !== "http://www.w3.org/1999/xhtml") {
    return null;
  }
  const at = element.sourceCodeLocation;
  if (!at) return null;
  return MARKER.exec(html.slice(at.startOffset, at.endOffset))?.[1] ?? null;
}

/** The built-in library a marker names, or null (see `markerId`). */
export function markerLibrary(element: Element, html: string): PageLibrary | null {
  const id = markerId(element, html);
  return id === null ? null : (libraryById(id) ?? null);
}

/** Every file of a library, each with its pinned sha256. */
export function libraryFiles(library: Pick<LibraryRelease, "styles" | "scripts" | "fonts">) {
  return [...library.styles, ...library.scripts, ...library.fonts] as LibraryFile[];
}

/**
 * True when `text` can sit inside an inline `<script>` (or `<style>`) and end exactly at the
 * closing tag Kith writes after it, as the HTML tokenizer reads it. In a style nothing but
 * `</style` ends it. In a script, `</script` ends it, and a `<script` opener (then a space, `/`
 * or `>`) after a `<!--` makes the browser skip the next `</script>`, so the code would swallow
 * the page after it: Kith refuses any `<script` opener. A `<!--` alone is harmless: in the
 * "escaped" state it starts, the script still ends at `</script>`. Mermaid and highlight.js
 * carry a `<!--` in a string or a regular expression and no `<script` opener, so they go in
 * byte for byte.
 */
export function safeInline(text: string, tag: "script" | "style"): boolean {
  if (tag === "style") return !/<\/style/i.test(text);
  if (/<\/script/i.test(text)) return false;
  return !/<script[\t\n\f\r />]/i.test(text);
}

/** Insertions by release (folder, id, version and file hashes). */
const insertionCache = new Map<string, string>();

/** The release folders that have a cached insertion (for tests). */
/** Forgets the cached insertions of the releases in `dir` (a release folder, or a library's). */
export function forgetInsertions(dir: string): void {
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  for (const key of [...insertionCache.keys()])
    if (key.split("\0")[0]!.startsWith(prefix)) insertionCache.delete(key);
}

export function cachedInsertionDirs(): string[] {
  return [...new Set([...insertionCache.keys()].map((key) => key.split("\0")[0]!))];
}

function readPinned(library: LibraryRelease, file: LibraryFile): Buffer {
  const bytes = readFileSync(`${library.dir}${file.file}`);
  if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
    throw new Error(`The ${library.name} file ${file.file} does not match its pinned sha256.`);
  }
  return bytes;
}

/** The trailing source map comment is dropped: the map is not shipped and a page fetches nothing. */
function withoutSourceMap(text: string): string {
  return text
    .replace(/\n\/\/# sourceMappingURL=\S*\s*$/, "\n")
    .replace(/\/\*# sourceMappingURL=\S*\s*\*\/\s*$/, "")
    .trimEnd();
}

/**
 * Each `src:` of an `@font-face` that names a font Kith keeps becomes that font alone, as a
 * woff2 `data:` URL: a page may load nothing, and woff2 is what every browser Kith supports reads.
 * A library the user added keeps its styles as they are; the page's policy loads nothing they
 * name, so only `data:` URLs work in them.
 */
function withFontsInside(library: LibraryRelease, css: string, fonts: Map<string, Buffer>): string {
  if (!library.builtIn) return css;
  const out = css.replace(/src:([^;}]*)/g, (whole, sources: string) => {
    const woff2 = /url\((?:[^)]*\/)?([^/)]+\.woff2)\)/.exec(sources)?.[1];
    const bytes = woff2 ? fonts.get(woff2) : undefined;
    if (!bytes) return whole;
    return `src:url(data:font/woff2;base64,${bytes.toString("base64")}) format("woff2")`;
  });
  if (/url\((?!data:font\/woff2;base64,)/.test(out)) {
    throw new Error(`The ${library.name} styles name a file Kith does not keep.`);
  }
  return out;
}

/**
 * What Kith puts in place of a library's marker: one `<style>` for its styles (fonts inside),
 * `<script>` for each of its code files, then `<script>` for Kith's start script. Every file must
 * match its pinned sha256, and each part must be safe inline (throws otherwise).
 */
export function releaseInsertion(
  library: LibraryRelease,
  options: { cache?: boolean } = {},
): string {
  const key = [
    library.dir,
    library.id,
    library.version,
    ...libraryFiles(library).map((file) => `${file.file}=${file.sha256}`),
  ].join("\0");
  const cached = insertionCache.get(key);
  if (cached !== undefined) return cached;
  const fonts = new Map<string, Buffer>();
  for (const font of library.fonts) {
    fonts.set(font.file.slice(font.file.lastIndexOf("/") + 1), readPinned(library, font));
  }
  const parts: Array<{ tag: "script" | "style"; text: string }> = [];
  const css = library.styles.map((style) => {
    const text = withFontsInside(
      library,
      withoutSourceMap(readPinned(library, style).toString("utf8")),
      fonts,
    );
    return style.dark ? `@media screen and (prefers-color-scheme: dark){${text}}` : text;
  });
  if (css.length > 0) parts.push({ tag: "style", text: css.join("\n") });
  for (const script of library.scripts) {
    parts.push({
      tag: "script",
      text: withoutSourceMap(readPinned(library, script).toString("utf8")),
    });
  }
  if (library.start) parts.push({ tag: "script", text: library.start });
  for (const part of parts) {
    if (!safeInline(part.text, part.tag)) {
      throw new Error(`The ${library.name} file cannot be put inline in a page.`);
    }
  }
  const text = parts.map((part) => `<${part.tag}>${part.text}</${part.tag}>`).join("");
  if (options.cache !== false) insertionCache.set(key, text);
  return text;
}

/** A built-in library's insertion (see `releaseInsertion`). `dir` is for tests. */
export function libraryInsertion(id: PageLibraryId, dir = PAGE_LIBS_DIR): string {
  const library = libraryById(id);
  if (!library) throw new Error(`Unknown page library ${id}.`);
  return releaseInsertion(builtInRelease(library, dir));
}

/** The library's main code as it goes into a page. */
export function libraryCode(id: PageLibraryId): string {
  const library = libraryById(id);
  if (!library) throw new Error(`Unknown page library ${id}.`);
  const release = builtInRelease(library);
  return withoutSourceMap(readPinned(release, library.scripts[0]).toString("utf8"));
}

/** The ids of the libraries a page names with exact markers, each once, in page order. */
export function markerIds(html: string): string[] {
  if (!html.includes(`<script ${LIBRARY_ATTRIBUTE}="`)) return [];
  const ids = new Set<string>();
  for (const element of liveElements(parsePage(html))) {
    const id = markerId(element, html);
    if (id !== null) ids.add(id);
  }
  return [...ids];
}

/**
 * The page with each library marker replaced, in place, by its library inline (see
 * `releaseInsertion`): before the page's own scripts that follow it. `libraries` are the releases
 * the page may use: by default the built-in ones; for a saved version, the releases it was
 * published with. A library named twice is inserted once, at its first marker. A page without
 * markers comes back unchanged; a marker for a library not given, or a malformed one, is left as
 * it is (the checker refuses it).
 */
export function withLibraries(
  html: string,
  libraries: readonly LibraryRelease[] = BUILT_IN_RELEASES,
): string {
  // Every accepted marker contains this text exactly, so a page without it has none.
  if (!html.includes(`<script ${LIBRARY_ATTRIBUTE}="`)) return html;
  const byId = new Map(libraries.map((library) => [library.id, library]));
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const inserted = new Set<string>();
  for (const element of liveElements(parsePage(html))) {
    const id = markerId(element, html);
    const library = id === null ? undefined : byId.get(id);
    const at = element.sourceCodeLocation;
    if (!library || !at) continue;
    const text = inserted.has(library.id) ? "" : releaseInsertion(library);
    inserted.add(library.id);
    replacements.push({ start: at.startOffset, end: at.endOffset, text });
  }
  if (replacements.length === 0) return html;
  let out = "";
  let from = 0;
  for (const { start, end, text } of replacements) {
    out += html.slice(from, start) + text;
    from = end;
  }
  return out + html.slice(from);
}
