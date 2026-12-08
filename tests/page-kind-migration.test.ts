import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, runMigrationUp } from "../apps/server/src/db/migrations.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migration 77 pages_without_kind", () => {
  it("drops pages.kind, keeps the rows, and can run again", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig77-"));
    dirs.push(dir);
    const db = new DatabaseSync(join(dir, "old.sqlite"));
    db.exec("PRAGMA foreign_keys = ON");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 76))
      runMigrationUp(db, migration);
    db.prepare(
      `INSERT INTO pages (id, title, kind, runtime, model, status, created_at, updated_at)
       VALUES ('pg1', 'Plan', 'plan', 'pi', 'a/b', 'idle', 't', 't')`,
    ).run();
    const m77 = MIGRATIONS.find((m) => m.version === 77)!;
    runMigrationUp(db, m77);
    const columns = db
      .prepare("PRAGMA table_info(pages)")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(columns).not.toContain("kind");
    expect(db.prepare("SELECT id, title FROM pages").all()).toEqual([{ id: "pg1", title: "Plan" }]);
    expect(() => runMigrationUp(db, m77)).not.toThrow();
  });
});
