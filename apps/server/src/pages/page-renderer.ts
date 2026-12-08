/**
 * The page renderer: Kith's own Chromium (through playwright-core), optional. It loads a page the
 * way the user's browser gets it from the page server (libraries in place of their markers, the
 * page server's content security policy), with every request blocked, and measures it in an
 * isolated world (page-render-worker.ts, where Chromium and Playwright run, in their own process).
 * One renderer per Kith process, launched on demand, with Chromium's own sandbox required; closed
 * when idle. Without Chromium, Kith works and rules 6 to 8 are not checked.
 */
import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PageRendererStatus } from "@kith/contracts";
import type { Logger } from "../logger.js";
import { ownFile } from "../util/own-file.js";
import { type LibraryRelease, withLibraries } from "./page-libraries.js";
import { MEASURE_SCRIPT } from "./page-measure.js";
import { RENDER_VIEWS, type RenderOutcome } from "./page-render-report.js";
import {
  WORKER_FLAG,
  type WorkerConfig,
  type WorkerMessage,
  type WorkerRenderValue,
  type WorkerReply,
  type WorkerRequest,
} from "./page-render-worker.js";
import { pagePolicy } from "./page-server.js";

/**
 * A card thumbnail, or why there is none: `pageFault` when its own render failed (it crashed or
 * stalled the worker alone, or no picture of it could be made); false when it was not the page's
 * doing (no renderer, Kith discarded the worker, another page took it down with this one in it).
 */
export type ThumbnailResult = { jpeg: Buffer } | { jpeg: null; pageFault: boolean };

export interface RenderRequest {
  /** As stored: markers, no frame script. */
  html: string;
  libraries: readonly LibraryRelease[];
  /** Pictures for the agent, from the top or from the top of this section; omitted: none. */
  pictures?: { from: string | null };
  /** Also a card thumbnail, from the 1200 px light view. */
  thumbnail?: boolean;
}

export interface RenderResult {
  outcome: RenderOutcome;
  /** JPEG. */
  pictures: { phone: Buffer; desktop: Buffer } | null;
  /** JPEG 320×200, at most RENDER_LIMITS.thumbnailMaxBytes. */
  thumbnail: Buffer | null;
}

/** Kith's browser failed (not the page): it would not start, or it went away mid-render. */
export class RenderFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderFailure";
  }
}

export interface PageRenderer {
  status(): Promise<PageRendererStatus>;
  /**
   * null: no renderer (not installed, could not start, turned off, closed). Rejects only with
   * RenderFailure.
   */
  render(request: RenderRequest): Promise<RenderResult | null>;
  /**
   * A card thumbnail alone (one view, low priority). Never rejects. `load` is called inside the
   * queue slot, so a waiting job holds no HTML.
   */
  thumbnail(
    load: () => { html: string; libraries: readonly LibraryRelease[] },
  ): Promise<ThumbnailResult>;
  /**
   * True when a render now would surely give null (turned off, closed, or a failed launch that
   * still answers), without launching anything; false when not known.
   */
  knownUnavailable(): boolean;
  close(): Promise<void>;
}

export const NO_RENDERER: PageRenderer = {
  status: async () => ({ available: false, detail: "Turned off (KITH_PAGE_RENDERER=off)." }),
  render: async () => null,
  thumbnail: async () => ({ jpeg: null, pageFault: false }),
  knownUnavailable: () => true,
  close: async () => {},
};

export const RENDER_LIMITS = {
  timeoutMs: 15_000,
  settleMs: 1_500,
  viewportHeight: 800,
  phonePictureHeight: 1_400,
  desktopPictureHeight: 1_200,
  pictureQuality: 75,
  // Of the 1200×800 light view.
  thumbnail: {
    clip: { x: 0, y: 0, width: 1200, height: 750 },
    width: 320,
    height: 200,
    quality: 70,
    fallbackQuality: 50,
  },
  // Enforced by PageService, which knows the version keys.
  maxWaitingThumbnails: 32,
  thumbnailMaxBytes: 64 * 1024,
  idleMs: 300_000,
  retryLaunchMs: 60_000,
  // The worker said Chromium is not installed: installing it takes `kithcrew install-chromium` or `just setup`, so Kith asks
  // again only after this long (a forked worker that imports playwright-core is not free).
  retryMissingMs: 10 * 60_000,
  concurrency: 2,
} as const;

export interface ChromiumRendererOptions {
  dataDir: string;
  logger?: Logger;
  /** Tests; default: Playwright's. */
  executablePath?: string;
  /** Tests; default Date.now. */
  now?: () => number;
  idleMs?: number;
  timeoutMs?: number;
  settleMs?: number;
  /** Tests: how long a request may take before the worker is killed; default timeoutMs + 15 s. */
  backstopMs?: number;
  /** Tests: a fake worker in place of the forked process. */
  startWorker?: () => RendererChild;
}

/** At most `limit` jobs at once; "agent" jobs start before "thumbnail" jobs. */
export class RenderQueue {
  private running = 0;
  private readonly waiting = { agent: [] as Array<() => void>, thumbnail: [] as Array<() => void> };

  constructor(private readonly limit: number) {}

  async run<T>(priority: "agent" | "thumbnail", job: () => Promise<T>): Promise<T> {
    if (this.running >= this.limit) {
      await new Promise<void>((resolve) => this.waiting[priority].push(resolve));
    } else {
      this.running += 1;
    }
    try {
      return await job();
    } finally {
      // The slot passes straight to the next job, so `running` counts it still.
      const next = this.waiting.agent.shift() ?? this.waiting.thumbnail.shift();
      if (next) next();
      else this.running -= 1;
    }
  }
}

/** The worker's side of the channel, as the server sees it (a forked ChildProcess, or a fake). */
export interface RendererChild {
  readonly pid?: number | undefined;
  /** False once the channel has closed: sending then fails. */
  readonly connected: boolean;
  send(message: WorkerRequest, callback?: (error: Error | null) => void): unknown;
  on(event: "message", listener: (message: WorkerMessage) => void): unknown;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "disconnect", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

const WORKER_ENTRY = fileURLToPath(ownFile(import.meta.url, "./page-render-worker"));
/** The worker's own heap: what a page can make Playwright hold stops here. */
const WORKER_HEAP_MB = 768;
/** Launching Chromium has 30 s in the worker; the worker gets a little more. */
export const LAUNCH_BACKSTOP_MS = 45_000;
/** Past the views' own time limit (thumbnail scaling, closing contexts). */
export const RENDER_BACKSTOP_MARGIN_MS = 15_000;
/** How long the worker has to close Chromium and exit before it is killed. */
const CLOSE_GRACE_MS = 5_000;

/**
 * The worker went away with this request in flight, or before it was sent. Who may have caused it:
 * - "page": it died (crash, out of memory) with only this request in it;
 * - "shared": it died with other requests in it too, so which page did it is not known;
 * - "kith": not a page: Kith discarded the worker (over another request), the channel or the
 *   process failed at the OS level, or the request never reached the worker.
 */
type ExitBlame = "page" | "shared" | "kith";
class WorkerExit extends Error {
  constructor(
    why: string,
    readonly blame: ExitBlame,
  ) {
    super(why);
  }
}
/**
 * The worker did not answer this request in time and was killed: "page" when it was alone in the
 * worker, "shared" when others were in flight (they may have held it up). `measured`: every view
 * had already been measured (only pictures and cleanup were left), so the slowness was Kith's.
 */
class WorkerTimeout extends WorkerExit {
  constructor(
    blame: "page" | "shared",
    readonly measured: boolean,
  ) {
    super("timed out", blame);
  }
}

interface Pending {
  resolve: (reply: WorkerReply) => void;
  reject: (error: Error) => void;
  /** The worker said every view is measured. */
  measured: boolean;
}

interface Worker {
  child: RendererChild;
  pending: Map<number, Pending>;
  /** Chromium's process id, once launched. */
  pid: number | null;
  /** The channel is closed (or the worker exited): nothing more can be asked of it. */
  exited: boolean;
  /** Resolves when the process exits, or would never start. */
  exit: Promise<void>;
  /** The end of the worker's stderr, for the log when it dies. */
  stderr: string;
  /** Resolves when its stderr has closed (at once without one). */
  stderrClosed: Promise<void>;
  /** How it exited ("exit 1", "exit SIGKILL"), once it has. */
  exitedWith: string | null;
}

const NOT_INSTALLED = "Chromium is not installed.";

/** Where Playwright keeps its browsers: the worker's HOME is not the user's, so it is told. */
function browsersPath(): string {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ms-playwright");
  }
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ms-playwright");
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split("\n").find((line) => line.trim() !== "") ?? "").trim().slice(0, 200);
}

/** The last line of a process's output that says something, cut to 200 characters. */
function lastLine(text: string): string {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return (lines.at(-1) ?? "").trim().slice(0, 200);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The page stopped the render: it took the worker down, or held it past the time limit. */
function stoppedOutcome(reason: "renderer" | "timeout"): RenderResult {
  return {
    outcome: { views: [], scriptErrors: [], stopped: { view: RENDER_VIEWS[0], reason } },
    pictures: null,
    thumbnail: null,
  };
}

/**
 * Jobs share the worker; a solo job has it alone (no other job in it while it runs). Waiting solo
 * jobs go before new shared ones.
 */
class WorkerLock {
  private shared = 0;
  private solo = false;
  private readonly waitingSolo: Array<() => void> = [];
  private readonly waitingShared: Array<() => void> = [];

  async acquire(mode: "shared" | "solo"): Promise<() => void> {
    if (mode === "shared") {
      if (this.solo || this.waitingSolo.length > 0) {
        await new Promise<void>((resolve) => this.waitingShared.push(resolve));
      } else {
        this.shared += 1;
      }
      return () => {
        this.shared -= 1;
        this.next();
      };
    }
    if (this.solo || this.shared > 0) {
      await new Promise<void>((resolve) => this.waitingSolo.push(resolve));
    } else {
      this.solo = true;
    }
    return () => {
      this.solo = false;
      this.next();
    };
  }

  /** Hands the worker on: a waiting solo job first, else every waiting shared job. */
  private next(): void {
    if (this.solo) return;
    if (this.waitingSolo.length > 0) {
      if (this.shared > 0) return;
      this.solo = true;
      this.waitingSolo.shift()?.();
      return;
    }
    for (const resolve of this.waitingShared.splice(0)) {
      this.shared += 1;
      resolve();
    }
  }
}

/** A render to try again alone, in a new worker (a shared try only). */
const RETRY = Symbol("retry alone");

/**
 * Kith's side of the renderer. Chromium and Playwright run in a worker process
 * (page-render-worker.ts) with its own heap limit, so a page cannot exhaust Kith's memory. The
 * queue, the time limit and the lifecycle are here: the worker starts on demand, is stopped when
 * idle (it closes Chromium and exits), and is killed when it does not answer in time. When it dies
 * with several renders in it, each is tried again alone, so only the page that took it down is
 * refused.
 */
export class ChromiumRenderer implements PageRenderer {
  private readonly queue = new RenderQueue(RENDER_LIMITS.concurrency);
  private readonly lock = new WorkerLock();
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly timeoutMs: number;
  private readonly settleMs: number;
  private readonly backstopMs: number;
  private worker: Worker | null = null;
  private starting: Promise<Worker | null> | null = null;
  /**
   * The last failed launch, answered for `retryMs`; `missing`: the configured executable was not
   * there (no worker was started; checked again on each call).
   */
  private failure: { detail: string; at: number; retryMs: number; missing?: true } | null = null;
  /** Chromium launched since the last failure. */
  private launched = false;
  private attempts = 0;
  private active = 0;
  private nextId = 1;
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly options: ChromiumRendererOptions;

  constructor(options: ChromiumRendererOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.idleMs = options.idleMs ?? RENDER_LIMITS.idleMs;
    this.timeoutMs = options.timeoutMs ?? RENDER_LIMITS.timeoutMs;
    this.settleMs = options.settleMs ?? RENDER_LIMITS.settleMs;
    this.backstopMs = options.backstopMs ?? this.timeoutMs + RENDER_BACKSTOP_MARGIN_MS;
  }

  /** How many times Chromium was launched (tests). */
  get launchAttempts(): number {
    return this.attempts;
  }

  /** Chromium's process id, or null when none runs (tests). */
  get browserPid(): number | null {
    return this.worker && !this.worker.exited ? this.worker.pid : null;
  }

  /** The worker's process id, or null when none runs (tests). */
  get workerPid(): number | null {
    return this.worker && !this.worker.exited ? (this.worker.child.pid ?? null) : null;
  }

  /**
   * From what is known, without keeping the browser open: a running browser, or one that ran
   * since the last failed launch, is available; a failed launch answers for 60 s. Chromium is
   * launched only when nothing is known (never tried, or the failure is older than 60 s).
   */
  async status(): Promise<PageRendererStatus> {
    if (this.closed) return { available: false, detail: null };
    if (this.worker && !this.worker.exited) return { available: true, detail: null };
    if (!this.starting) {
      const recent = this.recentFailure();
      if (recent !== null) return { available: false, detail: recent };
      if (!this.failure && this.launched) return { available: true, detail: null };
    }
    const worker = await this.ensure();
    // A browser launched for the status alone closes when idle, like one a job used.
    if (worker && this.active === 0 && !this.idleTimer) this.scheduleIdle();
    return worker
      ? { available: true, detail: null }
      : { available: false, detail: this.failure?.detail ?? null };
  }

  knownUnavailable(): boolean {
    if (this.closed) return true;
    if (this.starting || (this.worker && !this.worker.exited)) return false;
    return !this.installed() || this.recentFailure() !== null;
  }

  /**
   * A Chromium executable Kith was configured with is there; true without one (the worker finds
   * Playwright's own, and says when it is not installed).
   */
  private installed(): boolean {
    return !this.options.executablePath || existsSync(this.options.executablePath);
  }

  async render(request: RenderRequest): Promise<RenderResult | null> {
    if (this.closed) return null;
    try {
      return await this.queue.run("agent", async () => {
        const html = withLibraries(request.html, request.libraries);
        const first = await this.attempt(request, html, "shared");
        return first === RETRY ? this.attempt(request, html, "solo") : first;
      });
    } catch (error) {
      if (error instanceof RenderFailure) throw error;
      this.options.logger?.warn("The page renderer failed", { error: firstLine(error) });
      throw new RenderFailure(`the renderer failed: ${firstLine(error)}`);
    }
  }

  /**
   * One try of a render. A shared try answers RETRY when the worker went away for a reason that
   * may not be this page's: it died with other renders in it, or Kith discarded it, an OS error
   * closed it, or the request never reached it. A solo try never answers RETRY: a page that takes
   * down the worker alone is refused, and anything else is Kith's failure.
   */
  private attempt(request: RenderRequest, html: string, mode: "solo"): Promise<RenderResult | null>;
  private attempt(
    request: RenderRequest,
    html: string,
    mode: "shared",
  ): Promise<RenderResult | typeof RETRY | null>;
  private attempt(
    request: RenderRequest,
    html: string,
    mode: "shared" | "solo",
  ): Promise<RenderResult | typeof RETRY | null> {
    return this.withWorker(mode, async (worker) => {
      let reply: WorkerReply;
      try {
        reply = await this.request(
          worker,
          {
            id: 0,
            kind: "render",
            html,
            pictures: request.pictures ?? null,
            thumbnail: request.thumbnail === true,
          },
          this.backstopMs,
        );
      } catch (error) {
        if (!(error instanceof WorkerExit)) throw error;
        // Kith is shutting down, or the views were done and only Kith's own work was late.
        if (this.closed) throw new RenderFailure("Kith closed its renderer during the render");
        if (error instanceof WorkerTimeout && error.measured) {
          throw new RenderFailure("the renderer took too long after measuring the page");
        }
        // Not the page's doing (Kith discarded the worker, an OS error, never sent): once more,
        // in a new worker; then it is Kith's failure, never the page's.
        if (error.blame === "kith") {
          if (mode === "shared") return RETRY;
          throw new RenderFailure(`the renderer process went away (${error.message})`);
        }
        // Several renders were in the worker: which page did it is not known. Try again alone.
        if (error.blame === "shared" && mode === "shared") return RETRY;
        if (error instanceof WorkerTimeout) return stoppedOutcome("timeout");
        // The page took the worker down (memory, a crash).
        this.options.logger?.warn("The page renderer stopped during a render", {
          error: error.message,
          stderr: worker.stderr.slice(-1_000),
        });
        return stoppedOutcome("renderer");
      }
      if (!reply.ok) {
        this.discard(worker);
        if (reply.error === "gone") throw new RenderFailure("Chromium went away during the render");
        throw new Error(reply.message);
      }
      const value = reply.value as WorkerRenderValue;
      return {
        outcome: value.outcome,
        pictures: value.pictures
          ? {
              phone: Buffer.from(value.pictures.phone, "base64"),
              desktop: Buffer.from(value.pictures.desktop, "base64"),
            }
          : null,
        thumbnail: value.thumbnail ? Buffer.from(value.thumbnail, "base64") : null,
      };
    });
  }

  async thumbnail(
    load: () => { html: string; libraries: readonly LibraryRelease[] },
  ): Promise<ThumbnailResult> {
    const none = (pageFault: boolean): ThumbnailResult => ({ jpeg: null, pageFault });
    if (this.closed) return none(false);
    try {
      const result = await this.queue.run("thumbnail", () =>
        this.withWorker("shared", async (worker): Promise<ThumbnailResult> => {
          const { html, libraries } = load();
          let reply: WorkerReply;
          try {
            reply = await this.request(
              worker,
              { id: 0, kind: "thumbnail", html: withLibraries(html, libraries) },
              this.backstopMs,
            );
          } catch (error) {
            // Alone in the worker when it died or stalled: the page's. With others in it, or
            // discarded by Kith: not known to be the page's, so it may be tried again later.
            return none(error instanceof WorkerExit && error.blame === "page" && !this.closed);
          }
          if (!reply.ok) {
            if (reply.error === "gone") this.discard(worker);
            return none(false);
          }
          // No picture: the view stopped (the page's time limit, a crash, a navigation away), or
          // the picture of it could not be made small enough.
          return typeof reply.value === "string"
            ? { jpeg: Buffer.from(reply.value, "base64") }
            : none(true);
        }),
      );
      return result ?? none(false);
    } catch {
      return none(false);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearIdle();
    const worker = this.worker ?? (await this.starting?.catch(() => null)) ?? null;
    this.worker = null;
    if (worker) await this.stop(worker);
  }

  // ---- The worker ----

  /**
   * Runs `job` with a worker whose Chromium is up, starting one first if needed; null when there
   * is none. "solo": no other job is in the worker meanwhile. The idle timer counts from the end
   * of the last job.
   */
  private async withWorker<T>(
    mode: "shared" | "solo",
    job: (worker: Worker) => Promise<T>,
  ): Promise<T | null> {
    this.active += 1;
    this.clearIdle();
    const release = await this.lock.acquire(mode);
    try {
      const worker = await this.ensure();
      if (!worker || this.closed) return null;
      return await job(worker);
    } finally {
      release();
      this.active -= 1;
      if (this.active === 0) this.scheduleIdle();
    }
  }

  private scheduleIdle(): void {
    this.clearIdle();
    if (!this.worker || this.closed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const idle = this.worker;
      this.worker = null;
      if (idle) void this.stop(idle);
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private ensure(): Promise<Worker | null> {
    if (this.worker && !this.worker.exited) return Promise.resolve(this.worker);
    if (this.starting) return this.starting;
    // The configured executable is not there: no worker is started (it would only find that
    // out). Checked on each call, so one put there meanwhile is used at once.
    if (!this.installed()) {
      if (!this.failure?.missing) {
        this.failure = { detail: NOT_INSTALLED, at: this.now(), retryMs: 0, missing: true };
        this.launched = false;
        this.options.logger?.warn("The page renderer is not available", { detail: NOT_INSTALLED });
      }
      return Promise.resolve(null);
    }
    if (this.recentFailure() !== null) return Promise.resolve(null);
    this.starting = this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** A new worker with Chromium launched in it; null (the failure kept) when it would not start. */
  private async start(): Promise<Worker | null> {
    this.attempts += 1;
    const home = join(this.options.dataDir, "renderer", "home");
    let worker: Worker;
    try {
      worker = this.spawn(home);
    } catch (error) {
      return this.failed(`Chromium could not start: ${firstLine(error)}`);
    }
    const config: WorkerConfig = {
      home,
      executablePath: this.options.executablePath ?? null,
      views: RENDER_VIEWS,
      policy: pagePolicy(["'none'"]),
      measureScript: MEASURE_SCRIPT,
      timeoutMs: this.timeoutMs,
      settleMs: this.settleMs,
      limits: {
        viewportHeight: RENDER_LIMITS.viewportHeight,
        phonePictureHeight: RENDER_LIMITS.phonePictureHeight,
        desktopPictureHeight: RENDER_LIMITS.desktopPictureHeight,
        pictureQuality: RENDER_LIMITS.pictureQuality,
        thumbnail: RENDER_LIMITS.thumbnail,
        thumbnailMaxBytes: RENDER_LIMITS.thumbnailMaxBytes,
      },
    };
    let reply: WorkerReply;
    try {
      reply = await this.request(worker, { id: 0, kind: "launch", config }, LAUNCH_BACKSTOP_MS);
    } catch (error) {
      let why = error instanceof WorkerTimeout ? "it did not answer in time" : firstLine(error);
      if (!(error instanceof WorkerTimeout)) {
        // It went away by itself: its exit and the end of its stderr say why (an old Node, say).
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.all([worker.exit, worker.stderrClosed]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_000);
          }),
        ]);
        clearTimeout(timer);
        why = worker.exitedWith ?? why;
      }
      this.discard(worker);
      const said = lastLine(worker.stderr);
      // At most 200 characters in all, as every status detail: the stderr part is cut.
      const detail = `Chromium could not start: the renderer process stopped (${why})`;
      return this.failed(said ? `${detail}: ${said}`.slice(0, 200) : detail.slice(0, 200));
    }
    if (!reply.ok) {
      this.discard(worker);
      // Not installed (the worker's own answer, from Playwright): asked again after 10 minutes.
      if (reply.error === "unavailable" && reply.message === NOT_INSTALLED)
        return this.failed(NOT_INSTALLED, RENDER_LIMITS.retryMissingMs);
      return this.failed(
        reply.error === "unavailable"
          ? reply.message
          : `Chromium could not start: ${reply.message}`,
      );
    }
    if (this.closed) {
      void this.stop(worker);
      return null;
    }
    worker.pid = (reply.value as { pid: number | null }).pid;
    this.worker = worker;
    this.failure = null;
    this.launched = true;
    return worker;
  }

  /**
   * A failed launch's detail while it still answers (60 s; 10 minutes for "not installed"); null
   * otherwise. A configured executable that is missing answers until it is there.
   */
  private recentFailure(): string | null {
    const failure = this.failure;
    if (!failure) return null;
    if (failure.missing) return this.installed() ? null : failure.detail;
    return this.now() - failure.at < failure.retryMs ? failure.detail : null;
  }

  private failed(detail: string, retryMs: number = RENDER_LIMITS.retryLaunchMs): null {
    this.failure = { detail, at: this.now(), retryMs };
    this.launched = false;
    this.options.logger?.warn("The page renderer is not available", { detail });
    return null;
  }

  private spawn(home: string): Worker {
    const child: RendererChild =
      this.options.startWorker?.() ??
      fork(WORKER_ENTRY, [WORKER_FLAG], {
        execArgv: [`--max-old-space-size=${WORKER_HEAP_MB}`],
        // Only what the worker and Chromium need: Kith's own environment holds provider keys.
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          LANG: process.env.LANG ?? "C.UTF-8",
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_CACHE_HOME: join(home, ".cache"),
          TZ: "UTC",
          PLAYWRIGHT_BROWSERS_PATH: browsersPath(),
        },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        serialization: "json",
      });
    let markExit: () => void = () => {};
    const stderr = (child as { stderr?: NodeJS.ReadableStream | null }).stderr;
    const worker: Worker = {
      child,
      pending: new Map(),
      pid: null,
      exited: false,
      exit: new Promise<void>((resolve) => {
        markExit = resolve;
      }),
      stderr: "",
      stderrClosed: stderr
        ? new Promise<void>((resolve) => stderr.once("close", () => resolve()))
        : Promise.resolve(),
      exitedWith: null,
    };
    stderr?.on("data", (chunk: Buffer) => {
      worker.stderr = (worker.stderr + chunk.toString("utf8")).slice(-4_000);
    });
    child.on("message", (message: WorkerMessage) => {
      if ("kind" in message) {
        if (message.kind === "log") this.options.logger?.warn(message.message, message.meta);
        else {
          const pending = worker.pending.get(message.id);
          if (pending) pending.measured = true;
        }
        return;
      }
      const pending = worker.pending.get(message.id);
      worker.pending.delete(message.id);
      pending?.resolve(message);
    });
    child.on("disconnect", () => this.lost(worker, "the channel closed"));
    child.on("exit", (code, signal) => {
      worker.exitedWith = `exit ${signal ?? code}`;
      this.lost(worker, worker.exitedWith);
      markExit();
    });
    // A closed channel or a failed fork: never an uncaught exception in Kith. Every send has a
    // callback, so this is an OS or channel fault, which no page causes.
    child.on("error", (error) => {
      this.options.logger?.warn("The page renderer process failed", { error: firstLine(error) });
      this.lost(worker, firstLine(error), "kith");
      // A fork that never started never exits.
      if (child.pid === undefined) markExit();
      else if (!child.connected) child.kill("SIGKILL");
    });
    return worker;
  }

  /**
   * The worker can no longer answer: every request in flight is settled as a worker exit. Unless
   * `blame` is given, it died on its own: the page's doing when it was alone in it.
   */
  private lost(worker: Worker, why: string, blame?: ExitBlame): void {
    worker.exited = true;
    if (this.worker === worker) this.worker = null;
    this.settle(worker, why, blame ?? (worker.pending.size > 1 ? "shared" : "page"));
  }

  private settle(worker: Worker, why: string, blame: ExitBlame): void {
    const pending = [...worker.pending.values()];
    worker.pending.clear();
    for (const request of pending) request.reject(new WorkerExit(why, blame));
  }

  /** Sends `request` with a fresh id; the worker is killed when it does not answer in time. */
  private request(worker: Worker, request: WorkerRequest, timeoutMs: number): Promise<WorkerReply> {
    const id = this.nextId++;
    return new Promise<WorkerReply>((resolve, reject) => {
      if (worker.exited || !worker.child.connected) {
        // Closed before Kith heard of it: never hand this worker out again.
        this.discard(worker);
        reject(new WorkerExit("the renderer process is gone", "kith"));
        return;
      }
      const timer = setTimeout(() => {
        const pending = worker.pending.get(id);
        if (!pending) return;
        worker.pending.delete(id);
        // Not alone: the others in flight may have held the worker up as well.
        const blame = worker.pending.size > 0 ? "shared" : "page";
        this.discard(worker, "killed: another request ran out of time");
        reject(new WorkerTimeout(blame, pending.measured));
      }, timeoutMs);
      worker.pending.set(id, {
        measured: false,
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      // The channel closed before Kith heard of it: the worker is of no more use.
      const failed = (error: unknown) => {
        const pending = worker.pending.get(id);
        if (!pending) return;
        worker.pending.delete(id);
        this.discard(worker);
        pending.reject(new WorkerExit(firstLine(error), "kith"));
      };
      try {
        worker.child.send({ ...request, id }, (error) => {
          if (error) failed(error);
        });
      } catch (error) {
        failed(error);
      }
    });
  }

  /**
   * Kills the worker at once (Chromium goes with it: its pipe closes); the next call starts another.
   * Kith chose this, over the request that caused it (already settled): any other request still in
   * it was not at fault, and is settled first so that it is tried again alone.
   */
  private discard(worker: Worker, why = "discarded by Kith"): void {
    if (this.worker === worker) this.worker = null;
    worker.exited = true;
    this.settle(worker, why, "kith");
    worker.child.kill("SIGKILL");
  }

  /** Asks the worker to close Chromium and exit; kills it if it has not within a few seconds. */
  private async stop(worker: Worker): Promise<void> {
    if (worker.child.connected && !worker.exited) {
      try {
        worker.child.send({ id: 0, kind: "close" }, () => {});
      } catch {
        // The channel is gone; the kill below ends it.
      }
    } else {
      worker.child.kill("SIGKILL");
    }
    worker.exited = true;
    const timer = setTimeout(() => worker.child.kill("SIGKILL"), CLOSE_GRACE_MS);
    timer.unref();
    // Never wait for good: a process that never started never exits.
    await Promise.race([worker.exit, delay(CLOSE_GRACE_MS * 2)]);
    clearTimeout(timer);
  }
}
