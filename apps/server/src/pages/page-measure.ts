/**
 * The in-page measurement: one expression that a browser evaluates in an isolated world on a
 * loaded page (so the page cannot change what it reports) and that returns a ViewMeasurement
 * without `view` (page-render-report.ts). It builds on the pages baseline's check.js
 * (docs/superpowers/specs/assets/pages-baseline-2026-11-27/check.js).
 */
import { SPLIT_WORD_MAX_CHARS } from "./page-render-report.js";

export const MEASURE_SCRIPT = `(() => {
  const SPLIT_WORD_MAX_CHARS = ${SPLIT_WORD_MAX_CHARS};
  const root = document.documentElement;
  const body = document.body || root;
  const innerWidth = window.innerWidth;
  const styles = new Map();
  const style = (el) => {
    let s = styles.get(el);
    if (!s) { s = getComputedStyle(el); styles.set(el, s); }
    return s;
  };
  const visible = (el) => el.getClientRects().length > 0 && style(el).visibility !== "hidden";
  const describe = (el) => {
    const cls = typeof el.className === "string" ? el.className : (el.getAttribute("class") || "");
    let d = el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (cls.trim() ? "." + cls.trim().split(/\\s+/).join(".") : "");
    if (d.length > 60) d = d.slice(0, 60);
    const label = el.getAttribute("data-kith-label");
    return label ? d + " " + JSON.stringify(label) : d;
  };
  const sectionOf = (el) => { const s = el.closest("section[id]"); return s ? s.id : null; };
  const labelOf = (el) => { const l = el.closest("[data-kith-label]"); return l ? l.getAttribute("data-kith-label") : null; };
  const CLIPS = ["auto", "scroll", "hidden", "clip"];
  const inScrollBox = new Map();
  // html and body never count: their clipping is the page's own edge (see clippedRight).
  const insideScrollBox = (el) => {
    const parent = el.parentElement;
    if (!parent || parent === body || parent === root) return false;
    let found = inScrollBox.get(parent);
    if (found === undefined) {
      found = CLIPS.includes(style(parent).overflowX) || insideScrollBox(parent);
      inScrollBox.set(parent, found);
    }
    return found;
  };
  const all = Array.from(body.querySelectorAll("*"));

  const hasText = (el) => Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && n.data.trim() !== "");
  const inFixed = (el) => {
    for (let at = el; at && at !== body && at !== root; at = at.parentElement) if (style(at).position === "fixed") return true;
    return false;
  };
  // When html or body clips sideways and the page does not scroll, what passes the right edge is
  // lost and scrollWidth does not show it. Then only text that itself passes the edge counts: a
  // full-bleed box (100vw, negative margins) or decorative overflow is fine. When the page scrolls,
  // scrollWidth backs the box test.
  const rootClips =
    root.scrollWidth <= innerWidth + 1 &&
    (["hidden", "clip"].includes(style(root).overflowX) || ["hidden", "clip"].includes(style(body).overflowX));
  const textRight = (el) => {
    let right = null;
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType !== Node.TEXT_NODE || n.data.trim() === "") continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width > 0 && r.height > 0 && (right === null || r.right > right)) right = r.right;
      }
    }
    return right;
  };
  let widest = [];
  for (const el of all) {
    if (!visible(el) || insideScrollBox(el)) continue;
    let right = el.getBoundingClientRect().right;
    if (rootClips) {
      if (inFixed(el)) continue;
      right = textRight(el);
      if (right === null) continue;
    }
    if (right <= innerWidth + 1) continue;
    widest.push({ element: describe(el), section: sectionOf(el), right: Math.round(right) });
  }
  widest.sort((a, b) => b.right - a.right);
  widest = widest.slice(0, 3);
  const clippedRight = rootClips && widest.length > 0 ? widest[0].right : null;

  const splitWords = [];
  // Words as the browser sees them; a soft hyphen or zero-width space inside one is a break the
  // author allowed. Scripts that break between characters (CJK, Thai and their neighbours) have no
  // word to split.
  const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
  const ALLOWED_BREAK = /[\\u00AD\\u200B]/;
  const ANY_BREAK = /[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}]/u;
  const words = (text) => {
    const found = [];
    for (const segment of segmenter.segment(text)) {
      if (!segment.isWordLike) continue;
      let at = segment.index;
      for (const part of segment.segment.split(ALLOWED_BREAK)) {
        if (part) found.push({ word: part, index: at });
        at += part.length + 1;
      }
    }
    return found;
  };
  // Split means its first and last characters are on different lines: a mixed-direction word gives
  // two rects on one line, and the hyphen drawn at a soft hyphen joins the range of the part after
  // it. A character's line is that of its lowest non-empty rect.
  const charLine = (node, start, end) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    let line = null;
    for (const r of Array.from(range.getClientRects())) {
      if (r.width > 0 && r.height > 0 && (line === null || r.top > line.top)) line = { top: r.top, bottom: r.bottom };
    }
    return line;
  };
  const isSplit = (node, index, token) => {
    const chars = Array.from(token);
    const first = charLine(node, index, index + chars[0].length);
    const last = charLine(node, index + token.length - chars[chars.length - 1].length, index + token.length);
    return first !== null && last !== null && last.top >= first.bottom - 1;
  };
  for (const cell of Array.from(body.querySelectorAll("td, th"))) {
    if (!visible(cell)) continue;
    let word = null;
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && word === null; node = walker.nextNode()) {
      for (const { word: token, index } of words(node.data)) {
        if (token.length > SPLIT_WORD_MAX_CHARS || ANY_BREAK.test(token)) continue;
        if (isSplit(node, index, token)) { word = token; break; }
      }
    }
    if (word !== null) {
      const row = cell.closest("tr");
      splitWords.push({ word, section: sectionOf(cell), label: row ? row.getAttribute("data-kith-label") : null });
    }
  }

  const cutOff = [];
  const HIDES = ["hidden", "clip"];
  for (const el of all) {
    if (!visible(el)) continue;
    if (!hasText(el)) continue;
    const s = style(el);
    if (!HIDES.includes(s.overflowX) && !HIDES.includes(s.overflowY)) continue;
    // An ellipsis or a line clamp is a cut the author chose.
    if (el.clientWidth <= 1 || s.textOverflow === "ellipsis" || (s.webkitLineClamp && s.webkitLineClamp !== "none")) continue;
    const wide = el.scrollWidth - el.clientWidth;
    const tall = el.scrollHeight - el.clientHeight;
    if (wide > 2 || tall > 2) cutOff.push({ element: describe(el), section: sectionOf(el), hiddenPx: Math.max(wide, tall) });
  }

  const pictures = [];
  for (const canvas of Array.from(body.querySelectorAll("canvas"))) {
    let drawn = false;
    try {
      // A canvas with no context yet gets a 2d one here; harmless, as each view is a fresh load
      // that is measured once and then closed.
      const g = canvas.getContext("2d");
      if (g && canvas.width && canvas.height) {
        const d = g.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let i = 3; i < d.length; i += 4 * 7) if (d[i] !== 0) { drawn = true; break; }
      } else if (!g) {
        drawn = true;
      }
    } catch { drawn = true; }
    const b = canvas.getBoundingClientRect();
    pictures.push({ kind: "canvas", label: labelOf(canvas), section: sectionOf(canvas), width: Math.round(b.width), height: Math.round(b.height), drawn });
  }
  const SHAPES = "path,rect,circle,line,polyline,polygon,ellipse,text,image,use";
  const drawsShape = (svg) => Array.from(svg.querySelectorAll(SHAPES)).some((shape) => !shape.closest("defs, symbol"));
  // Drawings: top-level svgs larger than 24 x 24 px (smaller ones are icons), and those laid out
  // with no size that look meant to show something (a viewBox, a label, a shape outside defs).
  const drawings = Array.from(body.querySelectorAll("svg")).filter((svg) => {
    if (svg.parentElement && svg.parentElement.closest("svg")) return false;
    const b = svg.getBoundingClientRect();
    if (b.width > 24 && b.height > 24) return true;
    if (svg.getClientRects().length === 0 || (b.width > 0 && b.height > 0)) return false;
    return svg.hasAttribute("viewBox") || svg.closest("[data-kith-label]") !== null || drawsShape(svg);
  });
  for (const svg of drawings) {
    if (svg.closest("pre.mermaid")) continue;
    const b = svg.getBoundingClientRect();
    pictures.push({ kind: "svg", label: labelOf(svg), section: sectionOf(svg), width: Math.round(b.width), height: Math.round(b.height), drawn: drawsShape(svg) });
  }
  for (const pre of Array.from(body.querySelectorAll("pre.mermaid"))) {
    const svg = pre.querySelector("svg");
    const b = pre.getBoundingClientRect();
    pictures.push({ kind: "mermaid", label: labelOf(pre), section: sectionOf(pre), width: Math.round(b.width), height: Math.round(b.height), drawn: svg !== null, failed: svg !== null && (svg.textContent || "").includes("Syntax error") });
  }

  const drawingText = [];
  const round = (n) => Math.round(n * 10) / 10;
  for (const svg of drawings) {
    let largestPx = null;
    let smallestPx = null;
    for (const t of Array.from(svg.querySelectorAll("text"))) {
      if (!visible(t)) continue;
      const ctm = t.getScreenCTM();
      if (!ctm) continue;
      const px = round(parseFloat(style(t).fontSize) * Math.hypot(ctm.a, ctm.b));
      if (!Number.isFinite(px)) continue;
      if (largestPx === null || px > largestPx) largestPx = px;
      if (smallestPx === null || px < smallestPx) smallestPx = px;
    }
    if (largestPx !== null) drawingText.push({ label: labelOf(svg), section: sectionOf(svg), largestPx, smallestPx });
  }

  return {
    scrollWidth: root.scrollWidth,
    innerWidth,
    widest,
    clippedRight,
    splitWords,
    cutOff,
    pictures,
    drawingText,
    bodyFontPx: parseFloat(style(body).fontSize),
  };
})()`;
