import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FRAME_RECT_MAX, PAGE_COMMENTS_MAX, PAGE_LIMITS, parseFrameMessage } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { sectionHashes } from "../apps/server/src/pages/page-changes.js";
import { checkPage, pageSummary } from "../apps/server/src/pages/page-check.js";
import { parsePage } from "../apps/server/src/pages/page-html.js";
import { knownSecretValues, scanSecrets } from "../apps/server/src/pages/secret-scan.js";
import { scaled } from "./fixtures/time-scale.js";

const SUMMARY = {
  title: "Plan",
  summary: "What we will do.",
  sections: ["goal", "trials"],
};

function page(body: string, summary: unknown = SUMMARY, head = ""): string {
  const json =
    summary === null
      ? ""
      : `<script type="application/json" id="kith-page">${JSON.stringify(summary)}</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>t</title>${head}</head><body>${json}${body}</body></html>`;
}
const SECTIONS =
  '<section id="goal"><h1>Goal</h1></section><section id="trials"><p>Trials</p></section>';
const options = { knownSecrets: [], allowedSecrets: [] };

function rules(html: string): string[] {
  const result = checkPage(html, options);
  return result.ok ? [] : result.problems.map((p) => p.rule);
}

describe("checkPage", () => {
  it("accepts a valid page and returns its summary", () => {
    const result = checkPage(page(SECTIONS), options);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.summary.sections).toEqual(["goal", "trials"]);
  });

  it("returns each section's hash, from the same parse", () => {
    const html = page(SECTIONS);
    const result = checkPage(html, options);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sections.map((s) => s.id)).toEqual(["goal", "trials"]);
    expect(result.sections).toEqual(sectionHashes(parsePage(html)));
  });

  it("refuses two sections with the same id", () => {
    const twice = '<section id="goal"><p>a</p></section><section id="goal"><p>b</p></section>';
    expect(rules(page(twice, { ...SUMMARY, sections: ["goal"] }))).toEqual(["sections"]);
    expect(rules(page(twice))).toEqual(["sections"]);
  });

  it("accepts sections inside one wrapping element, not nested ones", () => {
    const html = page(
      '<main><section id="goal"><section id="inner"></section></section><section id="trials"></section></main>',
    );
    expect(checkPage(html, options).ok).toBe(true);
  });

  it("accepts a summary that carries a kind, and the kind is ignored", () => {
    for (const kind of ["plan", "poem"]) {
      const html = page(SECTIONS, { ...SUMMARY, kind });
      expect(checkPage(html, options).ok).toBe(true);
      expect("kind" in pageSummary(html)!).toBe(false);
    }
  });

  it("refuses a missing or invalid summary", () => {
    expect(rules(page(SECTIONS, null))).toEqual(["summary"]);
    expect(rules(page(SECTIONS, { ...SUMMARY, sections: ["a", "a"] }))).toContain("summary");
    expect(rules(page(SECTIONS).replace('{"title"', "{nope"))).toEqual(["summary"]);
  });

  it("refuses section ids that differ from the summary", () => {
    expect(rules(page('<section id="trials"></section><section id="goal"></section>'))).toEqual([
      "sections",
    ]);
    expect(rules(page('<section id="goal"></section>'))).toEqual(["sections"]);
  });

  it("refuses a doneWhen entry naming an unknown section", () => {
    const summary = { ...SUMMARY, doneWhen: [{ text: "x", section: "nowhere" }] };
    expect(rules(page(SECTIONS, summary))).toEqual(["summary"]);
    const ok = {
      ...SUMMARY,
      doneWhen: [{ text: "x", section: "goal" }],
      openQuestions: [{ text: "y", section: null }],
    };
    expect(checkPage(page(SECTIONS, ok), options).ok).toBe(true);
  });

  it.each([
    '<script src="https://x/a.js"></script>',
    '<img src="//x/i.png">',
    '<link rel=stylesheet href="https://x">',
    "<style>@import url(https://x)</style>",
    '<style>@import "https://x";</style>',
    '<div style="background:url(http://x/y)"></div>',
    '<form action="https://x"></form>',
    '<button formaction="https://x"></button>',
    '<base href="https://x">',
    '<meta http-equiv="refresh" content="0;url=https://x">',
    '<img srcset="https://x 1x">',
    '<video poster="https://x/p.png"></video>',
    '<object data="https://x/o"></object>',
    '<noscript><img src="https://x"></noscript>',
    '<template><img src="https://x"></template>',
  ])("refuses an external reference: %s", (fragment) => {
    expect([...new Set(rules(page(SECTIONS + fragment)))]).toEqual(["external"]);
  });

  it("allows data: images and an outside <a> link", () => {
    const html = page(
      `${SECTIONS}<img src="data:image/png;base64,AAAA"><img srcset="data:image/png;base64,AAAA 1x, data:image/png;base64,BBBB 2x"><a href="https://example.com">x</a><a href="#goal">y</a><style>div{background:url("data:image/png;base64,AA")}</style>`,
    );
    expect(checkPage(html, options).ok).toBe(true);
  });

  it("names the section of an external reference", () => {
    const html = page(
      '<section id="goal"></section><section id="trials"><img src="https://x"></section>',
    );
    const result = checkPage(html, options);
    expect(!result.ok && result.problems[0]?.section).toBe("trials");
  });

  it("refuses a page over 10 MB, accepts one just under", () => {
    const image = (bytes: number) => `<img src="data:image/png;base64,${"A".repeat(bytes)}">`;
    const started = Date.now();
    const under = checkPage(page(SECTIONS + image(9.9 * 1024 * 1024)), options);
    expect(under.ok).toBe(true);
    const over = checkPage(page(SECTIONS + image(PAGE_LIMITS.maxBytes)), options);
    expect(over.ok ? [] : over.problems.map((p) => p.rule)).toEqual(["size"]);
    expect(Date.now() - started).toBeLessThan(scaled(5000));
  });

  it("reports a secret with its section and never its value", () => {
    const key = `sk-proj-${"a1B2".repeat(10)}`;
    const result = checkPage(
      page(`<section id="goal"></section><section id="trials">${key}</section>`),
      options,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems).toMatchObject([{ rule: "secret", section: "trials" }]);
      expect(JSON.stringify(result)).not.toContain(key);
    }
  });
});

describe("scanSecrets", () => {
  const section = (text: string) => `<section id="trials">${text}</section>`;
  it.each([
    ["openai", `sk-proj-${"a".repeat(40)}`],
    ["openai", `sk-ant-${"b".repeat(30)}`],
    ["aws", "AKIAABCDEFGHIJKLMNOP"],
    ["github", `ghp_${"c".repeat(36)}`],
    ["github", `github_pat_${"d".repeat(30)}`],
    ["slack", "xoxb-1234567890-abcdef"],
    ["private-key", "-----BEGIN RSA PRIVATE KEY-----"],
  ])("finds a %s key and names the section, never the value", (kind, value) => {
    const result = scanSecrets(section(`<!-- ${value} -->`), [], []);
    expect(result).toEqual([{ kind, section: "trials" }]);
    expect(JSON.stringify(result)).not.toContain(value);
  });

  it("gives null outside any section", () => {
    expect(scanSecrets(`<p>AKIAABCDEFGHIJKLMNOP</p>`, [], [])).toEqual([
      { kind: "aws", section: null },
    ]);
  });

  it('does not flag the words "Bearer token" or "sk-…"', () => {
    expect(
      scanSecrets(section("Send a Bearer token. Keys look like sk-… or sk-xxx."), [], []),
    ).toEqual([]);
  });

  it("skips an allowed match", () => {
    const key = `sk-${"z".repeat(30)}`;
    expect(scanSecrets(section(key), [], [key])).toEqual([]);
  });

  it("finds a known value from a .env file and skips an allowed one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pages-secrets-"));
    writeFileSync(path.join(dir, ".env"), 'API_KEY="abcd1234efgh"\nSHORT=abc\n');
    const known = knownSecretValues([dir]);
    expect(known).toContain("abcd1234efgh");
    expect(known).not.toContain("abc");
    const html = section("value abcd1234efgh here");
    expect(scanSecrets(html, known, [])).toEqual([{ kind: "known", section: "trials" }]);
    expect(scanSecrets(html, known, ["abcd1234efgh"])).toEqual([]);
  });
});

describe("parseFrameMessage", () => {
  it("accepts the one message a frame may send", () => {
    expect(parseFrameMessage({ type: "error", message: "x" })).toEqual({
      type: "error",
      message: "x",
    });
  });
  it("refuses print: it only goes from Kith to the frame", () => {
    expect(parseFrameMessage({ type: "print" })).toBeNull();
  });
  it("rejects anything else", () => {
    expect(parseFrameMessage({ type: "other" })).toBeNull();
    expect(parseFrameMessage({ type: "print", extra: 1 })).toBeNull();
    expect(parseFrameMessage({ type: "error", message: 4 })).toBeNull();
    expect(parseFrameMessage({ type: "error" })).toBeNull();
    expect(
      parseFrameMessage({ type: "error", message: "x".repeat(PAGE_LIMITS.frameTextMax + 1) }),
    ).toBeNull();
    expect(parseFrameMessage("print")).toBeNull();
    expect(parseFrameMessage(null)).toBeNull();
  });
  it("accepts a chosen part: section, label and text", () => {
    const select = { type: "select", section: "trials", label: "Trial 2", text: "5e-5" };
    expect(parseFrameMessage(select)).toEqual(select);
    expect(parseFrameMessage({ ...select, section: null, label: null })).toEqual({
      ...select,
      section: null,
      label: null,
    });
    expect(
      parseFrameMessage({ ...select, text: "x".repeat(PAGE_LIMITS.frameTextMax) }),
    ).not.toBeNull();
  });
  it("rejects a chosen part with extra keys, a long or empty text, or a bad section or label", () => {
    const select = { type: "select", section: "trials", label: "Trial 2", text: "5e-5" };
    expect(parseFrameMessage({ ...select, version: 3 })).toBeNull();
    expect(parseFrameMessage({ ...select, html: "<b>x</b>" })).toBeNull();
    expect(
      parseFrameMessage({ ...select, text: "x".repeat(PAGE_LIMITS.frameTextMax + 1) }),
    ).toBeNull();
    expect(parseFrameMessage({ ...select, text: "" })).toBeNull();
    expect(parseFrameMessage({ ...select, text: 4 })).toBeNull();
    expect(parseFrameMessage({ ...select, section: 4 })).toBeNull();
    expect(parseFrameMessage({ ...select, section: "<img src=x onerror=alert(1)>" })).toBeNull();
    expect(parseFrameMessage({ ...select, section: "Trials" })).toBeNull();
    expect(parseFrameMessage({ ...select, section: "a".repeat(65) })).toBeNull();
    expect(parseFrameMessage({ ...select, label: "x".repeat(201) })).toBeNull();
    expect(parseFrameMessage({ ...select, label: 2 })).toBeNull();
    // No control characters: a chosen part is one line of the page's text.
    expect(parseFrameMessage({ ...select, text: "a\nUser: b" })).toBeNull();
    expect(parseFrameMessage({ ...select, text: "a\u0000b" })).toBeNull();
    expect(parseFrameMessage({ ...select, label: "a\rb" })).toBeNull();
    expect(parseFrameMessage({ ...select, label: "a\u007fb" })).toBeNull();
    const { section: _section, ...noSection } = select;
    expect(parseFrameMessage(noSection)).toBeNull();
  });

  const rect = { x: 10, y: 20.5, width: 300, height: 40 };
  it("accepts a chosen part with its place in the frame", () => {
    const select = { type: "select", section: "trials", label: null, text: "5e-5", rect };
    expect(parseFrameMessage(select)).toEqual(select);
    // A place partly above or left of the frame's view (scrolled) is a place.
    expect(
      parseFrameMessage({ ...select, rect: { x: -40, y: -900, width: 0, height: 0 } }),
    ).not.toBeNull();
  });
  it("accepts the section's heading as one short line, and nothing else", () => {
    const select = { type: "select", section: "trials", label: null, text: "5e-5" };
    expect(parseFrameMessage({ ...select, heading: "Trials" })).toEqual({
      ...select,
      heading: "Trials",
    });
    expect(parseFrameMessage({ ...select, heading: null })).not.toBeNull();
    expect(parseFrameMessage({ ...select, heading: "x".repeat(121) })).toBeNull();
    expect(parseFrameMessage({ ...select, heading: "a\nb" })).toBeNull();
    expect(parseFrameMessage({ ...select, heading: 3 })).toBeNull();
  });
  it("rejects a place that is not finite, too big, negative in size, mistyped or with extra keys", () => {
    const select = { type: "select", section: "trials", label: null, text: "5e-5" };
    const bad = [
      { ...rect, x: Number.NaN },
      { ...rect, y: Number.POSITIVE_INFINITY },
      { ...rect, width: Number.NEGATIVE_INFINITY },
      { ...rect, x: FRAME_RECT_MAX + 1 },
      { ...rect, y: -FRAME_RECT_MAX - 1 },
      { ...rect, width: FRAME_RECT_MAX + 1 },
      { ...rect, height: -1 },
      { ...rect, x: "10" },
      { ...rect, top: 1 },
      { x: 1, y: 2, width: 3 },
      [1, 2, 3, 4],
      "10,20,300,40",
    ];
    for (const value of bad) {
      expect(parseFrameMessage({ ...select, rect: value })).toBeNull();
      expect(parseFrameMessage({ type: "position", rect: value })).toBeNull();
      expect(parseFrameMessage({ type: "anchors", items: [{ n: 1, rect: value }] })).toBeNull();
    }
  });
  it("accepts deselect, the selection's new place, and the places of tracked comments", () => {
    expect(parseFrameMessage({ type: "deselect" })).toEqual({ type: "deselect" });
    expect(parseFrameMessage({ type: "position", rect })).toEqual({ type: "position", rect });
    expect(parseFrameMessage({ type: "position", rect: null })).toEqual({
      type: "position",
      rect: null,
    });
    const anchors = {
      type: "anchors",
      items: [
        { n: 1, rect },
        { n: 2, rect: null },
      ],
    };
    expect(parseFrameMessage(anchors)).toEqual(anchors);
  });
  it("rejects a forged deselect, position or anchors message", () => {
    expect(parseFrameMessage({ type: "deselect", text: "x" })).toBeNull();
    expect(parseFrameMessage({ type: "position" })).toBeNull();
    expect(parseFrameMessage({ type: "anchors", items: [{ n: 0, rect }] })).toBeNull();
    expect(parseFrameMessage({ type: "anchors", items: [{ n: 1.5, rect }] })).toBeNull();
    expect(
      parseFrameMessage({ type: "anchors", items: [{ n: PAGE_COMMENTS_MAX + 1, rect }] }),
    ).toBeNull();
    expect(
      parseFrameMessage({
        type: "anchors",
        items: Array.from({ length: PAGE_COMMENTS_MAX + 1 }, () => ({ n: 1, rect })),
      }),
    ).toBeNull();
    expect(parseFrameMessage({ type: "anchors", items: [{ n: 1, rect, extra: 1 }] })).toBeNull();
    // Kith's own messages to the frame are never accepted from it.
    expect(parseFrameMessage({ type: "track", anchors: [] })).toBeNull();
    expect(parseFrameMessage({ type: "reveal", n: 1 })).toBeNull();
    expect(parseFrameMessage({ type: "clear" })).toBeNull();
  });
});

describe("knownSecretValues across folders", () => {
  it("finds secret files in every folder", () => {
    const a = mkdtempSync(path.join(tmpdir(), "pages-a-"));
    const b = mkdtempSync(path.join(tmpdir(), "pages-b-"));
    writeFileSync(path.join(a, ".env"), "ONE=first-secret-value\n");
    writeFileSync(path.join(b, ".env"), "TWO=second-secret-value\n");
    expect(knownSecretValues([a, b]).sort()).toEqual(["first-secret-value", "second-secret-value"]);
  });
});

describe("checkPage, deny by default", () => {
  it.each([
    '<svg><image href="https://x"></image></svg>',
    '<svg><use xlink:href="https://x"></use></svg>',
    '<iframe srcdoc="&lt;img src=https://x&gt;"></iframe>',
    '<iframe src="data:text/html,<img src=https://x>"></iframe>',
    '<img src="data:image/svg+xml,<svg/>">',
    '<table background="https://x"></table>',
    '<a href="#goal" ping="https://x">x</a>',
    '<link rel="preload" as="image" imagesrcset="https://x 1x">',
    "<div style=\"background:image-set('https://x' 1x)\"></div>",
    "<style>a{background:u\\72l(https://x)}</style>",
    '<style>@import/**/"https://x";</style>',
    '<style>a{content:"/*"} b{background:url(https://x)} /* */</style>',
    '<div data-x="https://x"></div>',
    '<div title="//x/y"></div>',
    '<svg><a href="https://x"></a></svg>',
    '<img src="\thttps://x">',
    '<img src="img/local.png">',
  ])("refuses %s", (fragment) => {
    expect(rules(page(SECTIONS + fragment))).toEqual(["external"]);
  });

  it("allows plain text that has a colon, and blob: and raster data:", () => {
    const html = page(
      `${SECTIONS}<div title="Note: this is fine"></div><img src="blob:abc"><img src="data:image/webp;base64,AA"><area href="https://example.com">`,
    );
    expect(checkPage(html, options).ok).toBe(true);
  });

  it("checks a style with a million url( in about 2 seconds", () => {
    const started = Date.now();
    const result = checkPage(
      page(`${SECTIONS}<style>${"url(".repeat(1_000_000)}</style>`),
      options,
    );
    expect(result.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(scaled(2000));
  });

  it("never copies a secret from a section id into a message", () => {
    const token = `ghp_${"a1B2".repeat(10)}`;
    const html = page(`<section id="goal"></section><section id="${token}"></section>`);
    const result = checkPage(html, options);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(token);
    const lower = `sk-proj-${"ab12".repeat(10)}`;
    const summary = {
      ...SUMMARY,
      sections: ["goal", lower],
      doneWhen: [{ text: "x", section: `${lower}z` }],
    };
    const second = checkPage(
      page(`<section id="goal"></section><section id="${lower}"></section>`, summary),
      options,
    );
    expect(second.ok).toBe(false);
    expect(JSON.stringify(second)).not.toContain(lower);
  });

  it("finds a secret written as HTML entities, and names its section", () => {
    const html = page(
      `<section id="goal"></section><section id="trials">sk&#45;proj&#x2d;${"a1B2".repeat(10)}</section>`,
    );
    const result = checkPage(html, options);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems).toMatchObject([{ rule: "secret", section: "trials" }]);
    const inAttr = checkPage(
      page(`${SECTIONS}<div title="AKIA&#65;BCDEFGHIJKLMNOP"></div>`),
      options,
    );
    expect(inAttr.ok ? [] : inAttr.problems.map((p) => p.rule)).toEqual(["secret"]);
  });
});

describe("checkPage, fix round 2", () => {
  it.each([
    '<svg><rect fill="url(https://x/a.svg#g)"></rect></svg>',
    '<svg><rect filter="url(//x/a.svg#g)"></rect></svg>',
    '<svg><rect mask="url(https://x/m)"></rect></svg>',
    '<svg><rect clip-path="url(https://x/c)"></rect></svg>',
    '<svg><path marker-start="url(https://x/m)"></path></svg>',
    '<svg><animate attributeName="href" values="#a;https://x/a.png"></animate></svg>',
    '<svg><set attributeName="href" to="//x/a.png"></set></svg>',
    '<svg><rect fill="\\75rl(https://x/a.svg#g)"></rect></svg>',
    '<svg><rect filter="u\\72l(//x/f)"></rect></svg>',
    '<svg><animate attributeName="fill" values="\\75rl(https://x)"></animate></svg>',
  ])("refuses %s", (fragment) => {
    expect(rules(page(SECTIONS + fragment))).toEqual(["external"]);
  });

  it("allows a local url() reference", () => {
    const html = page(`${SECTIONS}<svg><rect fill="url(#g)" filter="url(#f)"></rect></svg>`);
    expect(checkPage(html, options).ok).toBe(true);
  });

  it("never copies a tag name into a message", () => {
    const tag = `sk-proj-${"ab12".repeat(10)}`;
    const result = checkPage(page(`${SECTIONS}<${tag} src="https://x"></${tag}>`), options);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(tag);
  });
});

describe("checkPage, final review", () => {
  it("refuses <noscript>, which a browser parses differently from the checker", () => {
    const html = page(
      '<section id="goal"><noscript><p title="</noscript><img src=https://evil.example/x.png>"></p></noscript></section><section id="trials"></section>',
    );
    const result = checkPage(html, options);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems.map((p) => p.rule)).toContain("external");
      expect(JSON.stringify(result.problems)).not.toContain("evil");
    }
  });

  it("does not find the summary inside <template> or <noscript>", () => {
    const json = `<script type="application/json" id="kith-page">${JSON.stringify(SUMMARY)}</script>`;
    const html = `<!doctype html><html><head><title>t</title></head><body><template>${json}</template>${SECTIONS}</body></html>`;
    const result = checkPage(html, options);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.map((p) => p.rule)).toContain("summary");
  });

  it("does not flag words that merely end in sk-…", () => {
    for (const text of ["risk-assessment-and-mitigation", "task-management-dashboard-overview"]) {
      expect(scanSecrets(`<section id="${text}">${text}</section>`, [], [])).toEqual([]);
      expect(scanSecrets(`<p>${text}</p>`, [], [])).toEqual([]);
    }
  });

  it("still finds keys at the start of a word, after a space or a quote", () => {
    const key = `sk-proj-${"a".repeat(40)}`;
    for (const text of [key, ` ${key}`, `"${key}"`, `'${key}'`, `=${key}`]) {
      expect(scanSecrets(`<p>${text}</p>`, [], []).map((f) => f.kind)).toEqual(["openai"]);
    }
  });
});

describe("checkPage, namespace declarations", () => {
  it.each([
    '<svg xmlns="http://www.w3.org/2000/svg"><rect></rect></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#g"></use></svg>',
    '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>',
    '<div xmlns="http://www.w3.org/1999/xhtml"></div>',
    '<svg><g xmlns:xml="http://www.w3.org/XML/1998/namespace"></g></svg>',
  ])("allows the standard namespace in %s", (fragment) => {
    expect(rules(page(SECTIONS + fragment))).toEqual([]);
  });

  it.each([
    '<svg xmlns="https://x/svg"></svg>',
    '<svg xmlns:a="https://x/a"></svg>',
    '<div xmlns:a="//x/a"></div>',
    '<svg xmlns="http://www.w3.org/2000/svg/../../x"></svg>',
    '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="https://x"></use></svg>',
  ])("refuses %s", (fragment) => {
    expect(rules(page(SECTIONS + fragment))).toEqual(["external"]);
  });
});

describe("checkPage, outside links", () => {
  it("allows an ordinary <a href> to another site (Kith asks before opening it)", () => {
    expect(rules(page(`${SECTIONS}<p><a href="https://example.com/x">x</a></p>`))).toEqual([]);
  });

  it("refuses a relative path in a link, an SVG data: image and a <base>", () => {
    expect(rules(page(`${SECTIONS}<img src="data:image/svg+xml;base64,AA">`))).toEqual([
      "external",
    ]);
    expect(rules(page(`${SECTIONS}<base href="#">`))).toEqual(["external"]);
  });
});

describe("checkPage, allowed secrets by hash and the controller-side text", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const key = `sk-proj-${"a1B2".repeat(10)}`;
  const html = page(`<section id="goal"></section><section id="trials">${key}</section>`);

  it("accepts a page whose only secret the user allowed, given as its sha256", () => {
    expect(checkPage(html, { knownSecrets: [], allowedSecretHashes: [sha(key)] }).ok).toBe(true);
    expect(checkPage(html, { knownSecrets: [], allowedSecretHashes: [sha("other")] }).ok).toBe(
      false,
    );
  });

  it("gives the matched text and its section only to onSecret, never in the problems", () => {
    const secrets: Array<{ text: string; section: string | null }> = [];
    const result = checkPage(html, {
      knownSecrets: [],
      onSecret: (secret) => secrets.push({ text: secret.text, section: secret.section }),
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(secrets).toEqual([{ text: key, section: "trials" }]);
  });
});
