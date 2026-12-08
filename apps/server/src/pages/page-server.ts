import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type DefaultTreeAdapterMap, parse } from "parse5";
import { appOrigins } from "../config.js";
import { FRAME_SCRIPT } from "./frame-script.js";
import { type LibraryRelease, withLibraries } from "./page-libraries.js";
import { PAGE_ID, readVersion } from "./page-store.js";

type Element = DefaultTreeAdapterMap["element"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];

export interface PageServerOptions {
  host: string;
  port: number;
  pagesRoot: string;
  /** Kith's own app port: only Kith's app may frame a page. */
  appPort: number;
  /**
   * Whether version `n` of the page was published (its `page_versions` row exists). A file in
   * `versions/` without one is not served.
   */
  published: (pageId: string, n: number) => boolean;
  /**
   * The library releases version `n` was published with, which it is served with. Default: the
   * built-in ones.
   */
  libraries?: (pageId: string, n: number) => readonly LibraryRelease[];
  /**
   * The page's open draft card's kept draft, by its sha256 (null: no such open draft), with the
   * libraries it would be published with. Served as a version is, at `/p/<page>/draft/<sha256>`.
   */
  draft?: (
    pageId: string,
    sha256: string,
  ) => { html: string; libraries: readonly LibraryRelease[] } | null;
}

const ROUTE = /^\/p\/([^/]+)\/v\/([1-9][0-9]{0,8})$/;
const DRAFT_ROUTE = /^\/p\/([^/]+)\/draft\/([0-9a-f]{64})$/;

export function pagePolicy(appOrigins: string[]): string {
  return [
    "sandbox allow-scripts allow-modals",
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    `frame-ancestors ${appOrigins.join(" ")}`,
  ].join("; ");
}

function hostAllowed(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    const host = new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function childElement(node: ParentNode | undefined, tag: string): Element | undefined {
  return node?.childNodes.find(
    (child): child is Element => "tagName" in child && child.tagName === tag,
  );
}

function headOf(html: string): Element | undefined {
  return childElement(childElement(parse(html), "html"), "head");
}

/**
 * The page with `snippet` (one element) as the first child of `<head>`. If the page wrote no
 * `<head>` tag, a `<head>` holding it goes right after `<html>` (or after the doctype, or at the
 * very start, when those are missing too). Throws when the browser would not read it first.
 */
export function firstInHead(html: string, snippet: string): string {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const root = childElement(document, "html");
  const head = childElement(root, "head");
  const headTag = head?.sourceCodeLocation?.startTag;
  let served: string;
  if (headTag) {
    served = html.slice(0, headTag.endOffset) + snippet + html.slice(headTag.endOffset);
  } else {
    const doctype = document.childNodes.find((node) => node.nodeName === "#documentType");
    const at =
      root?.sourceCodeLocation?.startTag?.endOffset ?? doctype?.sourceCodeLocation?.endOffset ?? 0;
    served = `${html.slice(0, at)}<head>${snippet}</head>${html.slice(at)}`;
  }
  // Belt and braces: the snippet must be what the browser reads first.
  const firstOf = (element: Element | undefined) =>
    element?.childNodes.find((node): node is Element => "tagName" in node);
  const first = firstOf(headOf(served));
  const expected = firstOf(headOf(`<head>${snippet}</head>`));
  const text = (element: Element | undefined) =>
    element?.childNodes.map((node) => ("value" in node ? node.value : "")).join("");
  if (
    !first ||
    !expected ||
    first.tagName !== expected.tagName ||
    JSON.stringify(first.attrs) !== JSON.stringify(expected.attrs) ||
    text(first) !== text(expected)
  ) {
    throw new Error("Kith's element could not be placed first in the page.");
  }
  return served;
}

/** The page as served: `FRAME_SCRIPT` first in `<head>`. The stored version is not changed. */
export function withFrameScript(html: string): string {
  return firstInHead(html, FRAME_SCRIPT);
}

function refuse(res: ServerResponse, status: number): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(status === 403 ? "Forbidden" : "Not found");
}

function handle(options: PageServerOptions, req: IncomingMessage, res: ServerResponse): void {
  if (!hostAllowed(req.headers.host)) {
    refuse(res, 403);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    refuse(res, 404);
    return;
  }
  let pathname: string;
  try {
    pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    refuse(res, 404);
    return;
  }
  const match = ROUTE.exec(pathname);
  const draftMatch = DRAFT_ROUTE.exec(pathname);
  const pageId = match?.[1] ?? draftMatch?.[1];
  if (!pageId || !PAGE_ID.test(pageId)) {
    refuse(res, 404);
    return;
  }
  let html: string;
  let libraries: readonly LibraryRelease[] | undefined;
  if (draftMatch) {
    // A draft the agent left unpublished, as Kith kept it for its card: served as a version is.
    const draft = options.draft?.(pageId, draftMatch[2]!);
    if (!draft) {
      refuse(res, 404);
      return;
    }
    html = draft.html;
    libraries = draft.libraries;
  } else {
    const n = Number(match![2]);
    if (!options.published(pageId, n)) {
      refuse(res, 404);
      return;
    }
    try {
      html = readVersion(options.pagesRoot, pageId, n).toString("utf8");
    } catch {
      refuse(res, 404);
      return;
    }
    libraries = options.libraries?.(pageId, n);
  }
  let body: Buffer;
  try {
    // Decoding and re-encoding as UTF-8 is load-bearing: it drops any BOM and makes the bytes
    // the browser reads (always UTF-8, per the header) the same text the checker read.
    // Libraries go in place of their markers; the frame script then goes first in <head>.
    body = Buffer.from(withFrameScript(withLibraries(html, libraries)), "utf8");
  } catch {
    res.writeHead(500, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end("The page could not be served.");
    return;
  }
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": body.length,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": pagePolicy(
      appOrigins({ port: options.appPort, allowedOrigins: [] }),
    ),
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

/** Serves saved page versions on their own port, a different origin from Kith's app and API. */
export function startPageServer(
  options: PageServerOptions,
): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    try {
      handle(options, req, res);
    } catch {
      if (!res.headersSent) refuse(res, 404);
      else res.end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : options.port;
      resolve({
        port,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
            server.closeAllConnections();
          }),
      });
    });
  });
}
