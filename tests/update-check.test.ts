/**
 * The update notice (plan 2026-12-07-npm-package.md): npm package only, once a day, the latest
 * version number and nothing else, off by the setting or KITH_NO_UPDATE_CHECK=1, silent on failure.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { compareVersions, UpdateCheck } from "../apps/server/src/services/update-check.js";
import { INSTALLED_FROM_NPM, KITH_VERSION } from "../apps/server/src/version.js";
// @ts-expect-error: plain JavaScript (bin/ ships as is), no types.
import { nodeSupported } from "../bin/node-check.js";

function setup(
  options: { installedFromNpm?: boolean; envOff?: boolean; answer?: () => Promise<Response> } = {},
) {
  const store = new Map<string, unknown>();
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  const said: string[] = [];
  let now = new Date("2026-12-07T10:00:00Z");
  const check = new UpdateCheck({
    current: "0.1.0",
    installedFromNpm: options.installedFromNpm ?? true,
    envOff: options.envOff ?? false,
    settings: {
      get: <T>(key: string, fallback: T) => (store.has(key) ? (store.get(key) as T) : fallback),
      set: (key, value) => void store.set(key, value),
    },
    fetch: (async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return options.answer
        ? options.answer()
        : new Response(JSON.stringify({ version: "0.2.0" }), { status: 200 });
    }) as typeof fetch,
    now: () => now,
    say: (line) => said.push(line),
  });
  return {
    check,
    store,
    requests,
    said,
    later: (ms: number) => (now = new Date(now.getTime() + ms)),
  };
}

const HOUR = 60 * 60 * 1000;

describe("the update notice", () => {
  it("asks npm for the latest version only, and says when it is newer", async () => {
    const t = setup();
    await t.check.run();
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]!.url).toBe("https://registry.npmjs.org/kith-crew/latest");
    // Nothing that names the user or the machine goes with it.
    expect(t.requests[0]!.init?.headers).toEqual({ accept: "application/json" });
    expect(t.said).toEqual([
      "Kith 0.2.0 is available (you have 0.1.0). Update with: npm install -g kith-crew",
    ]);
    expect(t.check.status()).toMatchObject({ latest: "0.2.0", newer: true, check: true });
  });

  it("asks at most once a day, and still says so from the last answer", async () => {
    const t = setup();
    await t.check.run();
    t.later(23 * HOUR);
    await t.check.run();
    expect(t.requests).toHaveLength(1);
    expect(t.said).toHaveLength(2);
    t.later(2 * HOUR);
    await t.check.run();
    expect(t.requests).toHaveLength(2);
  });

  it("says nothing when this is the latest", async () => {
    const t = setup({
      answer: async () => new Response(JSON.stringify({ version: "0.1.0" }), { status: 200 }),
    });
    await t.check.run();
    expect(t.said).toEqual([]);
    expect(t.check.status().newer).toBe(false);
  });

  it("never asks from a clone, with the environment switch, or with the setting off", async () => {
    for (const t of [setup({ installedFromNpm: false }), setup({ envOff: true })]) {
      await t.check.run();
      expect(t.requests).toEqual([]);
    }
    const off = setup();
    off.check.setEnabled(false);
    await off.check.run();
    expect(off.requests).toEqual([]);
    expect(off.check.status().check).toBe(false);
  });

  it("is silent when npm cannot be reached or answers nonsense, and keeps nothing", async () => {
    for (const answer of [
      async () => {
        throw new Error("offline");
      },
      async () => new Response("no", { status: 503 }),
      async () => new Response(JSON.stringify({ version: "latest; rm -rf" }), { status: 200 }),
      async () => new Response("not json", { status: 200 }),
    ]) {
      const t = setup({ answer });
      await expect(t.check.run()).resolves.toBeUndefined();
      expect(t.said).toEqual([]);
      expect(t.store.has("updates.checked")).toBe(false);
    }
  });

  it("compares versions as numbers, a pre-release before its release", () => {
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "0.99.99")).toBe(1);
  });
});

describe("the Node.js versions kith runs on", () => {
  it("22.18 or newer, 23.6 or newer", () => {
    for (const ok of ["22.18.0", "22.20.1", "23.6.0", "24.0.0", "26.1.0"])
      expect(nodeSupported(ok), ok).toBe(true);
    for (const old of ["22.17.9", "23.5.0", "20.19.0", "18.0.0", "x"])
      expect(nodeSupported(old), old).toBe(false);
  });
});

describe("the version over the API", () => {
  let dir: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  let base: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "kith-version-"));
    app = await createApp(
      { dataDir: join(dir, "data"), port: 0, pagesPort: 0, projectsRoot: join(dir, "projects") },
      { skipDiscovery: true, inventory: { runtimes: [], refreshedAt: new Date().toISOString() } },
    );
    base = `http://127.0.0.1:${app.server.port}`;
  });
  afterAll(async () => {
    await app?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it("health and the updates setting name the version of the root package.json", async () => {
    expect(KITH_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    // This suite runs from a clone.
    expect(INSTALLED_FROM_NPM).toBe(false);
    expect(
      ((await (await fetch(`${base}/api/health`)).json()) as { version: string }).version,
    ).toBe(KITH_VERSION);
    const status = await (await fetch(`${base}/api/settings/updates`)).json();
    expect(status).toMatchObject({ current: KITH_VERSION, installedFromNpm: false, check: true });
  });

  it("the setting turns the check off and on; anything else is refused", async () => {
    const set = (body: unknown) =>
      fetch(`${base}/api/settings/updates`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(await (await set({ check: false })).json()).toMatchObject({ check: false });
    expect(await (await fetch(`${base}/api/settings/updates`)).json()).toMatchObject({
      check: false,
    });
    expect(await (await set({ check: true })).json()).toMatchObject({ check: true });
    expect((await set({ check: "no" })).status).toBe(400);
    expect((await set({ check: true, latest: "9.9.9" })).status).toBe(400);
  });
});
