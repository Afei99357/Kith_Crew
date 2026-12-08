/** Left in the task's folder, not merged: each file with Include, only while it can be included. */
import type { ChangeFile } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LeftFiles } from "./components/LeftFiles.js";

const file = (path: string, over: Partial<ChangeFile> = {}): ChangeFile => ({
  path,
  oldPath: null,
  status: "untracked",
  additions: 2,
  deletions: 0,
  binary: false,
  ...over,
});
const render = (files: ChangeFile[], canInclude: boolean, including: string | null = null) =>
  renderToStaticMarkup(createElement(LeftFiles, { files, canInclude, including, onInclude() {} }));

describe("Left in the task's folder", () => {
  it("lists each file or folder with Include", () => {
    const html = render([file("test_calc.py"), file("__pycache__/", { additions: null })], true);
    expect(html).toContain("Left in the task&#x27;s folder, not merged");
    expect(html).toContain("test_calc.py");
    expect(html).toContain("2 lines");
    expect(html).toContain("__pycache__/");
    expect(html).toContain("folder");
    expect(html).toContain('aria-label="Include test_calc.py"');
    expect(html).toContain('aria-label="Include __pycache__/"');
  });

  it("offers no Include when the task can't take it, and nothing when empty", () => {
    expect(render([file("a.py")], false)).not.toContain("Include a.py");
    expect(render([], true)).toBe("");
  });

  it("says which file is being included and holds the others", () => {
    const html = render([file("a.py"), file("b.py")], true, "a.py");
    expect(html).toContain("Including…");
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });
});
