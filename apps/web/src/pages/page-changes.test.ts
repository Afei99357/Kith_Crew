import type { PageChangesView } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChangesPanel } from "./PageChanges.js";

const view = (over: Partial<PageChangesView> = {}): PageChangesView => ({
  from: 1,
  to: 2,
  sections: [
    {
      id: "overview",
      title: "Overview",
      status: "changed",
      diff: [
        { op: "same", text: "keep " },
        { op: "del", text: "old" },
        { op: "add", text: "new" },
      ],
    },
    { id: "extra", title: "Extra", status: "added", diff: [{ op: "add", text: "fresh" }] },
  ],
  pageWide: true,
  cut: false,
  ...over,
});

const html = (v: PageChangesView) =>
  renderToStaticMarkup(createElement(ChangesPanel, { changes: v, onClose: () => {} }));

describe("ChangesPanel", () => {
  it("shows each section with its status and marked words", () => {
    const out = html(view());
    expect(out).toContain("Changes since v1");
    expect(out).toContain("Overview");
    expect(out).toContain("changed");
    expect(out).toContain("added");
    expect(out).toContain("<del>old</del>");
    expect(out).toContain("<ins>new</ins>");
    expect(out).toContain("keep ");
    expect(out).toContain("Page-wide changes outside sections");
    expect(out).toContain("Close");
  });

  it("omits the page-wide line when nothing is page-wide", () => {
    expect(html(view({ pageWide: false }))).not.toContain("Page-wide");
  });

  it("renders hostile text as text", () => {
    const out = html(
      view({
        sections: [
          {
            id: "a",
            title: "<b>t</b>",
            status: "changed",
            diff: [
              { op: "add", text: "<img src=x onerror=alert(1)>" },
              { op: "del", text: "<script>x</script>" },
            ],
          },
        ],
      }),
    );
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script");
    expect(out).not.toContain("<b>t");
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("shows the cut notice only when cut", () => {
    expect(html(view({ cut: true }))).toContain("too long to compare");
    expect(html(view({ cut: false }))).not.toContain("too long to compare");
  });

  it("shows a page-wide change with no sections, without the empty notice", () => {
    const out = html(view({ sections: [], pageWide: true }));
    expect(out).toContain("Page-wide changes outside sections");
    expect(out).not.toContain("No section changed");
  });
});
