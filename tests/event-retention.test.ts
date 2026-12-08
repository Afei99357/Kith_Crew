import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("event retention", () => {
  it("trims stored events to the limit as soon as Kith starts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-events-"));
    dirs.push(dir);
    const config = { dataDir: join(dir, "data"), port: 0, eventRetention: 100 };
    const options = { skipDiscovery: true };
    const first = await createApp(config, options);
    await first.startup;
    for (let i = 0; i < 400; i++) first.events.append("project.updated", { payload: { i } });
    expect(first.events.count()).toBeGreaterThanOrEqual(400);
    await first.shutdown();

    // A restart (as after every update) trims at once instead of an hour later.
    const second = await createApp(config, options);
    await second.startup;
    expect(second.events.count()).toBeLessThanOrEqual(100);
    await second.shutdown();
  });
});
