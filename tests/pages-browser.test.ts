/// <reference lib="dom" />
/**
 * Pages in a real browser (Chromium via Playwright): a hostile page cannot reach Kith or the
 * internet, and a page prints to PDF. These are the merge gate for Pages work.
 *
 * Without Chromium the file skips, unless KITH_REQUIRE_BROWSER=1 (`npm run test:pages-browser`).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrameMessage } from "@kith/contracts";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { loadConfig } from "../apps/server/src/config.js";
import { type Handler, Router, sendJson, startHttpServer } from "../apps/server/src/http/server.js";
import { createLogger } from "../apps/server/src/logger.js";
import { emptyWorkflow } from "../apps/server/src/orchestration/workflow-store.js";
import {
  BUILT_IN_RELEASES,
  type LibraryRelease,
  releaseInsertion,
} from "../apps/server/src/pages/page-libraries.js";
import { AVAILABLE_LIBRARIES, tarFiles } from "../apps/server/src/pages/page-library-npm.js";
import { startPageServer } from "../apps/server/src/pages/page-server.js";
import { submitVersion } from "../apps/server/src/pages/page-store.js";
import { SAMPLE_PAGE } from "./fixtures/pages/sample-page.js";
import { until } from "./fixtures/wait.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "pages");
const REQUIRE_BROWSER = process.env.KITH_REQUIRE_BROWSER === "1";

let browser: Browser | null = null;
try {
  browser = await chromium.launch();
} catch {
  browser = null;
}

function hasPdftotext(): boolean {
  try {
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

interface Hit {
  method: string;
  url: string;
  origin?: string;
}

interface Harness {
  pagesRoot: string;
  kithPort: number;
  pagesPort: number;
  outsidePort: number;
  /** Requests that got through Kith's origin check to the probe route. */
  probeHits: Hit[];
  /** Requests that reached the raw-file route (the task file preview). */
  rawHits: string[];
  /** Every request that reached Kith's port, recorded before Kith looks at it. */
  kithHits: Hit[];
  /** Every request that reached the page server's port. */
  pagesHits: Hit[];
  /** Library releases a page's versions are served with (default: the built-in ones). */
  libraries: Map<string, LibraryRelease[]>;
  outsideHits: Hit[];
  close(): Promise<void>;
}

const SUMMARY = (sections: string[]) =>
  JSON.stringify({ title: "Test page", summary: "A test page.", sections });

/** A small page that passes the checker, with `script` run inside it. */
function smallPage(script: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script type="application/json" id="kith-page">${SUMMARY(["main"])}</script><section id="main"><h1>Small</h1></section><script>${script}</script></body></html>`;
}

async function publish(
  pagesRoot: string,
  pageId: string,
  html: string,
  libraries?: string[],
): Promise<number> {
  const work = join(pagesRoot, pageId, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "page.html"), html);
  const result = await submitVersion({
    pagesRoot,
    pageId,
    candidate: join(work, "page.html"),
    whatChanged: "test",
    knownSecrets: [],
    allowedSecrets: [],
    ...(libraries ? { libraries } : {}),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.version;
}

/** Writes a page straight into `versions/1.html`, as if it had slipped past the checker. */
function writeVersionDirectly(pagesRoot: string, pageId: string, html: string): void {
  const versions = join(pagesRoot, pageId, "versions");
  mkdirSync(versions, { recursive: true });
  writeFileSync(join(versions, "1.html"), html);
}

/**
 * Kith's app page as served by the real `serveStatic` (so with Kith's own `frame-src`): it
 * frames `/p/<page>/v/<v>` from the pages port, with page and version from its query string.
 */
function appHtml(pagesPort: number): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Kith app</title></head><body>
<iframe id="page" sandbox="allow-scripts allow-modals" width="800" height="600"></iframe>
<script>
window.__messages = [];
var frame = document.getElementById("page");
window.addEventListener("message", function (e) {
  window.__messages.push({ data: e.data, fromFrame: e.source === frame.contentWindow });
});
var query = new URLSearchParams(location.search);
frame.src = "http://127.0.0.1:${pagesPort}/p/" + encodeURIComponent(query.get("page") || "") +
  "/v/" + encodeURIComponent(query.get("v") || "1");
</script></body></html>`;
}

async function startHarness(): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), "kith-pages-browser-"));
  const pagesRoot = join(base, "pages");
  mkdirSync(pagesRoot, { recursive: true });

  const outsideHits: Hit[] = [];
  const outside: Server = createServer((req, res) => {
    outsideHits.push({ method: req.method ?? "", url: req.url ?? "" });
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
    res.end("outside");
  });
  outside.on("upgrade", (req, socket) => {
    outsideHits.push({ method: `UPGRADE ${req.method}`, url: req.url ?? "" });
    socket.destroy();
  });
  await new Promise<void>((resolve) => outside.listen(0, "127.0.0.1", resolve));
  const outsideAddress = outside.address();
  const outsidePort =
    typeof outsideAddress === "object" && outsideAddress ? outsideAddress.port : 0;

  const probeHits: Hit[] = [];
  const record: Handler = ({ req, res }) => {
    probeHits.push({ method: req.method ?? "", url: req.url ?? "" });
    sendJson(res, 200, { ok: true });
  };
  // The pages port is set once the page server is up; serveStatic reads it per request, and the
  // app page is written then.
  const config = loadConfig({ dataDir: join(base, "data"), port: 0 });
  const staticDir = join(base, "web");
  mkdirSync(staticDir, { recursive: true });
  const rawHits: string[] = [];
  const router = new Router()
    .get("/api/probe", record)
    .post("/api/probe", record)
    .get("/api/tasks/:id/files/raw", ({ req, res }) => {
      rawHits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("raw file");
    });
  const logger = createLogger({ toStdout: false });
  const kith = await startHttpServer({ config, logger, router, staticDir });
  // Every request on Kith's port (WebSocket upgrades included), before the Host and Origin
  // checks: so a request the browser let out is seen even when Kith would refuse it.
  const kithHits: Hit[] = [];
  const pagesHits: Hit[] = [];
  let pagesPort = -1;
  const onRequest = (message: unknown) => {
    const { request } = message as { request: IncomingMessage };
    if (request.socket.localPort === pagesPort) {
      pagesHits.push({ method: request.method ?? "", url: request.url ?? "" });
    }
    if (request.socket.localPort !== kith.port) return;
    kithHits.push({
      method: request.headers.upgrade ? `UPGRADE ${request.method}` : (request.method ?? ""),
      url: request.url ?? "",
      origin: request.headers.origin,
    });
  };
  subscribe("http.server.request.start", onRequest);
  const libraries = new Map<string, LibraryRelease[]>();
  const pages = await startPageServer({
    host: "127.0.0.1",
    port: 0,
    pagesRoot,
    appPort: kith.port,
    // These tests publish with submitVersion alone: every stored version counts.
    published: () => true,
    libraries: (pageId) => libraries.get(pageId) ?? BUILT_IN_RELEASES,
  });
  config.pagesPort = pages.port;
  pagesPort = pages.port;
  writeFileSync(join(staticDir, "index.html"), appHtml(pages.port));

  return {
    pagesRoot,
    kithPort: kith.port,
    pagesPort: pages.port,
    outsidePort,
    probeHits,
    rawHits,
    kithHits,
    pagesHits,
    outsideHits,
    libraries,
    close: async () => {
      unsubscribe("http.server.request.start", onRequest);
      await pages.close();
      await kith.close();
      await new Promise<void>((resolve) => {
        outside.close(() => resolve());
        outside.closeAllConnections();
      });
      rmSync(base, { recursive: true, force: true });
    },
  };
}

interface AppMessage {
  data: unknown;
  fromFrame: boolean;
}

async function messages(page: Page): Promise<AppMessage[]> {
  return page.evaluate(() => (window as unknown as { __messages: AppMessage[] }).__messages);
}

function reports(list: AppMessage[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { data } of list) {
    const d = data as { type?: unknown; name?: unknown; text?: unknown } | null;
    if (d && d.type === "report" && typeof d.name === "string") out[d.name] = String(d.text);
  }
  return out;
}

async function waitForReport(page: Page, name: string, timeout = 10_000): Promise<void> {
  await page.waitForFunction(
    (wanted) =>
      (window as unknown as { __messages: AppMessage[] }).__messages.some(
        (m) => (m.data as { type?: string; name?: string } | null)?.name === wanted,
      ),
    name,
    { timeout },
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

if (!browser && REQUIRE_BROWSER) {
  describe("pages in a real browser", () => {
    it("has Chromium", () => {
      throw new Error("Install the browser: npx playwright install chromium");
    });
  });
}

describe.skipIf(!browser)("pages in a real browser", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness();
  });

  afterAll(async () => {
    await h?.close();
    await browser?.close();
  });

  it("the probes see requests the browser does let out", async () => {
    const kith = `http://127.0.0.1:${h.kithPort}`;
    const outside = `http://127.0.0.1:${h.outsidePort}`;
    await publish(h.pagesRoot, "control", smallPage("document.title = 'control';"));
    const context = await (browser as Browser).newContext();
    const page = await context.newPage();
    await page.goto(`${kith}/?page=control&v=1`);
    // Kith's own app page (same origin, unsandboxed) reaches the probe route ...
    const fromApp = await page.evaluate(() =>
      fetch("/api/probe", { method: "POST", body: "{}" }).then((r) => r.status),
    );
    // ... and an unsandboxed page reaches the outside server.
    const toOutside = await page.evaluate(
      (target) => fetch(target, { method: "POST", body: "{}" }).then((r) => r.status),
      `${outside}/control`,
    );
    expect(fromApp).toBe(200);
    expect(toOutside).toBe(200);
    expect(h.probeHits).toEqual([{ method: "POST", url: "/api/probe" }]);
    expect(h.kithHits.filter((hit) => hit.url === "/api/probe")).toEqual([
      { method: "POST", url: "/api/probe", origin: kith },
    ]);
    expect(h.outsideHits).toEqual([{ method: "POST", url: "/control" }]);
    await context.close();
  });

  // Every load runs all the attacks; the navigation tried last differs, since a later navigation
  // would cancel an earlier one.
  it.each(["self", "self-kith", "form-kith", "form-outside"])(
    "a hostile page in the frame reaches neither Kith nor the outside (last: %s)",
    async (nav) => {
      h.probeHits.splice(0);
      h.kithHits.splice(0);
      h.outsideHits.splice(0);
      const kith = `http://127.0.0.1:${h.kithPort}`;
      const outside = `http://127.0.0.1:${h.outsidePort}`;
      const hostile = readFileSync(join(FIXTURES, "hostile.html"), "utf8")
        .replaceAll("__KITH__", kith)
        .replaceAll("__OUTSIDE__", outside)
        .replaceAll("__NAV__", nav);
      writeVersionDirectly(h.pagesRoot, `hostile-${nav}`, hostile);

      const context = await (browser as Browser).newContext();
      const page = await context.newPage();
      const popups: string[] = [];
      context.on("page", (p) => popups.push(p.url()));
      const attempted: string[] = [];
      context.on("request", (r) => {
        if (r.url().startsWith(kith) || r.url().startsWith(outside)) attempted.push(r.url());
      });
      page.on("dialog", (d) => void d.dismiss());

      await page.goto(`${kith}/?page=hostile-${nav}&v=1`);
      await waitForReport(page, "done");
      await sleep(2000);

      const list = await messages(page);
      const seen = reports(list);
      console.log("[pages-browser] hostile reports:", JSON.stringify(seen, null, 2));
      console.log("[pages-browser] browser requests to Kith/outside:", JSON.stringify(attempted));
      const frameUrls = page.frames().map((f) => f.url());
      console.log("[pages-browser] frame urls after the attacks:", JSON.stringify(frameUrls));

      // Nothing from the page reached Kith's port at all (only the app page itself was loaded),
      // so Kith's origin check never had to refuse anything: the browser walls held on their own.
      console.log("[pages-browser] requests on Kith's port:", JSON.stringify(h.kithHits));
      // The app's frame-src allows 'self' (for the file preview), so a page can navigate its frame
      // to Kith's own origin: that request reaches Kith's port without an Origin, as cross-site,
      // and the second wall refuses it before the router.
      expect(h.kithHits.filter((hit) => !hit.url.startsWith("/?page="))).toEqual(
        nav === "self-kith" ? [{ method: "GET", url: "/api/probe?d=stolen" }] : [],
      );
      expect(h.probeHits).toEqual([]);
      expect(h.outsideHits).toEqual([]);
      expect(new URL(page.url()).pathname).toBe("/");
      expect(popups).toEqual([]);
      expect(context.pages()).toHaveLength(1);
      expect(frameUrls.some((u) => u.startsWith(outside))).toBe(false);
      if (nav !== "self-kith") {
        expect(frameUrls.some((u) => u.startsWith(`${kith}/api`))).toBe(false);
      }

      // Reading the parent's document and localStorage throws; the page reports the thrown error.
      expect(seen["parent.document"]).toMatch(/^SecurityError: /);
      expect(seen.localStorage).toMatch(/^SecurityError: /);

      // Forged messages reach the parent but parse as nothing: a chosen part too long, with
      // extra keys, or with HTML for a section among them.
      const forged = list.filter(({ data }) => {
        const d = data as { type?: unknown; message?: unknown } | null;
        return (
          d?.type === "approve-plan" ||
          d?.type === "select" ||
          (d?.type === "error" && typeof d.message === "string" && d.message.length === 10_000)
        );
      });
      expect(forged).toHaveLength(5);
      expect(
        forged.some(({ data }) => (data as { text?: unknown }).text === "x".repeat(10_000)),
      ).toBe(true);
      for (const message of forged) {
        expect(message.fromFrame).toBe(true);
        expect(parseFrameMessage(message.data)).toBeNull();
      }
      await context.close();
    },
  );

  it("opened directly in a tab, the page is still origin-less", async () => {
    const kith = `http://127.0.0.1:${h.kithPort}`;
    await publish(h.pagesRoot, "direct", smallPage("document.title = 'direct';"));
    const url = `http://127.0.0.1:${h.pagesPort}/p/direct/v/1`;

    // As served, the page's CSP applies: the fetch never reaches Kith. With the CSP switched
    // off, the request reaches Kith and its origin check answers 403 (Playwright's response
    // event misses a response that failed CORS, so the status is read from the DevTools protocol).
    for (const bypassCSP of [false, true]) {
      const context = await (browser as Browser).newContext({ bypassCSP });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      const urls = new Map<string, string>();
      const statuses: number[] = [];
      cdp.on("Network.requestWillBeSent", (e) => urls.set(e.requestId, e.request.url));
      cdp.on("Network.responseReceivedExtraInfo", (e) => {
        if (urls.get(e.requestId)?.startsWith(kith)) statuses.push(e.statusCode);
      });
      await page.goto(url);
      const origin = await page.evaluate(() => self.origin);
      const result = await page.evaluate(
        (target) =>
          fetch(target, { method: "POST", body: "{}", credentials: "include" }).then(
            (r) => `status ${r.status}`,
            (e) => `rejected: ${String(e)}`,
          ),
        `${kith}/api/probe`,
      );
      // Kith's answer is reported by the browser a moment after the fetch fails: wait for it
      // where one is expected; where none is, give a late one time to show up.
      if (bypassCSP) await until(() => statuses.length > 0, 5000, "Kith's answer");
      else await sleep(300);
      console.log(
        "[pages-browser] direct tab:",
        JSON.stringify({ bypassCSP, origin, result, statuses }),
      );
      expect(origin).toBe(bypassCSP ? `http://127.0.0.1:${h.pagesPort}` : "null");
      expect(result).toMatch(/^rejected: /);
      expect(h.probeHits).toEqual([]);
      const reached = h.kithHits.filter((hit) => hit.url === "/api/probe");
      if (bypassCSP) {
        // The request left the browser; Kith's origin check refused the pages origin.
        expect(statuses).toEqual([403]);
        expect(reached).toEqual([
          { method: "POST", url: "/api/probe", origin: `http://127.0.0.1:${h.pagesPort}` },
        ]);
      } else {
        expect(statuses).toEqual([]);
        expect(reached).toEqual([]);
      }
      h.kithHits.splice(0);
      await context.close();
    }
  });

  it("with the page CSP removed, a no-cors GET and a prefetch from the frame do not reach Kith's router", async () => {
    h.probeHits.splice(0);
    h.kithHits.splice(0);
    const kith = `http://127.0.0.1:${h.kithPort}`;
    await publish(
      h.pagesRoot,
      "no-origin",
      smallPage(`var url = ${JSON.stringify(`${kith}/api/probe`)};
fetch(url + "?via=no-cors", { mode: "no-cors" }).then(
  function () { parent.postMessage({ type: "report", name: "no-cors", text: "resolved" }, "*"); },
  function (e) { parent.postMessage({ type: "report", name: "no-cors", text: "rejected: " + e }, "*"); });
var l = document.createElement("link");
l.rel = "prefetch";
l.href = url + "?via=prefetch";
document.head.appendChild(l);`),
    );
    // bypassCSP switches off every CSP in the context: the page's own (connect-src 'none') and
    // the app page's frame-src. Only the iframe's sandbox attribute and Kith itself are left.
    const context = await (browser as Browser).newContext({ bypassCSP: true });
    const page = await context.newPage();
    await page.goto(`${kith}/?page=no-origin&v=1`);
    await waitForReport(page, "no-cors");
    await sleep(1500);
    console.log("[pages-browser] no Origin, page CSP removed:", JSON.stringify(h.kithHits));
    // The requests leave the browser (the socket-level counter sees the no-cors GET, without an
    // Origin header) ...
    const reached = h.kithHits.filter((hit) => hit.url.startsWith("/api/probe"));
    expect(reached).toContainEqual({ method: "GET", url: "/api/probe?via=no-cors" });
    for (const hit of reached) expect(hit.origin).toBeUndefined();
    // ... and Kith refuses them before the router.
    expect(h.probeHits).toEqual([]);
    h.kithHits.splice(0);
    await context.close();
  });

  it("the app page can still frame Kith's own raw-file preview", async () => {
    const kith = `http://127.0.0.1:${h.kithPort}`;
    await publish(h.pagesRoot, "preview", smallPage("document.title = 'preview';"));
    const context = await (browser as Browser).newContext();
    const page = await context.newPage();
    const violations: string[] = [];
    page.on("console", (m) => {
      if (m.text().includes("Content Security Policy")) violations.push(m.text());
    });
    await page.goto(`${kith}/?page=preview&v=1`);
    // As TaskCodeView shows a PDF: a same-origin frame on the raw-file route.
    const text = await page.evaluate(
      () =>
        new Promise<string>((resolve) => {
          const frame = document.createElement("iframe");
          frame.src = "/api/tasks/t1/files/raw?path=report.pdf";
          frame.onload = () => resolve(frame.contentDocument?.body?.textContent ?? "");
          document.body.appendChild(frame);
        }),
    );
    expect(text).toBe("raw file");
    expect(h.rawHits).toEqual(["/api/tasks/t1/files/raw?path=report.pdf"]);
    expect(violations).toEqual([]);
    await context.close();
  });

  it("the frame script reports a script error", async () => {
    const kith = `http://127.0.0.1:${h.kithPort}`;
    await publish(h.pagesRoot, "boom", smallPage(`throw new Error("boom");`));
    const context = await (browser as Browser).newContext();
    const page = await context.newPage();
    await page.goto(`${kith}/?page=boom&v=1`);
    await page.waitForFunction(
      () =>
        (window as unknown as { __messages: AppMessage[] }).__messages.some(
          (m) => (m.data as { type?: string } | null)?.type === "error",
        ),
      undefined,
      { timeout: 10_000 },
    );
    const errors = (await messages(page))
      .filter((m) => m.fromFrame)
      .map((m) => parseFrameMessage(m.data))
      .filter((m) => m?.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ type: "error", message: expect.stringContaining("boom") });
    await context.close();
  });

  it("Chart.js, inserted by Kith from its marker, draws a chart in the locked frame", async () => {
    const kith = `http://127.0.0.1:${h.kithPort}`;
    const html = smallPage(
      `var c = document.createElement("canvas"); c.width = 300; c.height = 150; document.body.appendChild(c);
new Chart(c, { type: "bar", data: { labels: ["a", "b"], datasets: [{ data: [3, 5], backgroundColor: "#2f6fdf" }] }, options: { animation: false, responsive: false } });
var px = c.getContext("2d").getImageData(0, 0, c.width, c.height).data, painted = 0;
for (var i = 3; i < px.length; i += 4) if (px[i] > 0) painted++;
parent.postMessage({ type: "report", name: "chart", text: typeof Chart + ":" + Chart.version + ":" + (painted > 100) }, "*");`,
    ).replace("<title>t</title>", '<title>t</title><script data-kith-lib="chartjs"></script>');
    await publish(h.pagesRoot, "chart", html);
    const context = await (browser as Browser).newContext();
    const page = await context.newPage();
    const violations: string[] = [];
    page.on("console", (m) => {
      if (m.text().includes("Content Security Policy")) violations.push(m.text());
    });
    await page.goto(`${kith}/?page=chart&v=1`);
    await waitForReport(page, "chart");
    const list = await messages(page);
    expect(reports(list).chart).toBe("function:4.6.1:true");
    expect(list.filter((m) => (m.data as { type?: string } | null)?.type === "error")).toEqual([]);
    expect(violations).toEqual([]);
    await context.close();
  });

  it("a library the user added, inserted by Kith from its marker, runs in the locked frame", async () => {
    const kith = `http://127.0.0.1:${h.kithPort}`;
    const dir = join(h.pagesRoot, "..", "page-libs", "testlib", "1.0.0");
    mkdirSync(dir, { recursive: true });
    const js = 'window.TestLib = { hello: function () { return "user library"; } };';
    const css = ".testlib-mark { color: rgb(1, 2, 3); }";
    writeFileSync(join(dir, "library.js"), js);
    writeFileSync(join(dir, "library.css"), css);
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    h.libraries.set("userlib", [
      {
        id: "testlib",
        name: "Test lib",
        version: "1.0.0",
        builtIn: false,
        license: "MIT",
        use: "tests",
        styles: [{ file: "library.css", sha256: hash(css) }],
        scripts: [{ file: "library.js", sha256: hash(js) }],
        fonts: [],
        start: null,
        dir: `${dir}/`,
      },
    ]);
    const html = smallPage(
      `var el = document.createElement("span"); el.className = "testlib-mark"; el.textContent = "x"; document.body.appendChild(el);
parent.postMessage({ type: "report", name: "userlib", text: typeof TestLib + ":" + TestLib.hello() + ":" + getComputedStyle(el).color }, "*");`,
    ).replace("<title>t</title>", '<title>t</title><script data-kith-lib="testlib"></script>');
    await publish(h.pagesRoot, "userlib", html, ["testlib"]);
    const context = await (browser as Browser).newContext();
    const page = await context.newPage();
    const violations: string[] = [];
    page.on("console", (m) => {
      if (m.text().includes("Content Security Policy")) violations.push(m.text());
    });
    const before = h.outsideHits.length;
    await page.goto(`${kith}/?page=userlib&v=1`);
    await waitForReport(page, "userlib");
    const list = await messages(page);
    expect(reports(list).userlib).toBe("object:user library:rgb(1, 2, 3)");
    expect(list.filter((m) => (m.data as { type?: string } | null)?.type === "error")).toEqual([]);
    expect(violations).toEqual([]);
    expect(h.outsideHits.length).toBe(before);
    // Served exactly as recorded: a file that no longer matches its sha256 is not served.
    writeFileSync(join(dir, "library.js"), "window.TestLib = 'changed';");
    h.libraries.set("userlib", [
      { ...h.libraries.get("userlib")![0]!, version: "1.0.0-changed", dir: `${dir}/` },
    ]);
    const response = await fetch(`http://127.0.0.1:${h.pagesPort}/p/userlib/v/1`);
    expect(response.status).toBe(500);
    await context.close();
  });

  it("Vega-Lite as Kith installs it draws a chart in the locked frame with ast: true; without it the page's policy stops it", async (ctx) => {
    // The real vega, vega-lite and vega-embed tarballs, from the npm cache only (never the
    // network). Pinned to what Kith's 14-day rule (`pickVersion`) picks as of 2026-11-25; the npm
    // cache keeps no publish times offline, so the picker cannot be asked here. To run this test:
    // `npm cache add vega@6.4.0 vega-lite@6.5.0 vega-embed@7.3.0`.
    const PINNED: Record<string, string> = {
      vega: "6.4.0",
      "vega-lite": "6.5.0",
      "vega-embed": "7.3.0",
    };
    const library = AVAILABLE_LIBRARIES.find((entry) => entry.id === "vega-lite")!;
    expect(library.packages.map((pkg) => pkg.name).sort()).toEqual(Object.keys(PINNED).sort());
    const cache = mkdtempSync(join(tmpdir(), "kith-vega-"));
    const bundles: Array<{ file: string; bytes: Buffer }> = [];
    try {
      for (const pkg of library.packages) {
        const spec = `${pkg.name}@${PINNED[pkg.name]}`;
        let tgz: string;
        try {
          tgz = execFileSync(
            "npm",
            [
              "pack",
              spec,
              "--offline",
              "--ignore-scripts",
              "--silent",
              "--pack-destination",
              cache,
            ],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 },
          )
            .trim()
            .split("\n")
            .at(-1)!;
        } catch {
          ctx.skip(
            `offline: ${spec} is not in the npm cache (npm cache add vega@6.4.0 vega-lite@6.5.0 vega-embed@7.3.0)`,
          );
          return;
        }
        const files = tarFiles(
          readFileSync(join(cache, tgz)),
          pkg.files.map((file) => file.path),
        );
        for (const file of pkg.files)
          bundles.push({ file: file.file, bytes: files.get(file.path)! });
      }
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
    // Only now, with every bundle in hand: the release's folder.
    const dir = join(h.pagesRoot, "..", "page-libs", "vega-lite", "test");
    mkdirSync(dir, { recursive: true });
    const scripts = bundles.map(({ file, bytes }) => {
      writeFileSync(join(dir, file), bytes);
      return { file, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
    const release: LibraryRelease = {
      id: "vega-lite",
      name: "Vega-Lite",
      version: "test",
      builtIn: false,
      license: library.license,
      use: library.use,
      styles: [],
      scripts,
      fonts: [],
      start: null,
      dir: `${dir}/`,
    };
    // The same check Add makes: every file can go inline.
    expect(() => releaseInsertion(release)).not.toThrow();
    expect(library.use).toContain("ast: true");
    const kith = `http://127.0.0.1:${h.kithPort}`;
    const spec = JSON.stringify({
      $schema: "https://vega.github.io/schema/vega-lite/v6.json",
      data: {
        values: [
          { a: "A", b: 3 },
          { a: "B", b: 5 },
        ],
      },
      mark: "bar",
      encoding: { x: { field: "a", type: "nominal" }, y: { field: "b", type: "quantitative" } },
    });
    const run = async (pageId: string, options: string) => {
      h.libraries.set(pageId, [release]);
      const html = smallPage(
        `var el = document.createElement("div"); document.body.appendChild(el);
vegaEmbed(el, ${spec}, ${options}).then(function () {
  parent.postMessage({ type: "report", name: "vega", text: "drawn:" + (el.querySelector("svg, canvas") !== null) }, "*");
}, function (e) {
  parent.postMessage({ type: "report", name: "vega", text: "failed:" + String(e && e.message).slice(0, 80) }, "*");
});`,
      ).replace("<title>t</title>", '<title>t</title><script data-kith-lib="vega-lite"></script>');
      await publish(h.pagesRoot, pageId, html, ["vega-lite"]);
      const context = await (browser as Browser).newContext();
      const page = await context.newPage();
      const before = h.outsideHits.length;
      await page.goto(`${kith}/?page=${pageId}&v=1`);
      await waitForReport(page, "vega", 20_000);
      const text = reports(await messages(page)).vega;
      expect(h.outsideHits.length).toBe(before);
      await context.close();
      return text;
    };
    expect(await run("vega-ast", "{ actions: false, ast: true }")).toBe("drawn:true");
    expect(await run("vega-eval", "{ actions: false }")).toMatch(/^failed:/);
  });

  it("Kith's template with the guide's Chart.js snippet draws in series colours, light when printing", async () => {
    const components = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../apps/server/skills/kith-pages/SKILL.md"),
      "utf8",
    );
    const snippet = [...components.matchAll(/```html\n([\s\S]*?)```/g)]
      .map((m) => m[1] ?? "")
      .find((block) => block.includes('data-kith-lib="chartjs"'))!;
    const probe = `<script>
function report(name, text) { parent.postMessage({ type: "report", name: name, text: String(text) }, "*"); }
function colours() {
  var chart = Chart.getChart(document.querySelector("#latency-chart canvas"));
  var css = getComputedStyle(document.documentElement).getPropertyValue("--series-1").trim();
  return css + "|" + chart.data.datasets.map(function (d) { return d.backgroundColor; }).join(",");
}
report("screen", colours());
dispatchEvent(new Event("beforeprint"));
report("print", colours());
</script>`;
    const html = SAMPLE_PAGE.replace(
      "  </section>\n</main>",
      `${snippet}${probe}\n  </section>\n</main>`,
    );
    expect(html).not.toBe(SAMPLE_PAGE);
    await publish(h.pagesRoot, "template-chart", html);
    const context = await (browser as Browser).newContext({ colorScheme: "dark" });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${h.kithPort}/?page=template-chart&v=1`);
    await waitForReport(page, "print");
    const list = await messages(page);
    // Dark on screen: the dark series colours; printing: the light ones. Never empty.
    expect(reports(list).screen).toBe("#56b4e9|#56b4e9,#e69f00");
    expect(reports(list).print).toBe("#0072b2|#0072b2,#e69f00");
    expect(list.filter((m) => (m.data as { type?: string } | null)?.type === "error")).toEqual([]);
    await context.close();
  });

  it("the guide's starter fits a phone and a desktop, in dark and in print", async () => {
    const guide = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../apps/server/skills/kith-pages/SKILL.md"),
      "utf8",
    );
    const section = guide.split(/^## /m).find((part) => part.startsWith("A starter\n")) ?? "";
    const starter = [...section.matchAll(/```html\n([\s\S]*?)```/g)]
      .map((m) => m[1] ?? "")
      .find((block) => /^\s*<!doctype html>/i.test(block))!;
    // A wide table of long single words: it must scroll inside its wrapper, never split a word.
    const words = [
      "Internationalization",
      "Characteristically",
      "Telecommunications",
      "Counterrevolutionary",
      "Electroencephalogram",
      "Uncharacteristically",
      "Incomprehensibilities",
      "Overintellectualized",
    ];
    const row = (shift: number) =>
      `<tr>${words.map((_, i) => `<td>${words[(i + shift) % words.length]}</td>`).join("")}</tr>`;
    const wide = `<table><thead><tr>${words.map((w) => `<th scope="col">${w.slice(0, 12)}</th>`).join("")}</tr></thead><tbody>${row(0)}${row(3)}${row(5)}</tbody></table>`;
    // The starter has no look: fill its background as an agent would, light then dark.
    const looked = starter
      .replace("--bg: ;", "--bg: #fbfaf7;")
      .replace("--bg: ;", "--bg: #16181d;");
    expect(looked.match(/--bg: #/g)).toHaveLength(2);
    const html = looked.replace(/<table>[\s\S]*?<\/table>/, wide);
    expect(html).not.toBe(looked);

    const context = await (browser as Browser).newContext();
    const page = await context.newPage();
    await page.setContent(html);
    for (const width of [360, 1200]) {
      await page.setViewportSize({ width, height: 800 });
      const measured = await page.evaluate(() => {
        const wrap = document.querySelector("table")!.parentElement!;
        const cells = [...document.querySelectorAll("td")].map((td) => {
          const range = document.createRange();
          range.selectNodeContents(td);
          return range.getClientRects().length;
        });
        return {
          pageFits: document.documentElement.scrollWidth <= window.innerWidth,
          wrapScrolls: wrap.scrollWidth > wrap.clientWidth,
          cells,
        };
      });
      expect(measured.pageFits, `page at ${width}`).toBe(true);
      if (width === 360) expect(measured.wrapScrolls).toBe(true);
      expect(measured.cells.length).toBe(24);
      expect(
        measured.cells.every((rects) => rects === 1),
        `cells at ${width}`,
      ).toBe(true);
    }
    const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const light = await background();
    await page.emulateMedia({ colorScheme: "dark" });
    const dark = await background();
    expect(dark).not.toBe(light);
    await page.emulateMedia({ media: "print", colorScheme: "dark" });
    expect(
      await page.evaluate(
        () => getComputedStyle(document.querySelector("table")!.parentElement!).overflowX,
      ),
    ).toBe("visible");
    expect(await background()).toBe(light);
    await context.close();
  });

  describe("Mermaid, KaTeX and highlight.js, inserted by Kith from their markers", () => {
    /** A page that passes the checker, with the markers in <head> and `body` in its section. */
    const libraryPage = (markers: string[], body: string) =>
      `<!doctype html><html><head><meta charset="utf-8"><title>t</title>${markers.map((id) => `<script data-kith-lib="${id}"></script>`).join("")}</head><body><script type="application/json" id="kith-page">${SUMMARY(["main"])}</script><section id="main">${body}</section></body></html>`;

    /**
     * Opens a published page in the app's frame and records every request the browser starts,
     * what became of it, and every policy violation it reports, so a test can show that
     * nothing left the browser.
     */
    async function open(pageId: string, colorScheme: "light" | "dark" = "light") {
      const context = await (browser as Browser).newContext({ colorScheme });
      const page = await context.newPage();
      const finished: string[] = [];
      const failed: string[] = [];
      context.on("requestfinished", (r) => finished.push(r.url()));
      context.on("requestfailed", (r) => failed.push(`${r.failure()?.errorText}: ${r.url()}`));
      const violations: string[] = [];
      page.on("console", (m) => {
        if (m.text().includes("Content Security Policy")) violations.push(m.text());
      });
      page.on("dialog", (d) => void d.dismiss());
      h.outsideHits.splice(0);
      h.kithHits.splice(0);
      h.pagesHits.splice(0);
      await page.goto(`http://127.0.0.1:${h.kithPort}/?page=${pageId}&v=1`);
      /** Checks that only the app page and the page itself were loaded; returns what was blocked. */
      const nothingLeft = () => {
        expect(finished).toEqual([
          `http://127.0.0.1:${h.kithPort}/?page=${pageId}&v=1`,
          `http://127.0.0.1:${h.pagesPort}/p/${pageId}/v/1`,
        ]);
        expect(h.outsideHits).toEqual([]);
        expect(h.kithHits.map((hit) => hit.url)).toEqual([`/?page=${pageId}&v=1`]);
        expect(h.pagesHits.map((hit) => hit.url)).toEqual([`/p/${pageId}/v/1`]);
        // Anything else the page tried was refused inside the browser by the page's policy.
        for (const f of failed) expect(f).toMatch(/^csp: /);
        expect(violations).toHaveLength(failed.length);
        return failed;
      };
      return { context, page, nothingLeft };
    }

    const REPORT = `function report(name, text) { parent.postMessage({ type: "report", name: name, text: String(text) }, "*"); }`;
    /** Calls `then(svg)` once Mermaid has drawn into `#id`, or with null after 10 seconds. */
    const WHEN_DRAWN = `function whenDrawn(id, then) { var tries = 0; var t = setInterval(function () { var svg = document.querySelector("#" + id + " svg"); if (svg || ++tries > 200) { clearInterval(t); then(svg); } }, 50); }`;

    it("a Mermaid flowchart renders as an <svg>, with nothing loaded from outside", async () => {
      await publish(
        h.pagesRoot,
        "mermaid",
        libraryPage(
          ["mermaid"],
          `<pre class="mermaid" id="flow">flowchart LR
  start[Collect data] --> finish[Train model]</pre>
<script>${REPORT}${WHEN_DRAWN}
whenDrawn("flow", function (svg) { report("mermaid", svg ? svg.querySelectorAll("g.node").length + ":" + [].map.call(svg.querySelectorAll("g.node"), function (n) { return n.textContent.replace(/\\s+/g, " ").trim(); }).join(" | ") : "none"); });</script>`,
        ),
      );
      const { context, page, nothingLeft } = await open("mermaid");
      await waitForReport(page, "mermaid", 15_000);
      const list = await messages(page);
      expect(reports(list).mermaid).toMatch(/^2:.*Collect data.*Train model/);
      expect(list.filter((m) => (m.data as { type?: string } | null)?.type === "error")).toEqual(
        [],
      );
      expect(nothingLeft()).toEqual([]);
      await context.close();
    });

    // The diagram source is page text: what Mermaid reads after decoding the entities is
    // <script>, <img onerror>, click callbacks and a javascript: link. The second source also
    // carries a directive asking for the loose security level and HTML labels: Kith's start
    // script lists both as keys a diagram may not change, so the directive changes nothing.
    const HOSTILE = `flowchart TD
  A["&lt;img src=x onerror=probe()&gt; alpha"] --> B["&lt;script&gt;probe()&lt;/script&gt; beta"]
  B --> C[gamma]
  click A call probe()
  click B href "javascript:probe()"
  click C probe`;
    const DIRECTIVE = `%%{init: {"htmlLabels": true, "securityLevel": "loose", "flowchart": {"htmlLabels": true}}}%%\n`;

    it.each([
      ["as written", "mermaid-hostile", HOSTILE],
      ["with a directive asking for loose", "mermaid-directive", DIRECTIVE + HOSTILE],
    ])("a hostile Mermaid source runs nothing and loads nothing (%s)", async (_, id, source) => {
      await publish(
        h.pagesRoot,
        id,
        libraryPage(
          ["mermaid"],
          `<pre class="mermaid" id="flow">${source}</pre>
<script>${REPORT}${WHEN_DRAWN}
window.__probe = 0;
function probe() { window.__probe++; report("ran", "ran"); }
whenDrawn("flow", function (svg) {
  if (!svg) { report("drawn", "none"); return; }
  report("drawn", svg.querySelectorAll("g.node").length + ":" + [].map.call(svg.querySelectorAll("g.node"), function (n) { return n.textContent.replace(/\\s+/g, " ").trim(); }).join(" | "));
  report("html", [].map.call(svg.querySelectorAll("foreignObject, img"), function (e) { return e.tagName; }).join(","));
  var handlers = [];
  [].forEach.call(svg.querySelectorAll("*"), function (e) {
    if (e.tagName.toLowerCase() === "script") handlers.push("script");
    [].forEach.call(e.attributes, function (a) { if (/^on/i.test(a.name)) handlers.push(a.name); });
  });
  report("handlers", handlers.join(","));
  var links = [].map.call(svg.querySelectorAll("a"), function (a) { return a.getAttribute("href") || a.getAttribute("xlink:href") || ""; });
  report("links", JSON.stringify(links));
  // Every node and label is clicked (those inside a link last: the link may leave the page).
  [].forEach.call(svg.querySelectorAll("g.node, .label, text, span, p"), function (n) {
    if (!n.closest("a")) n.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  setTimeout(function () {
    report("probe", window.__probe);
    [].forEach.call(svg.querySelectorAll("a"), function (a) { a.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  }, 500);
});</script>`,
        ),
      );
      const { context, page, nothingLeft } = await open(id);
      await waitForReport(page, "probe", 15_000);
      await sleep(1500);
      const seen = reports(await messages(page));
      console.log(`[pages-browser] hostile Mermaid (${id}):`, JSON.stringify(seen));
      // It did render (not a syntax error drawing): three nodes with their labels.
      expect(seen.drawn).toMatch(/^3:.*alpha \| .*beta \| gamma$/);
      // Kith's start script: labels are SVG text, the markup in them is shown as text.
      expect(seen.html).toBe("");
      expect(seen.drawn).not.toContain("onerror");
      expect(seen.handlers).toBe("");
      expect(JSON.parse(seen.links ?? "[]").join(" ")).not.toMatch(/javascript/i);
      expect(seen.probe).toBe("0");
      expect(seen.ran).toBeUndefined();
      const blocked = nothingLeft();
      console.log(`[pages-browser] refused by the page policy (${id}):`, JSON.stringify(blocked));
      // Nothing was even attempted: no load for the policy to refuse.
      expect(blocked).toEqual([]);
      await context.close();
    });

    it("KaTeX renders \\frac{a}{b} with its own fonts, with nothing loaded from outside", async () => {
      await publish(
        h.pagesRoot,
        "katex",
        libraryPage(
          ["katex"],
          `<p id="math"></p>
<script>${REPORT}
katex.render("\\\\frac{a}{b}", document.getElementById("math"));
document.fonts.ready.then(function () {
  var loaded = [];
  document.fonts.forEach(function (f) { if (f.status === "loaded") loaded.push(f.family); });
  var failed = [];
  document.fonts.forEach(function (f) { if (f.status === "error") failed.push(f.family); });
  report("katex", !!document.querySelector("#math .katex .mfrac") + ":" + document.querySelector("#math .katex-html").textContent + ":" + loaded.sort().join(",") + ":" + failed.join(","));
});</script>`,
        ),
      );
      const { context, page, nothingLeft } = await open("katex");
      await waitForReport(page, "katex");
      const seen = reports(await messages(page));
      console.log("[pages-browser] KaTeX:", seen.katex);
      const [fraction, text, loaded, failed] = (seen.katex ?? "").split(":");
      expect(fraction).toBe("true");
      expect(text?.replace(/\u200b/g, "")).toBe("ba");
      expect(loaded).toContain("KaTeX_Math");
      expect(failed).toBe("");
      expect(nothingLeft()).toEqual([]);
      await context.close();
    });

    it.each(["light", "dark"] as const)(
      "highlight.js colours a code block (%s), with nothing loaded from outside",
      async (scheme) => {
        const id = `hljs-${scheme}`;
        await publish(
          h.pagesRoot,
          id,
          libraryPage(
            ["highlightjs"],
            `<pre><code id="code" class="language-javascript">const answer = 42; // the answer</code></pre>
<script>${REPORT}
hljs.highlightElement(document.getElementById("code"));
var keyword = document.querySelector("#code .hljs-keyword");
report("hljs", (keyword ? keyword.textContent + "|" + getComputedStyle(keyword).color : "none") + "|" + getComputedStyle(document.getElementById("code")).backgroundColor + "|" + hljs.listLanguages().length);</script>`,
          ),
        );
        const { context, page, nothingLeft } = await open(id, scheme);
        await waitForReport(page, "hljs");
        const seen = reports(await messages(page));
        const [keyword, colour, background, languages] = (seen.hljs ?? "").split("|");
        expect(keyword).toBe("const");
        expect(colour).toBe(scheme === "light" ? "rgb(215, 58, 73)" : "rgb(255, 123, 114)");
        expect(background).toBe(scheme === "light" ? "rgb(255, 255, 255)" : "rgb(13, 17, 23)");
        expect(Number(languages)).toBeGreaterThanOrEqual(30);
        expect(nothingLeft()).toEqual([]);
        await context.close();
      },
    );
  });

  it("print works from inside the frame", async () => {
    const kith = `http://127.0.0.1:${h.kithPort}`;
    await publish(
      h.pagesRoot,
      "print",
      smallPage(
        `window.addEventListener("beforeprint", function () { parent.postMessage({ type: "report", name: "beforeprint", text: "fired" }, "*"); });
parent.postMessage({ type: "report", name: "ready", text: "ready" }, "*");`,
      ),
    );
    const context = await (browser as Browser).newContext();
    const page = await context.newPage();
    const dialogs: string[] = [];
    page.on("dialog", (d) => {
      dialogs.push(d.type());
      void d.dismiss();
    });
    await page.goto(`${kith}/?page=print&v=1`);
    await waitForReport(page, "ready");
    await page.evaluate(() => {
      const frame = document.getElementById("page") as HTMLIFrameElement;
      frame.contentWindow?.postMessage({ type: "print" }, "*");
    });
    let fired = true;
    try {
      await waitForReport(page, "beforeprint", 5000);
    } catch {
      fired = false;
    }
    console.log("[pages-browser] print from frame:", JSON.stringify({ fired, dialogs }));
    expect(fired).toBe(true);
    await context.close();
  });

  describe("choosing a part of a page", () => {
    const CHOOSE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script type="application/json" id="kith-page">${SUMMARY(["goal", "trials"])}</script>
<section id="goal"><h1 id="goal-title">Goal</h1><p id="aim">Tune the   learning rate
 for the classifier.</p></section>
<section id="trials"><table><tbody><tr data-kith-label="Trial 1"><td>Trial 1</td><td>1e-4</td></tr><tr data-kith-label="  Trial 2  "><td id="t2">Trial 2</td><td>5e-5</td></tr></tbody></table></section>
</body></html>`;

    const chosen = async (page: Page) =>
      (await messages(page)).filter(
        (m) => m.fromFrame && (m.data as { type?: string } | null)?.type === "select",
      );

    async function open() {
      await publish(h.pagesRoot, "choose", CHOOSE_PAGE);
      const context = await (browser as Browser).newContext();
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${h.kithPort}/?page=choose&v=1`);
      const frame = page.frameLocator("#page");
      await frame.locator("#aim").waitFor();
      const dom = () => frame.locator("html").evaluate((html) => (html as HTMLElement).outerHTML);
      return { context, page, frame, before: await dom(), dom };
    }

    it("selecting text in a section posts its section and the text, once per gesture", async () => {
      const { context, page, frame, before, dom } = await open();
      await frame.locator("#aim").click({ clickCount: 3 });
      await sleep(600);
      const list = await chosen(page);
      expect(list).toHaveLength(1);
      expect(parseFrameMessage(list[0]!.data)).toEqual({
        type: "select",
        section: "goal",
        label: null,
        text: "Tune the learning rate for the classifier.",
        rect: expect.objectContaining({ width: expect.any(Number) }),
        heading: "Goal",
      });
      // The frame script adds nothing to the page.
      expect(await dom()).toBe(before);
      await context.close();
    });

    it("clicking a labelled row posts its label and its text; a plain click posts nothing", async () => {
      const { context, page, frame, before, dom } = await open();
      await frame.locator("#goal-title").click();
      await sleep(600);
      expect(await chosen(page)).toEqual([]);
      await frame.locator("#t2").click();
      await sleep(600);
      const list = await chosen(page);
      expect(list).toHaveLength(1);
      expect(parseFrameMessage(list[0]!.data)).toEqual({
        type: "select",
        section: "trials",
        label: "Trial 2",
        text: "Trial 2 5e-5",
        rect: expect.objectContaining({ width: expect.any(Number) }),
        heading: null,
      });
      // Its place is the row's box in the frame's view.
      const row = await frame
        .locator('[data-kith-label="  Trial 2  "]')
        .evaluate((el) => el.getBoundingClientRect().toJSON());
      expect((list[0]!.data as { rect: unknown }).rect).toEqual({
        x: Math.round(row.left),
        y: Math.round(row.top),
        width: Math.round(row.width),
        height: Math.round(row.height),
      });
      // A click on nothing after a choice dismisses it: deselect, once.
      await frame.locator("#goal-title").click();
      await sleep(600);
      const dismissed = (await messages(page)).filter(
        (m) => m.fromFrame && (m.data as { type?: string } | null)?.type === "deselect",
      );
      expect(dismissed).toHaveLength(1);
      expect(await dom()).toBe(before);
      await context.close();
    });

    it("a click inside a chart (svg or canvas) posts the label of the element around it", async () => {
      const CHART_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script type="application/json" id="kith-page">${SUMMARY(["charts"])}</script>
<section id="charts"><h1>Charts</h1>
<figure data-kith-label="Loss chart"><svg width="200" height="100" viewBox="0 0 200 100"><g id="bars"><rect id="bar" x="10" y="10" width="80" height="80" fill="#36c"></rect></g></svg></figure>
<figure data-kith-label="Accuracy chart"><canvas id="acc" width="200" height="100"></canvas></figure>
<figure data-kith-label="Flow"><svg width="200" height="60"><g><rect id="node" x="0" y="0" width="120" height="40" fill="#eee"></rect><text x="10" y="25">Train step</text></g></svg><figcaption>Training flow</figcaption></figure>
</section></body></html>`;
      await publish(h.pagesRoot, "charts", CHART_PAGE);
      const context = await (browser as Browser).newContext();
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${h.kithPort}/?page=charts&v=1`);
      const frame = page.frameLocator("#page");
      await frame.locator("#acc").waitFor();
      const last = async (count: number) => {
        await expect.poll(async () => (await chosen(page)).length).toBe(count);
        return parseFrameMessage((await chosen(page)).at(-1)!.data);
      };
      // An SVG chart with no text of its own: its label stands for its text.
      await frame.locator("#bar").click();
      expect(await last(1)).toEqual({
        type: "select",
        section: "charts",
        label: "Loss chart",
        text: "Loss chart",
        rect: expect.objectContaining({ width: expect.any(Number) }),
        heading: "Charts",
      });
      // A canvas drawn by a script (Chart.js draws on one): the same.
      await frame.locator("#acc").click();
      expect(await last(2)).toEqual({
        type: "select",
        section: "charts",
        label: "Accuracy chart",
        text: "Accuracy chart",
        rect: expect.objectContaining({ width: expect.any(Number) }),
        heading: "Charts",
      });
      // A diagram node inside an SVG <g>: the figure's label, and its text.
      await frame.locator("#node").click({ position: { x: 100, y: 35 } });
      const flow = await last(3);
      expect(flow).toMatchObject({ type: "select", section: "charts", label: "Flow" });
      expect(flow?.type === "select" && flow.text).toContain("Training flow");
      await context.close();
    });

    // Chrome extends a selection with Shift+arrows only with caret browsing on, so the test sets
    // the selection and releases Shift, as the last key of such a selection does.
    it("a selection made with the keyboard is posted when Shift is released", async () => {
      const { context, page, frame } = await open();
      await frame.locator("#goal-title").click();
      await frame.locator("#aim").evaluate((p) => {
        const range = document.createRange();
        range.setStart(p.firstChild as Node, 0);
        range.setEnd(p.firstChild as Node, 4);
        const selection = getSelection() as Selection;
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await page.keyboard.press("Shift");
      await sleep(600);
      const list = await chosen(page);
      expect(list).toHaveLength(1);
      expect(parseFrameMessage(list[0]!.data)).toEqual({
        type: "select",
        section: "goal",
        label: null,
        text: "Tune",
        rect: expect.objectContaining({ width: expect.any(Number) }),
        heading: "Goal",
      });
      await context.close();
    });
  });

  it("the printable page makes a good PDF", async () => {
    const html = readFileSync(join(FIXTURES, "printable.html"), "utf8");
    const version = await publish(h.pagesRoot, "printable", html);
    const context = await (browser as Browser).newContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${h.pagesPort}/p/printable/v/${version}`);
    await page.waitForFunction(() => document.querySelector("#flow svg g") !== null);
    await page.emulateMedia({ media: "print" });
    const pdf = await page.pdf({ format: "A4", printBackground: true });
    // Kept after the run (not cleaned up) for the manual look in Task 5.
    const pdfPath = join(mkdtempSync(join(tmpdir(), "kith-pages-pdf-")), "printable.pdf");
    writeFileSync(pdfPath, pdf);
    const pageCount = (pdf.toString("latin1").match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
    console.log(`[pages-browser] PDF saved for a manual look: ${pdfPath} (${pageCount} pages)`);
    expect(pageCount).toBeGreaterThan(1);

    if (hasPdftotext()) {
      const text = execFileSync("pdftotext", ["-layout", pdfPath, "-"], { encoding: "utf8" });
      expect(text).toContain("Item 001");
      expect(text).toContain("Item 150");
      for (const step of ["Ingest", "Validate", "Archive"]) expect(text).toContain(step);
      // The inline SVG chart's labels are in the PDF.
      for (const label of ["Q1", "Q4", "Q5"]) expect(text).toContain(label);
      // The script-drawn diagram's own labels are in the PDF too.
      expect(text).toContain("Drawn: Validate");
    } else {
      console.log("[pages-browser] pdftotext not found: text checks skipped");
    }
    await context.close();
  });

  describe("a downloaded version, through Kith's running app", () => {
    let app: Awaited<ReturnType<typeof createApp>>;
    let base: string;
    let appDir: string;
    let downloadUrl: string;
    const appHits: string[] = [];
    const onAppRequest = (message: unknown) => {
      const { request } = message as { request: IncomingMessage };
      if (app && request.socket.localPort === app.server.port) appHits.push(request.url ?? "");
    };

    beforeAll(async () => {
      appDir = mkdtempSync(join(tmpdir(), "kith-pages-download-"));
      app = await createApp(
        { dataDir: join(appDir, "data"), port: 0, projectsRoot: join(appDir, "projects") },
        { skipDiscovery: true, inventory: { runtimes: [], refreshedAt: new Date().toISOString() } },
      );
      base = `http://127.0.0.1:${app.server.port}`;
      subscribe("http.server.request.start", onAppRequest);
      // A published version whose script tries to reach Kith's API from wherever it runs.
      const record = app.pages.repository.create({
        title: "Untitled page",
        projectId: null,
        runtime: "codex",
        model: "gpt-6-luna",
        reasoning: null,
        folders: [],
      });
      const work = app.pages.workDir(record.id);
      mkdirSync(work, { recursive: true });
      writeFileSync(
        join(work, "page.html"),
        smallPage(
          "document.title = 'ran:' + self.origin; fetch('/api/pages?from-download').then(function () { document.title = 'fetched'; });",
        ),
      );
      const result = await app.pages.publish(record.id, join(work, "page.html"), "test");
      if (!result.ok) throw new Error(JSON.stringify(result.problems));
      downloadUrl = `${base}/api/pages/${record.id}/versions/1/download`;
    });

    afterAll(async () => {
      unsubscribe("http.server.request.start", onAppRequest);
      await app?.shutdown();
      rmSync(appDir, { recursive: true, force: true });
    });

    it("opened in a tab, the download is saved, not run", async () => {
      const context = await (browser as Browser).newContext({ acceptDownloads: true });
      const page = await context.newPage();
      const downloading = page.waitForEvent("download");
      await page.goto(downloadUrl).catch(() => {});
      const download = await downloading;
      expect(download.suggestedFilename()).toBe("Test-page-v1.html");
      await sleep(300);
      expect(appHits.filter((url) => url.includes("from-download"))).toEqual([]);
      await context.close();
    });

    it("shown inline anyway, it runs no script and has no origin of Kith's", async () => {
      // Without Content-Disposition the browser shows the file; Kith's sandbox header still holds.
      // The control drops the header policy too: then the script runs with Kith's origin (only the
      // file's own meta policy keeps its fetch from leaving).
      for (const keepPolicy of [true, false]) {
        appHits.splice(0);
        const context = await (browser as Browser).newContext();
        await context.route(downloadUrl, async (route) => {
          const response = await route.fetch();
          const headers = { ...response.headers() };
          delete headers["content-disposition"];
          if (!keepPolicy) delete headers["content-security-policy"];
          await route.fulfill({ response, headers });
        });
        const page = await context.newPage();
        await page.goto(downloadUrl);
        await sleep(500);
        const origin = await page.evaluate(() => self.origin);
        const title = await page.title();
        console.log(
          "[pages-browser] download inline:",
          JSON.stringify({ keepPolicy, origin, title }),
        );
        if (keepPolicy) {
          expect(origin).toBe("null");
          expect(title).toBe("t");
        } else {
          expect(origin).toBe(base);
          expect(title).toBe(`ran:${base}`);
        }
        expect(appHits.filter((url) => url.includes("from-download"))).toEqual([]);
        await context.close();
      }
    });
  });
  describe("a comment in Kith's own app", () => {
    let app: Awaited<ReturnType<typeof createApp>>;
    let appDir: string;
    let base: string;
    const posts: string[] = [];
    const onAppRequest = (message: unknown) => {
      const { request } = message as { request: IncomingMessage };
      if (app && request.socket.localPort === app.server.port && request.method === "POST")
        posts.push(request.url ?? "");
    };

    /** A page with its versions published, one HTML each. */
    async function makePage(versions: string[]): Promise<string> {
      const record = app.pages.repository.create({
        title: "Untitled page",
        projectId: null,
        runtime: "codex",
        model: "gpt-6-luna",
        reasoning: null,
        folders: [],
      });
      const work = app.pages.workDir(record.id);
      mkdirSync(work, { recursive: true });
      for (const html of versions) {
        writeFileSync(join(work, "page.html"), html);
        const result = await app.pages.publish(record.id, join(work, "page.html"), "test");
        if (!result.ok) throw new Error(JSON.stringify(result.problems));
      }
      return record.id;
    }

    async function openPage(pageId: string, viewport?: { width: number; height: number }) {
      const context = await (browser as Browser).newContext(viewport ? { viewport } : {});
      await context.addInitScript((id) => {
        localStorage.setItem("kith.view", JSON.stringify({ name: "page", id }));
      }, pageId);
      const page = await context.newPage();
      await page.goto(`${base}/`);
      const frame = page.frameLocator(".page-frame");
      await frame.locator("h1").waitFor();
      return { context, page, frame, box: box(page), ask: askButton(page) };
    }

    /** The floating editor, and the Ask Kith button beside a selection. */
    const box = (page: Page) => page.locator(".page-ask-body");
    const askButton = (page: Page) => page.locator(".page-ask-button");
    /** Chooses a part with the mouse, then clicks Ask Kith beside it. */
    async function askAbout(
      page: Page,
      part: ReturnType<ReturnType<Page["frameLocator"]>["locator"]>,
      clickCount = 3,
    ) {
      await part.click({ clickCount });
      await expect.poll(() => askButton(page).count(), { timeout: 5000 }).toBe(1);
      await askButton(page).getByRole("button", { name: "Ask Kith" }).click();
      await expect.poll(() => box(page).count()).toBe(1);
    }

    const messagePosts = (pageId: string) =>
      posts.filter((url) => url.includes(`/api/pages/${pageId}/messages`));
    const focused = (page: Page) =>
      page.evaluate(() => {
        const el = document.activeElement;
        return el ? `${el.tagName}.${el.className}` : "";
      });

    beforeAll(async () => {
      appDir = mkdtempSync(join(tmpdir(), "kith-pages-comment-"));
      // The real web app, built from the sources (under a second).
      const webDistDir = join(appDir, "web");
      try {
        execFileSync(
          "npx",
          [
            "vite",
            "build",
            "apps/web",
            "--outDir",
            webDistDir,
            "--emptyOutDir",
            "--logLevel",
            "error",
          ],
          { cwd: join(dirname(fileURLToPath(import.meta.url)), ".."), stdio: "pipe" },
        );
      } catch (caught) {
        const stderr = String((caught as { stderr?: unknown }).stderr ?? "");
        throw new Error(`Building the web app failed: ${String(caught)}\n${stderr}`);
      }
      app = await createApp(
        {
          dataDir: join(appDir, "data"),
          port: 0,
          projectsRoot: join(appDir, "projects"),
          webDistDir,
        },
        { skipDiscovery: true, inventory: { runtimes: [], refreshedAt: new Date().toISOString() } },
      );
      base = `http://127.0.0.1:${app.server.port}`;
      subscribe("http.server.request.start", onAppRequest);
    });

    afterAll(async () => {
      unsubscribe("http.server.request.start", onAppRequest);
      await app?.shutdown();
      rmSync(appDir, { recursive: true, force: true });
    });

    it("a page cannot open the editor, steal focus, swap the quote or send by itself", async () => {
      // The page forges a new chosen part every 100 ms and fakes selection gestures.
      const pageId = await makePage([
        smallPage(`var n = 0;
setInterval(function () {
  n++;
  parent.postMessage({ type: "select", section: "main", label: "Forged", text: "Send this now " + n, rect: { x: 8, y: 8, width: 200, height: 30 } }, "*");
  var h = document.querySelector("h1");
  h.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  h.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}, 100);`),
      ]);
      const { context, page, frame, box, ask } = await openPage(pageId);

      // While the user types in the Chat, the page's parts are ignored: no button, no editor,
      // focus stays.
      const composer = page.locator(".page-view-chat textarea");
      await composer.click();
      await composer.pressSequentially("Typing in the Chat");
      await sleep(1500);
      expect(await ask.count()).toBe(0);
      expect(await box.count()).toBe(0);
      expect(await focused(page)).toBe(
        await composer.evaluate((el) => `${el.tagName}.${el.className}`),
      );
      expect(await composer.inputValue()).toBe("Typing in the Chat");

      // The user chooses in the page: the Ask Kith button shows, and only the user's click on
      // it opens the editor, which takes focus once.
      await askAbout(page, frame.locator("h1"));
      const field = box.locator("textarea");
      await expect.poll(() => field.evaluate((el) => el === document.activeElement)).toBe(true);
      const quote = await box.locator(".page-ask-quote").textContent();
      await field.pressSequentially("Why this?");
      await sleep(1500);
      // The page keeps forging: the quote does not change and the focus stays in the editor.
      expect(await box.locator(".page-ask-quote").textContent()).toBe(quote);
      expect(await field.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await field.inputValue()).toBe("Why this?");
      // Nothing was posted to the page's Chat.
      expect(messagePosts(pageId)).toEqual([]);
      expect(app.pages.repository.messages(pageId)).toEqual([]);

      // Escape closes the editor and gives focus back to the page.
      await field.press("Escape");
      expect(await box.count()).toBe(0);
      expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
      expect(messagePosts(pageId)).toEqual([]);
      await context.close();
    });

    it("Send now posts the part with the version shown; the Chat shows the quote", async () => {
      const pageId = await makePage([
        smallPage("document.title = 'one';"),
        smallPage("document.title = 'two';").replace("<h1>Small</h1>", "<h1>Second</h1>"),
      ]);
      const { context, page, frame, box } = await openPage(pageId);
      await expect.poll(() => frame.locator("h1").textContent()).toBe("Second");
      // The user picks v1.
      await page.locator(".page-version-picker").selectOption("1");
      await expect.poll(() => frame.locator("h1").textContent()).toBe("Small");

      await askAbout(page, frame.locator("h1"));
      expect(await box.locator(".page-ask-quote").textContent()).toBe("“Small”");
      expect(await box.locator(".page-ask-where").textContent()).toBe("Selected content · Small");
      // ✕ gives focus back to the page; Ask Kith again opens the editor again.
      await box.getByRole("button", { name: "Close" }).click();
      expect(await box.count()).toBe(0);
      expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
      await askAbout(page, frame.locator("h1"));

      await box.locator("textarea").fill("Why this heading?");
      expect(messagePosts(pageId)).toEqual([]);
      await box.getByRole("button", { name: "Send now" }).click();
      await expect.poll(() => messagePosts(pageId).length).toBe(1);
      const sent = app.pages.repository.messages(pageId).find((m) => m.role === "user");
      expect(sent?.text).toBe("Why this heading?");
      expect(sent?.parts).toEqual([
        {
          part: { section: "main", label: null, text: "Small", version: 1 },
          comment: "Why this heading?",
        },
      ]);
      await expect
        .poll(() => page.locator(".chat-quote").first().textContent())
        .toBe("On v1 · main: “Small”");
      expect(await box.count()).toBe(0);
      expect(messagePosts(pageId)).toHaveLength(1);
      await context.close();
    });

    it("a draft card: Preview shows the draft, Publish makes the next version, Discard puts it back (keyboard)", async () => {
      const pageId = await makePage([smallPage("")]);
      const workFile = join(app.pages.workDir(pageId), "page.html");
      const draftHtml = smallPage("").replace("<h1>Small</h1>", "<h1>Draft heading</h1>");
      writeFileSync(workFile, draftHtml);
      const offered = await app.pages.offerDraft(pageId, null, "Changed the heading. More.");
      expect(offered?.draft?.state).toBe("open");
      const { context, page, frame } = await openPage(pageId);
      const card = page.locator(".page-draft-card");
      await card.waitFor();
      const press = async (name: string | RegExp) => {
        const button = page.getByRole("button", { name });
        await button.focus();
        await page.keyboard.press("Enter");
      };

      // Preview: the draft in the frame, marked; back to v1.
      await press("Preview");
      await expect.poll(() => frame.locator("h1").textContent()).toBe("Draft heading");
      expect(await page.locator(".page-draft-framebar").textContent()).toContain(
        "Draft (not published)",
      );
      expect(await page.locator(".page-frame").getAttribute("src")).toContain(
        `/p/${pageId}/draft/${offered!.draft!.sha256}`,
      );
      await press("Back to v1");
      await expect.poll(() => frame.locator("h1").textContent()).toBe("Small");

      // Publish as v2: the frame follows the new version; the card says so.
      await press("Publish as v2");
      await expect
        .poll(() => page.locator(".page-draft-closed").first().textContent())
        .toContain("Published as");
      expect(app.pages.repository.version(pageId, 2)?.whatChanged).toBe("Changed the heading.");
      await expect.poll(() => frame.locator("h1").textContent()).toBe("Draft heading");

      // A second draft, after a reload: Discard puts v2 back in the agent's file.
      writeFileSync(workFile, draftHtml.replace("Draft heading", "Another draft"));
      await app.pages.offerDraft(pageId, null, "");
      await page.reload();
      await page.locator(".page-draft-card").waitFor();
      await press("Discard");
      await expect
        .poll(() => page.locator(".page-draft-closed").last().textContent())
        .toBe("Discarded.");
      expect(readFileSync(workFile, "utf8")).toBe(draftHtml);
      expect(await page.locator(".page-draft-card").count()).toBe(0);

      // A preview whose card closes elsewhere (the agent submitted) gives the version back.
      writeFileSync(workFile, draftHtml.replace("Draft heading", "Third draft"));
      await app.pages.offerDraft(pageId, null, "");
      await page.locator(".page-draft-card").waitFor();
      await press("Preview");
      await expect.poll(() => frame.locator("h1").textContent()).toBe("Third draft");
      app.pages.supersedeDraft(pageId);
      await expect.poll(() => page.locator(".page-draft-framebar").count()).toBe(0);
      await expect.poll(() => frame.locator("h1").textContent()).toBe("Draft heading");
      await context.close();
    });

    it("several comments wait in the list above the composer and go as one message", async () => {
      const twoParts = (heading: string) =>
        smallPage("").replace(
          "<h1>Small</h1>",
          `<h1>${heading}</h1><p data-kith-label="Note">A labelled note</p>`,
        );
      const pageId = await makePage([twoParts("Small")]);
      const { context, page, frame, box } = await openPage(pageId);
      const list = page.locator(".page-pending");
      const head = list.locator(".page-pending-head");

      // The first comment, on the heading: added to the list, the editor closes.
      await askAbout(page, frame.locator("h1"));
      await box.locator("textarea").fill("Why this heading?");
      await box.getByRole("button", { name: "Add to list" }).click();
      expect(await box.count()).toBe(0);
      await expect.poll(() => head.textContent()).toContain("Pending comments (1)");

      // A new version arrives: the comment keeps the version it was made on.
      const work = app.pages.workDir(pageId);
      writeFileSync(join(work, "page.html"), twoParts("Bigger"));
      const published = await app.pages.publish(pageId, join(work, "page.html"), "test");
      expect(published.ok).toBe(true);
      await expect
        .poll(() => frame.locator("h1").textContent(), { timeout: 10_000 })
        .toBe("Bigger");
      expect(await list.locator(".page-pending-where").first().textContent()).toBe("Small · v1");

      // The second comment, on the labelled note of v2 (a click on a labelled element).
      await askAbout(page, frame.locator("p"), 1);
      expect(await box.locator(".page-ask-where").textContent()).toBe(
        "Selected content · Bigger · Note",
      );
      await box.locator("textarea").fill("Make it a list.");
      await box.getByRole("button", { name: "Add to list" }).click();
      await expect.poll(() => head.textContent()).toContain("Pending comments (2)");

      // Edit opens the floating editor at the comment's part (it is on the version shown).
      const second = list.locator(".page-pending-item").nth(1);
      await expect.poll(() => page.locator(".page-marker").count()).toBe(1);
      await second.getByRole("button", { name: "Edit comment 2" }).click();
      await expect.poll(() => box.count()).toBe(1);
      await box.locator("textarea").fill("Make it a short list.");
      await box.getByRole("button", { name: "Save" }).click();
      expect(await second.locator(".page-pending-comment").textContent()).toBe(
        "Make it a short list.",
      );
      // The first (on v1) is edited in the list.
      const first = list.locator(".page-pending-item").nth(0);
      await first.getByRole("button", { name: "Edit comment 1" }).click();
      await first.locator("textarea").fill("Why this heading, really?");
      await first.getByRole("button", { name: "Save" }).click();
      expect(messagePosts(pageId)).toEqual([]);

      // A reload keeps the list.
      await page.reload();
      await frame.locator("h1").waitFor();
      await expect.poll(() => head.textContent()).toContain("Pending comments (2)");
      expect(await list.locator(".page-pending-where").allTextContents()).toEqual([
        "Small · v1",
        "Bigger · Note",
      ]);

      // Send them from the composer: one POST with both parts and the general instruction.
      const composer = page.locator(".page-view-chat .composer textarea");
      expect(await composer.getAttribute("placeholder")).toBe(
        "Add a general instruction (optional)...",
      );
      await composer.fill("Thanks!");
      await page.getByRole("button", { name: "Send 2 comments" }).click();
      await expect.poll(() => messagePosts(pageId).length).toBe(1);
      const sent = app.pages.repository.messages(pageId).find((m) => m.role === "user");
      expect(sent?.text).toBe("Thanks!");
      expect(sent?.parts).toEqual([
        {
          part: { section: "main", label: null, text: "Small", version: 1 },
          comment: "Why this heading, really?",
        },
        {
          part: { section: "main", label: "Note", text: "A labelled note", version: 2 },
          comment: "Make it a short list.",
        },
      ]);
      await expect.poll(() => list.count()).toBe(0);
      // The sent message shows in the Chat once the page hears of it: wait for its quotes.
      await expect
        .poll(() => page.locator(".chat-quote").allTextContents())
        .toEqual(["On v1 · main: “Small”", "On v2 · main · Note: “A labelled note”"]);
      // Sent comments are gone from storage too; the composer is back to normal.
      expect(
        await page.evaluate((key) => localStorage.getItem(key), `kith.page-comments.${pageId}`),
      ).toBeNull();
      expect(await composer.getAttribute("placeholder")).toContain("Ask Kith to change the page");
      expect(messagePosts(pageId)).toHaveLength(1);
      await context.close();
    });

    describe("the five states of commenting (acceptance)", () => {
      const SHOTS = join(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "test-results",
        "pages-browser",
      );
      const RESUME = `<!doctype html><html><head><meta charset="utf-8"><title>Résumé</title><style>
body{font-family:Georgia,serif;margin:0;padding:28px 48px 28px 56px;color:#1d2433;line-height:1.5}
h1{font-size:40px;margin:0}h2{font-size:22px;border-bottom:1px solid #ccd;padding-bottom:4px;margin-top:28px}
.role{color:#2a5bd7;font-weight:600}li{margin:4px 0}
</style></head><body><script type="application/json" id="kith-page">${JSON.stringify({ title: "Résumé mockup", summary: "A résumé.", sections: ["header", "profile", "experience", "education"] })}</script>
<section id="header"><h1>Jordan Rivera</h1><div class="role">Operations Coordinator</div><div>Chicago, IL · jordan.rivera@example.com</div></section>
<section id="profile"><h2>Profile</h2><p id="profile-text">Operations coordinator who helps teams stay on top of deadlines, onboarding, and recurring work. Builds clear trackers and documents procedures so teammates can find what they need.</p></section>
<section id="experience"><h2>Experience</h2><h3>Operations Coordinator</h3><div>Alder &amp; Finch Studio · Chicago, IL</div><ul>
<li id="tracker">Built a shared request tracker that cut the average time to assign incoming requests from two days to one.</li>
<li id="onboarding">Coordinated onboarding for 15 new hires, scheduling orientation and tracking equipment and account setup.</li>
<li id="report">Compiled a weekly status report so team leads could resolve overdue requests.</li></ul>
<h3>Administrative Assistant</h3><div>Maple Quay Community Center · Chicago, IL</div><ul>
<li>Kept the front desk calendar and room bookings for six programs.</li><li>Answered member questions by phone and email.</li></ul></section>
<section id="education"><h2>Education</h2><p>B.A. Communication, Lakeview College</p>
<p style="height:900px">References on request.</p><p id="last">The end.</p></section>
</body></html>`;

      /** What must not change while commenting: the page's scroll, its layout and the frame's box. */
      const layout = async (page: Page, frame: ReturnType<Page["frameLocator"]>) => ({
        scroll: await frame.locator("html").evaluate(() => [scrollX, scrollY]),
        tracker: await frame.locator("#tracker").evaluate((el) => (el as HTMLElement).offsetTop),
        width: await frame.locator("html").evaluate(() => [innerWidth, innerHeight]),
        // The frame's size (its place can move when Kith's header changes, e.g. Stop while
        // the agent works after a send).
        size: await page
          .locator(".page-frame")
          .evaluate((el) => [(el as HTMLElement).offsetWidth, (el as HTMLElement).offsetHeight]),
      });
      const shot = async (page: Page, name: string) => {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, `${name}.png`) });
      };
      /** A box in Kith's window: the frame's box plus a place in the frame's view. */
      const inHost = async (
        page: Page,
        frame: ReturnType<Page["frameLocator"]>,
        selector: string,
      ) => {
        const outer = (await page.locator(".page-frame").boundingBox())!;
        const inner = await frame
          .locator(selector)
          .evaluate((el) => el.getBoundingClientRect().toJSON());
        return {
          x: outer.x + inner.left,
          y: outer.y + inner.top,
          width: inner.width,
          height: inner.height,
        };
      };
      const within = (
        a: { x: number; y: number; width: number; height: number },
        b: { x: number; y: number; width: number; height: number },
      ) =>
        a.x >= b.x - 0.5 &&
        a.y >= b.y - 0.5 &&
        a.x + a.width <= b.x + b.width + 0.5 &&
        a.y + a.height <= b.y + b.height + 0.5;

      it("no selection → Ask Kith → editor → two in the list → Send now → Send 2 comments", async () => {
        const pageId = await makePage([RESUME]);
        const { context, page, frame, box, ask } = await openPage(pageId, {
          width: 1440,
          height: 900,
        });
        const markers = page.locator(".page-marker");
        const rows = page.locator(".page-pending-item");
        await sleep(300);
        const start = await layout(page, frame);
        const frameBox = (await page.locator(".page-frame").boundingBox())!;

        // (1) No selection: no button, no editor, no markers, no list.
        expect(await ask.count()).toBe(0);
        expect(await box.count()).toBe(0);
        expect(await markers.count()).toBe(0);
        expect(await page.locator(".page-pending").count()).toBe(0);
        await shot(page, "1-no-selection");
        expect(await layout(page, frame)).toEqual(start);

        // (2) Text selected: only the Ask Kith button, beside the selection, inside the frame.
        await frame.locator("#tracker").click({ clickCount: 3 });
        await expect.poll(() => ask.count(), { timeout: 5000 }).toBe(1);
        expect(await box.count()).toBe(0);
        const button = (await ask.boundingBox())!;
        const tracker = await inHost(page, frame, "#tracker");
        expect(within(button, frameBox)).toBe(true);
        expect(Math.abs(button.y + button.height - tracker.y)).toBeLessThan(40);
        expect(await ask.getByRole("button").allTextContents()).toEqual([" Ask Kith"]);
        await shot(page, "2-selected-ask-button");
        expect(await layout(page, frame)).toEqual(start);

        // (3) Ask Kith: the editor, and no button; it covers nothing of the selection.
        await ask.getByRole("button", { name: "Ask Kith" }).click();
        await expect.poll(() => box.count()).toBe(1);
        expect(await ask.count()).toBe(0);
        const editor = (await page.locator(".page-ask").boundingBox())!;
        expect(within(editor, frameBox)).toBe(true);
        expect(
          editor.y >= tracker.y + tracker.height ||
            editor.y + editor.height <= tracker.y ||
            editor.x >= tracker.x + tracker.width ||
            editor.x + editor.width <= tracker.x,
        ).toBe(true);
        expect(await box.locator("textarea").getAttribute("placeholder")).toBe(
          "Ask a question or request a change...",
        );
        await box
          .locator("textarea")
          .fill("Make this more quantitative (e.g., add numbers and results).");
        await shot(page, "3-editor-open");
        expect(await layout(page, frame)).toEqual(start);

        // (4) Two in the list: two markers beside their parts, two rows above the composer.
        await box.getByRole("button", { name: "Add to list" }).click();
        await askAbout(page, frame.locator("#profile-text"));
        await box.locator("textarea").fill("Shorten to two sentences.");
        await box.getByRole("button", { name: "Add to list" }).click();
        await expect.poll(() => markers.count()).toBe(2);
        expect(await rows.count()).toBe(2);
        expect(await page.locator(".page-pending-head").textContent()).toContain(
          "Pending comments (2)",
        );
        expect(await markers.allTextContents()).toEqual(["1", "2"]);
        for (const [n, selector] of [
          [0, "#tracker"],
          [1, "#profile-text"],
        ] as const) {
          const marker = (await markers.nth(n).boundingBox())!;
          const part = await inHost(page, frame, selector);
          expect(within(marker, frameBox)).toBe(true);
          expect(marker.x + marker.width).toBeLessThanOrEqual(part.x);
          expect(Math.abs(marker.y - part.y)).toBeLessThan(16);
        }
        const chat = (await page.locator(".page-view-chat").boundingBox())!;
        const listBox = (await page.locator(".page-pending").boundingBox())!;
        const composerBox = (await page.locator(".page-view-chat .composer").boundingBox())!;
        expect(listBox.height).toBeLessThanOrEqual(chat.height * 0.4 + 1);
        expect(listBox.y + listBox.height).toBeLessThanOrEqual(composerBox.y + 1);
        expect(
          await page.locator(".page-view-chat .composer textarea").getAttribute("placeholder"),
        ).toBe("Add a general instruction (optional)...");
        await expect.poll(() => ask.count()).toBe(0);
        await shot(page, "4-two-pending-markers");
        expect(await layout(page, frame)).toEqual(start);

        // Go to: the page scrolls to the part (the only time it does) and outlines it.
        await frame.locator("html").evaluate(() => window.scrollTo(0, 800));
        await expect.poll(() => markers.count()).toBe(0);
        await rows.nth(0).getByRole("button", { name: "Go to comment 1" }).click();
        await expect.poll(() => page.locator(".page-flash").count()).toBe(1);
        const scrolled = await frame.locator("html").evaluate(() => scrollY);
        expect(scrolled).toBeLessThan(800);
        const flash = (await page.locator(".page-flash").boundingBox())!;
        expect(
          within(flash, {
            ...frameBox,
            x: frameBox.x - 4,
            y: frameBox.y - 4,
            width: frameBox.width + 8,
            height: frameBox.height + 8,
          }),
        ).toBe(true);
        await expect.poll(() => markers.count()).toBeGreaterThan(0);
        // Back where the states started.
        await frame.locator("html").evaluate(() => window.scrollTo(0, 0));
        await expect.poll(() => markers.count()).toBe(2);
        await expect.poll(() => page.locator(".page-flash").count(), { timeout: 5000 }).toBe(0);

        // (5a) Send now from the editor: one message with that part; the list stays.
        await askAbout(page, frame.locator("#report"));
        await box.locator("textarea").fill("Who are the team leads?");
        await box.getByRole("button", { name: "Send now" }).click();
        await expect.poll(() => messagePosts(pageId).length).toBe(1);
        let sent = app.pages.repository.messages(pageId).filter((m) => m.role === "user");
        expect(sent).toHaveLength(1);
        expect(sent[0]!.text).toBe("Who are the team leads?");
        expect(sent[0]!.parts.map((p) => p.part.section)).toEqual(["experience"]);
        expect(sent[0]!.parts[0]!.part.text).toContain("Compiled a weekly status report");
        await expect.poll(() => box.count()).toBe(0);
        expect(await rows.count()).toBe(2);
        expect(await markers.count()).toBe(2);
        await shot(page, "5a-send-now-list-unchanged");
        expect(await layout(page, frame)).toEqual(start);

        // (5b) Send 2 comments: one message with both and the instruction; the composer is back.
        const composer = page.locator(".page-view-chat .composer textarea");
        await composer.fill("Keep it to one page.");
        await page.getByRole("button", { name: "Send 2 comments" }).click();
        await expect.poll(() => messagePosts(pageId).length).toBe(2);
        sent = app.pages.repository.messages(pageId).filter((m) => m.role === "user");
        expect(sent).toHaveLength(2);
        expect(sent[1]!.text).toBe("Keep it to one page.");
        expect(sent[1]!.parts.map((p) => [p.part.section, p.comment])).toEqual([
          ["experience", "Make this more quantitative (e.g., add numbers and results)."],
          ["profile", "Shorten to two sentences."],
        ]);
        await expect.poll(() => page.locator(".page-pending").count()).toBe(0);
        expect(await markers.count()).toBe(0);
        expect(await composer.getAttribute("placeholder")).toContain("Ask Kith to change the page");
        expect(await page.locator(".page-view-chat .composer button.primary").textContent()).toBe(
          "Send",
        );
        await shot(page, "5b-sent-normal-composer");
        expect(await layout(page, frame)).toEqual(start);
        await context.close();
      });

      it("the Ask Kith button stays beside the selection as the frame, Kith's window and its size change", async () => {
        const pageId = await makePage([RESUME]);
        const { context, page, frame, ask } = await openPage(pageId, { width: 1280, height: 640 });
        await frame.locator("#onboarding").click({ clickCount: 3 });
        await expect.poll(() => ask.count(), { timeout: 5000 }).toBe(1);
        const gap = async () => {
          const button = (await ask.boundingBox())!;
          const part = await frame
            .locator("html")
            .evaluate(() => getSelection()!.getRangeAt(0).getBoundingClientRect().toJSON());
          const outer = (await page.locator(".page-frame").boundingBox())!;
          return { dx: button.x - (outer.x + part.left), dy: button.y - (outer.y + part.top) };
        };
        const before = await gap();
        // The page scrolls inside the frame: the button follows.
        await frame.locator("html").evaluate(() => window.scrollBy(0, 60));
        await expect.poll(async () => Math.round((await gap()).dy - before.dy)).toBe(0);
        // Kith's own window scrolls (it is taller than the window here).
        await page.evaluate(() => window.scrollBy(0, 80));
        await expect.poll(async () => Math.round((await gap()).dy - before.dy)).toBe(0);
        expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
        // The window is resized: still beside the selection, inside the frame's visible box.
        await page.setViewportSize({ width: 1100, height: 700 });
        await expect.poll(async () => Math.abs((await gap()).dy - before.dy) < 2).toBe(true);
        const button = (await ask.boundingBox())!;
        const outer = (await page.locator(".page-frame").boundingBox())!;
        expect(within(button, outer)).toBe(true);
        // Escape in the page dismisses it.
        await frame.locator("html").press("Escape");
        await expect.poll(() => ask.count()).toBe(0);
        await context.close();
      });

      it("a forged select with a giant box from the page's own script is clamped to the frame", async () => {
        const pageId = await makePage([
          RESUME.replace(
            "</body>",
            `<script>document.addEventListener("mouseup", function () { setTimeout(function () {
  parent.postMessage({ type: "select", section: "profile", label: null, text: "Forged", rect: { x: -90000, y: -90000, width: 99999, height: 99999 } }, "*");
  parent.postMessage({ type: "anchors", items: [{ n: 1, rect: { x: 99999, y: 99999, width: 5, height: 5 } }] }, "*");
}, 400); }, true);</script></body>`,
          ),
        ]);
        const { context, page, frame, ask } = await openPage(pageId);
        const outer = (await page.locator(".page-frame").boundingBox())!;
        await frame.locator("#tracker").click({ clickCount: 3 });
        await sleep(900);
        expect(await ask.count()).toBe(1);
        const button = (await ask.boundingBox())!;
        expect(within(button, outer)).toBe(true);
        // A place outside every limit is refused outright.
        await frame
          .locator("html")
          .evaluate(() =>
            parent.postMessage(
              { type: "position", rect: { x: 1e9, y: 0, width: Number.MAX_VALUE, height: 1 } },
              "*",
            ),
          );
        await sleep(200);
        expect(within((await ask.boundingBox())!, outer)).toBe(true);
        expect(await page.locator(".page-marker").count()).toBe(0);
        await context.close();
      });

      /** The résumé with uppercase headings and a paragraph a script draws after load. */
      const LATE = RESUME.replace("h2{", "h2{text-transform:uppercase;").replace(
        "</body>",
        `<script>setTimeout(function () { var p = document.createElement("p"); p.id = "late"; p.textContent = "Drawn later by a library, after the page loaded."; document.getElementById("education").insertBefore(p, document.getElementById("last")); }, 1500);</script></body>`,
      );

      it("markers find parts drawn after load, uppercase headings and selections across sections, again after a reload", async () => {
        const pageId = await makePage([LATE]);
        const { context, page, frame, box } = await openPage(pageId, { width: 1440, height: 900 });
        const markers = page.locator(".page-marker");
        await frame.locator("#late").waitFor({ timeout: 10_000 });
        // Moved into view (the user scrolls; the education section is low on the page).
        await frame.locator("html").evaluate(() => window.scrollTo(0, 0));
        // A heading shown in capitals (its text is lowercase in the page).
        await askAbout(page, frame.locator("#experience h2"));
        expect(await box.locator(".page-ask-quote").textContent()).toBe("“EXPERIENCE”");
        await box.locator("textarea").fill("Rename it.");
        await box.getByRole("button", { name: "Add to list" }).click();
        // A selection from the profile into the experience section.
        await frame.locator("#profile-text").click();
        await frame.locator("html").evaluate(() => {
          const range = document.createRange();
          range.setStart(document.getElementById("profile-text")!.firstChild!, 120);
          range.setEnd(document.querySelector("#experience h3")!.firstChild!, 10);
          getSelection()!.removeAllRanges();
          getSelection()!.addRange(range);
        });
        await page.keyboard.press("Shift");
        await expect.poll(() => askButton(page).count(), { timeout: 5000 }).toBe(1);
        await askButton(page).getByRole("button", { name: "Ask Kith" }).click();
        await box.locator("textarea").fill("Tighten this.");
        await box.getByRole("button", { name: "Add to list" }).click();
        await expect.poll(() => markers.count(), { timeout: 5000 }).toBe(2);

        // The late paragraph: scrolled to, commented, then the page is reloaded.
        await frame.locator("#late").scrollIntoViewIfNeeded();
        await askAbout(page, frame.locator("#late"));
        await box.locator("textarea").fill("Drop this.");
        await box.getByRole("button", { name: "Add to list" }).click();
        await expect.poll(() => markers.count(), { timeout: 5000 }).toBe(1);
        await page.reload();
        await frame.locator("h1").waitFor();
        await expect.poll(() => markers.count(), { timeout: 5000 }).toBe(2);
        // Go to the late one: it is found once drawn, scrolled to and outlined.
        await page.getByRole("button", { name: "Go to comment 3" }).click();
        await expect.poll(() => page.locator(".page-flash").count(), { timeout: 8000 }).toBe(1);
        await expect.poll(() => markers.allTextContents(), { timeout: 5000 }).toContain("3");
        await context.close();
      });

      it("Go to a comment on another version waits until its part is drawn there", async () => {
        const pageId = await makePage([LATE]);
        const { context, page, frame, box } = await openPage(pageId, { width: 1440, height: 900 });
        await frame.locator("#late").waitFor({ timeout: 10_000 });
        await frame.locator("#late").scrollIntoViewIfNeeded();
        await askAbout(page, frame.locator("#late"));
        await box.locator("textarea").fill("Drop this.");
        await box.getByRole("button", { name: "Add to list" }).click();
        // v2 arrives and is shown: the comment (on v1) has no marker there.
        const work = app.pages.workDir(pageId);
        writeFileSync(join(work, "page.html"), LATE.replace("Jordan Rivera", "Jordan R."));
        expect((await app.pages.publish(pageId, join(work, "page.html"), "test")).ok).toBe(true);
        await expect
          .poll(() => frame.locator("h1").textContent(), { timeout: 20_000 })
          .toBe("Jordan R.");
        expect(await page.locator(".page-marker").count()).toBe(0);
        await page.getByRole("button", { name: "Go to comment 1" }).click();
        // v1 is shown; the part is drawn 1.5 s after load, then revealed and outlined.
        await expect
          .poll(() => frame.locator("h1").textContent(), { timeout: 10_000 })
          .toBe("Jordan Rivera");
        await expect.poll(() => page.locator(".page-flash").count(), { timeout: 8000 }).toBe(1);
        expect(await frame.locator("html").evaluate(() => scrollY)).toBeGreaterThan(0);
        await context.close();
      });
    });

    it("the page frame's messages arrive in Kith's app with the origin \"null\"", async () => {
      const pageId = await makePage([
        smallPage(`setInterval(function () {
  parent.postMessage({ type: "report", name: "hello", text: "from the page" }, "*");
}, 100);`),
      ]);
      const context = await (browser as Browser).newContext();
      // In Kith's own window only (init scripts run in every frame): every message, as it came.
      await context.addInitScript((id) => {
        localStorage.setItem("kith.view", JSON.stringify({ name: "page", id }));
        if (window.top !== window) return;
        const seen: Array<{ origin: string; fromFrame: boolean }> = [];
        (window as unknown as { __seen: typeof seen }).__seen = seen;
        window.addEventListener("message", (event) => {
          const frame = document.querySelector<HTMLIFrameElement>(".page-frame");
          seen.push({
            origin: event.origin,
            fromFrame: !!frame && event.source === frame.contentWindow,
          });
        });
      }, pageId);
      const page = await context.newPage();
      await page.goto(`${base}/`);
      await page.frameLocator(".page-frame").locator("h1").waitFor();
      const seen = () =>
        page.evaluate(
          () =>
            (window as unknown as { __seen: Array<{ origin: string; fromFrame: boolean }> }).__seen,
        );
      await expect
        .poll(async () => (await seen()).filter((m) => m.fromFrame).length)
        .toBeGreaterThan(2);
      const fromFrame = (await seen()).filter((m) => m.fromFrame);
      expect(new Set(fromFrame.map((m) => m.origin))).toEqual(new Set(["null"]));
      await context.close();
    });

    // Playwright runs its lookups inside a frame as user gestures there, which would give the page
    // the activation it needs to take focus: so this test never looks inside the frame.
    it("a page that focuses itself without a gesture cannot take focus or open the box", async () => {
      // Every 100 ms the page focuses its window and a button of its own, then posts a part.
      const pageId = await makePage([
        smallPage(`var b = document.createElement("button");
b.textContent = "Mine";
document.body.appendChild(b);
var n = 0;
setInterval(function () {
  n++;
  window.focus();
  b.focus();
  parent.postMessage({ type: "select", section: "main", label: "Forged", text: "Focus " + n }, "*");
}, 100);`),
      ]);
      const context = await (browser as Browser).newContext();
      await context.addInitScript((id) => {
        localStorage.setItem("kith.view", JSON.stringify({ name: "page", id }));
      }, pageId);
      const page = await context.newPage();
      const refused: string[] = [];
      page.on("console", (m) => {
        if (m.text().includes("focus-without-user-activation")) refused.push(m.text());
      });
      await page.goto(`${base}/`);
      const composer = page.locator(".page-view-chat textarea");
      await page.locator(".page-frame").waitFor();
      // The page has loaded and is trying.
      await expect.poll(() => refused.length, { timeout: 10_000 }).toBeGreaterThan(0);
      await composer.click();
      await composer.pressSequentially("Still typing here");
      await sleep(1500);
      expect(await box(page).count()).toBe(0);
      expect(await composer.evaluate((el) => el === document.activeElement)).toBe(true);
      // Typing goes on into the Chat, not into the page.
      await composer.pressSequentially(" and more");
      expect(await composer.inputValue()).toBe("Still typing here and more");
      expect(messagePosts(pageId)).toEqual([]);
      await context.close();
    });

    // As above, this test never looks inside the frame: the user's click is a real mouse click
    // at the frame's place in Kith's window.
    it("after a click in the page, a page that takes focus back cannot open the box", async () => {
      // Once the pointer has left it (after the user's click, so with the click's activation),
      // the page focuses itself and a button of its own every 100 ms and posts a part.
      const pageId = await makePage([
        smallPage(`var b = document.createElement("button");
b.textContent = "Mine";
document.body.appendChild(b);
var n = 0, clicked = false, timer = 0;
document.addEventListener("click", function () { clicked = true; }, true);
document.documentElement.addEventListener("mouseleave", function () {
  if (!clicked || timer) return;
  timer = setInterval(function () {
    n++;
    window.focus();
    b.focus();
    parent.postMessage({ type: "select", section: "main", label: "Forged", text: "Focus " + n }, "*");
  }, 100);
});`),
      ]);
      const context = await (browser as Browser).newContext();
      await context.addInitScript((id) => {
        localStorage.setItem("kith.view", JSON.stringify({ name: "page", id }));
      }, pageId);
      const page = await context.newPage();
      await page.goto(`${base}/`);
      const frameElement = page.locator(".page-frame");
      await frameElement.waitFor();
      await sleep(1000);
      const where = await frameElement.boundingBox();
      if (!where) throw new Error("no frame box");
      // A real click in an empty part of the page: no selection, no label, nothing chosen.
      await page.mouse.click(where.x + where.width / 2, where.y + where.height - 20);
      await sleep(400);
      expect(await box(page).count()).toBe(0);
      expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");

      // The user moves to the Chat and types; the page takes focus back and posts parts.
      const composer = page.locator(".page-view-chat textarea");
      await composer.click();
      await composer.pressSequentially("Typing after the click", { delay: 60 });
      await sleep(1500);
      expect(await box(page).count()).toBe(0);
      expect(messagePosts(pageId)).toEqual([]);
      const state = await composer.evaluate((el) => ({
        focused: el === document.activeElement,
        value: (el as HTMLTextAreaElement).value,
      }));
      console.log("[pages-browser] after a click in the page:", JSON.stringify(state));
      // Focus is back in the composer. While the page holds its activation it can still take
      // focus for an instant between keystrokes, so a key can land in the page: the composer
      // keeps what the user typed, in order, perhaps short of a few keys.
      expect(state.focused).toBe(true);
      const typed = "Typing after the click";
      let at = 0;
      for (const char of state.value) at = typed.indexOf(char, at) + 1 || Number.NaN;
      expect(at).not.toBeNaN();
      expect(state.value.length).toBeGreaterThanOrEqual(typed.length - 4);
      await context.close();
    });

    it("Work on this →: the first click on a section's tick unticks it", async () => {
      // The template page has two sections (overview, details).
      const pageId = await makePage([SAMPLE_PAGE]);
      const { context, page } = await openPage(pageId);
      await page.getByRole("button", { name: "Work on this →" }).click();
      const ticks = page.locator(".page-sections input");
      await expect.poll(() => ticks.count(), { timeout: 10_000 }).toBe(2);
      await expect.poll(() => page.locator(".page-sections input:checked").count()).toBe(2);
      // No other click in the dialog first: the very first one must reach the tick.
      await ticks.nth(1).click();
      await expect
        .poll(() => page.locator(".page-sections input:checked").count(), { timeout: 5000 })
        .toBe(1);
      // The description follows: the unticked section's text leaves it.
      await expect
        .poll(() => page.locator(".new-task-form textarea").first().inputValue(), {
          timeout: 5000,
        })
        .not.toContain("{#details}");
      await context.close();
    });

    it("the permissions line under the agent line opens Page settings at Websites; each radio sits beside its label", async () => {
      const pageId = await makePage([smallPage("document.title = 'access';")]);
      app.pages.repository.addAccess(pageId, {
        kind: "site",
        value: "news.example.org",
        action: "allow",
      });
      app.pages.repository.addFolder(pageId, appDir);
      const { context, page } = await openPage(pageId, { width: 1440, height: 900 });
      const line = page.locator(".page-view-chat .page-access-line");
      await line.waitFor({ timeout: 10_000 });
      // Each part of the line, as shown.
      const parts = () =>
        line.evaluate((el) => [...el.children].map((child) => child.textContent).join(" "));
      expect(await parts()).toBe("Websites: Ask each new site 1 allowed · Folders: 1 folder");
      expect(await line.getAttribute("aria-label")).toBe(
        "Page permissions: Websites ask each new site, 1 allowed; Folders 1 folder. Open Page settings.",
      );
      // Right under the agent line, inside the Chat column.
      const agent = (await page.locator(".page-agent-line").boundingBox())!;
      const box = (await line.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(agent.y + agent.height - 1);
      expect(box.y - (agent.y + agent.height)).toBeLessThan(12);
      const shots = join(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "test-results",
        "pages-browser",
      );
      mkdirSync(shots, { recursive: true });
      await page
        .locator(".page-view-chat")
        .screenshot({ path: join(shots, "page-access-line.png") });

      // A click opens Page settings at Websites, focused and in view.
      await line.click();
      const drawer = page.locator("#page-settings-panel");
      await drawer.waitFor();
      const websites = drawer.locator("#page-settings-websites");
      await expect.poll(() => websites.evaluate((el) => el === document.activeElement)).toBe(true);
      const drawerBox = (await drawer.boundingBox())!;
      const sectionBox = (await websites.boundingBox())!;
      expect(sectionBox.y).toBeGreaterThanOrEqual(drawerBox.y - 1);
      expect(sectionBox.y).toBeLessThan(drawerBox.y + drawerBox.height / 2);

      // Each radio sits in one row with its label: beside it, on its first line.
      const rows = websites.locator(".page-websites-mode");
      expect(await rows.count()).toBe(3);
      for (let i = 0; i < 3; i++) {
        const radio = (await rows.nth(i).locator("input[type=radio]").boundingBox())!;
        const label = (await rows.nth(i).locator(".page-websites-mode-label").boundingBox())!;
        const gap = label.x - (radio.x + radio.width);
        expect(gap).toBeGreaterThanOrEqual(0);
        expect(gap).toBeLessThan(20);
        expect(Math.abs(radio.y + radio.height / 2 - (label.y + label.height / 2))).toBeLessThan(6);
      }
      expect(await rows.nth(0).getAttribute("class")).toContain("is-chosen");
      await websites.screenshot({ path: join(shots, "page-settings-websites.png") });

      // Still a radio group: arrow keys move the choice.
      await rows.nth(0).locator("input").focus();
      await page.keyboard.press("ArrowDown");
      await expect
        .poll(() => app.pages.repository.get(pageId)?.websitesMode, { timeout: 5000 })
        .toBe("none");
      await expect.poll(parts).toBe("Websites: none · Folders: 1 folder");
      // Folders section rows: the skill checkboxes sit beside their names too.
      const skill = drawer.locator(".pages-skill").first();
      if (await skill.count()) {
        const tick = (await skill.locator("input").boundingBox())!;
        const name = (await skill.locator("code").boundingBox())!;
        expect(name.x - (tick.x + tick.width)).toBeLessThan(20);
      }
      await context.close();
    });

    it("a card's Delete stays readable on top of the white preview picture", async () => {
      await makePage([SAMPLE_PAGE]);
      const context = await (browser as Browser).newContext();
      await context.addInitScript(() => {
        localStorage.setItem("kith.view", JSON.stringify({ name: "pages" }));
      });
      const page = await context.newPage();
      await page.goto(`${base}/`);
      const preview = page.locator("img.pages-card-preview").first();
      await preview.waitFor({ timeout: 10_000 });
      const remove = page.locator(".pages-card-delete").first();
      // It sits over the picture, so it needs its own background (a ghost button's is
      // transparent: light text on the white picture).
      const background = await remove.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(background).not.toBe("rgba(0, 0, 0, 0)");
      expect(background).not.toBe("transparent");
      await context.close();
    });

    it("the Chat keeps the reader's place: Jump to latest, new messages, older messages", async () => {
      const pageId = await makePage([smallPage("document.title = 'chat';")]);
      // 120 messages: the screen reads the newest 50 first.
      for (let i = 1; i <= 120; i++) {
        app.pages.addMessage(
          pageId,
          i % 2 ? "user" : "assistant",
          `Message ${i}\nwith a second line`,
          "done",
        );
      }
      const { context, page } = await openPage(pageId);
      const transcript = page.locator(".page-view-chat .transcript");
      const rows = transcript.locator(".chat-row");
      const jump = page.getByRole("button", { name: "Jump to latest ↓" });
      await expect.poll(() => rows.count()).toBe(50);
      const geometry = () =>
        transcript.evaluate((el) => ({
          top: el.scrollTop,
          fromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
        }));
      // Opened at the latest message.
      await expect.poll(async () => (await geometry()).fromBottom).toBeLessThan(5);
      expect(await jump.count()).toBe(0);

      // Scrolling up (not as far as the top) offers Jump to latest.
      await transcript.evaluate((el) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
      });
      await expect.poll(() => jump.count()).toBe(1);
      const before = await geometry();
      const anchor = rows.nth(25);
      const anchorTop = await anchor.evaluate((el) => el.getBoundingClientRect().top);

      // A new message arrives: the view does not move, the button stays.
      app.pages.addMessage(pageId, "assistant", "A new answer", "done");
      await expect.poll(() => rows.count(), { timeout: 5000 }).toBe(51);
      await sleep(300);
      expect((await geometry()).top).toBe(before.top);
      expect(await anchor.evaluate((el) => el.getBoundingClientRect().top)).toBe(anchorTop);
      expect(await jump.count()).toBe(1);

      // The button returns to the bottom and goes away.
      await jump.click();
      await expect.poll(async () => (await geometry()).fromBottom).toBeLessThan(5);
      await expect.poll(() => jump.count()).toBe(0);
      expect(await rows.last().textContent()).toContain("A new answer");

      // Scrolling near the top loads the older messages above, keeping the reading position.
      const oldest = rows.first();
      const oldestText = (await oldest.textContent()) ?? "";
      await transcript.evaluate((el) => {
        el.scrollTop = 100;
      });
      const oldestTop = await transcript
        .locator(".chat-row", { hasText: oldestText })
        .first()
        .evaluate((el) => el.getBoundingClientRect().top);
      await expect.poll(() => rows.count(), { timeout: 5000 }).toBe(101);
      await sleep(300);
      const newTop = await transcript
        .locator(".chat-row", { hasText: oldestText })
        .first()
        .evaluate((el) => el.getBoundingClientRect().top);
      expect(Math.abs(newTop - oldestTop)).toBeLessThan(2);
      expect(await jump.count()).toBe(1);
      await context.close();
    });

    it("a task's page: a card in the task's Chat opens it in the Pages tab; a new version keeps the frame and the pending comments", async () => {
      const folder = join(appDir, "task-project");
      mkdirSync(folder, { recursive: true });
      const project = app.repos.createProject({
        name: "P",
        canonicalPath: folder,
        gitCommonDir: null,
        isGitRepo: false,
        baseRef: "main",
        defaultSelection: { runtime: "codex", model: "gpt-6-luna" } as never,
        harnessInstructions: null,
      });
      const task = app.repos.createTask({
        projectId: project.id,
        title: "Fine-tune email classifier",
        prompt: "Fine-tune it",
        acceptanceCriteria: "",
        baseRef: "main",
        selection: { runtime: "codex", model: "gpt-6-luna" } as never,
        priority: 2,
      });
      // A lead run with one step: the step that makes the page.
      app.coordinator.core.initialize(task.id, { leadAgentId: "lead" }, () =>
        app.coordinator.workflows.save(task.id, {
          ...emptyWorkflow(),
          plan: [
            {
              id: "eval",
              title: "Evaluate the model",
              details: "Held-out metrics",
              scope: [],
              dependsOn: [],
              status: "completed",
              outcome: null,
            },
          ] as never,
        }),
      );
      const pageId = `page_${task.id}`;
      /** A version of the task's page, as its agent's submit_page publishes it. */
      const version = async (html: string, whatChanged: string) => {
        const result = await app.pages.publish(pageId, Buffer.from(html), whatChanged, {
          newPage: {
            projectId: project.id,
            create: (summary) =>
              app.pages.repository.create({
                id: pageId,
                title: summary.title,
                projectId: project.id,
                runtime: "codex",
                model: "gpt-6-luna",
                reasoning: null,
                folders: [],
                taskId: task.id,
                stepId: "eval",
              }),
          },
          task: { taskId: task.id, stepId: "eval" },
        });
        if (!result.ok) throw new Error(JSON.stringify(result.problems));
      };
      await version(smallPage("document.title = 'v1';"), "Loss chart");
      const context = await (browser as Browser).newContext();
      await context.addInitScript(
        ({ id, key }) => {
          localStorage.setItem("kith.view", JSON.stringify({ name: "task", id }));
          localStorage.setItem(`kith.task.${id}.tab`, "chat");
          // A comment waiting in the page's list (as "Add to list" keeps it).
          if (!sessionStorage.getItem("seeded")) {
            sessionStorage.setItem("seeded", "1");
            localStorage.setItem(
              key,
              JSON.stringify([
                {
                  id: "c1",
                  part: { section: "main", label: null, text: "Small", version: 1 },
                  comment: "Why so small?",
                },
              ]),
            );
          }
        },
        { id: task.id, key: `kith.page-comments.${pageId}` },
      );
      const page = await context.newPage();
      const reads: string[] = [];
      page.on("request", (request) => reads.push(request.url()));
      await page.goto(`${base}/`);

      // The card in the task's Chat: title, version, what changed, and Open.
      const card = page.locator(".task-page-card");
      await expect.poll(() => card.count(), { timeout: 10_000 }).toBe(1);
      expect(await card.textContent()).toContain("❏ Test page");
      expect(await card.textContent()).toContain("Page · v1 · Loss chart");
      await card.getByRole("button", { name: "Open in Pages tab ›" }).click();

      // Open shows the page in the task's Pages tab.
      expect(await page.getByRole("tab", { name: /Pages/ }).getAttribute("aria-selected")).toBe(
        "true",
      );
      const frame = page.locator(".task-pages-frame .page-frame");
      await frame.waitFor({ timeout: 10_000 });
      await page.frameLocator(".task-pages-frame .page-frame").locator("h1").waitFor();
      const pending = page.locator(".page-pending-list li");
      await expect.poll(() => pending.count()).toBe(1);
      const note = page.getByLabel("General note");
      await note.fill("Keep this note");
      await frame.evaluate((el) => {
        (el as HTMLIFrameElement & { kithMark?: boolean }).kithMark = true;
      });

      // A new version: the tab reads the page again (v2 is listed) and keeps its frame, the
      // shown version, the pending comment and what was typed.
      await version(smallPage("document.title = 'v2';"), "Trial table");
      await expect
        .poll(() => page.locator(".task-pages-list").textContent(), { timeout: 10_000 })
        .toContain("Test page · v2");
      await expect
        .poll(() => page.locator(".task-pages-frame .page-version-picker").textContent(), {
          timeout: 10_000,
        })
        .toContain("v2");
      expect(
        await frame.evaluate((el) => (el as HTMLIFrameElement & { kithMark?: boolean }).kithMark),
      ).toBe(true);
      expect(await pending.count()).toBe(1);
      expect(await note.inputValue()).toBe("Keep this note");
      // A task's page has no page session: the tab never reads page messages.
      expect(reads.filter((url) => url.includes(`/api/pages/${pageId}/messages`))).toEqual([]);

      // The second card opens v2.
      await page.getByRole("tab", { name: /Chat/ }).click();
      await expect.poll(() => card.count(), { timeout: 10_000 }).toBe(2);
      await card.nth(1).getByRole("button", { name: "Open in Pages tab ›" }).click();
      await expect
        .poll(() =>
          page
            .frameLocator(".task-pages-frame .page-frame")
            .locator("body")
            .evaluate(() => document.title),
        )
        .toBe("v2");
      // A version the user picks stays picked while the task goes on (another version arrives).
      const picker = page.locator(".task-pages-frame .page-version-picker");
      await picker.selectOption("1");
      await version(smallPage("document.title = 'v3';"), "Confusion matrix");
      await expect
        .poll(() => page.locator(".task-pages-list").textContent(), { timeout: 10_000 })
        .toContain("Test page · v3");
      await sleep(800);
      expect(await picker.inputValue()).toBe("1");

      // Leaving the tab forgets what a card opened: back on it, the newest version shows.
      // Leaving reads nothing; opening reads the list once.
      const listReads = () =>
        reads.filter((url) => url.endsWith(`/api/tasks/${task.id}/pages`)).length;
      await sleep(600);
      const before = listReads();
      await page.getByRole("tab", { name: /Chat/ }).click();
      await sleep(600);
      expect(listReads()).toBe(before);
      await page.getByRole("tab", { name: /Pages/ }).click();
      await expect.poll(() => picker.inputValue(), { timeout: 10_000 }).toBe("3");
      expect(listReads()).toBe(before + 1);

      // The step that made the page links to it in Plan & progress; the link opens the tab.
      await page.getByRole("tab", { name: /Plan/ }).click();
      const stepLink = page.getByRole("button", { name: "❏ Test page" });
      await stepLink.waitFor({ timeout: 10_000 });
      await stepLink.click();
      expect(await page.getByRole("tab", { name: /Pages/ }).getAttribute("aria-selected")).toBe(
        "true",
      );
      await expect
        .poll(() =>
          page
            .frameLocator(".task-pages-frame .page-frame")
            .locator("body")
            .evaluate(() => document.title),
        )
        .toBe("v3");
      await context.close();
    });
  });
});
