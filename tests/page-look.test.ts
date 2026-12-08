/**
 * A page's starting look (design 2026-12-07-page-starting-look-design.md): Kith draws the accent's
 * colour family, away from the user's recent pages, and tells the agent in the turn.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  accentHue,
  drawLook,
  hueOf,
  PAGE_LOOKS,
  type PageLook,
} from "../apps/server/src/pages/page-look.js";
import { cleanUp, done, type Script, setup } from "./fixtures/page-session-setup.js";
import { SAMPLE_PAGE } from "./fixtures/pages/sample-page.js";

afterEach(cleanUp);

/** WCAG contrast of a hex colour against white. */
function contrastOnWhite(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
  return 1.05 / (luminance + 0.05);
}

const distance = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

describe("the starting looks", () => {
  it("each reference shade is readable as text on white, and has a hue", () => {
    for (const look of PAGE_LOOKS) {
      expect(contrastOnWhite(look.shade), look.accent).toBeGreaterThanOrEqual(4.5);
      expect(hueOf(look.shade), look.accent).not.toBeNull();
    }
  });

  it("cover the colour circle: no 60° arc is without one", () => {
    const hues = PAGE_LOOKS.map((look) => hueOf(look.shade)!);
    for (let start = 0; start < 360; start += 10)
      expect(
        hues.some((hue) => distance(hue, start + 30) <= 30),
        `${start}°`,
      ).toBe(true);
  });
});

describe("hues", () => {
  it("are read from a page's first --accent, the light one", () => {
    // The user's real pages of 2026-12-07: cream paper and deep green.
    expect(accentHue(":root { --bg:#f5f2eb; --accent:#176b56; }")).toBeCloseTo(165.2, 0);
    expect(accentHue(":root{--accent: #1d5fbf}")).toBeCloseTo(215.6, 1);
    expect(accentHue("--accent: var(--blue)")).toBeNull();
    // A grey accent has no family to avoid.
    expect(accentHue("--accent:#333333")).toBeNull();
    expect(hueOf("#f00")).toBe(0);
  });
});

describe("the draw", () => {
  it("is the same for the same seed and recent pages", () => {
    expect(drawLook("page_a", [160])).toEqual(drawLook("page_a", [160]));
  });

  it("varies across pages", () => {
    const looks = new Set<PageLook>();
    for (let i = 0; i < 40; i++) looks.add(drawLook(`page_${i}`, []));
    expect(looks.size).toBeGreaterThan(10);
  });

  it("never draws the family of a recent page's accent", () => {
    const recent = [165, 215, 15];
    for (let i = 0; i < 200; i++) {
      const hue = hueOf(drawLook(`page_${i}`, recent).shade)!;
      for (const other of recent) expect(distance(hue, other)).toBeGreaterThanOrEqual(30);
    }
  });

  it("draws from every look when every family is recent", () => {
    const all = PAGE_LOOKS.map((look) => hueOf(look.shade)!);
    expect(PAGE_LOOKS).toContain(drawLook("page_x", all));
  });
});

/** Writes `html` as the page and submits it. */
function submitting(html: string): Script {
  return async ({ emit, submit, work }) => {
    writeFileSync(join(work, "page.html"), html);
    await submit({ file: "page.html", whatChanged: "First version" });
    emit({ type: "message.delta", text: "Here it is.", itemId: null });
    done(emit);
  };
}

describe("a page's turns", () => {
  it("a new page's first turn starts from a drawn look, in the turn and not the instructions", async () => {
    const t = setup();
    const page = t.service.create(t.input());
    await t.idle(page.id);
    const adapter = t.adapters[0]!;
    expect(adapter.prompts[0]).toContain("This page's starting look, drawn by Kith");
    expect(adapter.prompts[0]).toContain(t.service.lookNote(page.id));
    // The instructions name the session: a draw there would start a new session every turn.
    expect(adapter.start!.developerInstructions).not.toContain("starting look, drawn by Kith");
  });

  it("a page with a version keeps its look; the spare look is away from its own colour", async () => {
    const t = setup();
    t.scripts.push(submitting(SAMPLE_PAGE));
    const page = t.service.create(t.input());
    await t.idle(page.id);
    t.sessions.post(page.id, "Shorter, please.");
    await t.idle(page.id);
    const prompt = t.adapters.at(-1)!.prompts.at(-1)!;
    expect(prompt).toContain("Keep the page's look unless the user asks to change it.");
    expect(prompt).not.toContain("starting look, drawn by Kith");
    const shade = /around (#[0-9a-f]{6})/.exec(prompt)![1]!;
    // The sample page's accent is blue (#1d5fbf).
    expect(distance(hueOf(shade)!, accentHue(SAMPLE_PAGE)!)).toBeGreaterThanOrEqual(30);
  });

  it("a new page avoids the colour of the pages made before it", async () => {
    const t = setup();
    const green = SAMPLE_PAGE.replace("--accent: #1d5fbf", "--accent: #176b56");
    t.scripts.push(submitting(green));
    const first = t.service.create(t.input());
    await t.idle(first.id);
    expect(t.service.recentAccentHues(null)).toHaveLength(1);
    const second = t.service.create(t.input({ request: "A page about queues." }));
    await t.idle(second.id);
    const prompt = t.adapters.at(-1)!.prompts[0]!;
    const shade = /around (#[0-9a-f]{6})/.exec(prompt)![1]!;
    expect(distance(hueOf(shade)!, accentHue(green)!)).toBeGreaterThanOrEqual(30);
  });
});
