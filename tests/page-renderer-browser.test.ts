/**
 * The page renderer in a real Chromium: pages loaded as the page server serves them, measured in
 * an isolated world, with every request blocked; one browser per process, restarted after it dies
 * and closed when idle.
 *
 * Without Chromium the file skips, unless KITH_REQUIRE_BROWSER=1 (`npm run test:pages-browser`).
 */
import { createSocket } from "node:dgram";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { BUILT_IN_RELEASES } from "../apps/server/src/pages/page-libraries.js";
import { renderFindings } from "../apps/server/src/pages/page-render-report.js";
import {
  ChromiumRenderer,
  RENDER_LIMITS,
  RenderFailure,
  type RenderRequest,
  type RenderResult,
} from "../apps/server/src/pages/page-renderer.js";

/**
 * KITH_TEST_MEMORY_LIGHT=1 (CI): skip the two tests that push Chromium and the renderer to their
 * memory limits. GitHub's machines drop the whole job when they run; they run everywhere else.
 */
const memoryLight = process.env.KITH_TEST_MEMORY_LIGHT === "1";
if (memoryLight)
  console.warn("The renderer's two memory-limit tests are skipped (KITH_TEST_MEMORY_LIGHT=1).");

const REQUIRE_BROWSER = process.env.KITH_REQUIRE_BROWSER === "1";
const GUIDE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../apps/server/skills/kith-pages/SKILL.md"),
  "utf8",
);

const dirs: string[] = [];
function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kith-renderer-browser-"));
  dirs.push(dir);
  return dir;
}

const renderer = new ChromiumRenderer({ dataDir: dataDir() });
const status = await renderer.status();
const others: ChromiumRenderer[] = [];

afterAll(async () => {
  await renderer.close();
  for (const other of others) await other.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function another(options: Partial<ConstructorParameters<typeof ChromiumRenderer>[0]> = {}) {
  const made = new ChromiumRenderer({ dataDir: dataDir(), ...options });
  others.push(made);
  return made;
}

/** A whole document around `body`. */
function doc(body: string, head = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>t</title>${head}</head><body>${body}</body></html>`;
}

async function render(
  html: string,
  extra: Partial<RenderRequest> = {},
  on: ChromiumRenderer = renderer,
): Promise<RenderResult> {
  const result = await on.render({ html, libraries: BUILT_IN_RELEASES, ...extra });
  if (!result) throw new Error("no renderer");
  return result;
}

function starter(): string {
  const section = GUIDE.split(/^## /m).find((part) => part.startsWith("A starter\n")) ?? "";
  return [...section.matchAll(/```html\n([\s\S]*?)```/g)]
    .map((m) => m[1] ?? "")
    .find((block) => /^\s*<!doctype html>/i.test(block))!;
}

/** Width and height from a JPEG's SOF0 or SOF2 marker. */
function jpegSize(jpeg: Buffer): { width: number; height: number } {
  expect(jpeg[0]).toBe(0xff);
  expect(jpeg[1]).toBe(0xd8);
  let at = 2;
  while (at < jpeg.length) {
    if (jpeg[at] !== 0xff) throw new Error("not a JPEG marker");
    const marker = jpeg[at + 1] ?? 0;
    const length = jpeg.readUInt16BE(at + 2);
    if (marker === 0xc0 || marker === 0xc2) {
      return { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  throw new Error("no SOF marker");
}

const at = (width: number) => (message: string) => message.includes(`At ${width} px wide`);

if (!status.available && REQUIRE_BROWSER) {
  describe("the page renderer in Chromium", () => {
    it("has Chromium", () => {
      throw new Error(
        `Install the browser: node node_modules/playwright-core/cli.js install --only-shell chromium (${status.detail})`,
      );
    });
  });
}

describe.skipIf(!status.available)("the page renderer in Chromium", () => {
  it("the guide's starter renders with no findings at 360 and 1200, light and dark", async () => {
    const result = await render(starter());
    expect(renderFindings(result.outcome)).toEqual([]);
    expect(result.outcome.views.map((v) => v.view)).toEqual([
      { width: 360, scheme: "light" },
      { width: 1200, scheme: "light" },
      { width: 1200, scheme: "dark" },
    ]);
  }, 30_000);

  it("words split by overflow-wrap: anywhere in a table are found at 360", async () => {
    const words = [
      "Accomplished",
      "Brainstorming",
      "Comprehension",
      "Distinguished",
      "Encyclopedia",
      "Fundamentally",
    ];
    const row = `<tr>${words.map((w) => `<td>${w}</td>`).join("")}</tr>`;
    const result = await render(
      doc(`<table>${row}${row}</table>`, "<style>body { overflow-wrap: anywhere }</style>"),
    );
    const findings = renderFindings(result.outcome);
    expect(findings.some((f) => f.rule === "split-word" && at(360)(f.message))).toBe(true);
  }, 30_000);

  it("a 1500 px wide element makes the page scroll sideways at both widths", async () => {
    const result = await render(doc(`<div style="width:1500px">wide</div>`));
    const sideways = renderFindings(result.outcome).filter((f) => f.rule === "sideways");
    expect(sideways.some((f) => at(360)(f.message))).toBe(true);
    expect(sideways.some((f) => at(1200)(f.message))).toBe(true);
  }, 30_000);

  it("text cut off by a hidden root refuses; full-bleed blocks do not", async () => {
    const root = "<style>html,body{overflow-x:hidden}</style>";
    const [longText, nowrap, hundredVw, fullBleed] = await Promise.all([
      render(
        doc(
          `<section id=intro><div class=w style="width:1500px">${"lots of words ".repeat(200)}</div></section>`,
          root,
        ),
      ),
      render(
        doc(`<p style="white-space:nowrap">${"a line that never wraps ".repeat(10)}</p>`, root),
      ),
      render(doc(`<div style="width:100vw">Banner</div>`, root)),
      render(doc(`<div style="margin:0 -20px;padding:0 20px">Title</div>`, root)),
    ]);
    for (const result of [longText, nowrap]) {
      const sideways = renderFindings(result.outcome).filter((f) => f.rule === "sideways");
      expect(
        sideways.some((f) => f.refuses && at(360)(f.message) && f.message.includes("cut off")),
      ).toBe(true);
    }
    expect(renderFindings(longText.outcome).find((f) => f.rule === "sideways")?.section).toBe(
      "intro",
    );
    for (const result of [hundredVw, fullBleed]) {
      expect(renderFindings(result.outcome).filter((f) => f.refuses)).toEqual([]);
    }
  }, 60_000);

  it("CJK, an em dash, a soft hyphen and bidi text are not split words; a word cut by its cell is", async () => {
    const cell = (style: string, text: string) =>
      doc(`<table style="width:100%"><tr><td style="${style}">${text}</td><td>x</td></tr></table>`);
    const [cjk, emdash, shy, bidi, split] = await Promise.all([
      render(cell("width:60px", "数据库管理系统设计")),
      render(cell("width:60px", "alpha—beta")),
      render(cell("width:40px", "Data­base Data​base")),
      render(doc(`<table><tr><td>abcאבגdef</td></tr></table>`)),
      render(cell("width:30px;overflow-wrap:anywhere", "Database")),
    ]);
    for (const result of [cjk, emdash, shy, bidi]) {
      expect(renderFindings(result.outcome).filter((f) => f.rule === "split-word")).toEqual([]);
    }
    expect(
      renderFindings(split.outcome).some(
        (f) => f.rule === "split-word" && f.message.includes('"Database"'),
      ),
    ).toBe(true);
  }, 60_000);

  it("a script that throws on load is reported; one that never ends stops within the time limit, and the next render works", async () => {
    const thrown = await render(doc(`<script>throw new Error("boom")</script>`));
    expect(
      renderFindings(thrown.outcome).some(
        (f) => f.rule === "script" && f.refuses && f.message.includes("boom"),
      ),
    ).toBe(true);

    const quick = another({ timeoutMs: 3_000 });
    const started = Date.now();
    const hung = await render(doc(`<p>x</p><script>while (true) {}</script>`), {}, quick);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(hung.outcome.stopped?.reason).toBe("timeout");
    const clean = await render(doc(`<p>fine</p>`), {}, quick);
    expect(clean.outcome.stopped).toBeNull();
    expect(clean.outcome.views).toHaveLength(3);
  }, 60_000);

  it("many script errors are kept to a few short ones and a count", async () => {
    const result = await render(
      doc(
        `<p>x</p><script>let n = 0; const long = "e".repeat(2_000); setInterval(() => { n += 1; throw new Error(n + long); }, 5);</script>`,
      ),
    );
    const errors = result.outcome.scriptErrors.filter(
      (e) => !e.message.startsWith("kith-measure:"),
    );
    expect(errors.length).toBeLessThanOrEqual(3 * 20);
    expect(errors.every((e) => e.message.length <= 1_000)).toBe(true);
    expect(result.outcome.moreScriptErrors ?? 0).toBeGreaterThan(0);
    const script = renderFindings(result.outcome).map((f) => f.message);
    expect(script.filter((m) => m.startsWith("A script failed")).length).toBe(5);
    expect(script.filter((m) => /^…and \d+ more script errors\.$/.test(m))).toHaveLength(1);
  }, 30_000);

  it.skipIf(memoryLight)(
    "a flood of large errors or console messages takes down only the renderer: Kith's memory stays put, the page is refused, the next render works",
    async () => {
      const floods = [
        `<p>x</p><script>let n = 0; const big = "e".repeat(1_000_000); setInterval(() => { n += 1; throw new Error(n + big); }, 5);</script>`,
        `<p>x</p><script>const big = "c".repeat(1_000_000); setInterval(() => { for (let i = 0; i < 5; i++) console.log(i + big); }, 5);</script>`,
      ];
      for (const flood of floods) {
        const before = process.memoryUsage().heapUsed;
        let peak = before;
        const sampler = setInterval(() => {
          peak = Math.max(peak, process.memoryUsage().heapUsed);
        }, 50);
        const result = await render(doc(flood));
        clearInterval(sampler);
        // The old renderer, in Kith's process, grew by about 1 GB here.
        expect(peak - before).toBeLessThan(100 * 1024 * 1024);
        // Playwright keeps each page's last 200 errors or console messages whole: three views of
        // 1 MB messages are over 600 MB of text, plus the copies in flight, past the worker's 768 MB
        // heap within seconds of the 15 s limit. On a fast machine the worker runs out of memory
        // first; on a slower one (a CI runner) the 15 s limit can come first. Either way the page is
        // refused and Kith's own memory stays put, which is what this test is about.
        expect(["renderer", "timeout"]).toContain(result.outcome.stopped?.reason);
        expect(renderFindings(result.outcome).some((f) => f.refuses)).toBe(true);
        console.log(
          `flood: stopped ${JSON.stringify(result.outcome.stopped)}, Kith heap grew ${Math.round((peak - before) / 1e6)} MB`,
        );
      }
      const clean = await render(doc(`<p>after</p>`));
      expect(clean.outcome.stopped).toBeNull();
      expect(clean.outcome.views).toHaveLength(3);
    },
    90_000,
  );

  it.skipIf(memoryLight)(
    "a page that allocates in a tight loop is refused, and the next render works",
    async () => {
      // The page's own memory is in Chromium's tab (512 MB of script heap): the tab crashes or
      // the view runs out of time; Kith's renderer process is not what fills up.
      const quick = another({ timeoutMs: 5_000 });
      const result = await render(
        doc(
          `<p>x</p><script>const keep = []; while (true) keep.push(new Array(1e6).fill(1));</script>`,
        ),
        {},
        quick,
      );
      expect(["crash", "timeout", "renderer"]).toContain(result.outcome.stopped?.reason);
      expect(renderFindings(result.outcome).some((f) => f.refuses)).toBe(true);
      console.log(`tight allocation: stopped ${JSON.stringify(result.outcome.stopped)}`);
      const clean = await render(doc(`<p>after</p>`), {}, quick);
      expect(clean.outcome.views).toHaveLength(3);
    },
    60_000,
  );

  it("alert() on load does not hang the render and is not refused", async () => {
    const result = await render(doc(`<script>alert("hello")</script><p>after</p>`));
    expect(result.outcome.stopped).toBeNull();
    expect(result.outcome.views).toHaveLength(3);
    expect(renderFindings(result.outcome).filter((f) => f.refuses)).toEqual([]);
  }, 30_000);

  it("a page that moves to its own #fragment has not navigated away", async () => {
    const result = await render(
      doc(`<section id=details><p>x</p></section><script>location.hash = "#details"</script>`),
    );
    expect(result.outcome.stopped).toBeNull();
    expect(result.outcome.views).toHaveLength(3);
  }, 30_000);

  it("history.pushState and replaceState are not navigation; a real move to another document of the page's origin still is", async () => {
    const pushed = await render(
      doc(
        `<p>x</p><script>history.pushState({}, "", "/view?tab=2"); setTimeout(() => history.replaceState({}, "", "/other#top"), 100)</script>`,
      ),
    );
    expect(pushed.outcome.stopped).toBeNull();
    expect(pushed.outcome.views).toHaveLength(3);
    expect(renderFindings(pushed.outcome).filter((f) => f.refuses)).toEqual([]);
    const moved = await render(
      doc(`<p>x</p><script>setTimeout(() => { location.href = "/elsewhere"; }, 300)</script>`),
    );
    expect(moved.outcome.stopped?.reason).toBe("navigated");
  }, 30_000);

  it("a page that removes its own document is refused with the measurement message; a page that overrides built-ins cannot fake the measurement", async () => {
    const removed = await render(
      doc(
        `<p>x</p><script>addEventListener("load", () => setTimeout(() => document.documentElement.remove(), 500))</script>`,
      ),
    );
    expect(
      renderFindings(removed.outcome).some(
        (f) =>
          f.rule === "script" &&
          f.refuses &&
          f.message.startsWith("Kith could not measure the page"),
      ),
    ).toBe(true);

    const faked = await render(
      doc(
        `<div style="width:1500px">wide</div><script>
window.getComputedStyle = () => { throw new Error("x") };
Element.prototype.getBoundingClientRect = () => ({ right: 0 });
Object.defineProperty(document.documentElement, "scrollWidth", { get: () => 0 });
</script>`,
      ),
    );
    const sideways = renderFindings(faked.outcome).filter((f) => f.rule === "sideways");
    expect(sideways.some((f) => at(360)(f.message))).toBe(true);
    expect(sideways.some((f) => at(1200)(f.message))).toBe(true);
    expect(faked.outcome.scriptErrors.filter((e) => e.message.startsWith("kith-measure:"))).toEqual(
      [],
    );
  }, 30_000);

  it("a sideways page whose picture would be empty still renders", async () => {
    const result = await render(
      doc(
        `<div style="width:1500px;height:0"></div>`,
        "<style>html, body { height: 0; overflow: hidden }</style>",
      ),
      { pictures: { from: null } },
    );
    expect(result.pictures).toBeNull();
    expect(result.outcome.views).toHaveLength(3);
  }, 30_000);

  it("a waiting thumbnail has not loaded its page yet", async () => {
    const slow = doc(`<p>slow</p>`);
    const renders = [render(slow), render(slow)];
    let loaded = false;
    const thumbnail = renderer.thumbnail(() => {
      loaded = true;
      return { html: doc(`<h1>Card</h1>`), libraries: BUILT_IN_RELEASES };
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(loaded).toBe(false);
    await Promise.all(renders);
    const picture = await thumbnail;
    expect(loaded).toBe(true);
    expect(picture.jpeg && jpegSize(picture.jpeg)).toEqual({ width: 320, height: 200 });
  }, 30_000);

  it("a Chart.js chart from its marker draws; an empty canvas and a broken Mermaid diagram are advice", async () => {
    const snippet = [...GUIDE.matchAll(/```html\n([\s\S]*?)```/g)]
      .map((m) => m[1] ?? "")
      .find((block) => block.includes('data-kith-lib="chartjs"'))!;
    const page = starter().replace("</main>", `${snippet}\n</main>`);
    expect(page).toContain('data-kith-lib="chartjs"');
    const [chart, canvas, mermaid] = await Promise.all([
      render(page),
      render(doc(`<canvas width=300 height=150></canvas>`)),
      render(
        doc(`<script data-kith-lib="mermaid"></script><pre class="mermaid">graph TD; A--></pre>`),
      ),
    ]);
    for (const view of chart.outcome.views) {
      const canvases = view.pictures.filter((p) => p.kind === "canvas");
      expect(canvases.length).toBe(1);
      expect(canvases[0]?.drawn).toBe(true);
    }
    expect(renderFindings(chart.outcome).filter((f) => f.refuses)).toEqual([]);
    expect(
      renderFindings(canvas.outcome).some((f) => f.rule === "empty-picture" && !f.refuses),
    ).toBe(true);
    const diagrams = mermaid.outcome.views.flatMap((v) =>
      v.pictures.filter((p) => p.kind === "mermaid"),
    );
    expect(diagrams.length).toBeGreaterThan(0);
    expect(diagrams.every((d) => d.failed === true || !d.drawn)).toBe(true);
    expect(
      renderFindings(mermaid.outcome).some((f) => f.rule === "empty-picture" && !f.refuses),
    ).toBe(true);
  }, 60_000);

  it("text in an SVG drawn in viewBox units on a wide box is flagged at 1200", async () => {
    const result = await render(
      doc(
        `<figure data-kith-label="Flow"><svg viewBox="0 0 200 100" style="width:100%"><text x="10" y="50" font-size="12">Start</text></svg></figure>`,
      ),
    );
    const findings = renderFindings(result.outcome).filter((f) => f.rule === "drawing-text");
    expect(findings.some((f) => at(1200)(f.message) && f.message.includes('"Flow"'))).toBe(true);
  }, 30_000);

  it("a hostile page reaches nothing: no request gets to a local server", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const port = (server.address() as AddressInfo).port;
    const packets: string[] = [];
    const udp = createSocket("udp4");
    udp.on("message", (message, from) => packets.push(`${from.address}:${message.length}`));
    await new Promise<void>((resolve) => udp.bind(0, "0.0.0.0", resolve));
    const udpPort = udp.address().port;
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
    const hosts = ["127.0.0.1", ...(lan ? [lan] : [])];
    // From the page and from an iframe it makes (whose window may not have run the init script).
    const stun = lan
      ? `T(() => { const pc = new (window.RTCPeerConnection || window.webkitRTCPeerConnection || Object)({ iceServers: [{ urls: "stun:${lan}:${udpPort}" }] }); pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {}); });
T(() => { const f = document.createElement("iframe"); document.body.append(f); window.FRAME_RTC = typeof f.contentWindow.RTCPeerConnection; const pc = new f.contentWindow.RTCPeerConnection({ iceServers: [{ urls: "stun:${lan}:${udpPort}" }] }); pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {}); });`
      : "";

    try {
      const reach = hosts
        .map(
          (host) => `
<link rel="prefetch" href="http://${host}:${port}/prefetch">
<img src="http://${host}:${port}/img">
<script>
T(() => fetch("http://${host}:${port}/fetch").catch(() => {}));
T(() => new WebSocket("ws://${host}:${port}/ws"));
T(() => navigator.sendBeacon("http://${host}:${port}/beacon", "x"));
T(() => window.open("http://${host}:${port}/open"));
</script>`,
        )
        .join("");
      // Nothing here navigates, so the view lives through the settle time and WebRTC has time to send.
      // The last error reports what the page saw of WebRTC.
      const hostile = doc(
        `<p>hostile</p><script>${stun}</script>${reach}<a id=dl download="kith-download.txt" href="data:text/plain,x">d</a>
<script>T(() => document.getElementById("dl").click());
setTimeout(() => { throw new Error("probe rtc=" + typeof window.RTCPeerConnection + " frame=" + window.FRAME_RTC); }, 200);</script>`,
        `<script>function T(f) { try { f(); } catch (e) {} }</script>`,
      );
      const form = doc(
        `<form id=f action="http://127.0.0.1:${port}/form" method="post"><input name=a value=b></form><script>document.getElementById("f").submit()</script>`,
      );
      // A download Chromium cannot keep (another origin) is a navigation.
      const download = doc(
        `<a id=a download="kith-download.txt" href="http://127.0.0.1:${port}/download">d</a><script>document.getElementById("a").click()</script>`,
      );
      const later = (code: string) =>
        doc(`<p>x</p><script>setTimeout(() => { ${code} }, 300)</script>`);
      const fileNav = later(`location.href = "file:///etc/hostname"`);
      const blobNav = later(
        `location.href = URL.createObjectURL(new Blob(["<p>x</p>"], { type: "text/html" }))`,
      );
      const httpNav = later(`location.href = "http://127.0.0.1:${port}/nav"`);

      const hostileResult = await render(hostile);
      const formResult = await render(form);
      const downloadResult = await render(download);
      const fileResult = await render(fileNav);
      const blobResult = await render(blobNav);
      const httpResult = await render(httpNav);
      await new Promise((r) => setTimeout(r, 500));

      expect(hits).toEqual([]);
      expect(packets).toEqual([]);
      expect(hostileResult.outcome.stopped).toBeNull();
      expect(hostileResult.outcome.views).toHaveLength(3);
      const probe = hostileResult.outcome.scriptErrors.find((e) =>
        e.message.includes("probe rtc="),
      );
      expect(probe?.message).toContain("rtc=undefined");
      const formStop = formResult.outcome.stopped;
      expect(formStop === null || formStop.reason === "navigated").toBe(true);
      const dl = downloadResult.outcome.stopped;
      expect(dl === null || dl.reason === "navigated").toBe(true);
      expect(blobResult.outcome.stopped?.reason).toBe("navigated");
      expect(httpResult.outcome.stopped?.reason).toBe("navigated");
      const file = fileResult.outcome.stopped;
      expect(file === null || file.reason === "navigated").toBe(true);
      console.log(
        `file: navigation ${file === null ? "blocked by Chromium (stopped: null)" : "caught as navigated"}; ` +
          `${probe?.message}; form stopped: ${JSON.stringify(formStop)}; download stopped: ${JSON.stringify(dl)}; LAN address ${lan ? "tested" : "none, WebRTC part skipped"}`,
      );
      // No download reached any renderer's folder (Chromium's home is in it).
      for (const dir of dirs) {
        const files = readdirSync(dir, { recursive: true }).map(String);
        expect(files.filter((name) => name.includes("kith-download"))).toEqual([]);
      }
    } finally {
      server.close();
      udp.close();
    }
  }, 90_000);

  it("pictures are JPEGs 360 and 1200 px wide; the thumbnail is 320×200 and at most 64 KB", async () => {
    const tall = doc(
      `${Array.from({ length: 60 }, (_, i) => `<p style="background:hsl(${i * 6} 70% 60%)">Paragraph ${i} with some text to fill the line.</p>`).join("")}<section id=end><h2>End</h2>${"<p>tail</p>".repeat(30)}</section>`,
    );
    const result = await render(tall, { pictures: { from: null }, thumbnail: true });
    expect(result.pictures).not.toBeNull();
    expect(jpegSize(result.pictures!.phone)).toEqual({
      width: 360,
      height: RENDER_LIMITS.phonePictureHeight,
    });
    expect(jpegSize(result.pictures!.desktop)).toEqual({
      width: 1200,
      height: RENDER_LIMITS.desktopPictureHeight,
    });
    expect(result.thumbnail).not.toBeNull();
    expect(jpegSize(result.thumbnail!)).toEqual({ width: 320, height: 200 });
    expect(result.thumbnail!.length).toBeLessThanOrEqual(RENDER_LIMITS.thumbnailMaxBytes);

    const fromEnd = await render(tall, { pictures: { from: "end" } });
    const phone = jpegSize(fromEnd.pictures!.phone);
    expect(phone.width).toBe(360);
    expect(phone.height).toBeLessThan(RENDER_LIMITS.phonePictureHeight);
  }, 30_000);

  it("after the browser is killed, the next render starts a new one", async () => {
    const own = another();
    expect((await own.status()).available).toBe(true);
    const pid = own.browserPid;
    expect(pid).not.toBeNull();
    const inFlight = own.render({ html: doc(`<p>x</p>`), libraries: BUILT_IN_RELEASES });
    await new Promise((r) => setTimeout(r, 700));
    process.kill(pid as number, "SIGKILL");
    await expect(inFlight).rejects.toBeInstanceOf(RenderFailure);
    const next = await own.render({ html: doc(`<p>again</p>`), libraries: BUILT_IN_RELEASES });
    expect(next?.outcome.views).toHaveLength(3);
    expect(own.browserPid).not.toBe(pid);
  }, 60_000);

  it("after idleMs the browser closes, and the next render opens it again", async () => {
    const own = another({ idleMs: 200 });
    await render(doc(`<p>x</p>`), {}, own);
    expect(own.browserPid).not.toBeNull();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(own.browserPid).toBeNull();
    const again = await render(doc(`<p>again</p>`), {}, own);
    expect(again.outcome.views).toHaveLength(3);
  }, 30_000);

  it("asking for the status does not keep an idle browser open", async () => {
    const own = another({ idleMs: 400 });
    await render(doc(`<p>x</p>`), {}, own);
    expect(own.browserPid).not.toBeNull();
    const launches = own.launchAttempts;
    for (let i = 0; i < 8; i += 1) {
      expect((await own.status()).available).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(own.browserPid).toBeNull();
    expect((await own.status()).available).toBe(true);
    expect(own.browserPid).toBeNull();
    expect(own.launchAttempts).toBe(launches);
  }, 30_000);
});
