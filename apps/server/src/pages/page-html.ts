import { type DefaultTreeAdapterMap, parse } from "parse5";

export type Element = DefaultTreeAdapterMap["element"];
export type ParentNode = DefaultTreeAdapterMap["parentNode"];
export type Node = DefaultTreeAdapterMap["node"];
export type Document = DefaultTreeAdapterMap["document"];

/** Where a `<section id>` sits in the page text, so a finding can name its section. */
export interface SectionRange {
  id: string;
  start: number;
  end: number;
}

/**
 * Scripting is off here, but a browser parses with it on, so `<noscript>` content differs between
 * the two. `checkPage` therefore refuses `<noscript>` outright.
 */
export function parsePage(html: string): Document {
  return parse(html, { sourceCodeLocationInfo: true, scriptingEnabled: false });
}

export function isElement(node: Node): node is Element {
  return "tagName" in node;
}

export function attr(element: Element, name: string): string | undefined {
  return element.attrs.find((a) => a.name === name)?.value;
}

export function childElements(node: ParentNode): Element[] {
  return node.childNodes.filter(isElement);
}

/**
 * The elements under `node` in document order, each followed by what `inner` gives for it. A loop
 * over an explicit stack, not recursion: a page can nest elements thousands deep, and recursing
 * that deep runs out of call stack (sooner on macOS).
 */
function* walk(node: ParentNode, inner: (element: Element) => ParentNode[]): Generator<Element> {
  const stack: Node[][] = [[...node.childNodes].reverse()];
  while (stack.length > 0) {
    const level = stack[stack.length - 1]!;
    const child = level.pop();
    if (!child) {
      stack.pop();
      continue;
    }
    if (!isElement(child)) continue;
    yield child;
    // Pushed last-first, so the first of `inner` is walked first.
    for (const parent of inner(child).reverse()) stack.push([...parent.childNodes].reverse());
  }
}

/** Every element in the page, `<template>` contents included. */
export function* allElements(node: ParentNode): Generator<Element> {
  yield* walk(node, (element) =>
    "content" in element ? [element, element.content as ParentNode] : [element],
  );
}

export function textOf(element: Element): string {
  return element.childNodes.map((n) => ("value" in n ? n.value : "")).join("");
}

/** Every element in `<head>` and `<body>` proper: not inside `<template>` or `<noscript>`. */
export function* liveElements(node: ParentNode): Generator<Element> {
  yield* walk(node, (element) =>
    element.tagName !== "template" && element.tagName !== "noscript" ? [element] : [],
  );
}

export function bodyOf(document: Document): Element | null {
  const html = childElements(document).find((e) => e.tagName === "html");
  return (html && childElements(html).find((e) => e.tagName === "body")) ?? null;
}

/**
 * The page's sections, in order: `<section id>` elements that are direct children of `<body>`,
 * or, when there are none there, of the one element that wraps the page (`<main>`, `<article>`,
 * a `<div>`). Sections nested inside a section are not page sections.
 */
export function pageSections(document: Document): Element[] {
  const body = bodyOf(document);
  if (!body) return [];
  const isSection = (e: Element) => e.tagName === "section" && !!attr(e, "id");
  const direct = childElements(body).filter(isSection);
  if (direct.length > 0) return direct;
  const wrappers = childElements(body).filter(
    (e) => e.tagName !== "script" && e.tagName !== "style",
  );
  return wrappers.length === 1 && wrappers[0] ? childElements(wrappers[0]).filter(isSection) : [];
}

export function sectionRanges(document: Document): SectionRange[] {
  const ranges: SectionRange[] = [];
  for (const section of pageSections(document)) {
    const at = section.sourceCodeLocation;
    const id = attr(section, "id");
    if (at && id) ranges.push({ id, start: at.startOffset, end: at.endOffset });
  }
  return ranges;
}
