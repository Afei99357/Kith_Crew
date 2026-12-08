import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PAGE_LIMITS } from "@kith/contracts";
import { parse } from "parse5";
import { afterEach, describe, expect, it } from "vitest";
import { FRAME_SCRIPT } from "../apps/server/src/pages/frame-script.js";
import { checkPage } from "../apps/server/src/pages/page-check.js";
import { pageInstructions } from "../apps/server/src/pages/page-instructions.js";
import {
  libraryCode,
  libraryFiles,
  libraryInsertion,
  libraryMarker,
  PAGE_LIBRARIES,
  PAGE_LIBS_DIR,
  safeInline,
  withLibraries,
} from "../apps/server/src/pages/page-libraries.js";
import { startPageServer, withFrameScript } from "../apps/server/src/pages/page-server.js";
import { submitVersion } from "../apps/server/src/pages/page-store.js";
import { SAMPLE_PAGE } from "./fixtures/pages/sample-page.js";

const MARKER = '<script data-kith-lib="chartjs"></script>';
const SUMMARY = { title: "Chart", summary: "Numbers.", sections: ["numbers"] };
const page = (head: string, body = "") =>
  `<!doctype html><html><head><meta charset="utf-8"><title>t</title>${head}</head><body><script type="application/json" id="kith-page">${JSON.stringify(SUMMARY)}</script><section id="numbers"><table><tr><td>1</td></tr></table>${body}</section></body></html>`;
const options = { knownSecrets: [], allowedSecrets: [] };
const rules = (html: string) => {
  const result = checkPage(html, options);
  return result.ok ? [] : result.problems.map((p) => p.rule);
};

/** The `<style>` and `<script>` parts of an insertion, in order. */
function parts(text: string): Array<{ tag: "script" | "style"; text: string }> {
  return [...text.matchAll(/<(script|style)>([\s\S]*?)<\/\1>/g)].map((m) => ({
    tag: m[1] as "script" | "style",
    text: m[2]!,
  }));
}

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("page libraries", () => {
  it("lists Chart.js, Mermaid, KaTeX and highlight.js, each file pinned, with its license", () => {
    expect(PAGE_LIBRARIES.map((l) => l.id)).toEqual(["chartjs", "mermaid", "katex", "highlightjs"]);
    expect(PAGE_LIBRARIES.map((l) => `${l.name} ${l.version}`)).toEqual([
      "Chart.js 4.6.1",
      "Mermaid 12.3.0",
      "KaTeX 0.19.1",
      "highlight.js 11.12.0",
    ]);
    for (const library of PAGE_LIBRARIES) {
      const files = libraryFiles(library);
      expect(files.length).toBeGreaterThan(0);
      for (const { file, sha256 } of files) {
        const bytes = readFileSync(join(PAGE_LIBS_DIR, file));
        expect(createHash("sha256").update(bytes).digest("hex"), file).toBe(sha256);
      }
      expect(existsSync(join(PAGE_LIBS_DIR, library.licenseFile))).toBe(true);
      expect(library.use.length).toBeGreaterThan(10);
    }
    expect(readFileSync(join(PAGE_LIBS_DIR, "chartjs-4.6.1.min.js"), "utf8")).toContain(
      "Chart.js v4.6.1",
    );
    expect(readFileSync(join(PAGE_LIBS_DIR, "highlightjs-11.12.0.min.js"), "utf8")).toContain(
      "Highlight.js v11.12.0",
    );
  });

  it("each pinned release was published at least two weeks before it was pinned", () => {
    for (const library of PAGE_LIBRARIES) {
      const days = (Date.parse(library.pinned) - Date.parse(library.published)) / 86_400_000;
      expect(days, library.id).toBeGreaterThanOrEqual(14);
    }
  });

  it("a library file found changed is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-libsha-"));
    dirs.push(dir);
    const library = PAGE_LIBRARIES.find((l) => l.id === "katex")!;
    for (const { file } of libraryFiles(library)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), readFileSync(join(PAGE_LIBS_DIR, file)));
    }
    const font = libraryFiles(library).find((f) => f.file.endsWith(".woff2"))!.file;
    writeFileSync(join(dir, font), "changed");
    expect(() => libraryInsertion("katex", `${dir}/`)).toThrow(/sha256/);
  });

  it("only text that cannot end or change an inline script or style goes in", () => {
    expect(safeInline("var a = '<!-->';", "script")).toBe(true);
    expect(safeInline("var a = 1 < b;", "script")).toBe(true);
    expect(safeInline("x = /<(script|pre)[\\s>]/", "script")).toBe(true);
    expect(safeInline("var a = '</script>';", "script")).toBe(false);
    expect(safeInline("var a = '</SCRIPT ';", "script")).toBe(false);
    // `<!--` followed by `<script` makes the browser read past the closing tag.
    expect(safeInline("a('<!--'); b('<script>')", "script")).toBe(false);
    expect(safeInline("a('<!--'); b('<SCRIPT\n')", "script")).toBe(false);
    expect(safeInline("a('<script>')", "script")).toBe(false);
    // Every character the tokenizer accepts after a tag name: `/` and form feed too.
    expect(safeInline("a('<!--'); b('<script/')", "script")).toBe(false);
    expect(safeInline("a('<!--'); b('<script\f')", "script")).toBe(false);
    expect(safeInline(".a{}", "style")).toBe(true);
    expect(safeInline("<!-- <script> .a{}", "style")).toBe(true);
    expect(safeInline(".a{content:'</style>'}", "style")).toBe(false);
    expect(safeInline(".a{content:'</StYlE'}", "style")).toBe(false);
  });

  it("an HTML parser shows why: <!-- then <script swallows the page, <!-- alone does not", () => {
    // The scripts an HTML parser finds in `<script>${body}</script><p id="after">after</p>`.
    const read = (body: string) => {
      const document = parse(
        `<!doctype html><html><head></head><body><script>${body}</script><p id="after">after</p></body></html>`,
      );
      const scripts: string[] = [];
      let after = false;
      const walk = (node: any) => {
        if (node.nodeName === "script") scripts.push(node.childNodes[0]?.value ?? "");
        if (node.nodeName === "p" && node.attrs.some((a: { value: string }) => a.value === "after"))
          after = true;
        for (const child of node.childNodes ?? []) walk(child);
      };
      walk(document);
      return { scripts, after };
    };
    const swallowing = "var a = '<!--'; var b = '<script>';";
    expect(safeInline(swallowing, "script")).toBe(false);
    // The closing tag Kith writes is not the end: the page after it becomes script text.
    const broken = read(swallowing);
    expect(broken.after).toBe(false);
    expect(broken.scripts[0]).not.toBe(swallowing);

    const harmless = "var a = '<!--'; var r = /<!--(?:-?>|[\\s\\S]*?(?:-->|$))/; var c = '<!-->';";
    expect(safeInline(harmless, "script")).toBe(true);
    const fine = read(harmless);
    expect(fine.scripts).toEqual([harmless]);
    expect(fine.after).toBe(true);
  });

  it("the library code is safe to inline: no closing tag, no source map", () => {
    for (const library of PAGE_LIBRARIES) {
      const text = libraryInsertion(library.id);
      expect(text).not.toContain("sourceMappingURL");
      for (const part of parts(text))
        expect(safeInline(part.text, part.tag), library.id).toBe(true);
    }
    expect(libraryCode("chartjs")).not.toMatch(/<\/script|<!--/i);
    expect(libraryCode("chartjs").length).toBeGreaterThan(100_000);
  });

  it("each library goes in as its styles, its code, then Kith's own start script", () => {
    expect(parts(libraryInsertion("chartjs")).map((p) => p.tag)).toEqual(["script"]);
    expect(parts(libraryInsertion("katex")).map((p) => p.tag)).toEqual(["style", "script"]);
    expect(parts(libraryInsertion("highlightjs")).map((p) => p.tag)).toEqual(["style", "script"]);
    const mermaid = parts(libraryInsertion("mermaid"));
    expect(mermaid.map((p) => p.tag)).toEqual(["script", "script"]);
    expect(mermaid[1]!.text).toBe(
      'mermaid.initialize({ startOnLoad: true, securityLevel: "strict", htmlLabels: false, flowchart: { htmlLabels: false }, secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "htmlLabels", "flowchart"] })',
    );
  });

  it("KaTeX's fonts are inside its CSS as woff2 data: URLs, nothing else is loaded", () => {
    const css = parts(libraryInsertion("katex"))[0]!.text;
    const urls = [...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]!);
    expect(urls).toHaveLength(20);
    for (const url of urls) expect(url).toMatch(/^data:font\/woff2;base64,[A-Za-z0-9+/]+=*$/);
    expect(css.match(/@font-face/g)).toHaveLength(20);
    expect(css).not.toMatch(/format\("(woff|truetype)"\)/);
    expect(css).toContain(".katex");
  });

  it("highlight.js has its common languages and a light and a dark theme", () => {
    const [css, js] = parts(libraryInsertion("highlightjs"));
    expect(js!.text).toContain("Highlight.js v11.12.0");
    for (const name of ["JavaScript", "Python", "TypeScript", "Bash", "JSON", "SQL"]) {
      expect(js!.text).toContain(`name:"${name}"`);
    }
    expect(css!.text).toContain("Theme: GitHub");
    // Dark on screen only: printing stays light.
    expect(css!.text).toMatch(
      /@media screen and \(prefers-color-scheme: dark\)\{[\s\S]*Theme: GitHub Dark/,
    );
    expect(css!.text).not.toMatch(/@media \(prefers-color-scheme: dark\)/);
  });

  it("a page with all four libraries, as served, stays under the 10 MB limit", () => {
    const all = PAGE_LIBRARIES.map((l) => libraryMarker(l.id)).join("");
    const html = page(all);
    expect(rules(html)).toEqual([]);
    const served = withFrameScript(withLibraries(html));
    console.log(
      "[pages-libraries] served bytes with all four libraries:",
      Buffer.byteLength(served),
    );
    expect(Buffer.byteLength(served)).toBeLessThan(PAGE_LIMITS.maxBytes);
  });

  it("an HTML parser reads each inserted library as its own elements and keeps the page after it", () => {
    const all = PAGE_LIBRARIES.map((l) => libraryMarker(l.id)).join("");
    const html = page(all, '<p id="after">after</p>');
    const served = withLibraries(html);
    const document = parse(served);
    const found: Array<{ tag: string; text: string }> = [];
    const walk = (node: any) => {
      if (node.nodeName === "script" || node.nodeName === "style") {
        if (!node.attrs.some((a: { name: string }) => a.name === "type")) {
          found.push({ tag: node.nodeName, text: node.childNodes[0]?.value ?? "" });
        }
      }
      for (const child of node.childNodes ?? []) walk(child);
    };
    walk(document);
    const expected = PAGE_LIBRARIES.flatMap((l) => parts(libraryInsertion(l.id)));
    expect(found.map((f) => f.tag)).toEqual(expected.map((p) => p.tag));
    for (let i = 0; i < expected.length; i++)
      expect(found[i]!.text === expected[i]!.text).toBe(true);
    expect(served).toContain('<p id="after">after</p></section></body></html>');
  });

  it("the marker passes the check; an unknown library or a changed marker fails", () => {
    expect(rules(page(MARKER))).toEqual([]);
    expect(rules(page("", MARKER))).toEqual([]);
    expect(rules(page('<script data-kith-lib="plotly"></script>'))).toEqual(["external"]);
    expect(rules(page('<script data-kith-lib="chartjs" src="#x"></script>'))).toEqual(["external"]);
    expect(rules(page('<script data-kith-lib="chartjs">alert(1)</script>'))).toEqual(["external"]);
    expect(rules(page('<script data-kith-lib="chartjs" type="module"></script>'))).toEqual([
      "external",
    ]);
  });

  it("withLibraries inserts Chart.js once, in place of the marker", () => {
    const html = page(MARKER, `${MARKER}<script>new Chart(document.body, {});</script>`);
    const served = withLibraries(html);
    const code = libraryCode("chartjs");
    expect(served.split(code).length - 1).toBe(1);
    expect(served).not.toContain("data-kith-lib");
    // In place: before the page's own scripts.
    expect(served.indexOf(code)).toBeLessThan(served.indexOf("new Chart("));
    expect(served.indexOf(code)).toBeLessThan(served.indexOf("<body>"));
  });

  it.each(["mermaid", "katex", "highlightjs"] as const)(
    "withLibraries inserts %s once, in place of its exact marker",
    (id) => {
      const marker = libraryMarker(id);
      expect(marker).toBe(`<script data-kith-lib="${id}"></script>`);
      const html = page(marker, `${marker}<script>use();</script>`);
      expect(rules(html)).toEqual([]);
      const served = withLibraries(html);
      const insertion = libraryInsertion(id);
      expect(served.split(insertion).length - 1).toBe(1);
      expect(served).not.toContain("data-kith-lib");
      expect(served.indexOf(insertion)).toBeLessThan(served.indexOf("<body>"));
      expect(served.indexOf(insertion)).toBeLessThan(served.indexOf("use();"));
      // Only the library named goes in: none of the others' code.
      for (const other of PAGE_LIBRARIES.filter((library) => library.id !== id)) {
        expect(served, other.id).not.toContain(libraryCode(other.id));
      }
      const spelt = `<script data-kith-lib='${id}'></script>`;
      expect(rules(page(spelt))).toEqual(["external"]);
      expect(withLibraries(page(spelt))).toBe(page(spelt));
    },
  );

  it("withLibraries leaves a page without markers byte-identical", () => {
    const html = page("<script>var a = 1;</script>");
    expect(withLibraries(html)).toBe(html);
    expect(withLibraries(SAMPLE_PAGE)).toBe(SAMPLE_PAGE);
  });

  it("withLibraries leaves unknown and malformed markers as they are", () => {
    const html = page('<script data-kith-lib="plotly"></script>');
    expect(withLibraries(html)).toBe(html);
  });

  it.each([
    '<SCRIPT DATA-KITH-LIB="chartjs"></SCRIPT>',
    '<script data-kith-lib="&#99;hartjs"></script>',
    '<script data-kith-lib="chartjs" data-kith-lib="chartjs"></script>',
    "<script data-kith-lib='chartjs'></script>",
    "<script data-kith-lib=chartjs></script>",
    '<script  data-kith-lib="chartjs"></script>',
  ])("a marker spelt differently, %s, is refused and not inserted", (marker) => {
    expect(rules(page(marker))).toEqual(["external"]);
    expect(withLibraries(page(marker))).toBe(page(marker));
  });

  it("the exact marker is accepted and inserted", () => {
    expect(rules(page(MARKER))).toEqual([]);
    expect(withLibraries(page(MARKER))).toContain(libraryCode("chartjs"));
  });

  it("a marker inside SVG is refused", () => {
    expect(rules(page("", `<svg>${MARKER}</svg>`))).toEqual(["external"]);
  });

  it("a marker inside <template> passes and stays inert: not replaced", () => {
    const html = page("", `<template>${MARKER}</template>`);
    expect(rules(html)).toEqual([]);
    expect(withLibraries(html)).toBe(html);
  });

  it("marker text in a comment or in another script's string is not replaced", () => {
    const inComment = page("", `<!-- ${MARKER} -->`);
    expect(rules(inComment)).toEqual([]);
    expect(withLibraries(inComment)).toBe(inComment);
    const inString = page(
      "",
      `<script>var s = '<script data-kith-lib="chartjs"><\\/script>';</script>`,
    );
    expect(rules(inString)).toEqual([]);
    expect(withLibraries(inString)).toBe(inString);
  });

  it("with a marker first in <head>, the frame script still comes first", () => {
    const html = `<!doctype html><html><head>${MARKER}<meta charset="utf-8"><title>t</title></head><body><script type="application/json" id="kith-page">${JSON.stringify(SUMMARY)}</script><section id="numbers"><p>1</p></section></body></html>`;
    expect(rules(html)).toEqual([]);
    const served = withFrameScript(withLibraries(html));
    expect(served.startsWith(`<!doctype html><html><head>${FRAME_SCRIPT}<script>`)).toBe(true);
    expect(served).toContain(libraryCode("chartjs"));
  });

  it("the page server inserts the library after the frame script", async () => {
    const root = mkdtempSync(join(tmpdir(), "kith-pages-libs-"));
    dirs.push(root);
    const pagesRoot = join(root, "pages");
    const work = join(pagesRoot, "p1", "work");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "page.html"), page(MARKER));
    const result = await submitVersion({
      pagesRoot,
      pageId: "p1",
      candidate: join(work, "page.html"),
      whatChanged: "first",
      knownSecrets: [],
      allowedSecrets: [],
    });
    expect(result.ok).toBe(true);
    // The stored version keeps the marker.
    expect(readFileSync(join(pagesRoot, "p1", "versions", "1.html"), "utf8")).toContain(MARKER);
    const server = await startPageServer({
      host: "127.0.0.1",
      port: 0,
      pagesRoot,
      appPort: 8787,
      published: () => true,
    });
    closers.push(server.close);
    const body = await new Promise<string>((resolve, reject) => {
      httpRequest({ host: "127.0.0.1", port: server.port, path: "/p/p1/v/1" }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve(text));
      })
        .on("error", reject)
        .end();
    });
    expect(body).toContain(libraryCode("chartjs"));
    expect(body).toContain(`<head>${FRAME_SCRIPT}<meta charset="utf-8">`);
    const html = parse(body).childNodes.find((n) => n.nodeName === "html");
    const head = html && "childNodes" in html ? html.childNodes[0] : undefined;
    const scripts =
      head && "childNodes" in head ? head.childNodes.filter((n) => n.nodeName === "script") : [];
    expect(scripts).toHaveLength(2);
  });
});

describe("page instructions", () => {
  it("the instructions name the files, the rules, the submit tool and the libraries", () => {
    const text = pageInstructions({
      agent: { kind: "page", workFile: "page.html" },
      libraries: PAGE_LIBRARIES,
      skills: [],
    });
    expect(text).toContain("page.html");
    expect(text).not.toContain("template.html");
    expect(text).toContain("submit_page");
    // Websites: fetched with a shell command, through Kith's sandbox, which asks the user.
    const websites = text.split("\n").filter((l) => /\bsite\b|website/i.test(l));
    expect(websites.join("\n")).toContain("curl -sL");
    expect(websites.join("\n")).toMatch(/never answer from memory/);
    // A fetch tool of the agent's own (OpenCode's webfetch) goes through the same question.
    expect(websites.join("\n")).toMatch(/or your own web fetch tool if you have one/);
    expect(websites.join("\n")).not.toMatch(/You have no other web tool/);
    expect(websites.join("\n")).toMatch(/Kith asks the user/);
    expect(websites.join("\n")).toMatch(
      /If the fetch fails while Kith is asking the user, end your turn and say you're waiting for their answer/,
    );
    expect(websites.join("\n")).toMatch(/Kith restarts you when they answer/);
    expect(websites.join("\n")).toMatch(/paste or attach/);
    expect(text).toContain(MARKER);
    expect(text).toContain("Chart.js 4.");
    for (const library of PAGE_LIBRARIES) {
      const lines = text.split("\n").filter((l) => l.includes(libraryMarker(library.id)));
      expect(lines, library.id).toHaveLength(1);
      expect(lines[0]).toContain(`${library.name} ${library.version}`);
      expect(lines[0]).toContain(library.use);
    }
    expect(text).toContain('id="kith-page"');
    expect(text).toContain("data-kith-label");
    expect(text).toMatch(/at most two questions/i);
    expect(text).toContain("materially extends the page's explanation");
    expect(text).toMatch(/secret/i);
    expect(text).toMatch(/internet/i);
    // What the checker refuses, said up front so the agent does not loop on refusals.
    expect(text).toMatch(/relative path/i);
    expect(text).toContain("<noscript>");
    expect(text).toContain("<base>");
    expect(text).toMatch(/meta refresh/i);
    expect(text).toContain("xmlns");
    expect(text).toContain("srcdoc");
    expect(text).toContain("ping");
    expect(text).toMatch(/png, jpeg, gif, webp or avif/i);
    expect(text).toMatch(/never an SVG data: URL/i);
    expect(text).toMatch(/links to other sites are fine as normal <a href> links/i);
  });

  it("the instructions put each chart and diagram inside a labelled element", () => {
    const text = pageInstructions({
      agent: { kind: "page", workFile: "page.html" },
      libraries: PAGE_LIBRARIES,
      skills: [],
    });
    expect(text).toContain(
      'Put each chart (canvas or svg) and each diagram inside an element with data-kith-label, for example <figure data-kith-label="Loss chart">',
    );
  });

  it("the instructions keep what a chart shows in its own section, so a change to it is seen there", () => {
    const text = pageInstructions({
      agent: { kind: "page", workFile: "page.html" },
      libraries: PAGE_LIBRARIES,
      skills: [],
    });
    expect(text).toContain(
      "Kith tells the user which sections changed in each version by comparing each section's markup",
    );
    expect(text).toMatch(/titles, axis labels.*in the chart's own section/);
  });
});
