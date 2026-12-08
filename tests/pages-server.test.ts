import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Router, sendJson, startHttpServer } from "../apps/server/src/http/server.js";
import { createLogger } from "../apps/server/src/logger.js";
import { FRAME_SCRIPT } from "../apps/server/src/pages/frame-script.js";
import { startPageServer } from "../apps/server/src/pages/page-server.js";
import { submitVersion } from "../apps/server/src/pages/page-store.js";

const SUMMARY = { title: "Plan", summary: "What we will do.", sections: ["goal"] };
const BODY = `<body><script type="application/json" id="kith-page">${JSON.stringify(SUMMARY)}</script><section id="goal"><h1>Goal</h1></section></body>`;
const WITH_HEAD = `<!doctype html><html><head><meta charset="utf-8"><title>t</title></head>${BODY}</html>`;
const NO_HEAD = `<!doctype html><html lang="en">${BODY}</html>`;

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kith-pages-server-"));
  dirs.push(dir);
  return dir;
}

async function publish(pagesRoot: string, pageId: string, html: string): Promise<number> {
  const work = join(pagesRoot, pageId, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "page.html"), html);
  const result = await submitVersion({
    pagesRoot,
    pageId,
    candidate: join(work, "page.html"),
    whatChanged: "first",
    knownSecrets: [],
    allowedSecrets: [],
  });
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.version;
}

function call(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function pageServer(appPort = 8787) {
  const pagesRoot = join(tempDir(), "pages");
  mkdirSync(pagesRoot, { recursive: true });
  const server = await startPageServer({
    host: "127.0.0.1",
    port: 0,
    pagesRoot,
    appPort,
    published: () => true,
  });
  closers.push(server.close);
  return { pagesRoot, port: server.port };
}

describe("page server", () => {
  it("serves a version with the sandbox policy and the frame script first in head", async () => {
    const { pagesRoot, port } = await pageServer(8787);
    await publish(pagesRoot, "p1", WITH_HEAD);
    const res = await call(port, "/p/p1/v/1");
    expect(res.status).toBe(200);
    const csp = String(res.headers["content-security-policy"]);
    expect(csp).toContain("sandbox allow-scripts allow-modals");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-ancestors http://127.0.0.1:8787 http://localhost:8787");
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.body).toContain(`<head>${FRAME_SCRIPT}<meta charset="utf-8">`);
    // The stored version itself is not changed.
    const stored = readFileSync(join(pagesRoot, "p1", "versions", "1.html"), "utf8");
    expect(stored).toBe(WITH_HEAD);
  });

  it("serves an open card's draft by its sha256 as a version is served, and nothing else", async () => {
    const pagesRoot = join(tempDir(), "pages");
    mkdirSync(pagesRoot, { recursive: true });
    const sha = "a".repeat(64);
    const server = await startPageServer({
      host: "127.0.0.1",
      port: 0,
      pagesRoot,
      appPort: 8787,
      published: () => false,
      draft: (pageId, sha256) =>
        pageId === "p1" && sha256 === sha ? { html: WITH_HEAD, libraries: [] } : null,
    });
    closers.push(server.close);
    const res = await call(server.port, `/p/p1/draft/${sha}`);
    expect(res.status).toBe(200);
    const csp = String(res.headers["content-security-policy"]);
    expect(csp).toContain("sandbox allow-scripts allow-modals");
    expect(csp).toContain("connect-src 'none'");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toContain(`<head>${FRAME_SCRIPT}<meta charset="utf-8">`);
    expect((await call(server.port, `/p/p1/draft/${"b".repeat(64)}`)).status).toBe(404);
    expect((await call(server.port, `/p/p2/draft/${sha}`)).status).toBe(404);
    expect((await call(server.port, "/p/p1/draft/abc")).status).toBe(404);
    expect((await call(server.port, `/p/p1/draft/${sha}`, { method: "POST" })).status).toBe(404);
  });

  it("serves a version asked for with a fragment (a section) as it is", async () => {
    const { pagesRoot, port } = await pageServer(8787);
    await publish(pagesRoot, "p1", WITH_HEAD);
    // Browsers keep the fragment to themselves; a client that sends it gets the same page.
    const plain = await call(port, "/p/p1/v/1");
    const withSection = await call(port, "/p/p1/v/1#goal");
    expect(withSection.status).toBe(200);
    expect(withSection.headers.location).toBeUndefined();
    expect(withSection.body).toBe(plain.body);
  });

  it("serves a version that starts with a UTF-16 BOM as UTF-8 text without the BOM", async () => {
    const { pagesRoot, port } = await pageServer();
    const versions = join(pagesRoot, "bom", "versions");
    mkdirSync(versions, { recursive: true });
    // Written straight into versions/ (it would not pass the checker): bytes FF FE + UTF-16LE.
    writeFileSync(
      join(versions, "1.html"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(WITH_HEAD, "utf16le")]),
    );
    const bytes = await new Promise<{ type: string; body: Buffer }>((resolve, reject) => {
      httpRequest({ host: "127.0.0.1", port, path: "/p/bom/v/1" }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ type: String(res.headers["content-type"]), body: Buffer.concat(chunks) }),
        );
      })
        .on("error", reject)
        .end();
    });
    expect(bytes.type).toBe("text/html; charset=utf-8");
    const [b0, b1] = bytes.body;
    expect([b0, b1]).not.toEqual([0xfe, 0xff]);
    expect([b0, b1]).not.toEqual([0xff, 0xfe]);
    expect(bytes.body.subarray(0, 3)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes.body)).not.toThrow();
  });

  it("keeps the frame script small, passive and out of the page's DOM", () => {
    // It now also reports where the choice is and follows (and re-finds) the pending comments'
    // parts.
    expect(FRAME_SCRIPT.length).toBeLessThan(4500);
    expect(FRAME_SCRIPT).not.toMatch(
      /appendChild|insertBefore|innerHTML|outerHTML|insertAdjacent|setAttribute|\.style|classList|document\.write|preventDefault|stopPropagation/,
    );
    // It sends a chosen part as plain strings, batched per gesture, from passive capture listeners.
    expect(FRAME_SCRIPT).toContain('type:"select"');
    expect(FRAME_SCRIPT).toContain("{capture:true,passive:true}");
    expect(FRAME_SCRIPT).toContain("innerText");
    expect(FRAME_SCRIPT).toContain('type:"deselect"');
    expect(FRAME_SCRIPT).toContain('type:"anchors"');
    // No network and no storage from Kith's script.
    expect(FRAME_SCRIPT).not.toMatch(
      /fetch|XMLHttpRequest|WebSocket|sendBeacon|localStorage|sessionStorage|indexedDB|cookie/,
    );
    expect(FRAME_SCRIPT.match(/<\/script>/g)).toHaveLength(1);
  });

  it("adds a head with the frame script to a page that has none", async () => {
    const { pagesRoot, port } = await pageServer();
    await publish(pagesRoot, "p2", NO_HEAD);
    const res = await call(port, "/p/p2/v/1");
    expect(res.status).toBe(200);
    expect(res.body).toContain(`<html lang="en"><head>${FRAME_SCRIPT}</head><body>`);
  });

  it("refuses other methods, other paths and a foreign Host header", async () => {
    const { pagesRoot, port } = await pageServer();
    await publish(pagesRoot, "p1", WITH_HEAD);
    expect((await call(port, "/p/p1/v/1", { method: "HEAD" })).status).toBe(200);
    expect((await call(port, "/p/p1/v/1", { method: "POST" })).status).toBe(404);
    expect((await call(port, "/p/p1/v/1", { method: "PUT" })).status).toBe(404);
    expect((await call(port, "/p/p1/v/1", { method: "OPTIONS" })).status).toBe(404);
    expect((await call(port, "/p/p1/v/2")).status).toBe(404);
    expect((await call(port, "/p/p1/v/0")).status).toBe(404);
    expect((await call(port, "/p/p1/v/1.json")).status).toBe(404);
    expect((await call(port, "/p/p1/versions/1.html")).status).toBe(404);
    expect((await call(port, "/p/..%2Fp1/v/1")).status).toBe(404);
    expect((await call(port, "/")).status).toBe(404);
    expect((await call(port, "/api/health")).status).toBe(404);
    const foreign = await call(port, "/p/p1/v/1", { headers: { Host: "evil.example" } });
    expect(foreign.status).toBe(403);
  });

  it("Kith's API refuses the pages origin and Origin: null", async () => {
    const pagesPort = 40123;
    const config = loadConfig({ dataDir: join(tempDir(), "data"), port: 0, pagesPort });
    const router = new Router().get("/api/ping", ({ res }) => sendJson(res, 200, { ok: true }));
    const logger = createLogger({ toStdout: false });
    const server = await startHttpServer({ config, logger, router });
    closers.push(server.close);
    const origin = (value: string) =>
      call(server.port, "/api/ping", { headers: { Origin: value } });
    expect((await origin(`http://127.0.0.1:${pagesPort}`)).status).toBe(403);
    expect((await origin(`http://localhost:${pagesPort}`)).status).toBe(403);
    expect((await origin("null")).status).toBe(403);
    expect((await origin(`http://127.0.0.1:${server.port}`)).status).toBe(200);
  });
});
