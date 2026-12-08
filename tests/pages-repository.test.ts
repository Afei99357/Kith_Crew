import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CreatePageInputSchema, EventTypeSchema, PagePartSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import { applyMigrations, MIGRATIONS } from "../apps/server/src/db/migrations.js";
import { PageRepository } from "../apps/server/src/db/page-repository.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { FAKE_SELECTION } from "./fixtures/fake-adapter.js";

const logger = createLogger({ toStdout: false, level: "error" });
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function open() {
  const dir = mkdtempSync(join(tmpdir(), "kith-pages-repo-"));
  dirs.push(dir);
  const db = new Database(join(dir, "kith.db"), logger);
  return { db, pages: new PageRepository(db), repos: new Repositories(db) };
}

const SUMMARY = { title: "Plan", summary: "What.", sections: ["goal"] };

function newPage(pages: PageRepository, projectId: string | null = null) {
  return pages.create({
    title: "Untitled page",
    projectId,
    runtime: "codex",
    model: "gpt-6-luna",
    reasoning: null,
    folders: ["/data/a", "/data/b"],
  });
}

describe("pages migration", () => {
  it("creates the page tables, and a page's project may be null", () => {
    const { db } = open();
    const tables = db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'page%'")
      .all()
      .map((row) => row.name);
    expect(tables.sort()).toEqual([
      "page_access",
      "page_attachments",
      "page_folders",
      "page_libraries",
      "page_messages",
      "page_secret_overrides",
      "page_versions",
      "pages",
    ]);
    const projectColumn = db.raw
      .prepare("PRAGMA table_info(pages)")
      .all()
      .find((column) => column.name === "project_id");
    expect(projectColumn?.notnull).toBe(0);
  });
});

describe("page message parts migration", () => {
  it("reads a message stored with one part as one comment: the part with the message's text", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-parts-"));
    dirs.push(dir);
    const file = join(dir, "kith.db");
    const at = MIGRATIONS.findIndex((migration) => migration.name === "page_message_parts");
    expect(at).toBeGreaterThan(-1);
    const later = MIGRATIONS.splice(at);
    const old = new DatabaseSync(file);
    try {
      applyMigrations(old);
    } finally {
      MIGRATIONS.push(...later);
    }
    const part = { section: "trials", label: "Trial 2", text: "5e-5", version: 1 };
    const now = "2026-11-25T10:00:00.000Z";
    old
      .prepare(
        `INSERT INTO pages (id, title, runtime, model, created_at, updated_at)
         VALUES ('pg1', 'Plan', 'codex', 'gpt-6-luna', ?, ?)`,
      )
      .run(now, now);
    const insert = old.prepare(
      `INSERT INTO page_messages (id, page_id, role, text, status, part_json, version_n, created_at)
       VALUES (?, 'pg1', 'user', ?, 'done', ?, 1, ?)`,
    );
    insert.run("pmsg_a", "Why 5e-5?", JSON.stringify(part), now);
    insert.run("pmsg_b", "Hello", null, now);
    old.close();

    const { pages } = (() => {
      const db = new Database(file, logger);
      return { pages: new PageRepository(db) };
    })();
    expect(pages.message("pmsg_a")?.parts).toEqual([{ part, comment: "Why 5e-5?" }]);
    expect(pages.message("pmsg_b")?.parts).toEqual([]);
  });
});

describe("page runtimes migration (68)", () => {
  it("lets a page use OpenCode, and keeps every page with its messages, versions and folders", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-runtimes-"));
    dirs.push(dir);
    const file = join(dir, "kith.db");
    const at = MIGRATIONS.findIndex((migration) => migration.version === 68);
    expect(at).toBeGreaterThan(-1);
    const later = MIGRATIONS.splice(at);
    const old = new DatabaseSync(file);
    try {
      old.exec("PRAGMA foreign_keys = ON");
      applyMigrations(old);
    } finally {
      MIGRATIONS.push(...later);
    }
    const now = "2026-11-25T10:00:00.000Z";
    old
      .prepare(
        `INSERT INTO pages (id, title, runtime, model, created_at, updated_at)
         VALUES ('pg1', 'Plan', 'claude', 'haiku', ?, ?)`,
      )
      .run(now, now);
    old.exec(`INSERT INTO page_folders (page_id, path) VALUES ('pg1', '/data/a')`);
    old
      .prepare(
        `INSERT INTO page_messages (id, page_id, role, text, status, created_at)
         VALUES ('pmsg_a', 'pg1', 'user', 'Hello', 'done', ?)`,
      )
      .run(now);
    expect(() =>
      old
        .prepare(
          `INSERT INTO pages (id, title, runtime, model, created_at, updated_at)
           VALUES ('pg2', 'Plan', 'opencode', 'opencode-go/x', ?, ?)`,
        )
        .run(now, now),
    ).toThrow(/CHECK/);
    old.close();

    const db = new Database(file, logger);
    const pages = new PageRepository(db);
    expect(pages.get("pg1")).toMatchObject({ runtime: "claude", model: "haiku" });
    expect(pages.folders("pg1")).toEqual(["/data/a"]);
    expect(pages.message("pmsg_a")?.text).toBe("Hello");
    const made = pages.create({
      title: "Untitled page",
      projectId: null,
      runtime: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      reasoning: null,
      folders: [],
    });
    expect(pages.get(made.id)?.runtime).toBe("opencode");
    const onPi = pages.create({
      title: "Untitled page",
      projectId: null,
      runtime: "pi",
      model: "intuition/unsloth/Qwen3.8-27B-GGUF",
      reasoning: null,
      folders: [],
    });
    expect(pages.get(onPi.id)?.runtime).toBe("pi");
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO pages (id, title, runtime, model, created_at, updated_at)
           VALUES ('pg3', 'Plan', 'nope', 'x', ?, ?)`,
        )
        .run(now, now),
    ).toThrow(/CHECK/);
    expect(db.raw.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // Deleting a page still removes what belongs to it.
    pages.delete("pg1");
    expect(pages.message("pmsg_a")).toBeNull();
  });
});

describe("page runtimes migration (68), on any database", () => {
  /** A database at schema 67 (M4's 66 included: pages has task_id and step_id). */
  const at67 = () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pages-runtimes-"));
    dirs.push(dir);
    const file = join(dir, "kith.db");
    const at = MIGRATIONS.findIndex((migration) => migration.version === 68);
    const later = MIGRATIONS.splice(at);
    const old = new DatabaseSync(file);
    try {
      applyMigrations(old);
    } finally {
      MIGRATIONS.push(...later);
    }
    return { file, old };
  };
  const now = "2026-11-25T10:00:00.000Z";

  it("keeps a task's page columns, the indexes and a trigger on pages", () => {
    const { file, old } = at67();
    old
      .prepare(
        `INSERT INTO pages (id, title, runtime, model, task_id, step_id, created_at, updated_at)
         VALUES ('pg1', 'Plan', 'codex', 'm', 'task-1', 'step-2', ?, ?)`,
      )
      .run(now, now);
    old.exec(`CREATE TABLE page_audit (id TEXT);
      CREATE TRIGGER pages_audit AFTER UPDATE ON pages BEGIN
        INSERT INTO page_audit VALUES (new.id);
      END;
      CREATE VIEW page_titles AS SELECT id, title FROM pages;`);
    old.close();
    const db = new Database(file, logger);
    const row = db.raw.prepare("SELECT task_id, step_id FROM pages WHERE id = 'pg1'").get();
    expect(row).toEqual({ task_id: "task-1", step_id: "step-2" });
    const names = (type: string) =>
      (
        db.raw
          .prepare("SELECT name FROM sqlite_schema WHERE type = ? AND tbl_name = 'pages'")
          .all(type) as Array<{ name: string }>
      ).map((entry) => entry.name);
    expect(names("index")).toEqual(expect.arrayContaining(["idx_pages_project", "idx_pages_task"]));
    expect(names("trigger")).toEqual(["pages_audit"]);
    expect(db.raw.prepare("SELECT id FROM page_titles").all()).toEqual([{ id: "pg1" }]);
    db.raw.exec("UPDATE pages SET title = 'x' WHERE id = 'pg1'");
    expect(db.raw.prepare("SELECT id FROM page_audit").all()).toEqual([{ id: "pg1" }]);
  });

  it("is not stopped by a broken reference elsewhere in the database, and keys stay on", () => {
    const { file, old } = at67();
    // A row that refers to nothing, in a table that is not about pages (made while keys were off).
    old.exec("PRAGMA foreign_keys = OFF");
    old.exec(`CREATE TABLE parent_x (id TEXT PRIMARY KEY);
      CREATE TABLE child_x (parent TEXT REFERENCES parent_x(id));
      INSERT INTO child_x VALUES ('missing');`);
    old.close();
    const db = new Database(file, logger);
    expect(db.raw.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({
      v: expect.any(Number),
    });
    expect(
      (
        db.raw.prepare("SELECT version FROM schema_migrations WHERE version = 68").get() as {
          version: number;
        }
      ).version,
    ).toBe(68);
    expect(db.raw.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });

  it("is not stopped by a page that already refers to a removed project, after a deleted page", () => {
    // The rebuild must not renumber rows: a broken row seen at another rowid looks new.
    const { file, old } = at67();
    old.exec("PRAGMA foreign_keys = OFF");
    const add = old.prepare(
      `INSERT INTO pages (id, title, runtime, model, project_id, created_at, updated_at)
       VALUES (?, 'Plan', 'codex', 'm', ?, ?, ?)`,
    );
    add.run("a", null, now, now);
    add.run("b", null, now, now);
    add.run("c", "gone", now, now);
    old.exec("DELETE FROM pages WHERE id = 'a'");
    old.close();
    const db = new Database(file, logger);
    expect(
      db.raw.prepare("SELECT version FROM schema_migrations WHERE version = 68").get(),
    ).toEqual({ version: 68 });
    expect(db.raw.prepare("SELECT id FROM pages ORDER BY rowid").all()).toEqual([
      { id: "b" },
      { id: "c" },
    ]);
  });

  it("puts the keys back on when a migration that turned them off fails", () => {
    const { old } = at67();
    old.exec("PRAGMA foreign_keys = ON");
    MIGRATIONS.push({
      version: 9999,
      name: "fails",
      foreignKeysOff: true,
      up: () => {
        throw new Error("boom");
      },
    });
    try {
      expect(() => applyMigrations(old)).toThrow("boom");
    } finally {
      MIGRATIONS.pop();
    }
    expect(old.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    old.close();
  });
});

describe("PageRepository", () => {
  it("creates, reads, lists, updates and deletes a page", () => {
    const { pages, repos } = open();
    const project = repos.createProject({
      name: "P",
      canonicalPath: "/tmp/p",
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const page = newPage(pages);
    const inProject = newPage(pages, project.id);
    expect(page).toMatchObject({
      title: "Untitled page",
      projectId: null,
      runtime: "codex",
      model: "gpt-6-luna",
      reasoning: null,
      status: "idle",
      nativeSession: null,
      sessionIdentity: null,
      usageHoldUntil: null,
    });
    expect(pages.get(page.id)).toEqual(page);
    expect(pages.get("page_missing")).toBeNull();
    expect(pages.folders(page.id)).toEqual(["/data/a", "/data/b"]);
    expect(
      pages
        .list()
        .map((p) => p.id)
        .sort(),
    ).toEqual([page.id, inProject.id].sort());
    expect(pages.list({ projectId: null }).map((p) => p.id)).toEqual([page.id]);
    expect(pages.list({ projectId: project.id }).map((p) => p.id)).toEqual([inProject.id]);

    const updated = pages.update(page.id, {
      title: "Trials",
      status: "working",
      nativeSession: "thread-1",
      sessionIdentity: "abc",
      usageHoldUntil: "2026-11-26T00:00:00.000Z",
    });
    expect(updated).toMatchObject({
      title: "Trials",
      status: "working",
      nativeSession: "thread-1",
      sessionIdentity: "abc",
      usageHoldUntil: "2026-11-26T00:00:00.000Z",
    });
    expect(pages.get(page.id)).toEqual(updated);
    expect(pages.update(page.id, { nativeSession: null }).nativeSession).toBeNull();

    pages.addVersion({
      pageId: page.id,
      n: 1,
      whatChanged: "first",
      sha256: "x",
      summary: SUMMARY,
    });
    pages.addMessage({ pageId: page.id, role: "user", text: "hi", status: "queued" });
    pages.addOverride(page.id, "h1");
    pages.delete(page.id);
    expect(pages.get(page.id)).toBeNull();
    expect(pages.folders(page.id)).toEqual([]);
    expect(pages.versions(page.id)).toEqual([]);
    expect(pages.messages(page.id, { limit: 10 })).toEqual([]);
    expect(pages.overrides(page.id)).toEqual([]);
  });

  it("keeps a project's pages with no project when the project is removed", () => {
    const { pages, repos } = open();
    const project = repos.createProject({
      name: "P",
      canonicalPath: "/tmp/p",
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const page = newPage(pages, project.id);
    repos.removeProject(project.id);
    expect(pages.get(page.id)?.projectId).toBeNull();
    expect(pages.list({ projectId: null }).map((p) => p.id)).toEqual([page.id]);
  });

  it("a version stored with a kind in its summary reads back without it", () => {
    const { db, pages } = open();
    const page = newPage(pages);
    db.raw
      .prepare(
        `INSERT INTO page_versions (page_id, n, what_changed, sha256, summary_json, created_at)
         VALUES (?, 1, 'old', 'aa', ?, 't')`,
      )
      .run(page.id, JSON.stringify({ ...SUMMARY, kind: "plan" }));
    const [version] = pages.versions(page.id);
    expect(version!.summary).toEqual(SUMMARY);
    expect(version!.summary).not.toHaveProperty("kind");
  });

  it("a stored summary that fails the schema still reads back", () => {
    const { db, pages } = open();
    const page = newPage(pages);
    db.raw
      .prepare(
        `INSERT INTO page_versions (page_id, n, what_changed, sha256, summary_json, created_at)
         VALUES (?, 1, 'old', 'aa', ?, 't')`,
      )
      .run(page.id, JSON.stringify({ title: "Odd", summary: "No sections." }));
    expect(() => pages.versions(page.id)).not.toThrow();
    expect(pages.version(page.id, 1)?.summary).toMatchObject({ title: "Odd" });
  });

  it("stores versions with their summary and script error", () => {
    const { pages } = open();
    const page = newPage(pages);
    const v1 = pages.addVersion({
      pageId: page.id,
      n: 1,
      whatChanged: "First draft",
      sha256: "aa",
      summary: SUMMARY,
    });
    expect(v1).toMatchObject({
      pageId: page.id,
      n: 1,
      whatChanged: "First draft",
      sha256: "aa",
      summary: SUMMARY,
      scriptError: null,
    });
    pages.addVersion({
      pageId: page.id,
      n: 2,
      whatChanged: "More",
      sha256: "bb",
      summary: SUMMARY,
    });
    expect(() =>
      pages.addVersion({ pageId: page.id, n: 2, whatChanged: "x", sha256: "cc", summary: SUMMARY }),
    ).toThrow();
    expect(pages.versions(page.id).map((v) => v.n)).toEqual([1, 2]);
    pages.setScriptError(page.id, 1, "ReferenceError: x is not defined");
    expect(pages.version(page.id, 1)?.scriptError).toBe("ReferenceError: x is not defined");
    pages.setScriptError(page.id, 1, null);
    expect(pages.version(page.id, 1)?.scriptError).toBeNull();
    expect(pages.version(page.id, 3)).toBeNull();
  });

  it("stores which sections changed; a version recorded without them has none", () => {
    const { pages } = open();
    const page = newPage(pages);
    const old = pages.addVersion({
      pageId: page.id,
      n: 1,
      whatChanged: "First draft",
      sha256: "aa",
      summary: SUMMARY,
    });
    expect(old.changes).toBeNull();
    const changes = { added: ["runs"], removed: ["trials"], changed: ["goal"], pageWide: false };
    const v2 = pages.addVersion({
      pageId: page.id,
      n: 2,
      whatChanged: "Renamed",
      sha256: "bb",
      summary: SUMMARY,
      changes,
    });
    expect(v2.changes).toEqual(changes);
    expect(pages.versions(page.id).map((v) => v.changes)).toEqual([null, changes]);
  });

  it("a version's changes stored before page-wide changes were recorded read as not page-wide", () => {
    const { pages, db } = open();
    const page = newPage(pages);
    pages.addVersion({ pageId: page.id, n: 1, whatChanged: "a", sha256: "aa", summary: SUMMARY });
    db.raw
      .prepare("UPDATE page_versions SET changed_json = ? WHERE n = 1")
      .run(JSON.stringify({ added: ["goal"], removed: [], changed: [] }));
    expect(pages.version(page.id, 1)?.changes).toEqual({
      added: ["goal"],
      removed: [],
      changed: [],
      pageWide: false,
    });
  });

  it("keeps messages in order, takes queued ones oldest first, and pages back", () => {
    const { pages } = open();
    const page = newPage(pages);
    const part = { section: "trials", label: "Trial 2", text: "5e-5", version: 1 };
    const first = pages.addMessage({ pageId: page.id, role: "user", text: "a", status: "queued" });
    const second = pages.addMessage({
      pageId: page.id,
      role: "user",
      text: "b",
      status: "queued",
      parts: [{ part, comment: "b" }],
    });
    expect(second.parts).toEqual([{ part, comment: "b" }]);
    expect(first.parts).toEqual([]);
    expect(first.versionN).toBeNull();
    expect(pages.nextQueued(page.id)?.id).toBe(first.id);

    pages.updateMessage(first.id, { status: "reading" });
    expect(pages.nextQueued(page.id)?.id).toBe(second.id);
    const reply = pages.addMessage({
      pageId: page.id,
      role: "assistant",
      text: "",
      status: "streaming",
    });
    pages.appendMessageText(reply.id, "Hel");
    pages.appendMessageText(reply.id, "lo");
    const done = pages.updateMessage(reply.id, { status: "done", versionN: 1 });
    expect(done).toMatchObject({ text: "Hello", status: "done", versionN: 1 });
    pages.updateMessage(second.id, { status: "done" });
    expect(pages.nextQueued(page.id)).toBeNull();

    const all = pages.messages(page.id, { limit: 10 });
    expect(all.map((m) => m.text)).toEqual(["a", "b", "Hello"]);
    expect(pages.messages(page.id, { limit: 2 }).map((m) => m.text)).toEqual(["b", "Hello"]);
    expect(pages.messages(page.id, { before: reply.id, limit: 1 }).map((m) => m.text)).toEqual([
      "b",
    ]);
    expect(pages.messages(page.id, { before: first.id, limit: 5 })).toEqual([]);
  });

  it("an update leaves keys given as undefined as they are", () => {
    const { pages } = open();
    const page = newPage(pages);
    pages.update(page.id, { nativeSession: "thread-1" });
    const updated = pages.update(page.id, {
      title: undefined,
      model: undefined,
      nativeSession: undefined,
      status: "working",
    });
    expect(updated).toMatchObject({
      title: "Untitled page",
      model: "gpt-6-luna",
      nativeSession: "thread-1",
      status: "working",
    });
  });

  it("clamps the message page size and refuses a cursor from another page", () => {
    const { pages } = open();
    const page = newPage(pages);
    const other = newPage(pages);
    for (let i = 0; i < 230; i++) {
      pages.addMessage({ pageId: page.id, role: "user", text: `m${i}`, status: "done" });
    }
    const foreign = pages.addMessage({ pageId: other.id, role: "user", text: "x", status: "done" });
    expect(pages.messages(page.id)).toHaveLength(50);
    expect(pages.messages(page.id).at(-1)?.text).toBe("m229");
    expect(pages.messages(page.id, { limit: 1000 })).toHaveLength(200);
    expect(pages.messages(page.id, { limit: 0 })).toHaveLength(1);
    expect(pages.messages(page.id, { limit: -5 })).toHaveLength(1);
    expect(() => pages.messages(page.id, { before: foreign.id, limit: 10 })).toThrow(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
    expect(() => pages.messages(page.id, { before: "pmsg_missing", limit: 10 })).toThrow(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
  });

  it("records secret overrides once each", () => {
    const { pages } = open();
    const page = newPage(pages);
    expect(pages.overrides(page.id)).toEqual([]);
    pages.addOverride(page.id, "h1");
    pages.addOverride(page.id, "h1");
    pages.addOverride(page.id, "h2");
    expect(pages.overrides(page.id).sort()).toEqual(["h1", "h2"]);
  });
});

describe("page contracts", () => {
  it("validates a create request", () => {
    const base = {
      request: "A plan",
      folders: ["/data"],
      pointAt: [],
      runtime: "claude",
      model: "haiku",
    };
    expect(CreatePageInputSchema.safeParse(base).success).toBe(true);
    expect(CreatePageInputSchema.safeParse({ ...base, projectId: null }).success).toBe(true);
    expect(CreatePageInputSchema.safeParse({ ...base, request: "" }).success).toBe(false);
    expect(CreatePageInputSchema.safeParse({ ...base, request: "x".repeat(20001) }).success).toBe(
      false,
    );
    expect(CreatePageInputSchema.safeParse({ ...base, folders: ["relative"] }).success).toBe(false);
    expect(
      CreatePageInputSchema.safeParse({ ...base, folders: Array(21).fill("/d") }).success,
    ).toBe(false);
    expect(CreatePageInputSchema.safeParse({ ...base, runtime: "opencode" }).success).toBe(true);
    expect(CreatePageInputSchema.safeParse({ ...base, runtime: "pi" }).success).toBe(true);
    expect(CreatePageInputSchema.safeParse({ ...base, runtime: "copilot" }).success).toBe(false);
  });

  it("limits a part's text", () => {
    const part = { section: null, label: null, text: "x", version: 1 };
    expect(PagePartSchema.safeParse(part).success).toBe(true);
    expect(PagePartSchema.safeParse({ ...part, text: "x".repeat(4001) }).success).toBe(false);
  });

  it("has the page events", () => {
    for (const type of ["page.updated", "page.message", "page.version"]) {
      expect(EventTypeSchema.safeParse(type).success).toBe(true);
    }
  });
});

describe("Pages M5 migrations", () => {
  it("65 and 67 run again on a database that already has them, changing nothing", () => {
    const { db } = open();
    const columns = (table: string) =>
      db.raw
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => row.name);
    const before = ["page_libraries", "page_versions", "page_messages", "task_page_links"].map(
      columns,
    );
    for (const name of ["page_libraries", "task_page_link_dismissed"]) {
      const migration = MIGRATIONS.find((entry) => entry.name === name)!;
      const up = migration.up;
      if (typeof up === "string") throw new Error(`${name} is plain SQL`);
      expect(() => up(db.raw)).not.toThrow();
    }
    expect(
      ["page_libraries", "page_versions", "page_messages", "task_page_links"].map(columns),
    ).toEqual(before);
  });
});
