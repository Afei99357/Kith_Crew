/**
 * A page's starting look (design 2026-12-07-page-starting-look-design.md).
 *
 * An agent asked to "choose a look from the subject" reaches for its own habit every time (Codex:
 * cream paper and deep green, on every subject). Told to differ, it moves to its next habit. So
 * Kith draws the colour family, away from the user's recent pages, and the agent designs the rest
 * (shades, type, density, light and dark) for the subject and the reader.
 */
import { createHash } from "node:crypto";

export interface PageLook {
  /** The accent's colour family, in words. */
  accent: string;
  /** A shade of it readable as text on white (at least 4.5:1): a reference, not a rule. */
  shade: string;
  /** The light background's tone, in words. */
  background: string;
}

/** The starting looks. Each `shade` passes 4.5:1 on white (tests/page-look.test.ts). */
export const PAGE_LOOKS: readonly PageLook[] = [
  { accent: "plum", shade: "#6b3a75", background: "cool white" },
  { accent: "amber", shade: "#8a5a00", background: "white" },
  { accent: "navy", shade: "#1f3a6b", background: "light stone grey" },
  { accent: "burgundy", shade: "#7b2638", background: "ivory" },
  { accent: "magenta", shade: "#a3245e", background: "very light lavender" },
  { accent: "terracotta", shade: "#a0452c", background: "warm off-white" },
  { accent: "cobalt blue", shade: "#1d4fb8", background: "pale blue-white" },
  { accent: "forest green", shade: "#2e6b3a", background: "cream" },
  { accent: "teal", shade: "#0f6e6e", background: "pale cool grey" },
  { accent: "indigo", shade: "#3b3f9e", background: "white" },
  { accent: "crimson", shade: "#b0182e", background: "white" },
  { accent: "burnt orange", shade: "#b34700", background: "warm white" },
  { accent: "olive", shade: "#5c6b1f", background: "linen" },
  { accent: "slate blue", shade: "#3d5a80", background: "pale grey" },
  { accent: "violet", shade: "#6a3fb5", background: "off-white" },
  { accent: "sepia brown", shade: "#6b4423", background: "parchment" },
  { accent: "coral red", shade: "#b8433a", background: "white" },
  { accent: "cerulean", shade: "#0b6e99", background: "white" },
  { accent: "rose", shade: "#a33a5a", background: "blush white" },
  { accent: "mustard", shade: "#7a6200", background: "off-white" },
];

/** A hex colour's hue in degrees, or null when it is a grey (no hue to speak of) or not a colour. */
export function hueOf(hex: string): number | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  let digits = match[1]!;
  if (digits.length === 3) digits = [...digits].map((d) => d + d).join("");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  if (chroma < 0.08) return null;
  const hue =
    max === r ? ((g - b) / chroma) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
  return (hue * 60 + 360) % 360;
}

/** The hue of a page's accent: its first `--accent:` hex colour (the light one). */
export function accentHue(html: string): number | null {
  const match = /--accent\s*:\s*(#[0-9a-f]{3,6})\b/i.exec(html);
  return match ? hueOf(match[1]!) : null;
}

/** How far apart two hues are, around the circle. */
function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Two hues closer than this read as the same colour family. */
const SAME_FAMILY = 30;

/**
 * The starting look for `seed` (the same seed and recent hues give the same look), from those
 * whose accent is not in the family of a hue in `avoid` (when every one is, from all of them).
 */
export function drawLook(seed: string, avoid: readonly number[]): PageLook {
  const away = PAGE_LOOKS.filter((look) => {
    const hue = hueOf(look.shade)!;
    return avoid.every((other) => hueDistance(hue, other) >= SAME_FAMILY);
  });
  const from = away.length ? away : PAGE_LOOKS;
  const n = createHash("sha256").update(seed).digest().readUInt32BE(0);
  return from[n % from.length]!;
}

/** "a" or "an" before `word`. */
const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");

const described = (look: PageLook) =>
  `${article(look.accent)} ${look.accent} accent (around ${look.shade}) on ${article(look.background)} ${look.background} background`;

/** For a page with no version yet: the look to start from. */
export function startingLookNote(look: PageLook): string {
  return `Kith: This page's starting look, drawn by Kith so the user's pages do not all look alike: ${described(look)}. Design the look from it: the exact shades, type and density for the subject and the reader, in light and dark. Keep the accent's colour family. If the user said how the page should look, their words come first.`;
}

/** For a page that has a version: keep its look, and what to start from if asked for another. */
export function spareLookNote(look: PageLook): string {
  return `Kith: Keep the page's look unless the user asks to change it. If they ask for a different look without saying which, start the new one from ${described(look)}, and design it as for a new page.`;
}

/** For a task's agent: the look a new page starts from. */
export function taskLookNote(look: PageLook): string {
  return `A new page's look starts from ${described(look)}, drawn by Kith so the user's pages do not all look alike. Design the look from it: the exact shades, type and density for the subject and the reader, in light and dark. Keep the accent's colour family. If the task says how the page should look, that comes first. A page you change keeps its look.`;
}
