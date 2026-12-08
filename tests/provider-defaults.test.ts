import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { SettingsService } from "../apps/server/src/services/settings-service.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function open(dir: string) {
  const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
  const db = new Database(config.dbPath, logger);
  return { db, settings: new SettingsService(config, new Repositories(db)) };
}

describe("provider settings defaults", () => {
  it("starts with no providers enabled and persists the user's choice across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-providers-"));
    dirs.push(dir);
    const first = open(dir);
    expect(first.settings.providers().enabled).toEqual([]);
    first.settings.updateProviders({ enabled: ["opencode"] });
    first.db.close();

    const second = open(dir);
    expect(second.settings.providers().enabled).toEqual(["opencode"]);
    second.db.close();
  });
});
