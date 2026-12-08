import { describe, expect, it } from "vitest";
import {
  escapeXml,
  PREVIEW_MAX_BYTES,
  previewForVersion,
  previewSvg,
} from "../apps/server/src/pages/page-preview.js";
import { SAMPLE_PAGE } from "./fixtures/pages/sample-page.js";

const FORBIDDEN = /<image|foreignObject|<script|url\(|<style/i;

describe("previewSvg", () => {
  it("makes a thumbnail", () => {
    const svg = previewSvg({
      title: "Fine-tuning plan",
      markdown:
        "## Overview {#overview}\n\n| Item | Value |\n| --- | --- |\n| First | 1 |\n| Second | 2 |",
    });
    expect(svg).toMatch(/^<svg [^>]*viewBox="0 0 320 200"/);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg).toContain(">Fine-tuning plan</text>");
    expect(svg).toContain(">Overview</text>");
    expect(svg).toContain(">Item · Value</text>");
    expect(svg).toContain(">First · 1</text>");
    expect(svg).not.toContain("---");
  });

  it("draws no icon; the title starts at the left edge", () => {
    const svg = previewSvg({ title: "t", markdown: "" });
    expect(svg).not.toContain("<g transform=");
    expect(svg).toContain('<text x="16" y="32"');
  });

  it("takes three lines from the first list when there is no table", () => {
    const svg = previewSvg({
      title: "T",
      markdown: "## H\n\n- one\n- [x] two\n3. three\n- four",
    });
    for (const item of ["one", "two", "three"]) expect(svg).toContain(`>${item}</text>`);
    expect(svg).not.toContain("four");
  });

  it("escapes page text", () => {
    const hostile = `]]><image href="x"><script>alert(1)</script> &amp; "q" 'a'`;
    const svg = previewSvg({
      title: hostile,
      markdown: `## ${hostile}\n\n| ${hostile} | b |\n| --- | --- |\n| ${hostile} | c |`,
    });
    expect(svg).not.toMatch(FORBIDDEN);
    expect(svg).not.toContain("]]>");
    expect(svg.match(/<[^>]*>/g)!.some((tag) => /href/i.test(tag))).toBe(false);
    expect(svg.match(/&lt;image href/g)).toHaveLength(4);
    expect(svg.match(/&gt;&lt;script&gt;/g)).toHaveLength(4);
    // Every `<` in the output opens one of Kith's own elements.
    expect(
      svg.match(/<[^>]*>/g)!.every((tag) => /^<\/?(svg|rect|g|path|circle|text)\b/.test(tag)),
    ).toBe(true);
    expect(previewSvg({ title: `'a' & "b" <c>`, markdown: "" })).toContain(
      ">&apos;a&apos; &amp; &quot;b&quot; &lt;c&gt;</text>",
    );
  });

  it("escapes the five markup characters", () => {
    expect(escapeXml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&apos;");
    expect(escapeXml("]]>")).toBe("]]&gt;");
  });

  it("shows a title as it is, not as Markdown", () => {
    const svg = previewSvg({ title: "my_file_name *x*", markdown: "" });
    expect(svg).toContain(">my_file_name *x*</text>");
  });

  it("drops characters XML cannot hold", () => {
    const svg = previewSvg({ title: "a\u0000b\u0008c￾d", markdown: "" });
    expect(svg).toContain(">abcd</text>");
  });

  it("cuts long lines with an ellipsis", () => {
    const svg = previewSvg({ title: "x".repeat(200), markdown: "" });
    expect(svg).toContain(`>${"x".repeat(37)}…</text>`);
  });

  it("stays within 8 KB for a huge first table and worst-case characters", () => {
    const row = `| ${"&<\"'".repeat(500)} | ${"😀".repeat(500)} |`;
    const markdown = `## ${"<".repeat(5000)}\n\n${[row, "| - | - |", ...Array(5000).fill(row)].join("\n")}`;
    const svg = previewSvg({ title: "&".repeat(5000), markdown });
    expect(Buffer.byteLength(svg)).toBeLessThanOrEqual(PREVIEW_MAX_BYTES);
    expect(svg.endsWith("</svg>")).toBe(true);
  });

  it("drops body lines, never markup, when a lower cap is exceeded", () => {
    const input = { title: "T", markdown: "- one\n- two\n- three" };
    const full = previewSvg(input);
    const cap = Buffer.byteLength(full) - 10;
    const cut = previewSvg(input, cap);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(cap);
    expect(cut).toContain(">one</text>");
    expect(cut).not.toContain(">three</text>");
    expect(cut.endsWith("</svg>")).toBe(true);
  });

  it("reads a page's HTML through the Markdown hand-off", () => {
    const html = SAMPLE_PAGE.replace(
      /<table>[\s\S]*?<\/table>/,
      "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>&lt;2&gt;</td></tr></table>",
    );
    const svg = previewForVersion({ title: "Page title", html });
    expect(svg).toContain(">Overview</text>");
    expect(svg).toContain(">A · B</text>");
    expect(svg).toContain(">1 · &lt;2&gt;</text>");
  });
});
