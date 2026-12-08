import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { acquireInstanceLock, Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import {
  applyMigrations,
  currentSchemaVersion,
  MIGRATIONS,
  type Migration,
} from "../apps/server/src/db/migrations.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kith-db-"));
  tempDirs.push(dir);
  return dir;
}

const logger = createLogger({ toStdout: false, level: "error" });

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("database", () => {
  it("logs an after-commit callback that throws and still runs the later ones", () => {
    const errors: Array<{ scope: string; message: string; meta?: Record<string, unknown> }> = [];
    const recording = (scope: string): typeof logger => ({
      ...logger,
      error: (message, meta) => errors.push({ scope, message, meta }),
      child: (child) => recording(`${scope}.${child}`),
    });
    const db = new Database(join(tempDir(), "test.sqlite"), recording("kith"));
    const ran: string[] = [];
    db.transaction(() => {
      db.afterCommit(() => {
        throw new Error("notify failed");
      });
      db.afterCommit(() => ran.push("second"));
    });
    expect(ran).toEqual(["second"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.scope).toBe("kith.database");
    expect(errors[0]!.meta).toMatchObject({ error: "notify failed" });
    db.close();
  });

  it("applies migrations and persists entities", () => {
    const dir = tempDir();
    const db = new Database(join(dir, "test.sqlite"), logger);
    expect(currentSchemaVersion(db.raw)).toBe(MIGRATIONS.at(-1)!.version);
    const repos = new Repositories(db);
    const project = repos.createProject({
      name: "Demo",
      canonicalPath: join(dir, "demo"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: {
        runtime: "codex",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      harnessInstructions: null,
    });
    expect(repos.getProject(project.id)?.name).toBe("Demo");

    const task = repos.createTask({
      projectId: project.id,
      title: "Write code",
      prompt: "Do it",
      acceptanceCriteria: null,
      baseRef: "main",
      selection: {
        runtime: "codex",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      priority: 2,
    });
    const queued = repos.transitionTask(task.id, ["draft"], "queued");
    expect(queued.status).toBe("queued");
    expect(queued.revision).toBe(1);
    expect(() => repos.transitionTask(task.id, ["draft"], "queued")).toThrow(/expected one of/);
    db.close();
  });

  it("deduplicates interactions and stores events with replay", () => {
    const dir = tempDir();
    const db = new Database(join(dir, "test.sqlite"), logger);
    const repos = new Repositories(db);
    const store = new EventStore(db);
    const project = repos.createProject({
      name: "Demo",
      canonicalPath: join(dir, "demo"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: {
        runtime: "opencode",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      harnessInstructions: null,
    });
    const task = repos.createTask({
      projectId: project.id,
      title: "T",
      prompt: "P",
      acceptanceCriteria: null,
      baseRef: null,
      selection: {
        runtime: "opencode",
        profileId: null,
        provider: null,
        model: null,
        reasoningEffort: null,
      },
      priority: 1,
    });
    const attempt = repos.createAttempt({
      taskId: task.id,
      runtime: "opencode",
      profileId: null,
      model: "beam-free",
      state: "starting",
    });
    const first = repos.createInteraction({
      taskId: task.id,
      attemptId: attempt.id,
      nativeSessionId: "s1",
      nativeRequestId: "req-1",
      kind: "permission",
      operation: "external_directory",
      resource: "/tmp/x",
      displaySummary: "Access /tmp/x",
      details: {},
      allowedResponses: ["once", "reject"],
    });
    const second = repos.createInteraction({
      taskId: task.id,
      attemptId: attempt.id,
      nativeSessionId: "s1",
      nativeRequestId: "req-1",
      kind: "permission",
      operation: "external_directory",
      resource: "/tmp/x",
      displaySummary: "Access /tmp/x",
      details: {},
      allowedResponses: ["once", "reject"],
    });
    expect(second.id).toBe(first.id);

    repos.markInteractionResponding(first.id);
    repos.resolveInteraction(first.id, { response: "reject" });
    expect(repos.getInteraction(first.id)?.status).toBe("resolved");
    expect(() => repos.markInteractionResponding(first.id)).toThrow(/already resolved/);
    // Asked again under the id of an answered question: an error, never a question nobody sees.
    expect(() =>
      repos.createInteraction({
        taskId: task.id,
        attemptId: attempt.id,
        nativeSessionId: "s1",
        nativeRequestId: "req-1",
        kind: "permission",
        operation: "command",
        resource: "ls",
        displaySummary: "Run ls",
        details: {},
        allowedResponses: ["once", "reject"],
      }),
    ).toThrow(/already answered/);

    const e1 = store.append("task.created", {
      taskId: task.id,
      projectId: project.id,
      payload: { a: 1 },
    });
    const e2 = store.append("task.queued", {
      taskId: task.id,
      projectId: project.id,
      payload: { b: 2 },
    });
    expect(e2.id).toBeGreaterThan(e1.id);
    expect(store.listSince(e1.id)).toHaveLength(1);
    expect(store.listSince(0, { taskId: task.id })).toHaveLength(2);
    db.close();
  });

  it("prevents two instances from holding the lock", () => {
    const dir = tempDir();
    const first = acquireInstanceLock(dir);
    expect(() => acquireInstanceLock(dir)).toThrow(/Another Kith Crew instance/);
    first.release();
    const second = acquireInstanceLock(dir);
    second.release();
  });

  it("lists migrations in strictly ascending versions", () => {
    const versions = MIGRATIONS.map((migration) => migration.version);
    for (let i = 1; i < versions.length; i++)
      expect(versions[i], `after ${versions[i - 1]}`).toBeGreaterThan(versions[i - 1]!);
  });

  it("orders Pages M5's 65 and 67 around M4's 66, and runs whichever a database lacks", () => {
    const versions = MIGRATIONS.map((migration) => migration.version);
    expect(versions.slice(versions.indexOf(65), versions.indexOf(65) + 3)).toEqual([65, 66, 67]);
    const columns = (raw: DatabaseSync, table: string) =>
      (raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      );
    // A database from M5 alone (65 and 67, not 66) gets M4's task columns.
    const dir = tempDir();
    const path = join(dir, "kith-crew.sqlite");
    new Database(path, logger).close();
    let raw = new DatabaseSync(path);
    raw.exec(`DROP INDEX idx_pages_task;
      ALTER TABLE pages DROP COLUMN task_id;
      ALTER TABLE pages DROP COLUMN step_id;
      DELETE FROM schema_migrations WHERE version = 66`);
    raw.close();
    let db = new Database(path, logger);
    expect(columns(db.raw, "pages")).toEqual(expect.arrayContaining(["task_id", "step_id"]));
    expect(db.raw.prepare("SELECT 1 FROM schema_migrations WHERE version = 66").get()).toBeTruthy();
    db.close();
    // A database from M4 alone (66, not 65 or 67) gets M5's tables and columns.
    raw = new DatabaseSync(path);
    raw.exec(`DROP TABLE page_libraries;
      ALTER TABLE page_versions DROP COLUMN libraries_json;
      ALTER TABLE page_messages DROP COLUMN library_request_json;
      ALTER TABLE task_page_links DROP COLUMN dismissed_version;
      DELETE FROM schema_migrations WHERE version IN (65, 67)`);
    raw.close();
    db = new Database(path, logger);
    expect(columns(db.raw, "page_versions")).toContain("libraries_json");
    expect(columns(db.raw, "task_page_links")).toContain("dismissed_version");
    expect(columns(db.raw, "pages")).toContain("task_id");
    db.close();
  });

  it("backs up before migrating when any migration is missing, not only ones above the highest", () => {
    // A database that has 64 (Pages M2) but not 63 (Pages M3): its highest is the latest.
    const dir = tempDir();
    const path = join(dir, "kith-crew.sqlite");
    new Database(path, logger).close();
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE task_page_links; DELETE FROM schema_migrations WHERE version = 63");
    expect(currentSchemaVersion(raw)).toBe(MIGRATIONS.at(-1)!.version);
    raw.close();
    const backups = () =>
      readdirSync(dir).filter((name) => name.startsWith("kith-crew.sqlite.bak-"));
    expect(backups()).toEqual([]);

    const db = new Database(path, logger);
    expect(backups()).toHaveLength(1);
    const kept = new DatabaseSync(join(dir, backups()[0]!));
    expect(
      kept.prepare("SELECT 1 FROM schema_migrations WHERE version = 63").get(),
    ).toBeUndefined();
    kept.close();
    expect(db.raw.prepare("SELECT 1 FROM schema_migrations WHERE version = 63").get()).toBeTruthy();
    db.close();
  });

  it("takes no backup when every migration is applied", () => {
    const dir = tempDir();
    const path = join(dir, "kith-crew.sqlite");
    new Database(path, logger).close();
    new Database(path, logger).close();
    expect(readdirSync(dir).filter((name) => name.includes(".bak-"))).toEqual([]);
  });
});

describe("function migrations and composable transactions", () => {
  function withFixture<T>(migration: Migration, run: (db: DatabaseSync) => T): T {
    MIGRATIONS.push(migration);
    try {
      const db = new DatabaseSync(join(tempDir(), "fn.sqlite"));
      try {
        return run(db);
      } finally {
        db.close();
      }
    } finally {
      MIGRATIONS.splice(MIGRATIONS.indexOf(migration), 1);
    }
  }
  const tableExists = (db: DatabaseSync, name: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined;

  it("function migration runs inside BEGIN IMMEDIATE and rolls back on throw (schema_migrations unchanged, table absent)", () => {
    const latest = MIGRATIONS.at(-1)!.version;
    let sawTransaction = false;
    withFixture(
      {
        version: latest + 1,
        name: "fixture_fails",
        up: (db) => {
          sawTransaction = db.isTransaction;
          db.exec("CREATE TABLE fixture_table (id INTEGER)");
          throw new Error("fixture failed");
        },
      },
      (db) => {
        expect(() => applyMigrations(db)).toThrow("fixture failed");
        expect(sawTransaction).toBe(true);
        expect(currentSchemaVersion(db)).toBe(latest);
        expect(tableExists(db, "fixture_table")).toBe(false);
      },
    );
  });

  it("rerun is idempotent", () => {
    const latest = MIGRATIONS.at(-1)!.version;
    let runs = 0;
    withFixture(
      {
        version: latest + 1,
        name: "fixture_ok",
        up: (db) => {
          runs += 1;
          db.exec("CREATE TABLE fixture_table (id INTEGER)");
        },
      },
      (db) => {
        expect(applyMigrations(db).current).toBe(latest + 1);
        expect(applyMigrations(db).applied).toEqual([]);
        expect(runs).toBe(1);
        expect(tableExists(db, "fixture_table")).toBe(true);
      },
    );
  });

  it("nested WorkflowStore.transaction inside Database.transaction commits once; inner throw rolls back outer", () => {
    const db = new Database(join(tempDir(), "nest.sqlite"), logger);
    try {
      const workflows = new WorkflowStore(db);
      db.raw.exec("CREATE TABLE nest_probe (v TEXT)");
      const count = () =>
        (db.raw.prepare("SELECT COUNT(*) AS n FROM nest_probe").get() as { n: number }).n;
      expect(db.inTransaction).toBe(false);
      db.transaction((raw) => {
        raw.exec("INSERT INTO nest_probe VALUES ('outer')");
        workflows.transaction(() => {
          expect(db.inTransaction).toBe(true);
          raw.exec("INSERT INTO nest_probe VALUES ('inner')");
        });
        expect(db.inTransaction).toBe(true);
      });
      expect(db.inTransaction).toBe(false);
      expect(count()).toBe(2);

      expect(() =>
        db.transaction((raw) => {
          raw.exec("INSERT INTO nest_probe VALUES ('outer2')");
          workflows.transaction(() => {
            raw.exec("INSERT INTO nest_probe VALUES ('inner2')");
            throw new Error("inner failed");
          });
        }),
      ).toThrow("inner failed");
      expect(count()).toBe(2);

      // Swallowing the inner failure must not let the outer commit partial work.
      expect(() =>
        db.transaction((raw) => {
          raw.exec("INSERT INTO nest_probe VALUES ('outer3')");
          try {
            workflows.transaction(() => {
              throw new Error("inner failed");
            });
          } catch {
            /* swallowed */
          }
        }),
      ).toThrow();
      expect(count()).toBe(2);
      expect(db.inTransaction).toBe(false);
    } finally {
      db.close();
    }
  });
});
