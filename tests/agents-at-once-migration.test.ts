import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EnginePolicySchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import {
  currentSchemaVersion,
  MIGRATIONS,
  runMigrationUp,
} from "../apps/server/src/db/migrations.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { SettingsService } from "../apps/server/src/services/settings-service.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const logger = createLogger({ toStdout: false, level: "error" });

describe("migration 26 agents_at_once", () => {
  it("migrates old limits away", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig-"));
    tempDirs.push(dir);
    const path = join(dir, "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    old.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    for (const migration of MIGRATIONS.filter((m) => m.version <= 25)) {
      runMigrationUp(old, migration);
      old
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, "2026-01-01T00:00:00.000Z");
    }
    const put = (key: string, value: unknown) =>
      old
        .prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)")
        .run(key, JSON.stringify(value), "2026-01-01T00:00:00.000Z");
    put("execution", { memoryReserveMb: 512, eventRetention: 1000, sessionsPerAccount: 3 });
    put("providers", { enabled: ["codex"], defaultModels: [], sessionsAtOnce: { codex: 2 } });
    old
      .prepare(
        `INSERT INTO projects (id, name, canonical_path, default_selection_json, concurrency_override, created_at, updated_at)
         VALUES ('prj_1','P','/tmp/p','{}',3,'t','t')`,
      )
      .run();
    old
      .prepare(
        `INSERT INTO projects (id, name, canonical_path, default_selection_json, concurrency_override, created_at, updated_at)
         VALUES ('prj_big','Big','/tmp/big','{}',40,'t','t')`,
      )
      .run();
    old
      .prepare(
        `INSERT INTO tasks (id, project_id, title, prompt, selection_json, status, created_at, updated_at)
         VALUES ('tsk_1','prj_1','T','p','{}','queued','t','t')`,
      )
      .run();
    old
      .prepare(
        "INSERT INTO orchestration_runs (task_id, policy_json, created_at, updated_at) VALUES ('tsk_1', ?, 't', 't')",
      )
      .run(
        JSON.stringify({
          leadAgentId: "agt_1",
          maxParallelWorkers: 3,
          maxAgentSessions: 1,
          workflowVersion: 2,
        }),
      );
    expect(currentSchemaVersion(old)).toBe(25);
    old.close();

    const db = new Database(path, logger);
    expect(currentSchemaVersion(db.raw)).toBe(MIGRATIONS.at(-1)!.version);
    const repos = new Repositories(db);
    const settings = new SettingsService(loadConfig({ dataDir: dir }), repos);
    expect(settings.get()).toEqual({
      memoryReserveMb: 512,
      maxLeadWorkerAgents: 2,
      worktreeRetention: 10,
    });
    expect(settings.providers()).not.toHaveProperty("sessionsAtOnce");
    const projectColumns = db.raw.prepare("PRAGMA table_info(projects)").all() as Array<{
      name: string;
    }>;
    expect(projectColumns.map((c) => c.name)).not.toContain("concurrency_override");
    expect(projectColumns.map((c) => c.name)).not.toContain("agents_at_once");
    expect(repos.getProject("prj_1")?.name).toBe("P");
    const row = db.raw
      .prepare("SELECT policy_json FROM orchestration_runs WHERE task_id = 'tsk_1'")
      .get() as { policy_json: string };
    const policy = EnginePolicySchema.parse(JSON.parse(row.policy_json));
    expect(policy).not.toHaveProperty("maxParallelWorkers");
    expect(policy).not.toHaveProperty("maxAgentSessions");
    const columns = db.raw.prepare("PRAGMA table_info(runtime_profiles)").all() as Array<{
      name: string;
    }>;
    expect(columns.map((c) => c.name)).toContain("max_sessions");
    expect(repos.listLoginHolds()).toEqual([]);
    repos.setLoginHold({
      accountKey: "a",
      until: null,
      reason: "r",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    repos.setLoginHold({
      accountKey: "b",
      until: "2026-01-01T00:00:00.000Z",
      reason: "r",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    repos.clearExpiredLoginHolds("2026-02-01T00:00:00.000Z");
    expect(repos.listLoginHolds().map((h) => h.accountKey)).toEqual(["a"]);
    repos.clearLoginHold("a");
    expect(repos.listLoginHolds()).toEqual([]);
    db.close();
  });
});

describe("migration 27 retire_v1_engine", () => {
  it("cancels unfinished version-1 runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig-"));
    tempDirs.push(dir);
    const path = join(dir, "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    old.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    for (const migration of MIGRATIONS.filter((m) => m.version <= 26)) {
      runMigrationUp(old, migration);
      old
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, "2026-01-01T00:00:00.000Z");
    }
    old
      .prepare(
        `INSERT INTO projects (id, name, canonical_path, default_selection_json, created_at, updated_at)
         VALUES ('prj_1','P','/tmp/p','{}','t','t')`,
      )
      .run();
    const addRun = (taskId: string, status: string, phase: string, policy: object) => {
      old
        .prepare(
          `INSERT INTO tasks (id, project_id, title, prompt, selection_json, status, created_at, updated_at)
           VALUES (?,'prj_1','T','p','{}',?,'t','t')`,
        )
        .run(taskId, status);
      old
        .prepare(
          "INSERT INTO orchestration_runs (task_id, policy_json, phase, created_at, updated_at) VALUES (?, ?, ?, 't', 't')",
        )
        .run(taskId, JSON.stringify(policy), phase);
    };
    addRun("tsk_v1", "running", "working", { leadAgentId: "agt_1" });
    addRun("tsk_v2", "running", "working", { leadAgentId: "agt_1", workflowVersion: 2 });
    addRun("tsk_v1_done", "failed", "failed", { leadAgentId: "agt_1", workflowVersion: 1 });
    expect(currentSchemaVersion(old)).toBe(26);
    old.close();

    const db = new Database(path, logger);
    expect(currentSchemaVersion(db.raw)).toBe(MIGRATIONS.at(-1)!.version);
    const run = (taskId: string) =>
      db.raw
        .prepare(
          "SELECT r.phase, r.policy_json, t.status, t.last_result_summary FROM orchestration_runs r JOIN tasks t ON t.id = r.task_id WHERE r.task_id = ?",
        )
        .get(taskId) as {
        phase: string;
        policy_json: string;
        status: string;
        last_result_summary: string | null;
      };
    expect(run("tsk_v1")).toMatchObject({
      phase: "cancelled",
      status: "cancelled",
      last_result_summary: "Created by an older Kith version; start it again.",
    });
    expect(run("tsk_v2")).toMatchObject({ phase: "working", status: "running" });
    expect(run("tsk_v2").last_result_summary).toBeNull();
    expect(run("tsk_v1_done")).toMatchObject({ phase: "failed", status: "failed" });
    for (const taskId of ["tsk_v1", "tsk_v2", "tsk_v1_done"])
      expect(JSON.parse(run(taskId).policy_json)).not.toHaveProperty("workflowVersion");
    db.close();
  });
});

describe("migration 28 criteria_notes", () => {
  it("renames the stand-in criterion and turns the unconfirmed-evidence warning into a note", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig-"));
    tempDirs.push(dir);
    const path = join(dir, "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    old.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    for (const migration of MIGRATIONS.filter((m) => m.version <= 27)) {
      runMigrationUp(old, migration);
      old
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, "2026-01-01T00:00:00.000Z");
    }
    old
      .prepare(
        `INSERT INTO projects (id, name, canonical_path, default_selection_json, created_at, updated_at)
         VALUES ('prj_1','P','/tmp/p','{}','t','t')`,
      )
      .run();
    old
      .prepare(
        `INSERT INTO tasks (id, project_id, title, prompt, selection_json, status, created_at, updated_at)
         VALUES ('tsk_1','prj_1','T','p','{}','awaiting_review','t','t')`,
      )
      .run();
    const state = {
      criteria: [
        { criterion: "The task objective", outcome: "unverified", evidence: [], reason: "r" },
        {
          criterion: "AC2",
          outcome: "met",
          evidence: ["data/x"],
          reason: "r",
          warning: "Kith could not confirm the cited evidence.",
        },
      ],
    };
    old
      .prepare(
        "INSERT INTO orchestration_workflows (task_id, state_json, updated_at) VALUES (?, ?, 't')",
      )
      .run("tsk_1", JSON.stringify(state));
    old.close();

    const db = new Database(path, logger);
    expect(currentSchemaVersion(db.raw)).toBe(MIGRATIONS.at(-1)!.version);
    const row = db.raw
      .prepare("SELECT state_json FROM orchestration_workflows WHERE task_id = 'tsk_1'")
      .get() as { state_json: string };
    const criteria = JSON.parse(row.state_json).criteria;
    expect(criteria[0].criterion).toBe("Overall result");
    expect(criteria[1].warning).toBeNull();
    expect(criteria[1].note).toMatch(/files outside Git/);
    db.close();
  });
});
