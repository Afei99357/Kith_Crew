import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LeadCommandSchema, VerificationCommandSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import {
  currentSchemaVersion,
  MIGRATIONS,
  runMigrationUp,
} from "../apps/server/src/db/migrations.js";
import { createLogger } from "../apps/server/src/logger.js";
import { leadAnswerSchema } from "../apps/server/src/orchestration/lead-answer-schema.js";
import { projectChecksText } from "../apps/server/src/orchestration/project-checks.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import { WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";
import { cleanup, fixture, until } from "./fixtures/workflow-app.js";

const NONE =
  "No test command is configured for this project. Before running tests, find how this project runs them";
const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await cleanup();
});

const command = (patch: Record<string, unknown>) =>
  VerificationCommandSchema.parse({ name: "Tests", argv: ["python", "-m", "unittest"], ...patch });

describe("project checks text", () => {
  it("lists the checks Kith runs on task work", () => {
    expect(
      projectChecksText([
        command({}),
        command({ name: "Off", argv: ["off"], enabled: false }),
        command({ name: "Optional", argv: ["opt"], required: false }),
      ]),
    ).toBe(
      "This project's checks: `python -m unittest` (Tests). Run them to verify your work; Kith also runs them when the work is done.",
    );
  });

  it("without checks, says to find how the project runs tests and not to install system-wide", () => {
    const text = projectChecksText([command({ enabled: false })]);
    expect(text).toContain(NONE);
    expect(text).toContain("don't install packages into the system Python");
  });
});

describe("agents are told the project's checks", () => {
  it("lead and worker prompts name the configured command", async () => {
    const ctx = await fixture({ delegate: true, delay: 50 });
    expect(ctx.app.coordinator.supervisorPrompt(ctx.taskId)).toContain(
      `This project's checks: \`${process.execPath} -e`,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => (ctx.behavior.workerPrompts?.length ?? 0) > 0);
    expect(ctx.behavior.workerPrompts![0]).toContain("This project's checks: `");
    expect(ctx.behavior.workerPrompts![0]).toContain("(check). Run them to verify your work");
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("without checks, the implementation prompt says to find how tests run; the lead knows there are none", async () => {
    const ctx = await fixture({ delay: 50 }, {}, false);
    const lead = ctx.app.coordinator.supervisorPrompt(ctx.taskId);
    // The read-only lead isn't told to run or find tests; writers are.
    expect(lead).toContain("No test command is configured for this project.");
    expect(lead).not.toContain("find how this project runs them");
    expect(lead).toContain("mark criteria without independent evidence unverified");
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => (ctx.behavior.writerPrompts?.length ?? 0) > 0);
    expect(ctx.behavior.writerPrompts![0]).toContain(NONE);
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });
});

describe("assignments no longer name checks", () => {
  it("the answer schema and command reject verificationRefs", () => {
    const schema = JSON.stringify(leadAnswerSchema(["request_assignments"]));
    expect(schema).not.toContain("verificationRefs");
    const assignment = {
      id: "a",
      objective: "a",
      agentId: "w",
      scope: ["a"],
      stepIds: ["s"],
      successCriteria: ["Works"],
    };
    const base = {
      protocolVersion: 1,
      id: "d1",
      generation: 1,
      expectedRevision: 0,
      action: "request_assignments",
      reason: "x",
    };
    expect(
      LeadCommandSchema.parse({ ...base, assignments: [assignment] }).assignments,
    ).toHaveLength(1);
    expect(() =>
      LeadCommandSchema.parse({ ...base, assignments: [{ ...assignment, verificationRefs: [] }] }),
    ).toThrow(/verificationRefs/);
  });

  it("migration 33 strips stored verificationRefs so old state loads", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig-"));
    tempDirs.push(dir);
    const path = join(dir, "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    old.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    for (const migration of MIGRATIONS.filter((m) => m.version <= 32)) {
      runMigrationUp(old, migration);
      old
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, "2026-01-01T00:00:00.000Z");
    }
    old.exec(`INSERT INTO projects (id, name, canonical_path, default_selection_json, created_at, updated_at)
      VALUES ('prj_1','P','/tmp/p','{}','t','t')`);
    old.exec(`INSERT INTO tasks (id, project_id, title, prompt, selection_json, status, created_at, updated_at)
      VALUES ('tsk_1','prj_1','T','p','{}','draft','t','t')`);
    old.exec(
      `INSERT INTO orchestration_runs (task_id, policy_json, created_at, updated_at) VALUES ('tsk_1', '{"leadAgentId":"agt_1"}', 't', 't')`,
    );
    const inputs = ["first", "second"].map((id) => ({
      id,
      objective: id,
      agentId: "w",
      scope: [id],
      stepIds: [id],
      successCriteria: ["Works"],
      verificationRefs: ["Tests"],
    }));
    old
      .prepare(
        "INSERT INTO orchestration_decisions (task_id, decision_id, generation, revision, payload_json, approval, created_at) VALUES ('tsk_1', 'd1', 1, 1, ?, 'approved', 't')",
      )
      .run(
        JSON.stringify({
          protocolVersion: 1,
          id: "d1",
          generation: 1,
          expectedRevision: 0,
          reason: "r",
          action: "request_assignments",
          assignments: inputs,
        }),
      );
    for (const input of inputs)
      old
        .prepare(
          "INSERT INTO orchestration_assignments (task_id, id, decision_id, input_json, dispatch_state, created_at) VALUES ('tsk_1', ?, 'd1', ?, 'queued', 't')",
        )
        .run(input.id, JSON.stringify(input));
    old
      .prepare("INSERT INTO orchestration_workflows VALUES ('tsk_1', ?, 't')")
      .run(JSON.stringify({ plan: [], workers: inputs.map((input) => ({ input })) }));
    old.close();

    const db = new Database(path, createLogger({ toStdout: false, level: "error" }));
    expect(currentSchemaVersion(db.raw)).toBeGreaterThanOrEqual(33);
    const orchestration = new OrchestrationStore(db);
    const loaded = orchestration.listAssignments("tsk_1").map((entry) => entry.input);
    expect(loaded.map((input) => input.id)).toEqual(["first", "second"]);
    for (const input of loaded) expect(input).not.toHaveProperty("verificationRefs");
    const [decision] = orchestration.decisions("tsk_1");
    expect(decision!.decision.assignments).toHaveLength(2);
    const state = new WorkflowStore(db).get("tsk_1")!;
    expect(state.workers.map((worker) => worker.input.id)).toEqual(["first", "second"]);
    expect(JSON.stringify(state)).not.toContain("verificationRefs");
    db.close?.();
  });
});
