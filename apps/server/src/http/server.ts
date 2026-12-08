import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { HarnessError } from "@kith/contracts";
import { appFramePolicy, appOrigins, type HarnessConfig } from "../config.js";
import type { Logger } from "../logger.js";

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  body: unknown;
  rawBody: string;
  logger: Logger;
}

export type Handler = (ctx: RequestContext) => Promise<void> | void;

interface Route {
  method: string;
  segments: string[];
  stream: boolean;
  handler: Handler;
}

export interface SseWriter {
  send(event: string, data: unknown, id?: number): void;
  comment(text: string): void;
  close(): void;
  closed: boolean;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export class Router {
  private routes: Route[] = [];

  constructor(private readonly guard?: Handler) {}

  add(method: string, pattern: string, handler: Handler, stream = false): this {
    const segments = pattern.split("/").filter(Boolean);
    this.routes.push({
      method: method.toUpperCase(),
      segments,
      stream,
      handler: async (ctx) => {
        await this.guard?.(ctx);
        await handler(ctx);
      },
    });
    return this;
  }

  get(pattern: string, handler: Handler): this {
    return this.add("GET", pattern, handler);
  }

  post(pattern: string, handler: Handler): this {
    return this.add("POST", pattern, handler);
  }

  postStream(pattern: string, handler: Handler): this {
    return this.add("POST", pattern, handler, true);
  }

  put(pattern: string, handler: Handler): this {
    return this.add("PUT", pattern, handler);
  }

  patch(pattern: string, handler: Handler): this {
    return this.add("PATCH", pattern, handler);
  }

  delete(pattern: string, handler: Handler): this {
    return this.add("DELETE", pattern, handler);
  }

  match(
    method: string,
    pathname: string,
  ): { handler: Handler; params: Record<string, string>; stream: boolean } | null {
    const parts = pathname.split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method.toUpperCase() && !(route.method === "GET" && method === "HEAD")) {
        continue;
      }
      if (route.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let matched = true;
      for (let index = 0; index < route.segments.length; index += 1) {
        const segment = route.segments[index]!;
        const part = parts[index]!;
        if (segment.startsWith(":")) {
          params[segment.slice(1)] = decodeURIComponent(part);
        } else if (segment !== part) {
          matched = false;
          break;
        }
      }
      if (matched) return { handler: route.handler, params, stream: route.stream };
    }
    return null;
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(new HarnessError("PAYLOAD_TOO_LARGE", `Request body exceeds ${limit} bytes`, false));
        return;
      }
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

export function sendError(
  res: ServerResponse,
  error: unknown,
  correlationId: string,
  logger: Logger,
): void {
  if (error instanceof HarnessError) {
    sendJson(res, statusForCode(error.code), error.toApiError(correlationId));
    return;
  }
  logger.error("Unhandled request error", { correlationId, error: String(error) });
  sendJson(res, 500, {
    error: {
      code: "INTERNAL_ERROR",
      message: "An internal error occurred.",
      retryable: false,
      correlationId,
    },
  });
}

function statusForCode(code: string): number {
  switch (code) {
    case "NOT_FOUND":
      return 404;
    case "VALIDATION_ERROR":
    case "INVALID_PROJECT_PATH":
    case "GIT_NOT_INITIALIZED":
    case "GIT_NO_BASE_COMMIT":
    case "GIT_WORKTREE_CONFLICT":
    case "INVALID_STATE_TRANSITION":
    case "TASK_ALREADY_RUNNING":
    case "MODEL_NOT_AVAILABLE":
    case "PROFILE_NOT_AUTHENTICATED":
    case "INTERACTION_STALE":
    case "INTERACTION_ALREADY_RESOLVED":
    case "MERGE_CONFLICT":
      return 400;
    case "VERSION_CONFLICT":
      return 409;
    case "SCRIPT_FAILED":
      return 422;
    case "UNAUTHORIZED_ORIGIN":
      return 403;
    case "PAYLOAD_TOO_LARGE":
      return 413;
    case "RUNTIME_CAPABILITY_UNAVAILABLE":
    case "RESOURCE_LIMIT_UNAVAILABLE":
      return 501;
    default:
      return 500;
  }
}

/**
 * Blocks DNS rebinding: the request must be addressed to a loopback name. The port is not
 * checked, so an SSH tunnel on another local port (ssh -L 9000:localhost:8787) still works.
 */
function hostAllowed(hostHeader: string | undefined, _config: HarnessConfig): boolean {
  if (!hostHeader) return false;
  try {
    const host = new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** A page's origin (Kith's pages port on a loopback name) never reaches the API. */
function isPagesOrigin(origin: string, config: HarnessConfig): boolean {
  try {
    const url = new URL(origin);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return (
      isLoopback(url.hostname.replace(/^\[|\]$/g, "").toLowerCase()) &&
      port === String(config.pagesPort)
    );
  } catch {
    return false;
  }
}

/**
 * The second wall, for API requests without an `Origin` header (a no-cors GET, a prefetch, a
 * frame navigation): a browser that says the request came from another site, or from another
 * port on a loopback name (`same-site`, which is how a page's origin relates to Kith's), is
 * refused. Kith's own app sends `same-origin`; curl, scripts and server-side clients send no
 * `Sec-Fetch-Site` at all.
 */
function fetchSiteAllowed(origin: string | undefined, fetchSite: string | undefined): boolean {
  if (origin) return true;
  const site = fetchSite?.trim().toLowerCase();
  return site !== "cross-site" && site !== "same-site";
}

/**
 * A browser request is answered only from Kith's own app origins (and `KITH_ALLOWED_ORIGINS`),
 * never from another web app on this machine (any other loopback port) or a page. Requests
 * without an Origin (curl, scripts) pass here; the second wall above decides them.
 */
function originAllowed(origin: string | undefined, config: HarnessConfig): boolean {
  if (!origin) return true;
  if (isPagesOrigin(origin, config)) return false;
  return appOrigins(config).includes(origin);
}

export function createSseWriter(res: ServerResponse): SseWriter {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  const writer: SseWriter = {
    closed: false,
    send(event, data, id) {
      if (writer.closed) return;
      if (id !== undefined) res.write(`id: ${id}\n`);
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    },
    comment(text) {
      if (writer.closed) return;
      res.write(`: ${text}\n\n`);
    },
    close() {
      if (writer.closed) return;
      writer.closed = true;
      res.end();
    },
  };
  return writer;
}

export interface HttpServerOptions {
  config: HarnessConfig;
  logger: Logger;
  router: Router;
  staticDir?: string | null;
}

export function startHttpServer(
  options: HttpServerOptions,
): Promise<{ close(): Promise<void>; port: number }> {
  const { config, logger, router, staticDir } = options;
  const server = createServer(async (req, res) => {
    const correlationId = crypto.randomUUID();
    const started = Date.now();
    try {
      const host = req.headers.host;
      if (!hostAllowed(host, config)) {
        throw new HarnessError("UNAUTHORIZED_ORIGIN", "Invalid Host header.", false, { host });
      }
      const origin = req.headers.origin;
      if (!originAllowed(origin, config)) {
        throw new HarnessError("UNAUTHORIZED_ORIGIN", "Origin is not allowed.", false, { origin });
      }
      const url = new URL(req.url ?? "/", `http://${host}`);
      const match = router.match(req.method ?? "GET", url.pathname);
      // Every route is API (static files are not routes). Checked on the route the router found,
      // not on a path prefix: the router ignores empty segments (`/.//api/x` matches `/api/x`).
      if (match && !fetchSiteAllowed(origin, req.headers["sec-fetch-site"])) {
        throw new HarnessError(
          "UNAUTHORIZED_ORIGIN",
          "A request from another site without an Origin is not allowed.",
          false,
          { fetchSite: req.headers["sec-fetch-site"] },
        );
      }
      res.setHeader("Access-Control-Allow-Origin", origin ?? "");
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type,Last-Event-ID");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (match) {
        let rawBody = "";
        if (!match.stream && req.method !== "GET" && req.method !== "HEAD") {
          rawBody = await readBody(req, config.maxPayloadBytes);
        }
        let body: unknown;
        if (rawBody.length > 0) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            throw new HarnessError("VALIDATION_ERROR", "Request body is not valid JSON.", false);
          }
        }
        await match.handler({ req, res, url, params: match.params, body, rawBody, logger });
      } else if (
        staticDir &&
        (req.method === "GET" || req.method === "HEAD") &&
        // An unknown API address is a 404, never the web app's page.
        url.pathname !== "/api" &&
        !url.pathname.startsWith("/api/")
      ) {
        serveStatic(staticDir, url.pathname, res, config);
      } else {
        throw new HarnessError("NOT_FOUND", "Route not found.", false, { path: url.pathname });
      }
      logger.debug("request", {
        method: req.method,
        path: url.pathname,
        status: res.statusCode,
        ms: Date.now() - started,
      });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendError(res, error, correlationId, logger);
    }
  });

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : config.port;
      config.port = port;
      resolvePromise({
        port,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
            setTimeout(() => resolveClose(), 2000).unref();
          }),
      });
    });
  });
}

function serveStatic(
  rootDir: string,
  pathname: string,
  res: ServerResponse,
  config: HarnessConfig,
): void {
  const root = resolve(rootDir);
  const safePath = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
  let target = resolve(join(root, safePath));
  if (!target.startsWith(root + sep) && target !== root) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  if (!existsSync(target) || statSync(target).isDirectory()) {
    target = join(root, "index.html");
    if (!existsSync(target)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
  }
  const ext = extname(target);
  const cacheControl =
    ext === ".html"
      ? "no-store"
      : safePath.startsWith(`assets${sep}`)
        ? "public, max-age=31536000, immutable"
        : "no-cache";
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": cacheControl,
    // Kith's app frames pages and nothing else (read per request: the pages port can be set
    // after Kith starts listening).
    ...(ext === ".html" ? { "Content-Security-Policy": appFramePolicy(config) } : {}),
  });
  createReadStream(target).pipe(res);
}
