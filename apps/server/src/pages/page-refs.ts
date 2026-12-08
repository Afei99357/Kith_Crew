import { attr, type Element, textOf } from "./page-html.js";

/**
 * Deny by default: a page may not refer to anything outside itself. What stays allowed is a
 * `#fragment`, a `blob:` URL, a `data:` URL of a raster image (png, jpeg, gif, webp, avif), and
 * `href` on an HTML `<a>` or `<area>` (links are confirmed by Kith later).
 */

const RASTER_DATA = /^data:image\/(?:png|jpeg|gif|webp|avif)[;,]/;
/** Attributes that hold a URL: any value other than a local one is refused, even a relative path. */
const URL_ATTRIBUTES = new Set([
  "src",
  "href",
  "data",
  "poster",
  "action",
  "formaction",
  "background",
  "cite",
  "longdesc",
  "manifest",
  "codebase",
  "usemap",
  "profile",
  "icon",
  "archive",
  "classid",
  "lowsrc",
  "dynsrc",
]);
const SMIL_ELEMENTS = new Set(["animate", "set", "animatemotion", "animatetransform"]);
const SMIL_LISTS = new Set(["values", "from", "to", "by"]);
/** Elsewhere (free text such as `title="Note: x"`), a value is refused when it is shaped like an outside URL. */
const OUTSIDE_URL =
  /^(?:\/\/|[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftps?|wss?|file|javascript|vbscript):)/;

/**
 * Namespace declarations (`xmlns`, `xmlns:*`) name a namespace and load nothing. They are allowed
 * only with one of the standard namespace URIs, written exactly; any other value is read like any
 * other attribute.
 */
const STANDARD_NAMESPACES = new Set([
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/1999/xhtml",
  "http://www.w3.org/1998/Math/MathML",
  "http://www.w3.org/XML/1998/namespace",
]);
const XMLNS = "http://www.w3.org/2000/xmlns/";

function isNamespaceDeclaration(attribute: Element["attrs"][number]): boolean {
  // In SVG and MathML the parser splits `xmlns:xlink` into prefix `xmlns` and name `xlink`.
  const declares =
    attribute.namespace === XMLNS ||
    attribute.name === "xmlns" ||
    attribute.name.startsWith("xmlns:");
  return declares && STANDARD_NAMESPACES.has(attribute.value);
}

/** Browsers drop tabs and line breaks inside a URL and ignore leading control characters and spaces. */
function normalized(value: string): string {
  const text = value.replace(/[\t\n\r]/g, "");
  let start = 0;
  while (start < text.length && text.charCodeAt(start) <= 0x20) start++;
  return text.slice(start).toLowerCase();
}

function isLocal(value: string): boolean {
  const v = normalized(value);
  return v === "" || v.startsWith("#") || v.startsWith("blob:") || RASTER_DATA.test(v);
}

function attributeRefersOutside(element: Element, name: string, value: string): boolean {
  if (name === "srcdoc" || name === "ping") return true;
  if (name === "style") return cssRefersOutside(value);
  if (name === "srcset" || name === "imagesrcset") {
    return value
      .split(/\s+/)
      .map((token) => token.replace(/,+$/, ""))
      .some((token) => token !== "" && !/^\d+(\.\d+)?[wx]$/i.test(token) && !isLocal(token));
  }
  if (name === "href" && element.namespaceURI === "http://www.w3.org/1999/xhtml") {
    if (element.tagName === "a" || element.tagName === "area") return false;
  }
  if (URL_ATTRIBUTES.has(name)) return !isLocal(value);
  // SVG presentation attributes (fill, filter, mask, clip-path, marker-*) take CSS url().
  // Read as CSS whatever the attribute: an escape (`\75rl(`) must not hide a url().
  if (cssRefersOutside(value)) return true;
  const v = normalized(value);
  // SMIL animation lists (`values="#a;https://x/a.png"`): any URL-shaped token is refused.
  if (SMIL_ELEMENTS.has(element.tagName) && SMIL_LISTS.has(name)) {
    return value.split(/[;,\s]+/).some((token) => {
      const t = normalized(token);
      return t.startsWith("data:") || OUTSIDE_URL.test(t) || cssRefersOutside(token);
    });
  }
  if (v.startsWith("data:")) return !RASTER_DATA.test(v);
  return OUTSIDE_URL.test(v);
}

/** True when the element refers outside the page. Never reports what it refers to. */
export function elementRefersOutside(element: Element): boolean {
  for (const attribute of element.attrs) {
    if (isNamespaceDeclaration(attribute)) continue;
    if (attributeRefersOutside(element, attribute.name, attribute.value)) return true;
  }
  const tag = element.tagName;
  if (tag === "style" && cssRefersOutside(textOf(element))) return true;
  if (tag === "base") return true;
  if (tag === "meta" && attr(element, "http-equiv")?.trim().toLowerCase() === "refresh")
    return true;
  return false;
}

/**
 * CSS with comments dropped and escapes decoded (so `u\72l(` and `@import/**\/"x"` read as the
 * browser reads them), in one linear pass. Strings are kept whole, so a `/*` inside one does not
 * hide what follows.
 */
function readableCss(css: string): string {
  const out: string[] = [];
  let i = 0;
  let quote = "";
  const readEscape = (): void => {
    // At a backslash.
    const hex = /^[0-9a-fA-F]{1,6}/.exec(css.slice(i + 1, i + 7));
    if (hex) {
      const code = Number.parseInt(hex[0], 16);
      out.push(
        code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
          ? "�"
          : String.fromCodePoint(code),
      );
      i += 1 + hex[0].length;
      if (css[i] === "\r" && css[i + 1] === "\n") i += 2;
      else if (/[ \t\n\r\f]/.test(css[i] ?? "")) i += 1;
    } else if (css[i + 1] === "\n") {
      i += 2;
    } else {
      out.push(css[i + 1] ?? "");
      i += 2;
    }
  };
  while (i < css.length) {
    const ch = css[i] as string;
    if (ch === "\\") readEscape();
    else if (quote) {
      if (ch === quote || ch === "\n") quote = "";
      out.push(ch);
      i++;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(ch);
      i++;
    } else if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      out.push(" ");
      i = end < 0 ? css.length : end + 2;
    } else {
      out.push(ch);
      i++;
    }
  }
  return out.join("").toLowerCase();
}

/**
 * Refuses any `url(`, `src(`, `image-set(` or `@import` unless its target is a `#fragment` or a raster `data:` URL
 * (`@import` and `image-set(` always). One pass over the text; each `url(` is judged by looking
 * a few characters ahead, so many of them cost no more than their length.
 */
export function cssRefersOutside(css: string): boolean {
  const text = readableCss(css);
  if (text.includes("@import") || text.includes("image-set(")) return true;
  for (const opener of ["url(", "src("]) {
    let at = text.indexOf(opener);
    while (at >= 0) {
      let p = at + opener.length;
      while (p < text.length && /[ \t\n\r\f]/.test(text[p] as string)) p++;
      if (text[p] === '"' || text[p] === "'") p++;
      if (text[p] !== "#" && !RASTER_DATA.test(text.slice(p, p + 24))) return true;
      at = text.indexOf(opener, p);
    }
  }
  return false;
}
