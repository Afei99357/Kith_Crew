import { serialize, serializeOuter } from "parse5";
import { describe, expect, it } from "vitest";
import {
  compareSections,
  pageHashes,
  sectionChanges,
  sectionHashes,
  serializeMarkup,
} from "../apps/server/src/pages/page-changes.js";
import { parsePage } from "../apps/server/src/pages/page-html.js";
import { scaled } from "./fixtures/time-scale.js";

const page = (body: string) =>
  `<!doctype html><html><head><title>t</title></head><body><main>${body}</main></body></html>`;

const goal = '<section id="goal"><h2>Goal</h2><p>Fine-tune  the\n  model.</p></section>';
const trials =
  '<section id="trials"><h2>Trials</h2><table><tr id="t1"><td>5e-5</td></tr></table></section>';
const evaluation = '<section id="evaluation"><h2>Evaluation</h2><p>Accuracy.</p></section>';

describe("sectionChanges", () => {
  it("first version: every section is added, in page order", () => {
    expect(sectionChanges(null, page(goal + trials + evaluation))).toEqual({
      added: ["goal", "trials", "evaluation"],
      removed: [],
      changed: [],
      pageWide: false,
    });
  });

  it("unchanged page: nothing", () => {
    const html = page(goal + trials);
    expect(sectionChanges(html, html)).toEqual({
      added: [],
      removed: [],
      changed: [],
      pageWide: false,
    });
  });

  it("whitespace-only differences outside <pre> are not changes", () => {
    const before = page(goal + trials);
    const after = page(
      `\n  ${goal.replace("Fine-tune  the\n  model.", "Fine-tune the model.")}\n\n${trials}\n`,
    );
    expect(sectionChanges(before, after)).toEqual({
      added: [],
      removed: [],
      changed: [],
      pageWide: false,
    });
  });

  it("whitespace inside <pre> and script text count", () => {
    const pre = (text: string) => `<section id="code"><pre>${text}</pre></section>`;
    expect(sectionChanges(page(pre("a  b")), page(pre("a b"))).changed).toEqual(["code"]);
    const script = (text: string) => `<section id="chart"><script>${text}</script></section>`;
    expect(sectionChanges(page(script("draw(1)")), page(script("draw(2)"))).changed).toEqual([
      "chart",
    ]);
  });

  it("one edited section: changed", () => {
    const before = page(goal + trials + evaluation);
    const after = page(goal + trials.replace("5e-5", "3e-5") + evaluation);
    expect(sectionChanges(before, after)).toEqual({
      added: [],
      removed: [],
      changed: ["trials"],
      pageWide: false,
    });
  });

  it("an attribute change is a change", () => {
    const before = page(goal + trials);
    const after = page(goal + trials.replace('id="t1"', 'id="t1" data-kith-label="Trial 1"'));
    expect(sectionChanges(before, after).changed).toEqual(["trials"]);
  });

  it("renamed id: removed and added", () => {
    const before = page(goal + trials);
    const after = page(goal + trials.replace('id="trials"', 'id="runs"'));
    expect(sectionChanges(before, after)).toEqual({
      added: ["runs"],
      removed: ["trials"],
      changed: [],
      pageWide: false,
    });
  });

  it("reorder only: nothing", () => {
    expect(
      sectionChanges(page(goal + trials + evaluation), page(evaluation + goal + trials)),
    ).toEqual({ added: [], removed: [], changed: [], pageWide: false });
  });

  it("sections directly in <body> count too; nested sections are part of their parent", () => {
    const body = (inner: string) =>
      `<!doctype html><html><head></head><body><section id="a"><section id="inner">${inner}</section></section></body></html>`;
    expect(sectionChanges(body("x"), body("y"))).toEqual({
      added: [],
      removed: [],
      changed: ["a"],
      pageWide: false,
    });
  });
});

describe("section hashes", () => {
  it("one hash per section in page order; comparing hashes gives the same changes", () => {
    const before = page(goal + trials + evaluation);
    const after = page(evaluation + goal + trials.replace("5e-5", "3e-5"));
    const old = sectionHashes(parsePage(before));
    expect(old.map((s) => s.id)).toEqual(["goal", "trials", "evaluation"]);
    expect(old.every((s) => /^[0-9a-f]{64}$/.test(s.sha256))).toBe(true);
    expect(compareSections(old, sectionHashes(parsePage(after)))).toEqual(
      sectionChanges(before, after),
    );
    expect(compareSections([], old)).toEqual({
      added: ["goal", "trials", "evaluation"],
      removed: [],
      changed: [],
      pageWide: false,
    });
  });

  it("hashes a 10 MB page's sections quickly once it is parsed", () => {
    const filler = (id: string) =>
      `<section id="${id}"><h2>${id}</h2>${"<p>Some   words\n  across lines and a <b>bold</b> bit.</p>".repeat(20000)}</section>`;
    const ids = Array.from({ length: 9 }, (_, i) => `part-${i}`);
    const html = page(ids.map(filler).join(""));
    expect(html.length).toBeGreaterThan(9 * 1024 * 1024);
    expect(html.length).toBeLessThan(10 * 1024 * 1024);
    const document = parsePage(html);
    const started = performance.now();
    const hashes = sectionHashes(document);
    const changes = compareSections(hashes, hashes);
    const took = performance.now() - started;
    expect(hashes).toHaveLength(9);
    expect(changes).toEqual({ added: [], removed: [], changed: [], pageWide: false });
    expect(took).toBeLessThan(scaled(1500));
  });
});

describe("changes outside every section", () => {
  const withHead = (style: string, body: string, tail = "") =>
    `<!doctype html><html><head><title>t</title><style>${style}</style></head><body><main>${body}</main>${tail}</body></html>`;
  const changes = (before: string, after: string) => {
    const a = pageHashes(parsePage(before));
    const b = pageHashes(parsePage(after));
    return compareSections(a.sections, b.sections, { before: a.rest, after: b.rest });
  };

  it("a <style> in <head> changed alone: page-wide, no section", () => {
    expect(
      changes(withHead("h2{color:red}", goal + trials), withHead("h2{color:blue}", goal + trials)),
    ).toEqual({
      added: [],
      removed: [],
      changed: [],
      pageWide: true,
    });
  });

  it("a shared <script> after <main> changed alone: page-wide", () => {
    const draw = (axis: string) => `<script>draw({ y: "${axis}" })</script>`;
    expect(
      changes(
        withHead("", goal + trials, draw("Loss")),
        withHead("", goal + trials, draw("Loss (lower is better)")),
      ),
    ).toMatchObject({ changed: [], pageWide: true });
  });

  it("a section changed alone: that section, not page-wide", () => {
    expect(
      changes(
        withHead("h2{}", goal + trials),
        withHead("h2{}", goal + trials.replace("5e-5", "3e-5")),
      ),
    ).toEqual({ added: [], removed: [], changed: ["trials"], pageWide: false });
  });

  it("whitespace outside sections, section order and Kith's summary are not page-wide", () => {
    const summary = (text: string) =>
      `<script type="application/json" id="kith-page">{"summary": "${text}"}</script>`;
    const before = withHead("h2{}", goal + trials + evaluation, summary("First"));
    const after = withHead("h2{}", `\n  ${evaluation}\n${goal}  ${trials}`, summary("Second"));
    expect(changes(before, after)).toEqual({
      added: [],
      removed: [],
      changed: [],
      pageWide: false,
    });
  });

  it("without the version before's page-wide hash: not page-wide", () => {
    const a = pageHashes(parsePage(withHead("a{}", goal)));
    const b = pageHashes(parsePage(withHead("b{}", goal)));
    expect(compareSections(a.sections, b.sections, { before: null, after: b.rest }).pageWide).toBe(
      false,
    );
    expect(compareSections([], b.sections).pageWide).toBe(false);
  });
});

describe("serializeMarkup", () => {
  it("writes what parse5 writes, so hashes saved before stay comparable", () => {
    const html = `<!doctype html><html lang="en"><head><title>a &amp; b</title><style>p > a { color: red }</style><script>if (a < b && c > d) {}</script></head><body><main><!-- note --><section id="s" data-x='say "hi" & \u00a0 bye'><h2>T&lt;1&gt;\u00a0</h2><br><img src="a.png" alt="x"><input disabled><template><p>in <b>template</b></p></template><noscript><p>no</p></noscript><textarea>  keep\n  </textarea><pre>  pre  </pre><svg xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1 1"><use xlink:href="#a"></use><foreignObject><p>f</p></foreignObject></svg><math><mi xml:lang="en">x</mi></math><table><tr><td>1</td></tr></table></section></main></body></html>`;
    const document = parsePage(html);
    expect(serializeMarkup(document, false)).toBe(serialize(document));
    const section = document.childNodes[1]!;
    expect(serializeMarkup(section, true)).toBe(serializeOuter(section));
  });

  it("serializes markup nested 4000 deep, which the checker accepts", () => {
    const document = parsePage(
      page(`<section id="a">${"<div>".repeat(4000)}deep${"</div>".repeat(4000)}</section>`),
    );
    expect(serializeMarkup(document, false)).toContain("deep");
    expect(() => sectionHashes(document)).not.toThrow();
  });
});
