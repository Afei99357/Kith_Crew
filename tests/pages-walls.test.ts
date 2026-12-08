/**
 * The walls around pages on Kith's side: the app page's `frame-src`, the second wall for API
 * requests without `Origin`, the pages port checks and the page server's `frame-ancestors`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appFramePolicy, appOrigins, loadConfig, pagesOrigins } from "../apps/server/src/config.js";
import { Router, sendJson, startHttpServer } from "../apps/server/src/http/server.js";
import { createLogger } from "../apps/server/src/logger.js";
import { pagePolicy } from "../apps/server/src/pages/page-server.js";

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kith-pages-walls-"));
  dirs.push(dir);
  return dir;
}

function call(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function kith(options: { staticDir?: string; allowedOrigins?: string[] } = {}) {
  const pagesPort = 40123;
  const config = loadConfig({
    dataDir: join(tempDir(), "data"),
    port: 0,
    pagesPort,
    ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
  });
  const hits: string[] = [];
  const router = new Router().get("/api/ping", ({ req, res }) => {
    hits.push(req.url ?? "");
    sendJson(res, 200, { ok: true });
  });
  const logger = createLogger({ toStdout: false });
  const server = await startHttpServer({
    config,
    logger,
    router,
    staticDir: options.staticDir ?? null,
  });
  closers.push(server.close);
  return { port: server.port, pagesPort, hits, config };
}

describe("pages walls", () => {
  it("HTML responses carry frame-src for Kith itself and the pages origins", async () => {
    const staticDir = tempDir();
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Kith</title>");
    mkdirSync(join(staticDir, "assets"));
    writeFileSync(join(staticDir, "assets", "app.js"), "console.log(1);");
    const { port, pagesPort } = await kith({ staticDir });
    const expected = `frame-src 'self' http://127.0.0.1:${pagesPort} http://localhost:${pagesPort}; frame-ancestors 'self'`;

    for (const path of ["/", "/index.html", "/tasks/some-task"]) {
      const res = await call(port, path);
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toMatch(/^text\/html/);
      expect(res.headers["content-security-policy"]).toBe(expected);
    }
    const config = loadConfig({ dataDir: join(tempDir(), "data"), port: 8787, pagesPort: 8788 });
    // No [::1]: Chromium rejects an IPv6 literal as a CSP source.
    expect(pagesOrigins(config)).toEqual(["http://127.0.0.1:8788", "http://localhost:8788"]);
    expect(appFramePolicy(config)).toBe(
      "frame-src 'self' http://127.0.0.1:8788 http://localhost:8788; frame-ancestors 'self'",
    );
  });

  it("a request without Origin and with Sec-Fetch-Site: cross-site (and same-site) is refused; same-origin, none and no header pass", async () => {
    const { port, hits } = await kith();
    for (const site of ["cross-site", "same-site"]) {
      const res = await call(port, "/api/ping", { "Sec-Fetch-Site": site });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).error.code).toBe("UNAUTHORIZED_ORIGIN");
    }
    expect(hits).toEqual([]);

    expect((await call(port, "/api/ping", { "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await call(port, "/api/ping", { "Sec-Fetch-Site": "none" })).status).toBe(200);
    expect((await call(port, "/api/ping")).status).toBe(200);
    // With an Origin, the origin check decides as before.
    expect(
      (
        await call(port, "/api/ping", {
          Origin: `http://127.0.0.1:${port}`,
          "Sec-Fetch-Site": "same-origin",
        })
      ).status,
    ).toBe(200);
    expect(hits).toHaveLength(4);
  });

  it("the second wall holds for paths the router reads as an API route (empty segments)", async () => {
    const { port, hits } = await kith();
    // `/.//api/ping`: URL pathname `//api/ping`, which the router matches as `/api/ping`.
    // `//api/ping`: URL reads `api` as a host and `/ping` as the path, which matches no route.
    for (const path of ["/.//api/ping", "//api/ping"]) {
      const res = await call(port, path, { "Sec-Fetch-Site": "cross-site" });
      expect(res.status, path).not.toBe(200);
    }
    expect((await call(port, "/.//api/ping", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect(hits).toEqual([]);
    expect((await call(port, "/.//api/ping", { "Sec-Fetch-Site": "same-origin" })).status).toBe(
      200,
    );
    const sameOriginDoubleSlash = await call(port, "//api/ping", {
      "Sec-Fetch-Site": "same-origin",
    });
    // Not the wall: no route matches `/ping`.
    expect(JSON.parse(sameOriginDoubleSlash.body).error.code).toBe("NOT_FOUND");
    expect(hits).toEqual(["/.//api/ping"]);
  });

  it("appOrigins is Kith's port on 127.0.0.1 and localhost, the dev origins with KITH_WEB_DEV=1, and KITH_ALLOWED_ORIGINS", () => {
    const config = { port: 8787, allowedOrigins: ["http://localhost:9999"] };
    vi.stubEnv("KITH_WEB_DEV", "");
    expect(appOrigins(config)).toEqual([
      "http://127.0.0.1:8787",
      "http://localhost:8787",
      "http://localhost:9999",
    ]);
    vi.stubEnv("KITH_WEB_DEV", "1");
    expect(appOrigins(config)).toEqual([
      "http://127.0.0.1:8787",
      "http://localhost:8787",
      "http://127.0.0.1:5173",
      "http://localhost:5173",
      "http://localhost:9999",
    ]);
  });

  it("the API answers only Kith's own origins (read from the listening port), not any loopback port", async () => {
    vi.stubEnv("KITH_WEB_DEV", "");
    const { port, hits, config } = await kith({ allowedOrigins: ["http://localhost:9999"] });
    expect(config.port).toBe(port);
    for (const origin of [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      `http://[::1]:${port}`,
      "http://localhost:5173",
    ]) {
      const res = await call(port, "/api/ping", { Origin: origin });
      expect(res.status, origin).toBe(403);
      expect(res.headers["access-control-allow-origin"], origin).toBeUndefined();
    }
    expect(hits).toEqual([]);
    for (const origin of [
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      "http://localhost:9999",
    ]) {
      const res = await call(port, "/api/ping", { Origin: origin });
      expect(res.status, origin).toBe(200);
      expect(res.headers["access-control-allow-origin"], origin).toBe(origin);
    }
    // A preflight from another local app gets no CORS answer either.
    const preflight = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/api/ping",
          method: "OPTIONS",
          headers: { Origin: "http://localhost:3000", "Access-Control-Request-Method": "POST" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(preflight).toBe(403);
    vi.stubEnv("KITH_WEB_DEV", "1");
    expect((await call(port, "/api/ping", { Origin: "http://localhost:5173" })).status).toBe(200);
    expect((await call(port, "/api/ping", { Origin: "http://localhost:3000" })).status).toBe(403);
  });

  it("loadConfig refuses pagesPort equal to port", () => {
    const dataDir = join(tempDir(), "data");
    expect(() => loadConfig({ dataDir, port: 8787, pagesPort: 8787 })).toThrow(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
    expect(loadConfig({ dataDir, port: 8787 }).pagesPort).toBe(8788);
    // With port 0 the ports are picked when listening: pagesPort is 0 until the caller sets it.
    expect(loadConfig({ dataDir, port: 0 }).pagesPort).toBe(0);
    expect(loadConfig({ dataDir, port: 0, pagesPort: 0 }).pagesPort).toBe(0);
  });

  it("pagePolicy lists the app origins and, only with KITH_WEB_DEV=1, the dev origins", () => {
    const app = { port: 8787, allowedOrigins: [] };
    vi.stubEnv("KITH_WEB_DEV", "1");
    const dev = pagePolicy(appOrigins(app));
    expect(dev).toContain(
      "frame-ancestors http://127.0.0.1:8787 http://localhost:8787 http://127.0.0.1:5173 http://localhost:5173",
    );
    for (const value of ["", "0", "true"]) {
      vi.stubEnv("KITH_WEB_DEV", value);
      const policy = pagePolicy(appOrigins(app));
      expect(policy).toContain("frame-ancestors http://127.0.0.1:8787 http://localhost:8787");
      expect(policy).not.toContain("5173");
      expect(policy).not.toContain("[::1]");
    }
  });
});
