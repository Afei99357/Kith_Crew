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

describe("migration 70 page_access", () => {
  it("gives existing pages the ask mode, adds the page lists, and can run again", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig70-"));
    dirs.push(dir);
    const db = new DatabaseSync(join(dir, "old.sqlite"));
    db.exec("PRAGMA foreign_keys = ON");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 69))
      runMigrationUp(db, migration);
    db.prepare(
      `INSERT INTO pages (id, title, runtime, model, status, created_at, updated_at)
       VALUES ('pg1', 'Plan', 'codex', 'm', 'idle', 't', 't')`,
    ).run();
    const m70 = MIGRATIONS.find((m) => m.version === 70)!;
    runMigrationUp(db, m70);
    expect(db.prepare("SELECT id, websites_mode AS mode FROM pages").all()).toEqual([
      { id: "pg1", mode: "ask" },
    ]);
    db.prepare(
      "INSERT INTO page_access (page_id, kind, value, action) VALUES ('pg1', 'site', 'pypi.org', 'allow')",
    ).run();
    expect(() => db.prepare("UPDATE pages SET websites_mode = 'all'").run()).toThrow();
    expect(() => runMigrationUp(db, m70)).not.toThrow();
    // A deleted page takes its lists with it.
    db.prepare("DELETE FROM pages WHERE id = 'pg1'").run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM page_access").get()).toEqual({ n: 0 });
  });
});

describe("migration 71 page_settings", () => {
  it("gives existing pages no Look here first and unknown skill ids, and can run again", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig71-"));
    dirs.push(dir);
    const db = new DatabaseSync(join(dir, "old.sqlite"));
    db.exec("PRAGMA foreign_keys = ON");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 70))
      runMigrationUp(db, migration);
    db.prepare(
      `INSERT INTO pages (id, title, runtime, model, status, created_at, updated_at)
       VALUES ('pg1', 'Plan', 'codex', 'm', 'idle', 't', 't')`,
    ).run();
    const m71 = MIGRATIONS.find((m) => m.version === 71)!;
    runMigrationUp(db, m71);
    expect(db.prepare("SELECT point_at_json AS p, skill_ids_json AS s FROM pages").all()).toEqual([
      { p: "[]", s: null },
    ]);
    expect(() => runMigrationUp(db, m71)).not.toThrow();
  });
});

describe("migration 72 page_draft_cards", () => {
  it("gives existing messages no draft card, keeps them, and can run again", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig72-"));
    dirs.push(dir);
    const db = new DatabaseSync(join(dir, "old.sqlite"));
    db.exec("PRAGMA foreign_keys = ON");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 71))
      runMigrationUp(db, migration);
    db.prepare(
      `INSERT INTO pages (id, title, runtime, model, status, created_at, updated_at)
       VALUES ('pg1', 'Plan', 'codex', 'm', 'idle', 't', 't')`,
    ).run();
    db.prepare(
      `INSERT INTO page_messages (id, page_id, role, text, status, parts_json, created_at)
       VALUES ('m1', 'pg1', 'system', 'Hello', 'done', '[]', 't')`,
    ).run();
    const m72 = MIGRATIONS.find((m) => m.version === 72)!;
    runMigrationUp(db, m72);
    expect(db.prepare("SELECT id, text, draft_json AS d FROM page_messages").all()).toEqual([
      { id: "m1", text: "Hello", d: null },
    ]);
    expect(() => runMigrationUp(db, m72)).not.toThrow();
  });
});
