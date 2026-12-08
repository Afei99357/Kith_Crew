/**
 * The page guide that comes with Kith, `kith-pages`: one text, pasted into a page agent's
 * instructions. These checks hold its shape and Kith's page rules, never its wording.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkPage, pageSummary } from "../apps/server/src/pages/page-check.js";
import {
  allElements,
  attr,
  type Element,
  isElement,
  parsePage,
} from "../apps/server/src/pages/page-html.js";
import { libraryMarker, PAGE_LIBRARIES } from "../apps/server/src/pages/page-libraries.js";
import { BUNDLED_SKILLS } from "../apps/server/src/services/skills-service.js";

const GUIDE = join(BUNDLED_SKILLS, "kith-pages", "SKILL.md");
const guide = existsSync(GUIDE) ? readFileSync(GUIDE, "utf8") : "";
/** The guide without its frontmatter. */
const body = guide.replace(/^---\n[\s\S]*?\n---\n/, "");
/** Every ```html block in the guide. */
const blocks = [...body.matchAll(/```html\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
const isCompletePage = (html: string) => /^\s*<!doctype html>/i.test(html);
/** The text of the section `## A starter`, up to the next `##` heading. */
const starterSection = body.split(/^## /m).find((part) => part.startsWith("A starter\n")) ?? "";
const starter =
  [...starterSection.matchAll(/```html\n([\s\S]*?)```/g)]
    .map((m) => m[1] ?? "")
    .find(isCompletePage) ?? "";
const starterCss = starter.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";

function labelledAncestor(element: Element): boolean {
  for (let node: unknown = element.parentNode; node; node = (node as Element).parentNode) {
    if (isElement(node as Element) && attr(node as Element, "data-kith-label") !== undefined)
      return true;
  }
  return false;
}

const HEADINGS = [
  "Read the request first",
  "Patterns",
  "When a picture earns its place",
  "Layout and type",
  "Writing",
  "A starter",
  "When the user comes back",
  "Look before you submit",
];

describe("the page guide that comes with Kith", () => {
  it("is one file with its license and notice, and no references", () => {
    expect(readdirSync(join(BUNDLED_SKILLS, "kith-pages")).sort()).toEqual([
      "LICENSE",
      "NOTICE",
      "SKILL.md",
    ]);
    expect(guide).toMatch(/^---\nname: kith-pages\ndescription: \S.{39,}\n---\n/);
    expect(body).not.toMatch(/\]\((?!#)[^)]*\)/); // no link to a file or a site
  });

  it("has its eight sections, in order, and is 3,000 to 4,100 words", () => {
    expect([...body.matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual(HEADINGS);
    const words = body.split(/\s+/).filter(Boolean).length;
    expect(words).toBeGreaterThanOrEqual(3000);
    expect(words).toBeLessThanOrEqual(4100);
  });

  it("gives complete example pages that pass Kith's page check", () => {
    const pages = blocks.filter(isCompletePage);
    expect(pages.length).toBeGreaterThan(0);
    for (const html of pages) {
      const result = checkPage(html, { knownSecrets: [], allowedSecrets: [] });
      expect(result.ok ? [] : result.problems).toEqual([]);
    }
  });

  it("gives snippets that refer to nothing outside the page", () => {
    const snippets = blocks.filter((html) => !isCompletePage(html));
    expect(snippets.length).toBeGreaterThanOrEqual(3);
    for (const html of snippets) {
      expect(html).not.toMatch(/https?:|\/\/[a-z]/i);
      const page = `<!doctype html><html><head><title>t</title></head><body>${html}</body></html>`;
      const result = checkPage(page, { knownSecrets: [], allowedSecrets: [] });
      expect(
        result.ok
          ? []
          : result.problems.filter((p) => p.rule === "external" || p.rule === "secret"),
      ).toEqual([]);
    }
  });

  it("names libraries only by Kith's exact markers", () => {
    const written = guide.match(/<script[^>]*data-kith-lib[^>]*>\s*<\/script>/g) ?? [];
    const known = new Set(PAGE_LIBRARIES.map((library) => libraryMarker(library.id)));
    for (const marker of written) expect(known.has(marker), marker).toBe(true);
    expect(guide).toContain(libraryMarker("chartjs"));
    expect(guide).toContain(libraryMarker("mermaid"));
    expect(guide).toContain('<pre class="mermaid">');
  });

  it("puts every chart and diagram in a labelled element, and leaves out xmlns", () => {
    let drawn = 0;
    for (const html of blocks) {
      expect(html).not.toMatch(/xmlns/);
      for (const element of allElements(parsePage(html))) {
        const mermaid = element.tagName === "pre" && attr(element, "class") === "mermaid";
        if (element.tagName !== "canvas" && element.tagName !== "svg" && !mermaid) continue;
        drawn += 1;
        expect(labelledAncestor(element), `<${element.tagName}>`).toBe(true);
      }
    }
    expect(drawn).toBeGreaterThanOrEqual(2);
  });

  it("prints with beforeprint and afterprint, not a data-printing flag", () => {
    expect(guide).not.toMatch(/data-printing|dataset\.printing/);
    expect(guide).toContain("beforeprint");
    expect(guide).toContain("afterprint");
  });

  it("has no kinds, no template file and no reference files", () => {
    expect(guide).not.toMatch(/template\.html|references\/|"kind"/);
  });

  it("the notice names its Apache-2.0 sources, and every heading it points at exists", () => {
    expect(readFileSync(join(BUNDLED_SKILLS, "kith-pages", "LICENSE"), "utf8")).toContain(
      "Apache License",
    );
    const notice = readFileSync(join(BUNDLED_SKILLS, "kith-pages", "NOTICE"), "utf8");
    expect(notice).toMatch(/project-artifact/);
    expect(notice).toMatch(/changed/);
    const cited = [...notice.replace(/\s+/g, " ").matchAll(/SKILL\.md "([^"]+)"/g)].map(
      (m) => m[1]!,
    );
    expect(cited.length).toBeGreaterThan(3);
    for (const heading of cited) expect(HEADINGS, heading).toContain(heading);
  });
});

describe("the guide's starter", () => {
  it("is the one complete page of the starter section, at most 110 lines, with no kind", () => {
    expect(starter.split("\n").length).toBeLessThanOrEqual(110);
    expect(starter).toContain('name="viewport"');
    const result = checkPage(starter, { knownSecrets: [], allowedSecrets: [] });
    expect(result.ok ? [] : result.problems).toEqual([]);
    expect(Object.keys(pageSummary(starter)!).sort()).toEqual(["sections", "summary", "title"]);
  });

  it("defines every variable the guide's code uses", () => {
    const defined = new Set([...starterCss.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    for (const html of blocks)
      for (const m of html.matchAll(/var\((--[a-z0-9-]+)[,)]|css\("(--[a-z0-9-]+)"\)/g))
        expect(defined.has(m[1] ?? m[2]!), m[1] ?? m[2]).toBe(true);
  });

  it("never lets words break inside tables: no anywhere-wrapping or fixed layout on the page or its tables", () => {
    const rules = [...starterCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selectors: m[1]!.split(",").map((s) => s.trim()),
      body: m[2]!,
    }));
    const wide = new Set(["html", "body", "*", ":root", "table", "th", "td", "main", "section"]);
    for (const rule of rules.filter((r) => r.selectors.some((s) => wide.has(s))))
      expect(rule.body, rule.selectors.join(",")).not.toMatch(
        /overflow-wrap:\s*anywhere|word-break:\s*break-all|table-layout:\s*fixed/,
      );
  });

  it("puts its table in a wrapper that scrolls on screen and not in print", () => {
    const table = [...allElements(parsePage(starter))].find(
      (element) => element.tagName === "table",
    )!;
    const wrapper = attr(table.parentNode as Element, "class")!;
    expect(starterCss).toMatch(new RegExp(`\\.${wrapper}\\s*\\{[^}]*overflow-x:\\s*auto`));
    const print = starterCss.slice(starterCss.indexOf("@media print"));
    expect(print).toMatch(new RegExp(`\\.${wrapper}\\s*\\{[^}]*overflow:\\s*visible`));
    expect(print).toContain("thead { display: table-header-group; }");
    expect(print).toMatch(/tr[^{]*\{ break-inside: avoid; \}/);
  });

  it("has no look of its own: the look tokens are empty, light and dark, for the agent to fill", () => {
    const dark = starterCss.slice(
      starterCss.indexOf("@media screen and (prefers-color-scheme: dark)"),
    );
    const light = starterCss.slice(0, starterCss.length - dark.length);
    for (const token of [
      "bg",
      "surface",
      "text",
      "muted",
      "line",
      "line-soft",
      "accent",
      "highlight",
    ]) {
      expect(light).toMatch(new RegExp(`--${token}: ;`));
      expect(dark).toMatch(new RegExp(`--${token}: ;`));
    }
    expect(light).toContain("--body-font: ;");
    expect(light).toContain("--heading-font: ;");
    // No colour in the starter outside the status and series tokens.
    const colours = starterCss.replace(/--(good|warn|bad|series-\d): #[0-9a-f]{6};/g, "");
    expect(colours).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(/i);
  });

  it("asks for a look chosen per page before any markup", () => {
    const reading = body
      .split(/^## /m)
      .find((part) => part.startsWith("Read the request first\n"))!;
    expect(reading.match(/^\d\. \*\*/gm)).toHaveLength(5);
    expect(reading).toMatch(/^5\. \*\*How it should look\.\*\*/m);
  });

  it("has light and dark tokens, dark on screen only and off while printing", () => {
    expect(starterCss).toContain("color-scheme: light dark");
    expect(starterCss).toContain("@media screen and (prefers-color-scheme: dark)");
    expect(starterCss).toContain(":root:not(.printing)");
    for (let i = 1; i <= 6; i++) expect(starterCss).toContain(`--series-${i}:`);
  });
});
