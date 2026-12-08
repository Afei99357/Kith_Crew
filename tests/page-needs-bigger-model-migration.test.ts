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

describe("migration 69 page_needs_bigger_model", () => {
  it("keeps the pages of 68, gives them 0, and can run again", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig69-"));
    dirs.push(dir);
    const db = new DatabaseSync(join(dir, "old.sqlite"));
    db.exec("PRAGMA foreign_keys = ON");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 68))
      runMigrationUp(db, migration);
    db.prepare(
      `INSERT INTO pages (id, title, runtime, model, status, created_at, updated_at)
       VALUES ('pg1', 'Plan', 'pi', 'a/b', 'idle', 't', 't')`,
    ).run();
    const m69 = MIGRATIONS.find((m) => m.version === 69)!;
    runMigrationUp(db, m69);
    expect(db.prepare("SELECT id, title, needs_bigger_model AS n FROM pages").all()).toEqual([
      { id: "pg1", title: "Plan", n: 0 },
    ]);
    // A database that already has the column (a retried upgrade) is not an error.
    expect(() => runMigrationUp(db, m69)).not.toThrow();
    db.prepare("UPDATE pages SET needs_bigger_model = 1").run();
    expect(db.prepare("SELECT needs_bigger_model AS n FROM pages").get()).toEqual({ n: 1 });
  });
});
