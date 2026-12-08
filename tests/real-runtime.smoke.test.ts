import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { discoverRuntimes } from "../apps/server/src/services/runtime-discovery.js";

const enabled = process.env.KITH_REAL_RUNTIME_TESTS === "1";

describe.skipIf(!enabled)("real runtime discovery", () => {
  it("discovers the provider catalog and native runtime models", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-real-"));
    const config = loadConfig({ dataDir: dir, port: 0 });
    const logger = createLogger({ toStdout: false, level: "error" });
    try {
      const inventory = await discoverRuntimes(config, logger);
      expect(inventory.runtimes).toHaveLength(7);
      for (const runtime of inventory.runtimes) {
        if (!runtime.available) continue;
        expect(runtime.version).toBeTruthy();
        if (runtime.runtime === "codex" || runtime.runtime === "opencode") {
          expect(runtime.models.length).toBeGreaterThan(0);
        }
      }
      expect(inventory.runtimes.some((runtime) => runtime.available)).toBe(true);
      const serialized = JSON.stringify(inventory);
      expect(serialized).not.toMatch(/oc_sk_|sk-[A-Za-z0-9]{8,}/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
