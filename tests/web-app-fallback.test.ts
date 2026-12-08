/**
 * With the web app built (always so in the npm package, and after `just start`), an address the
 * web app owns gets its page, but an unknown API address is a JSON 404, never the web app's
 * page with 200.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";

describe("a built web app beside the API", () => {
  let dir: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  let base: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "kith-web-fallback-"));
    const web = join(dir, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), '<!doctype html><div id="root"></div>');
    app = await createApp(
      {
        dataDir: join(dir, "data"),
        port: 0,
        pagesPort: 0,
        projectsRoot: join(dir, "projects"),
        webDistDir: web,
      },
      { skipDiscovery: true, inventory: { runtimes: [], refreshedAt: new Date().toISOString() } },
    );
    base = `http://127.0.0.1:${app.server.port}`;
  });

  afterAll(async () => {
    await app?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it("an address of the web app gets its page", async () => {
    const response = await fetch(`${base}/tasks/abc`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<div id="root">');
  });

  it("an unknown API address is a JSON 404", async () => {
    for (const path of ["/api/nope", "/api/pages/nope/versions/1/preview.svg", "/api"]) {
      const response = await fetch(`${base}${path}`);
      expect(response.status, path).toBe(404);
      expect(response.headers.get("content-type"), path).toContain("application/json");
    }
  });
});
