import { createHash } from "node:crypto";
import type { PageChanges } from "@kith/contracts";
import { html, defaultTreeAdapter as tree } from "parse5";
import {
  allElements,
  attr,
  type Document,
  type Element,
  isElement,
  type Node,
  type ParentNode,
  pageSections,
  parsePage,
} from "./page-html.js";

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "basefont",
  "bgsound",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const TEXT_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  "\u00a0": "&nbsp;",
};
const ATTRIBUTE_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  '"': "&quot;",
  "\u00a0": "&nbsp;",
};

const isVoid = (element: Element) =>
  element.namespaceURI === html.NS.HTML && VOID_ELEMENTS.has(element.tagName);

function attributes(element: Element): string {
  let out = "";
  for (const attribute of element.attrs) {
    let name = attribute.name;
    if (attribute.namespace === html.NS.XML) name = `xml:${name}`;
    else if (attribute.namespace === html.NS.XMLNS)
      name = name === "xmlns" ? name : `xmlns:${name}`;
    else if (attribute.namespace === html.NS.XLINK) name = `xlink:${name}`;
    else if (attribute.namespace) name = `${attribute.prefix}:${name}`;
    out += ` ${name}="${attribute.value.replace(/["&\u00a0]/g, (c) => ATTRIBUTE_ESCAPES[c]!)}"`;
  }
  return out;
}

/**
 * parse5's `serializeOuter` (`outer`) or `serialize`, character for character, with a loop
 * instead of recursion: parse5 recurses three calls per level and runs out of stack on markup
 * nested a few thousand deep, which the checker accepts.
 */
export function serializeMarkup(node: Node, outer: boolean): string {
  let out = "";
  // Work items: a node to write, or a closing tag.
  const stack: Array<Node | string> = [];
  const pushChildren = (parent: Node) => {
    if (isElement(parent) && isVoid(parent)) return;
    const container =
      isElement(parent) && parent.tagName === "template" && parent.namespaceURI === html.NS.HTML
        ? tree.getTemplateContent(parent as Parameters<typeof tree.getTemplateContent>[0])
        : parent;
    const children = tree.getChildNodes(container as ParentNode) ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  };
  if (outer) stack.push(node);
  else pushChildren(node);
  while (stack.length) {
    const item = stack.pop()!;
    if (typeof item === "string") {
      out += item;
    } else if (isElement(item)) {
      out += `<${item.tagName}${attributes(item)}>`;
      if (isVoid(item)) continue;
      stack.push(`</${item.tagName}>`);
      pushChildren(item);
    } else if (tree.isTextNode(item)) {
      const parent = item.parentNode;
      const raw =
        parent &&
        isElement(parent) &&
        parent.namespaceURI === html.NS.HTML &&
        html.hasUnescapedText(parent.tagName, true);
      out += raw ? item.value : item.value.replace(/[&<>\u00a0]/g, (c: string) => TEXT_ESCAPES[c]!);
    } else if (tree.isCommentNode(item)) {
      out += `<!--${item.data}-->`;
    } else if (tree.isDocumentTypeNode(item)) {
      out += `<!DOCTYPE ${item.name}>`;
    }
  }
  return out;
}

/** A page section and the sha256 of its normalised markup. */
export interface SectionHash {
  id: string;
  sha256: string;
}

/** Elements whose text is kept as written: whitespace there is content. */
const KEEP_WHITESPACE = new Set(["pre", "textarea", "script", "style"]);

/** Collapses each whitespace run to one space in text outside `<pre>`, `<textarea>`, scripts and styles. */
function collapseWhitespace(node: ParentNode): void {
  for (const child of node.childNodes) {
    if (child.nodeName === "#text" && "value" in child) {
      child.value = child.value.replace(/\s+/g, " ");
    } else if (isElement(child) && !KEEP_WHITESPACE.has(child.tagName)) {
      collapseWhitespace(child);
      if ("content" in child) collapseWhitespace(child.content);
    }
  }
}

/**
 * Each page section (as `pageSections` finds them), in page order, with the sha256 of its
 * normalised markup: parse5's serialisation, attributes in source order, whitespace collapsed.
 * Changes the text in `document`: call it last on a parsed page.
 */
export function sectionHashes(document: Document): SectionHash[] {
  return pageSections(document).map((section) => {
    collapseWhitespace(section);
    return {
      id: attr(section, "id") as string,
      sha256: createHash("sha256").update(serializeMarkup(section, true)).digest("hex"),
    };
  });
}

/**
 * The section hashes, and `rest`: the sha256 of the page with every section and Kith's summary
 * (`<script id="kith-page">`) taken out, normalised the same way: what changes there (the
 * `<head>`, a shared script or style) belongs to no section. Changes `document`: call it last on
 * a parsed page.
 */
export function pageHashes(document: Document): { sections: SectionHash[]; rest: string } {
  const elements = pageSections(document);
  const sections = sectionHashes(document);
  const summary = Array.from(allElements(document)).filter(
    (element) => element.tagName === "script" && attr(element, "id") === "kith-page",
  );
  const removed = new Set<Element>([...elements, ...summary]);
  const parents = new Set([...removed].map((element) => element.parentNode));
  for (const parent of parents) {
    if (!parent) continue;
    // Out with the sections, and with the whitespace between them: where a section sat, or how
    // the sections were spaced, is not a change.
    parent.childNodes = parent.childNodes.filter(
      (child) =>
        !removed.has(child as Element) &&
        !(child.nodeName === "#text" && "value" in child && child.value.trim() === ""),
    );
  }
  collapseWhitespace(document);
  return {
    sections,
    rest: createHash("sha256").update(serializeMarkup(document, false)).digest("hex"),
  };
}

/**
 * Which sections were added, removed or changed between two versions' hashes (`previous` empty:
 * the first version, every section added). Matched by id; order alone is not a change.
 * `pageWide`: what lies outside every section changed (`rest`, the two versions' `rest` hashes;
 * false without the earlier one).
 */
export function compareSections(
  previous: SectionHash[],
  current: SectionHash[],
  rest?: { before: string | null; after: string },
): PageChanges {
  const before = new Map(previous.map((s) => [s.id, s.sha256]));
  const after = new Set(current.map((s) => s.id));
  const added: string[] = [];
  const changed: string[] = [];
  for (const { id, sha256 } of current) {
    const old = before.get(id);
    if (old === undefined) added.push(id);
    else if (old !== sha256) changed.push(id);
  }
  const removed = previous.map((s) => s.id).filter((id) => !after.has(id));
  const pageWide = !!rest && rest.before !== null && rest.before !== rest.after;
  return { added, removed, changed, pageWide };
}

/** The same comparison from two pages' HTML (`previousHtml` null: the first version). */
export function sectionChanges(previousHtml: string | null, html: string): PageChanges {
  const current = pageHashes(parsePage(html));
  if (previousHtml === null) return compareSections([], current.sections);
  const previous = pageHashes(parsePage(previousHtml));
  return compareSections(previous.sections, current.sections, {
    before: previous.rest,
    after: current.rest,
  });
}
