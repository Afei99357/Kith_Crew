import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type AssignmentInput,
  assignmentDependencies,
  LeadCommandSchema,
  type LeadStep,
  RuntimeSelectionSchema,
} from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import {
  currentSchemaVersion,
  MIGRATIONS,
  runMigrationUp,
} from "../apps/server/src/db/migrations.js";
import { createLogger } from "../apps/server/src/logger.js";
import { leadAnswerSchema } from "../apps/server/src/orchestration/lead-answer-schema.js";
import { mergePlanRevision } from "../apps/server/src/orchestration/plan-revision.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import {
  emptyWorkflow,
  type WorkflowState,
  WorkflowStore,
} from "../apps/server/src/orchestration/workflow-store.js";

const pool = new Map([["worker", RuntimeSelectionSchema.parse({ runtime: "codex" })]]);
const store = new WorkflowStore(null as never);

const step = (id: string, dependsOn: string[] = [], status = "pending") =>
  ({ id, title: id, dependsOn, status, outcome: null }) as LeadStep;
const assignment = (id: string, stepIds: string[]) => ({
  id,
  objective: id,
  agentId: "worker",
  scope: [id],
  stepIds,
  successCriteria: ["Works"],
});

function approved(plan: LeadStep[]): WorkflowState {
  const state = emptyWorkflow();
  state.approved = true;
  state.plan = mergePlanRevision([], plan, []).plan;
  return state;
}
const ready = (state: WorkflowState) => store.readyWorkers(state).map((w) => w.input.id);

describe("assignment dependencies come from the plan", () => {
  it("accepts the live answer: install-test waits for packaging, readme runs at once", () => {
    // The propose_work answer a Codex lead gave (Kith rejected it 5 times before).
    const decision = LeadCommandSchema.parse({
      protocolVersion: 1,
      id: "d1",
      generation: 1,
      expectedRevision: 0,
      action: "propose_work",
      request: [
        { id: "r1", part: "The packaging work", steps: ["packaging", "install-test", "readme"] },
      ],
      reason: "Package, document, then test the install.",
      plan: [step("packaging"), step("readme"), step("install-test", ["packaging"])],
      assignments: [
        assignment("assignment-packaging", ["packaging"]),
        assignment("assignment-readme", ["readme"]),
        assignment("assignment-install-test", ["install-test"]),
      ],
    });
    const state = approved(decision.plan!);
    store.addWorkers(state, decision.assignments, pool);
    expect(assignmentDependencies(state.plan, state.workers)).toEqual(
      new Map([
        ["assignment-packaging", []],
        ["assignment-readme", []],
        ["assignment-install-test", ["assignment-packaging"]],
      ]),
    );
    expect(ready(state)).toEqual(["assignment-packaging", "assignment-readme"]);
    state.plan.find((entry) => entry.id === "packaging")!.status = "completed";
    expect(ready(state)).toContain("assignment-install-test");
  });

  it("the lead can no longer state assignment dependencies", () => {
    const schema = JSON.stringify(leadAnswerSchema(["propose_work"]));
    const assignments = JSON.parse(schema).properties.assignments;
    expect(JSON.stringify(assignments)).not.toContain("dependsOn");
    expect(() =>
      LeadCommandSchema.parse({
        protocolVersion: 1,
        id: "d1",
        generation: 1,
        expectedRevision: 0,
        action: "request_assignments",
        reason: "x",
        assignments: [{ ...assignment("a", ["s"]), dependsOn: ["s"] }],
      }),
    ).toThrow(/dependsOn/);
  });

  it("a multi-step assignment waits when one of its steps depends on another assignment's step", () => {
    const state = approved([step("api"), step("models"), step("ui", ["api"])]);
    store.addWorkers(
      state,
      [assignment("backend", ["api"]), assignment("frontend", ["models", "ui"])],
      pool,
    );
    expect(assignmentDependencies(state.plan, state.workers).get("frontend")).toEqual(["backend"]);
    expect(ready(state)).toEqual(["backend"]);
  });

  it("dependencies between an assignment's own steps never make it wait", () => {
    const state = approved([step("a"), step("b", ["a"])]);
    store.addWorkers(state, [assignment("both", ["a", "b"])], pool);
    expect(ready(state)).toEqual(["both"]);
  });

  it("a step that depends on an already-completed step does not wait", () => {
    const state = approved([step("done"), step("next", ["done"])]);
    store.addWorkers(state, [assignment("first", ["done"])], pool);
    state.workers[0]!.dispatchState = "completed";
    state.workers[0]!.integrationState = "verified";
    state.plan[0]!.status = "completed";
    store.addWorkers(state, [assignment("second", ["next"])], pool);
    expect(assignmentDependencies(state.plan, state.workers).get("second")).toEqual([]);
    expect(ready(state)).toEqual(["second"]);
  });

  it("names the exact problem and ids", () => {
    expect(() => approved([step("install-test", ["packaging"])])).toThrow(
      'Step install-test depends on "packaging", which isn\'t a step in this plan.',
    );
    expect(() => approved([step("a", ["b"]), step("b", ["a"])])).toThrow(
      "These steps depend on each other in a loop: a → b → a.",
    );
    const plan = [step("a"), step("b", ["a"]), step("c", ["b"])];
    expect(() => store.addWorkers(approved(plan), [assignment("x", ["nope"])], pool)).toThrow(
      'Assignment x names step "nope", which isn\'t a step in this plan.',
    );
    expect(() =>
      store.addWorkers(
        approved(plan),
        [assignment("assignment-readme", ["a"]), assignment("assignment-readme", ["b"])],
        pool,
      ),
    ).toThrow("Assignment assignment-readme repeats the id of an earlier assignment.");
    expect(() =>
      store.addWorkers(
        approved(plan),
        [assignment("assignment-a", ["a"]), assignment("assignment-b", ["a"])],
        pool,
      ),
    ).toThrow("Step a is assigned twice (assignment-a, assignment-b).");
    // A valid plan grouped so that two assignments wait for each other.
    expect(() =>
      store.addWorkers(
        approved(plan),
        [assignment("outer", ["a", "c"]), assignment("middle", ["b"])],
        pool,
      ),
    ).toThrow("These assignments wait for each other in a loop: outer → middle → outer.");
  });
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migration 32 derived_assignment_dependencies", () => {
  it("drops lead-stated assignment dependencies so old state loads", () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-mig-"));
    tempDirs.push(dir);
    const path = join(dir, "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    old.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    for (const migration of MIGRATIONS.filter((m) => m.version <= 31)) {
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
    const stored = (id: string, dependsOn: string[]) => ({
      ...assignment(id, [id]),
      dependsOn,
    });
    const inputs = [stored("first", []), stored("second", ["first"])];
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
    expect(currentSchemaVersion(db.raw)).toBeGreaterThanOrEqual(32);
    const orchestration = new OrchestrationStore(db);
    const loaded = orchestration.listAssignments("tsk_1").map((entry) => entry.input);
    expect(loaded.map((input) => input.id)).toEqual(["first", "second"]);
    for (const input of loaded) expect(input).not.toHaveProperty("dependsOn");
    const [decision] = orchestration.decisions("tsk_1");
    expect(decision!.decision.assignments.map((entry: AssignmentInput) => entry.id)).toEqual([
      "first",
      "second",
    ]);
    const state = new WorkflowStore(db).get("tsk_1")!;
    expect(state.workers.map((worker) => worker.input.id)).toEqual(["first", "second"]);
    expect(JSON.stringify(state)).not.toContain("dependsOn");
    db.close?.();
  });
});
