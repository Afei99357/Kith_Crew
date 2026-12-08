import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { AgentRepository } from "../apps/server/src/db/agent-repository.js";
import { Database } from "../apps/server/src/db/database.js";
import type { EventStore } from "../apps/server/src/db/event-store.js";
import {
  currentSchemaVersion,
  MIGRATIONS,
  runMigrationUp,
} from "../apps/server/src/db/migrations.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { createLogger } from "../apps/server/src/logger.js";
import { AgentService } from "../apps/server/src/services/agent-service.js";
import type { RuntimeRegistry } from "../apps/server/src/services/runtime-registry.js";
import { SettingsService } from "../apps/server/src/services/settings-service.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const logger = createLogger({ toStdout: false, level: "error" });
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "kith-mig-"));
  tempDirs.push(dir);
  return dir;
};

describe("migration 30 helper_agents", () => {
  it("migration 30 renames the global limit and seeds project helper rows", () => {
    const dir = tempDir();
    const path = join(dir, "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    old.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    for (const migration of MIGRATIONS.filter((m) => m.version <= 29)) {
      runMigrationUp(old, migration);
      old
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, "2026-01-01T00:00:00.000Z");
    }
    old
      .prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('execution', ?, 't')")
      .run(
        JSON.stringify({
          memoryReserveMb: 512,
          eventRetention: 1000,
          agentsAtOnce: 3,
        }),
      );
    for (const id of ["prj_1", "prj_none"])
      old
        .prepare(
          `INSERT INTO projects (id, name, canonical_path, default_selection_json, created_at, updated_at)
           VALUES (?, ?, ?, '{}', 't', 't')`,
        )
        .run(id, id, `/tmp/${id}`);
    const agent = (id: string, isDefault: number, model: string) =>
      old
        .prepare(
          `INSERT INTO project_agents (id, project_id, name, runtime, profile_id, provider, model,
             reasoning_effort, is_default, created_at, updated_at)
           VALUES (?, 'prj_1', ?, 'codex', NULL, NULL, ?, 'low', ?, 't', 't')`,
        )
        .run(id, id, model, isDefault);
    agent("agt_other", 0, "gpt-other");
    agent("agt_default", 1, "gpt-6-luna");
    expect(currentSchemaVersion(old)).toBe(29);
    old.close();

    const db = new Database(path, logger);
    expect(currentSchemaVersion(db.raw)).toBe(MIGRATIONS.at(-1)!.version);
    const repos = new Repositories(db);
    const settings = new SettingsService(loadConfig({ dataDir: dir }), repos);
    expect(settings.get()).toMatchObject({ maxLeadWorkerAgents: 3 });
    expect(settings.get()).not.toHaveProperty("agentsAtOnce");
    const stored = repos.getSetting<Record<string, unknown>>("execution", {});
    expect(stored).not.toHaveProperty("agentsAtOnce");
    expect(stored.maxLeadWorkerAgents).toBe(3);
    expect(repos.getProject("prj_1")!.helperAgents).toEqual([
      {
        runtime: "codex",
        profileId: null,
        provider: null,
        model: "gpt-6-luna",
        reasoningEffort: "low",
      },
    ]);
    expect(repos.getProject("prj_1")!.helpersEnabled).toBe(true);
    expect(repos.getProject("prj_none")!.helperAgents).toEqual([]);
    expect(repos.getProject("prj_none")!.helpersEnabled).toBe(false);
    const ownership = db.raw.prepare("PRAGMA table_info(orchestration_ownership)").all() as Array<{
      name: string;
      dflt_value: string | null;
    }>;
    expect(ownership.find((c) => c.name === "kind")?.dflt_value).toBe("'agent'");
    db.close();
  });

  it("new project starts with one helper row equal to the default lead", () => {
    const dir = tempDir();
    const db = new Database(join(dir, "new.sqlite"), logger);
    const repos = new Repositories(db);
    const selection = {
      runtime: "codex" as const,
      profileId: null,
      provider: null,
      model: "gpt-6-luna",
      reasoningEffort: "high" as const,
    };
    const project = repos.createProject({
      name: "P",
      canonicalPath: dir,
      gitCommonDir: null,
      isGitRepo: false,
      baseRef: null,
      defaultSelection: selection,
      harnessInstructions: null,
      enabledRuntimes: ["codex"],
    });
    expect(project.helperAgents).toEqual([]);
    expect(project.helpersEnabled).toBe(false);
    const service = new AgentService(
      new AgentRepository(db),
      repos,
      {} as RuntimeRegistry,
      {} as EventStore,
    );
    const lead = service.ensureProjectDefault(project.id)!;
    expect(repos.getProject(project.id)!.helperAgents).toEqual([
      {
        runtime: lead.runtime,
        profileId: lead.profileId,
        provider: lead.provider,
        model: lead.model,
        reasoningEffort: lead.reasoningEffort,
      },
    ]);
    expect(repos.getProject(project.id)!.helpersEnabled).toBe(true);
    // Turning helpers off sticks and keeps the rows: listing agents again does not re-seed it.
    repos.updateProject(project.id, { helpersEnabled: false });
    service.list(project.id);
    expect(repos.getProject(project.id)!.helpersEnabled).toBe(false);
    expect(repos.getProject(project.id)!.helperAgents).toHaveLength(1);
    db.close();
  });
});
