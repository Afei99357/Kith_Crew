import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EnginePolicySchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import {
  currentSchemaVersion,
  MIGRATIONS,
  runMigrationUp,
} from "../apps/server/src/db/migrations.js";
import { createLogger } from "../apps/server/src/logger.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migration 31 retire_total_assignments", () => {
  it("removes maxSubtasks from stored policies so they parse", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig-"));
    tempDirs.push(dir);
    const path = join(dir, "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    old.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    for (const migration of MIGRATIONS.filter((m) => m.version <= 30)) {
      runMigrationUp(old, migration);
      old
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, "2026-01-01T00:00:00.000Z");
    }
    old.exec(`INSERT INTO projects (id, name, canonical_path, default_selection_json, created_at, updated_at)
      VALUES ('prj_1','P','/tmp/p','{}','t','t')`);
    for (const [id, maxSubtasks] of [
      ["tsk_1", 5],
      ["tsk_2", null],
    ] as const) {
      old
        .prepare(
          `INSERT INTO tasks (id, project_id, title, prompt, selection_json, status, created_at, updated_at)
           VALUES (?,'prj_1','T','p','{}','draft','t','t')`,
        )
        .run(id);
      old
        .prepare(
          "INSERT INTO orchestration_runs (task_id, policy_json, created_at, updated_at) VALUES (?, ?, 't', 't')",
        )
        .run(id, JSON.stringify({ leadAgentId: "agt_1", maxSubtasks, maxRepairs: 3 }));
    }
    old.close();

    const db = new Database(path, createLogger({ toStdout: false, level: "error" }));
    expect(currentSchemaVersion(db.raw)).toBe(MIGRATIONS.at(-1)!.version);
    const rows = db.raw.prepare("SELECT policy_json FROM orchestration_runs").all() as Array<{
      policy_json: string;
    }>;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const stored = JSON.parse(row.policy_json);
      expect(stored).not.toHaveProperty("maxSubtasks");
      expect(EnginePolicySchema.parse(stored)).toMatchObject({
        leadAgentId: "agt_1",
        maxRepairs: 3,
      });
    }
    db.close?.();
  });
});
