/**
 * The page renderer's own process: it holds Kith's Chromium (through playwright-core) and renders
 * pages for page-renderer.ts, which forks it. A page can make Playwright hold a lot of memory (it
 * keeps each page's last 200 errors and console messages whole), so that memory is here, under
 * this process's own heap limit, and never in Kith's server. If a page exhausts it, this process
 * dies and that page is refused; Kith carries on.
 *
 * Each view loads the page the way the user's browser gets it from the page server, but from no
 * server and no file: the document is served to a fresh browser context by interception, and every
 * other request, WebSocket, WebRTC and navigation away is blocked. The measurement runs in an
 * isolated world, so the page cannot change what it reports.
 *
 * Runs under Node's own type stripping: no local imports at run time (what it needs from Kith comes
 * in the launch message), types only by import type. Kith's server also imports it by value (the
 * protocol's WORKER_FLAG, and measuredWhenAll in tests): importing it has no side effect; it
 * answers on the channel only when forked with WORKER_FLAG.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, Page, Route } from "playwright-core";
import type { RenderOutcome, RenderView, ViewMeasurement } from "./page-render-report.js";

// ---- The protocol (page-renderer.ts is the other side) ----

/** What Kith gives the worker once, with the launch. */
export interface WorkerConfig {
  home: string;
  executablePath: string | null;
  views: readonly RenderView[];
  /** The page server's policy for a page (pagePolicy). */
  policy: string;
  measureScript: string;
  timeoutMs: number;
  settleMs: number;
  limits: {
    viewportHeight: number;
    phonePictureHeight: number;
    desktopPictureHeight: number;
    pictureQuality: number;
    thumbnail: {
      clip: { x: number; y: number; width: number; height: number };
      width: number;
      height: number;
      quality: number;
      fallbackQuality: number;
    };
    thumbnailMaxBytes: number;
  };
}

export type WorkerRequest =
  | { id: number; kind: "launch"; config: WorkerConfig }
  | {
      id: number;
      kind: "render";
      /** With its libraries inserted. */
      html: string;
      pictures: { from: string | null } | null;
      thumbnail: boolean;
    }
  | { id: number; kind: "thumbnail"; html: string }
  | { id: number; kind: "close" };

/** Pictures are JPEG, base64: a few hundred KB at most, so the channel carries them as text. */
export interface WorkerRenderValue {
  outcome: RenderOutcome;
  pictures: { phone: string; desktop: string } | null;
  thumbnail: string | null;
}

/** The answer to the request with that id. */
export type WorkerReply =
  | { id: number; ok: true; value: unknown }
  /** "gone": Chromium went away; "unavailable": it would not start; "failed": the worker's error. */
  | { id: number; ok: false; error: "gone" | "unavailable" | "failed"; message: string };

/**
 * Unasked: a log line, or "measured": every view of render `id` was measured (none stopped), so
 * only Kith's own work (pictures, cleanup) is left.
 */
export type WorkerEvent =
  | { kind: "log"; message: string; meta: Record<string, unknown> }
  | { kind: "measured"; id: number };

export type WorkerMessage = WorkerReply | WorkerEvent;

// ---- The renderer ----

/** Kith forks the worker with this argument; only then does the module answer on the channel. */
export const WORKER_FLAG = "--kith-render-worker";
/** The page's own address in the renderer: never resolved, only intercepted. */
const RENDER_ORIGIN = "http://page.kith-render.invalid/";
const NOT_INSTALLED = "Chromium is not installed.";
/** Deleted before any page script runs; the launch flag also keeps WebRTC off the network. */
const NO_WEBRTC = `delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;`;
/** Page errors kept per view, and the length each is cut to; the rest are only counted. */
const MAX_ERRORS_PER_VIEW = 20;
const MAX_ERROR_CHARS = 1_000;
/** How long a failing view waits for the browser's disconnect before blaming the page. */
const DISCONNECT_GRACE_MS = 1_000;
/** Marks, in scriptErrors, an error from the measurement itself (page-render-report.ts). */
const MEASURE_ERROR_PREFIX = "kith-measure: ";

type StopReason = "timeout" | "crash" | "navigated";

interface ViewWork {
  view: RenderView;
  measure: boolean;
  /** When the view is measured (true) or stopped or failed (false); only the first call counts. */
  measured?: (measured: boolean) => void;
  /** Section id or null (from the top); undefined: no picture. */
  pictureFrom?: string | null;
  pictureHeight?: number;
  thumbnailClip?: boolean;
}

interface ViewResult {
  view: RenderView;
  measurement: ViewMeasurement | null;
  errors: string[];
  stopped: StopReason | null;
  /** Page errors past MAX_ERRORS_PER_VIEW, counted and not kept. */
  moreErrors: number;
  /** Undefined: not asked; null: asked and none. */
  picture?: Buffer | null;
  thumbnailSource?: Buffer | null;
}

class Gone extends Error {}
class Unavailable extends Error {}

let config: WorkerConfig | null = null;
let browser: Browser | null = null;
let gone = false;
let lose: () => void = () => {};
const lost = new Promise<void>((resolve) => {
  lose = resolve;
});
let active = 0;

/**
 * One callback per view, each counted once: `signal` runs when every view was measured, and never
 * when one stopped (its time limit, a crash, a navigation away), which is the page's doing.
 */
export function measuredWhenAll(
  views: number,
  signal: () => void,
): Array<(measured: boolean) => void> {
  let left = views;
  let spoiled = false;
  return Array.from({ length: views }, () => {
    let done = false;
    return (measured: boolean) => {
      if (done) return;
      done = true;
      if (!measured) spoiled = true;
      left -= 1;
      if (left === 0 && !spoiled) signal();
    };
  });
}

/** The URL is on the page's own scheme and host (a blob: URL of that origin is not). */
function ownOrigin(url: string): boolean {
  try {
    const at = new URL(url);
    const own = new URL(RENDER_ORIGIN);
    return at.protocol === own.protocol && at.host === own.host;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firstLine(error: unknown): string {
  return (
    message(error)
      .split("\n")
      .find((line) => line.trim() !== "") ?? ""
  )
    .trim()
    .slice(0, 200);
}

/** Resolves once the message is handed to the channel, so exiting after it loses nothing. */
function send(reply: WorkerMessage): Promise<void> {
  return new Promise((resolve) => {
    if (!process.send) return resolve();
    process.send(reply, undefined, undefined, () => resolve());
  });
}

function log(text: string, meta: Record<string, unknown>): void {
  void send({ kind: "log", message: text, meta });
}

async function launch(given: WorkerConfig): Promise<{ pid: number | null }> {
  config = given;
  let chromium: typeof import("playwright-core").chromium;
  try {
    ({ chromium } = await import("playwright-core"));
  } catch {
    throw new Unavailable(NOT_INSTALLED);
  }
  try {
    mkdirSync(given.home, { recursive: true, mode: 0o700 });
    chmodSync(given.home, 0o700);
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      timeout: 30_000,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      // Only what Chromium needs: Kith's own environment holds provider keys.
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        LANG: process.env.LANG ?? "C.UTF-8",
        HOME: given.home,
        XDG_CONFIG_HOME: join(given.home, ".config"),
        XDG_CACHE_HOME: join(given.home, ".cache"),
        TZ: "UTC",
      },
      ...(given.executablePath ? { executablePath: given.executablePath } : {}),
      args: [
        "--proxy-server=http://127.0.0.1:9",
        "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--js-flags=--max-old-space-size=512",
      ],
    });
  } catch (error) {
    throw new Unavailable(
      /executable doesn't exist/i.test(message(error))
        ? NOT_INSTALLED
        : `Chromium could not start: ${firstLine(error)}`,
    );
  }
  browser.on("disconnected", () => {
    gone = true;
    lose();
    // Nothing more to do here: the next call gets a new worker. A render in flight answers first.
    if (active === 0) process.exit(0);
  });
  return { pid: await browserPid(browser) };
}

function ready(): { browser: Browser; config: WorkerConfig } {
  if (!browser || !config) throw new Error("the renderer was not launched");
  if (gone) throw new Gone("Chromium went away");
  return { browser, config };
}

async function render(
  id: number,
  html: string,
  pictures: { from: string | null } | null,
  thumbnail: boolean,
): Promise<WorkerRenderValue> {
  const { browser: open, config: given } = ready();
  const { limits } = given;
  const measured = measuredWhenAll(given.views.length, () => void send({ kind: "measured", id }));
  const works: ViewWork[] = given.views.map((view, index) => ({
    view,
    measure: true,
    measured: measured[index],
    ...(pictures && view.scheme === "light"
      ? {
          pictureFrom: pictures.from,
          pictureHeight:
            view.width === 360 ? limits.phonePictureHeight : limits.desktopPictureHeight,
        }
      : {}),
    ...(thumbnail && view.width === 1200 && view.scheme === "light" ? { thumbnailClip: true } : {}),
  }));
  const results = await Promise.all(works.map((work) => runView(open, given, html, work)));
  // A tab that crashed or a view that failed may be the browser going away: then it is Kith's
  // failure, not the page's.
  const suspect = results.some(
    (result) =>
      result.stopped === "crash" ||
      result.errors.some((error) => error.startsWith(MEASURE_ERROR_PREFIX)),
  );
  if (gone || (suspect && !(await alive(open)))) throw new Gone("Chromium went away");

  const outcome: RenderOutcome = { views: [], scriptErrors: [], stopped: null };
  let more = 0;
  for (const result of results) {
    if (result.measurement) outcome.views.push(result.measurement);
    for (const error of result.errors) {
      outcome.scriptErrors.push({ view: result.view, message: error });
    }
    more += result.moreErrors;
    if (result.stopped && !outcome.stopped) {
      outcome.stopped = { view: result.view, reason: result.stopped };
    }
  }
  if (more > 0) outcome.moreScriptErrors = more;
  const phone = results.find((r) => r.view.width === 360 && r.view.scheme === "light")?.picture;
  const wide = results.find((r) => r.view.width === 1200 && r.view.scheme === "light");
  const source = wide?.thumbnailSource;
  const small = source ? await downscale(open, given, source).catch(() => null) : null;
  return {
    outcome,
    pictures:
      phone && wide?.picture
        ? { phone: phone.toString("base64"), desktop: wide.picture.toString("base64") }
        : null,
    thumbnail: small ? small.toString("base64") : null,
  };
}

async function thumbnailOnly(html: string): Promise<string | null> {
  const { browser: open, config: given } = ready();
  const view = given.views.find((v) => v.width === 1200 && v.scheme === "light");
  if (!view) return null;
  const result = await runView(open, given, html, { view, measure: false, thumbnailClip: true });
  if (result.stopped || !result.thumbnailSource) return null;
  const small = await downscale(open, given, result.thumbnailSource);
  return small ? small.toString("base64") : null;
}

/**
 * One view in its own context. It stops at once on timeout, a crashed tab or a navigation away;
 * otherwise it waits for the page to settle, measures it in an isolated world, and takes the
 * pictures asked for.
 */
async function runView(
  open: Browser,
  given: WorkerConfig,
  html: string,
  work: ViewWork,
): Promise<ViewResult> {
  const result: ViewResult = {
    view: work.view,
    measurement: null,
    errors: [],
    stopped: null,
    moreErrors: 0,
  };
  let context: BrowserContext | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stop: (reason: StopReason) => void = () => {};
  const stopped = new Promise<StopReason>((resolve) => {
    stop = (reason) => {
      if (result.stopped) return;
      result.stopped = reason;
      work.measured?.(false);
      resolve(reason);
      void context?.close().catch(() => {});
    };
  });
  try {
    context = await open.newContext({
      viewport: { width: work.view.width, height: given.limits.viewportHeight },
      colorScheme: work.view.scheme,
      serviceWorkers: "block",
      acceptDownloads: false,
      permissions: [],
      locale: "en-US",
      timezoneId: "UTC",
      deviceScaleFactor: 1,
    });
    await context.addInitScript({ content: NO_WEBRTC });
    await context.routeWebSocket(/.*/, (ws) => ws.close());
    let main: Page | null = null;
    // Pop-ups are closed (the policy's sandbox already refuses them).
    context.on("page", (other) => {
      if (main && other !== main) void other.close().catch(() => {});
    });
    const page: Page = await context.newPage();
    main = page;
    let served = false;
    await context.route("**/*", (route: Route) => {
      const request = route.request();
      let mainNavigation = false;
      try {
        mainNavigation = request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {
        // No frame (a service worker's request, or one made before its frame): not the page's.
      }
      if (mainNavigation && !served && request.url() === RENDER_ORIGIN) {
        served = true;
        return route
          .fulfill({
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "x-content-type-options": "nosniff",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
              "content-security-policy": given.policy,
            },
            body: Buffer.from(html, "utf8"),
          })
          .catch((error: unknown) => {
            log("The page renderer could not serve the page", { error: message(error) });
          });
      }
      if (mainNavigation) stop("navigated");
      return route.abort("blockedbyclient").catch(() => {});
    });
    // blob:, data: and about:blank never reach the route. A change of the URL within the
    // document (a #fragment, history.pushState or replaceState) keeps the page's own scheme and
    // host and is not a navigation away; a new document of that origin is caught by the route
    // above, as a second main-frame navigation request.
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() && !ownOrigin(frame.url())) stop("navigated");
    });
    page.on("crash", () => stop("crash"));
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => {}));
    // Bounded: a page may throw without end, and with long messages.
    page.on("pageerror", (error) => {
      if (result.stopped) return;
      if (result.errors.length >= MAX_ERRORS_PER_VIEW) result.moreErrors += 1;
      else result.errors.push(error.message.slice(0, MAX_ERROR_CHARS));
    });
    timer = setTimeout(() => stop("timeout"), given.timeoutMs);

    const steps = viewSteps(page, context, given, work, result);
    steps.catch(() => {});
    await Promise.race([steps, stopped]);
    return result;
  } catch (error) {
    if (result.stopped) return result;
    if (gone || !(await alive(open))) throw new Gone("Chromium went away");
    throw error;
  } finally {
    work.measured?.(false);
    if (timer) clearTimeout(timer);
    if (context) await Promise.race([context.close().catch(() => {}), delay(5_000)]);
  }
}

/** The page-driven part of a view: load, settle, measure, pictures. */
async function viewSteps(
  page: Page,
  context: BrowserContext,
  given: WorkerConfig,
  work: ViewWork,
  result: ViewResult,
): Promise<void> {
  const live = () => !result.stopped;
  try {
    await page.goto(RENDER_ORIGIN, { waitUntil: "load", timeout: 0 });
    const world = async <T>(expression: string): Promise<T> =>
      isolatedEvaluate<T>(context, page, expression);
    await world("document.fonts.ready.then(() => true)");
    await delay(given.settleMs);
    if (!live()) return;
    await world(
      "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
    );
    if (work.measure) {
      const measured = await world<Omit<ViewMeasurement, "view">>(given.measureScript);
      if (!live()) return;
      result.measurement = { ...measured, view: work.view };
    }
  } catch (error) {
    if (live()) result.errors.push(`${MEASURE_ERROR_PREFIX}${message(error)}`);
    return;
  } finally {
    work.measured?.(live());
  }
  if (work.pictureFrom !== undefined && work.pictureHeight !== undefined) {
    result.picture = null;
    try {
      const place = await isolatedEvaluate<{ y: number; height: number }>(
        context,
        page,
        `(() => {
          const id = ${JSON.stringify(work.pictureFrom)};
          const section = id === null ? null : document.getElementById(id);
          const root = document.documentElement;
          const body = document.body;
          const y = section ? Math.max(0, Math.floor(section.getBoundingClientRect().top + scrollY)) : 0;
          // The root's scrollHeight is never below the viewport; a shorter document is as tall as
          // its boxes.
          const scrolled = root ? root.scrollHeight : 0;
          const boxes = Math.max(root ? root.getBoundingClientRect().height : 0, body ? body.scrollHeight : 0);
          return { y, height: Math.ceil(scrolled > innerHeight ? scrolled : Math.min(scrolled, boxes)) };
        })()`,
      );
      const height = Math.min(work.pictureHeight, place.height - place.y);
      if (height >= 1 && live()) {
        result.picture = await page.screenshot({
          type: "jpeg",
          quality: given.limits.pictureQuality,
          fullPage: true,
          clip: { x: 0, y: place.y, width: work.view.width, height },
        });
      }
    } catch {
      // No picture: it stays null.
    }
  }
  if (work.thumbnailClip) {
    result.thumbnailSource = live()
      ? await page
          .screenshot({ type: "jpeg", quality: 90, clip: given.limits.thumbnail.clip })
          .catch(() => null)
      : null;
  }
}

/** The 1200×750 clip, scaled to 320×200 in a fresh context; null when still too large. */
async function downscale(
  open: Browser,
  given: WorkerConfig,
  source: Buffer,
): Promise<Buffer | null> {
  const { width, height, quality, fallbackQuality } = given.limits.thumbnail;
  const context = await open.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    acceptDownloads: false,
  });
  try {
    await context.route("**/*", (route) => route.abort("blockedbyclient").catch(() => {}));
    const page = await context.newPage();
    await page.setContent(
      `<body style="margin:0"><img src="data:image/jpeg;base64,${source.toString("base64")}" style="display:block;width:${width}px;height:${height}px"></body>`,
      { timeout: 10_000 },
    );
    await page.evaluate("document.images[0].decode()");
    for (const q of [quality, fallbackQuality]) {
      const shot = await page.screenshot({
        type: "jpeg",
        quality: q,
        clip: { x: 0, y: 0, width, height },
        timeout: 10_000,
      });
      if (shot.length <= given.limits.thumbnailMaxBytes) return shot;
    }
    return null;
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Whether the browser is still connected. A crashed tab or a failed step may be the browser
 * dying, so this waits briefly for its disconnect. Only a lost browser is Kith's failure: one
 * that is connected but slow counts against the page.
 */
async function alive(open: Browser): Promise<boolean> {
  if (gone || !open.isConnected()) return false;
  await Promise.race([lost, delay(DISCONNECT_GRACE_MS)]);
  return !gone && open.isConnected();
}

async function browserPid(open: Browser): Promise<number | null> {
  try {
    const session = await open.newBrowserCDPSession();
    const info = (await session.send("SystemInfo.getProcessInfo")) as {
      processInfo: Array<{ type: string; id: number }>;
    };
    await session.detach().catch(() => {});
    return info.processInfo.find((entry) => entry.type === "browser")?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * `expression` evaluated in a new isolated world of the page's main frame: it shares the DOM with
 * the page but not its globals or built-ins, so the page cannot change what it sees. Throws the
 * expression's own exception.
 */
async function isolatedEvaluate<T>(
  context: BrowserContext,
  page: Page,
  expression: string,
): Promise<T> {
  const session = await context.newCDPSession(page);
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    const { executionContextId } = await session.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "kith-measure",
    });
    const evaluated = await session.send("Runtime.evaluate", {
      expression,
      contextId: executionContextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (evaluated.exceptionDetails) {
      const details = evaluated.exceptionDetails;
      throw new Error(details.exception?.description?.split("\n")[0] ?? details.text);
    }
    return evaluated.result.value as T;
  } finally {
    await session.detach().catch(() => {});
  }
}

// ---- The channel ----

async function closeAndExit(): Promise<never> {
  const open = browser;
  browser = null;
  if (open) await Promise.race([open.close().catch(() => {}), delay(5_000)]);
  process.exit(0);
}

async function handle(request: WorkerRequest): Promise<unknown> {
  switch (request.kind) {
    case "launch":
      return launch(request.config);
    case "render":
      return render(request.id, request.html, request.pictures, request.thumbnail);
    case "thumbnail":
      return thumbnailOnly(request.html);
    case "close":
      return closeAndExit();
  }
}

// Only as Kith's forked worker: importing this module (its types, a test) does nothing, even in a
// process that has a channel of its own.
if (process.send && process.argv.includes(WORKER_FLAG)) {
  process.on("message", (request: WorkerRequest) => {
    active += 1;
    void handle(request)
      .then(
        (value) => send({ id: request.id, ok: true, value }),
        (error: unknown) =>
          send({
            id: request.id,
            ok: false,
            error:
              error instanceof Gone
                ? "gone"
                : error instanceof Unavailable
                  ? "unavailable"
                  : "failed",
            message: error instanceof Unavailable ? error.message : firstLine(error),
          }),
      )
      .finally(() => {
        active -= 1;
        if (gone && active === 0) process.exit(0);
      });
  });
  // Kith went away: so does its browser.
  process.on("disconnect", () => void closeAndExit());
  // Forked in Kith's process group: Ctrl-C in Kith's terminal (and a SIGTERM sent to the group)
  // reaches this process too, and would end it, with a render in flight blamed on its page,
  // before Kith closes it in order. Kith's own close, or its channel closing, ends it.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {});
}
