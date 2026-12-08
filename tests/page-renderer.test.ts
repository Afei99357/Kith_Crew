/**
 * The page renderer without a browser: the queue's order, and a renderer whose Chromium is
 * missing (unavailable with a reason, renders nothing, tries again only after a minute). The
 * renderer in a real browser is in page-renderer-browser.test.ts. The worker process is faked
 * where its lifecycle is what is tested.
 */
import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RENDER_VIEWS, renderFindings } from "../apps/server/src/pages/page-render-report.js";
import {
  measuredWhenAll,
  WORKER_FLAG,
  type WorkerMessage,
  type WorkerRequest,
} from "../apps/server/src/pages/page-render-worker.js";
import {
  ChromiumRenderer,
  NO_RENDERER,
  type RendererChild,
  RenderFailure,
  RenderQueue,
} from "../apps/server/src/pages/page-renderer.js";

const dirs: string[] = [];
const FAKE_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("RenderQueue", () => {
  it("runs at most two jobs at once, agent jobs before waiting thumbnails", async () => {
    const queue = new RenderQueue(2);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const hold = (name: string) => async () => {
      order.push(name);
      await gate;
    };
    const running = [queue.run("agent", hold("a1")), queue.run("agent", hold("a2"))];
    const waiting = [
      queue.run("thumbnail", async () => {
        order.push("t1");
      }),
      queue.run("agent", async () => {
        order.push("a3");
      }),
    ];
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["a1", "a2"]);
    release();
    await Promise.all([...running, ...waiting]);
    expect(order).toEqual(["a1", "a2", "a3", "t1"]);
  });
});

describe("ChromiumRenderer without a browser", () => {
  it("without Chromium installed it is unavailable at once, starts no worker, and is ready once Chromium is there", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "kith-renderer-"));
    dirs.push(dataDir);
    const chrome = join(dataDir, "chrome");
    let forks = 0;
    const renderer = new ChromiumRenderer({
      dataDir,
      executablePath: chrome,
      startWorker: () => {
        forks += 1;
        return new FakeWorker(answer);
      },
    });
    expect(renderer.knownUnavailable()).toBe(true);
    expect(await renderer.status()).toEqual({
      available: false,
      detail: "Chromium is not installed.",
    });
    expect(await renderer.render({ html: "<p>x</p>", libraries: [] })).toBeNull();
    expect(await renderer.thumbnail(() => ({ html: "<p>x</p>", libraries: [] }))).toEqual({
      jpeg: null,
      pageFault: false,
    });
    await renderer.status();
    expect(forks).toBe(0);
    expect(renderer.launchAttempts).toBe(0);
    // Installed meanwhile: no minute to wait.
    writeFileSync(chrome, "");
    expect(renderer.knownUnavailable()).toBe(false);
    expect(await renderer.status()).toEqual({ available: true, detail: null });
    expect(forks).toBe(1);
    await renderer.close();
    expect(renderer.knownUnavailable()).toBe(true);
  });

  it("a launch that fails is unavailable with its reason, and is tried again only after a minute", async () => {
    let now = 1_000;
    const dataDir = mkdtempSync(join(tmpdir(), "kith-renderer-"));
    dirs.push(dataDir);
    const renderer = new ChromiumRenderer({
      dataDir,
      now: () => now,
      startWorker: () => new LaunchFailing({ ok: false, error: "failed", message: "boom" }),
    });
    // Nothing known before the first try.
    expect(renderer.knownUnavailable()).toBe(false);
    expect(await renderer.status()).toEqual({
      available: false,
      detail: "Chromium could not start: boom",
    });
    expect(await renderer.render({ html: "<p>x</p>", libraries: [] })).toBeNull();
    const launches = renderer.launchAttempts; // a read-only counter, for tests
    await renderer.status();
    expect(renderer.launchAttempts).toBe(launches);
    // Within the minute the failed launch answers for, it is known unavailable; after it, not.
    expect(renderer.knownUnavailable()).toBe(true);
    now += 60_001;
    expect(renderer.knownUnavailable()).toBe(false);
    await renderer.status();
    expect(renderer.launchAttempts).toBe(launches + 1);
    await renderer.close();
    expect(renderer.knownUnavailable()).toBe(true);
  });

  it("a worker that stops while launching: the reason ends with the last line it wrote to stderr", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "kith-renderer-"));
    dirs.push(dataDir);
    const renderer = new ChromiumRenderer({
      dataDir,
      startWorker: () =>
        new LaunchFailing("exit", 'node: warning\nTypeError: Unknown file extension ".ts"\n\n'),
    });
    expect(await renderer.status()).toEqual({
      available: false,
      detail:
        'Chromium could not start: the renderer process stopped (exit 1): TypeError: Unknown file extension ".ts"',
    });
    await renderer.close();
  });

  it("a worker that says Chromium is not installed: no new worker for 10 minutes, then one", async () => {
    let now = 1_000;
    let forks = 0;
    const dataDir = mkdtempSync(join(tmpdir(), "kith-renderer-"));
    dirs.push(dataDir);
    const renderer = new ChromiumRenderer({
      dataDir,
      now: () => now,
      startWorker: () => {
        forks += 1;
        return new LaunchFailing({
          ok: false,
          error: "unavailable",
          message: "Chromium is not installed.",
        });
      },
    });
    expect(await renderer.status()).toEqual({
      available: false,
      detail: "Chromium is not installed.",
    });
    expect(forks).toBe(1);
    now += 9 * 60_000;
    expect(renderer.knownUnavailable()).toBe(true);
    expect(await renderer.status()).toEqual({
      available: false,
      detail: "Chromium is not installed.",
    });
    expect(await renderer.render({ html: "<p>x</p>", libraries: [] })).toBeNull();
    expect(forks).toBe(1);
    now += 60_001;
    expect(renderer.knownUnavailable()).toBe(false);
    await renderer.status();
    expect(forks).toBe(2);
    await renderer.close();
  });

  it("a launch-failure detail is at most 200 characters, the stderr part cut", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "kith-renderer-"));
    dirs.push(dataDir);
    const renderer = new ChromiumRenderer({
      dataDir,
      startWorker: () => new LaunchFailing("exit", `Error: ${"x".repeat(400)}\n`),
    });
    const { detail } = await renderer.status();
    expect(detail).toHaveLength(200);
    expect(detail).toMatch(
      /^Chromium could not start: the renderer process stopped \(exit 1\): Error: x+$/,
    );
    await renderer.close();
  });

  it("NO_RENDERER says it is turned off and renders nothing", async () => {
    expect(await NO_RENDERER.status()).toEqual({
      available: false,
      detail: "Turned off (KITH_PAGE_RENDERER=off).",
    });
    expect(await NO_RENDERER.render({ html: "", libraries: [] })).toBeNull();
    expect(NO_RENDERER.knownUnavailable()).toBe(true);
  });
});

/** A worker that launches at once and answers renders as `onRender` says. */
class FakeWorker extends EventEmitter implements RendererChild {
  readonly pid = 4242;
  killed: string[] = [];
  exited = false;
  connected = true;
  /** Sends fail as on a channel that closed before Kith heard of it. */
  failSends = false;
  renders = 0;
  constructor(private readonly onRender: (worker: FakeWorker, id: number, html: string) => void) {
    super();
  }
  send(message: WorkerRequest, callback?: (error: Error | null) => void): boolean {
    if (!this.connected || this.failSends) {
      // Node's behaviour: the error goes to the callback, or else to an "error" event.
      const error = Object.assign(new Error("Channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" });
      process.nextTick(() => (callback ? callback(error) : this.emit("error", error)));
      return false;
    }
    queueMicrotask(() => {
      if (message.kind === "launch") this.reply({ id: message.id, ok: true, value: { pid: 99 } });
      else if (message.kind === "render" || message.kind === "thumbnail") {
        this.renders += 1;
        this.onRender(this, message.id, message.html);
      } else if (message.kind === "close") this.exit(0, null);
    });
    callback?.(null);
    return true;
  }
  reply(message: WorkerMessage): void {
    if (!this.exited && this.connected) this.emit("message", message);
  }
  disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    this.emit("disconnect");
  }
  exit(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.disconnect();
    this.exited = true;
    this.emit("exit", code, signal);
  }
  kill(signal = "SIGTERM"): boolean {
    this.killed.push(signal);
    queueMicrotask(() => this.exit(null, signal));
    return true;
  }
}

const answer = (worker: FakeWorker, id: number) =>
  worker.reply({
    id,
    ok: true,
    value: {
      outcome: { views: [], scriptErrors: [], stopped: null },
      pictures: null,
      thumbnail: null,
    },
  });

/** A worker whose launch fails: with this reply, or by exiting after writing `stderr`. */
class LaunchFailing extends FakeWorker {
  readonly stderr = new EventEmitter();
  constructor(
    private readonly launchReply:
      | { ok: false; error: "failed" | "unavailable"; message: string }
      | "exit",
    private readonly stderrText = "",
  ) {
    super(answer);
  }
  override send(message: WorkerRequest, callback?: (error: Error | null) => void): boolean {
    if (message.kind !== "launch") return super.send(message, callback);
    callback?.(null);
    queueMicrotask(() => {
      if (this.launchReply === "exit") {
        this.stderr.emit("data", Buffer.from(this.stderrText));
        this.exit(1, null);
        setTimeout(() => this.stderr.emit("close"), 5);
      } else this.reply({ id: message.id, ...this.launchReply });
    });
    return true;
  }
}

describe("ChromiumRenderer and its worker process", () => {
  type Behaviour = (worker: FakeWorker, id: number, html: string) => void;
  function withWorkers(...behaviours: Behaviour[]) {
    return withEveryWorker((index) => behaviours[index] ?? answer);
  }
  function withEveryWorker(behaviour: (index: number) => Behaviour) {
    const dataDir = mkdtempSync(join(tmpdir(), "kith-renderer-"));
    dirs.push(dataDir);
    const started: FakeWorker[] = [];
    const renderer = new ChromiumRenderer({
      dataDir,
      backstopMs: 200,
      startWorker: () => {
        const worker = new FakeWorker(behaviour(started.length));
        started.push(worker);
        return worker;
      },
    });
    return { renderer, started };
  }

  it("a worker that dies during a render refuses that page as a crash; the next render gets a new worker", async () => {
    const { renderer, started } = withWorkers((worker) => worker.exit(null, "SIGABRT"));
    const crashed = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(crashed?.outcome.stopped).toEqual({ view: RENDER_VIEWS[0], reason: "renderer" });
    expect(renderFindings(crashed!.outcome)).toEqual([
      {
        rule: "script",
        refuses: true,
        section: null,
        message: "The page used too much memory or crashed Kith's renderer.",
      },
    ]);
    const next = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(next?.outcome.stopped).toBeNull();
    expect(started).toHaveLength(2);
    await renderer.close();
  });

  it("a worker that does not answer in time is killed, the page counts as timed out, and the next call works", async () => {
    const { renderer, started } = withWorkers(() => {});
    const hung = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(hung?.outcome.stopped?.reason).toBe("timeout");
    expect(started[0]?.killed).toEqual(["SIGKILL"]);
    const next = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(next?.outcome.stopped).toBeNull();
    expect(started).toHaveLength(2);
    await renderer.close();
  });

  it("a worker that dies while idle is replaced quietly", async () => {
    const { renderer, started } = withWorkers();
    expect(await renderer.render({ html: "<p>x</p>", libraries: [] })).not.toBeNull();
    started[0]?.exit(1, null);
    expect((await renderer.status()).available).toBe(true);
    const next = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(next?.outcome.stopped).toBeNull();
    expect(started).toHaveLength(2);
    await renderer.close();
    expect(started[1]?.exited).toBe(true);
  });

  it("Chromium going away in the worker is Kith's failure", async () => {
    const { renderer, started } = withWorkers((worker, id) =>
      worker.reply({ id, ok: false, error: "gone", message: "Chromium went away" }),
    );
    await expect(renderer.render({ html: "<p>x</p>", libraries: [] })).rejects.toThrow(
      "Chromium went away during the render",
    );
    // The worker was discarded; the next call gets a new one.
    expect(started[0]?.killed).toContain("SIGKILL");
    const next = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(next?.outcome.stopped).toBeNull();
    expect(started).toHaveLength(2);
    await renderer.close();
  });

  it("a send on a closed channel neither throws nor crashes Kith: the render goes to a new worker", async () => {
    const { renderer, started } = withWorkers();
    expect(await renderer.render({ html: "<p>x</p>", libraries: [] })).not.toBeNull();
    // The channel closed, and Kith has not heard yet: the send fails through its callback.
    started[0]!.failSends = true;
    const next = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(next?.outcome.stopped).toBeNull();
    expect(started).toHaveLength(2);
    // A disconnect without an exit is the worker going away too.
    started[1]!.disconnect();
    const third = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(third?.outcome.stopped).toBeNull();
    expect(started).toHaveLength(3);
    await renderer.close();
  });

  it("an error event on the worker is not the page's doing: the render is tried once more, then is Kith's failure", async () => {
    const fail = (worker: FakeWorker) => {
      worker.connected = false;
      worker.emit(
        "error",
        Object.assign(new Error("channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" }),
      );
    };
    const once = withWorkers(fail);
    const retried = await once.renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(retried?.outcome.stopped).toBeNull();
    expect(once.started[0]?.killed).toContain("SIGKILL");
    expect(once.started).toHaveLength(2);
    await once.renderer.close();

    const always = withEveryWorker(() => fail);
    await expect(
      always.renderer.render({ html: "<p>x</p>", libraries: [] }),
    ).rejects.toBeInstanceOf(RenderFailure);
    expect(always.started).toHaveLength(2);
    await always.renderer.close();
  });

  it("a worker whose channel closed unseen is not used again: the render goes to a new worker", async () => {
    const { renderer, started } = withWorkers();
    expect(await renderer.render({ html: "<p>x</p>", libraries: [] })).not.toBeNull();
    // Closed, and neither "disconnect" nor "exit" has reached Kith yet.
    started[0]!.connected = false;
    const next = await renderer.render({ html: "<p>x</p>", libraries: [] });
    expect(next?.outcome.stopped).toBeNull();
    expect(started[0]?.killed).toContain("SIGKILL");
    expect(started).toHaveLength(2);
    await renderer.close();
  });

  it("when Kith discards a worker over one request, the other render in it is tried again alone and passes", async () => {
    // A render the worker answers with its own error.
    const failed = withEveryWorker(() => (worker, id, html) => {
      if (html.includes("KITHBUG")) {
        setTimeout(
          () => worker.reply({ id, ok: false, error: "failed", message: "worker bug" }),
          20,
        );
      } else setTimeout(() => answer(worker, id), 60);
    });
    const [bug, innocent] = await Promise.allSettled([
      failed.renderer.render({ html: "<p>KITHBUG</p>", libraries: [] }),
      failed.renderer.render({ html: "<p>innocent</p>", libraries: [] }),
    ]);
    expect(bug.status === "rejected" && bug.reason instanceof RenderFailure).toBe(true);
    expect(innocent.status === "fulfilled" && innocent.value?.outcome.stopped).toBeNull();
    expect(failed.started.slice(1).every((worker) => worker.renders <= 1)).toBe(true);
    await failed.renderer.close();

    // A thumbnail whose Chromium went away.
    const gone = withEveryWorker(() => (worker, id, html) => {
      if (html.includes("THUMB")) {
        setTimeout(() => worker.reply({ id, ok: false, error: "gone", message: "gone" }), 20);
      } else setTimeout(() => answer(worker, id), 60);
    });
    const [thumb, render] = await Promise.all([
      gone.renderer.thumbnail(() => ({ html: "<p>THUMB</p>", libraries: [] })),
      gone.renderer.render({ html: "<p>innocent</p>", libraries: [] }),
    ]);
    expect(thumb).toEqual({ jpeg: null, pageFault: false });
    expect(render?.outcome.stopped).toBeNull();
    await gone.renderer.close();
  });

  it("when a page takes down the worker with another render in it, each is tried again alone: only the bad page is refused", async () => {
    const { renderer, started } = withEveryWorker(() => (worker, id, html) => {
      if (html.includes("BAD")) setTimeout(() => worker.exit(null, "SIGABRT"), 20);
      else setTimeout(() => answer(worker, id), 60);
    });
    const [bad, good] = await Promise.all([
      renderer.render({ html: "<p>BAD</p>", libraries: [] }),
      renderer.render({ html: "<p>good</p>", libraries: [] }),
    ]);
    expect(bad?.outcome.stopped?.reason).toBe("renderer");
    expect(good?.outcome.stopped).toBeNull();
    // The first worker held both; each retry ran alone.
    expect(started[0]?.renders).toBe(2);
    expect(started.slice(1).every((worker) => worker.renders <= 1)).toBe(true);
    await renderer.close();
  });

  it("a thumbnail tells its own failure from one that was not its doing", async () => {
    const load = (html: string) => () => ({ html, libraries: [] });
    // Alone in the worker when it died, or no picture of it could be made: the page's.
    const alone = withWorkers((worker) => worker.exit(null, "SIGABRT"));
    expect(await alone.renderer.thumbnail(load("<p>x</p>"))).toEqual({
      jpeg: null,
      pageFault: true,
    });
    await alone.renderer.close();
    const none = withWorkers((worker, id) => worker.reply({ id, ok: true, value: null }));
    expect(await none.renderer.thumbnail(load("<p>x</p>"))).toEqual({
      jpeg: null,
      pageFault: true,
    });
    await none.renderer.close();
    // Another page took the worker down with the thumbnail in it: not this page's.
    const shared = withEveryWorker(() => (worker, id, html) => {
      if (html.includes("BAD")) setTimeout(() => worker.exit(null, "SIGABRT"), 20);
      else if (!html.includes("THUMB")) setTimeout(() => answer(worker, id), 60);
    });
    const [thumb] = await Promise.all([
      shared.renderer.thumbnail(load("<p>THUMB</p>")),
      shared.renderer.render({ html: "<p>BAD</p>", libraries: [] }),
    ]);
    expect(thumb).toEqual({ jpeg: null, pageFault: false });
    await shared.renderer.close();
    // Made.
    const made = withWorkers((worker, id) => worker.reply({ id, ok: true, value: FAKE_JPEG_B64 }));
    const picture = await made.renderer.thumbnail(load("<p>x</p>"));
    expect(picture.jpeg?.toString("base64")).toBe(FAKE_JPEG_B64);
    await made.renderer.close();
  });

  it("a render in flight at shutdown is Kith's failure, not the page's", async () => {
    const { renderer } = withWorkers(() => {});
    const inFlight = renderer.render({ html: "<p>x</p>", libraries: [] });
    await new Promise((r) => setTimeout(r, 20));
    await renderer.close();
    await expect(inFlight).rejects.toBeInstanceOf(RenderFailure);
  });

  it("running out of time after every view was measured is Kith's failure", async () => {
    const { renderer, started } = withWorkers((worker, id) =>
      worker.reply({ kind: "measured", id }),
    );
    await expect(renderer.render({ html: "<p>x</p>", libraries: [] })).rejects.toThrow(
      "took too long after measuring",
    );
    expect(started[0]?.killed).toContain("SIGKILL");
    await renderer.close();
  });
});

describe("the worker's measured signal", () => {
  it("is sent once every view was measured, and never when a view stopped (the page's own time limit)", () => {
    let sent = 0;
    const all = measuredWhenAll(3, () => {
      sent += 1;
    });
    all[0]?.(true);
    all[1]?.(true);
    expect(sent).toBe(0);
    all[2]?.(true);
    all[2]?.(true);
    expect(sent).toBe(1);

    let stoppedSent = 0;
    const stopped = measuredWhenAll(3, () => {
      stoppedSent += 1;
    });
    stopped[0]?.(false); // timed out
    stopped[0]?.(true); // a later call for the same view changes nothing
    stopped[1]?.(true);
    stopped[2]?.(true);
    expect(stoppedSent).toBe(0);
  });
});

describe("the worker process and Ctrl-C", () => {
  it("SIGINT and SIGTERM (Ctrl-C reaches Kith's whole process group) leave the worker running; it ends when Kith's channel closes", async () => {
    const entry = fileURLToPath(
      new URL("../apps/server/src/pages/page-render-worker.ts", import.meta.url),
    );
    const child = fork(entry, [WORKER_FLAG], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "json",
    });
    try {
      const ask = (id: number) =>
        new Promise<WorkerMessage>((resolve) => {
          const on = (message: WorkerMessage) => {
            if ("id" in message && message.id === id) {
              child.off("message", on);
              resolve(message);
            }
          };
          child.on("message", on);
          child.send({ id, kind: "thumbnail", html: "" } satisfies WorkerRequest);
        });
      // Not launched: the worker answers with its own error, so it is listening.
      expect(await ask(1)).toMatchObject({ id: 1, ok: false, error: "failed" });
      child.kill("SIGINT");
      child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      expect(await ask(2)).toMatchObject({ id: 2, ok: false });
      const exited = new Promise<[number | null, string | null]>((resolve) =>
        child.on("exit", (code, signal) => resolve([code, signal])),
      );
      child.disconnect();
      expect(await exited).toEqual([0, null]);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
