import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type LeadDecision, LeadDecisionSchema, type LeadStep } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import {
  applyMigrations,
  currentSchemaVersion,
  MIGRATIONS,
  migrateDecisionFacts,
  runMigrationUp,
} from "../apps/server/src/db/migrations.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { TaskJournal } from "../apps/server/src/db/task-journal.js";
import { createLogger } from "../apps/server/src/logger.js";
import { OrchestrationStore } from "../apps/server/src/orchestration/store.js";
import {
  emptyWorkflow,
  nextPlanRevision,
  WorkflowStore,
} from "../apps/server/src/orchestration/workflow-store.js";
import { FAKE_SELECTION } from "./fixtures/fake-adapter.js";
import { closeInboxFixtures, inboxFixture } from "./fixtures/inbox-db.js";
import { cleanup, fixture, until } from "./fixtures/workflow-app.js";

afterEach(closeInboxFixtures);
// Tests below splice or replace migrations; a failing test must not leak that into the next one.
const originalMigrations = [...MIGRATIONS];
afterEach(() => {
  MIGRATIONS.splice(0, MIGRATIONS.length, ...originalMigrations);
});

const step = (id: string, title = id): LeadStep => ({
  id,
  title,
  dependsOn: [],
  status: "pending",
  outcome: null,
});

function setup() {
  const fixture = inboxFixture();
  const workflows = new WorkflowStore(fixture.db);
  workflows.save(fixture.taskId, emptyWorkflow());
  const make = (id: string, extra: Partial<LeadDecision> = {}): LeadDecision =>
    LeadDecisionSchema.parse({
      protocolVersion: 1,
      id,
      generation: fixture.run.generation,
      expectedRevision: fixture.core.get(fixture.taskId)!.revision,
      reason: "Because.",
      action: "reply",
      ...extra,
    });
  const facts = (kinds?: Parameters<TaskJournal["facts"]>[1]["kinds"]) =>
    fixture.journal.facts(fixture.taskId, { kinds, limit: 100, order: "asc" }).map((f) => f.fact);
  return { ...fixture, workflows, make, facts };
}

describe("decision facts", () => {
  it("accepted decision writes decision_accepted + plan_revised + message_outcome facts in one txn", () => {
    const { taskId, workflows, make, facts, post } = setup();
    const messageId = post("please add a step");
    const decision = make("d1", { action: "update_plan", plan: [step("s1")] });
    const applyPlan = (state: ReturnType<typeof emptyWorkflow>) => {
      state.plan = [step("s1")];
      nextPlanRevision(state, "d1");
      workflows.leadInbox.setOutcome(
        taskId,
        messageId,
        { kind: "scheduled", stepIds: ["s1"] },
        { decisionId: "d1", revision: 1 },
      );
      return {
        steps: [step("s1")],
        createdAt: "t",
        messageIds: [messageId],
        dropped: [{ id: "old", title: "Old" }],
      };
    };
    // A failure after the apply leaves no facts at all.
    expect(() =>
      workflows.decision(taskId, decision, (state) => {
        applyPlan(state);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(facts(["decision_accepted", "plan_revised", "message_outcome"])).toEqual([]);

    expect(workflows.decision(taskId, decision, applyPlan, () => "transcript-1")).toBe(true);
    const revision = workflows.database.raw
      .prepare("SELECT revision FROM orchestration_decisions WHERE decision_id = 'd1'")
      .get() as { revision: number };
    expect(facts(["decision_accepted", "plan_revised", "message_outcome"])).toEqual([
      {
        kind: "message_outcome",
        v: 1,
        messageId,
        outcome: { kind: "scheduled", stepIds: ["s1"] },
        decisionId: "d1",
        revision: 1,
        stepIds: ["s1"],
      },
      {
        kind: "decision_accepted",
        v: 1,
        decisionId: "d1",
        action: "update_plan",
        reason: "Because.",
        approval: "pending",
        revision: revision.revision,
        transcriptId: "transcript-1",
        // The decision's one owner: its whole body.
        decision: JSON.parse(JSON.stringify(decision)),
      },
      {
        kind: "plan_revised",
        v: 1,
        decisionId: "d1",
        revision: 1,
        steps: [step("s1")],
        droppedStepIds: ["old"],
        messageIds: [messageId],
        dropped: [{ id: "old", title: "Old" }],
      },
    ]);
  });

  it("retry with same decision id returns false and writes no new facts", () => {
    const { taskId, workflows, make, facts } = setup();
    const decision = make("d1");
    expect(workflows.decision(taskId, decision, () => {})).toBe(true);
    const before = facts();
    expect(workflows.decision(taskId, { ...decision, expectedRevision: 99 }, () => {})).toBe(false);
    expect(facts()).toEqual(before);
  });

  it("same id different content throws (existing message)", () => {
    const { taskId, workflows, make, facts } = setup();
    expect(workflows.decision(taskId, make("d1"), () => {})).toBe(true);
    const before = facts();
    expect(() =>
      workflows.decision(taskId, make("d1", { reason: "Different." }), () => {}),
    ).toThrow("Command ID was reused with different content.");
    expect(facts()).toEqual(before);
  });

  it("two decisions with identical reason are two facts", () => {
    const { taskId, workflows, make, facts } = setup();
    workflows.decision(taskId, make("d1", { reason: "Same." }), () => {});
    workflows.decision(taskId, make("d2", { reason: "Same." }), () => {});
    expect(
      facts(["decision_accepted"]).map((fact) => [
        fact.kind,
        "decisionId" in fact && fact.decisionId,
      ]),
    ).toEqual([
      ["decision_accepted", "d1"],
      ["decision_accepted", "d2"],
    ]);
  });

  it("decision id and review target preserved across retry", () => {
    const { taskId, workflows, make, facts } = setup();
    const decision = make("d1", { action: "update_plan", plan: [step("s1")] });
    const apply = (state: ReturnType<typeof emptyWorkflow>) => {
      nextPlanRevision(state, "d1");
      return { steps: [step("s1")], createdAt: "t" };
    };
    workflows.decision(taskId, decision, apply);
    const first = facts(["decision_accepted", "plan_revised"]);
    expect(workflows.decision(taskId, { ...decision }, apply)).toBe(false);
    const after = facts(["decision_accepted", "plan_revised"]);
    expect(after).toEqual(first);
    expect(after.map((fact) => "decisionId" in fact && fact.decisionId)).toEqual(["d1", "d1"]);
    expect(after[1]).toMatchObject({ kind: "plan_revised", revision: 1 });
  });

  it("approval writes approval_recorded", () => {
    const { taskId, workflows, make, facts, core } = setup();
    workflows.decision(
      taskId,
      make("d1", { action: "propose_work", plan: [step("s1")] }),
      () => {},
    );
    const run = core.get(taskId)!;
    workflows.approve(taskId, run.generation, run.revision, "d1");
    expect(facts(["approval_recorded"])).toEqual([
      { kind: "approval_recorded", v: 1, decisionId: "d1" },
    ]);
  });

  it("permission change writes permission_changed fact", () => {
    const { db, taskId, core, facts } = setup();
    db.raw.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(taskId);
    const change = core.changePermission(taskId, "full")!;
    expect(facts(["permission_changed"])).toEqual([
      {
        kind: "permission_changed",
        v: 1,
        changeId: "change-1",
        from: "ask",
        to: "full",
        allowed: 0,
      },
    ]);
    // The typed fact is the change: its journal row id is the change's id.
    expect(core.permissionChanges(taskId)).toEqual([change]);
    expect(fixtureFactId(db, taskId)).toBe(change.id);
  });
});

const fixtureFactId = (db: Database, taskId: string) =>
  (
    db.raw
      .prepare(
        "SELECT id FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed'",
      )
      .get(taskId) as { id: number }
  ).id;

const logger = createLogger({ toStdout: false, level: "error" });

/** A real database at schema 42 with legacy decision state, upgraded by opening it. */
function legacyDatabase() {
  const dir = mkdtempSync(join(tmpdir(), "kith-v42-"));
  const path = join(dir, "test.sqlite");
  const later = MIGRATIONS.splice(MIGRATIONS.findIndex(({ version }) => version > 42));
  const tasks: Record<string, string> = {};
  try {
    const db = new Database(path, logger);
    const repos = new Repositories(db);
    const core = new OrchestrationStore(db);
    const project = repos.createProject({
      name: "Legacy",
      canonicalPath: join(dir, "repo"),
      gitCommonDir: null,
      isGitRepo: true,
      baseRef: "main",
      defaultSelection: FAKE_SELECTION,
      harnessInstructions: null,
    });
    const task = (name: string) => {
      const id = repos.createTask({
        projectId: project.id,
        title: name,
        prompt: "Do it",
        acceptanceCriteria: "Works",
        baseRef: "main",
        selection: FAKE_SELECTION,
        priority: 2,
      }).id;
      core.initialize(id, { leadAgentId: "lead" });
      tasks[name] = id;
      return id;
    };
    const saveState = (taskId: string, state: object) =>
      db.raw
        .prepare("INSERT OR REPLACE INTO orchestration_workflows VALUES (?, ?, 't')")
        .run(taskId, JSON.stringify(state));
    const decisionRow = db.raw.prepare(
      "INSERT INTO orchestration_decisions (task_id, decision_id, generation, revision, payload_json, approval, created_at) VALUES (?, ?, 1, ?, ?, ?, ?)",
    );
    const payload = (id: string, action: string, reason: string) =>
      JSON.stringify({
        protocolVersion: 1,
        id,
        generation: 1,
        expectedRevision: 0,
        reason,
        action,
      });

    // Task A: two command records (inserted out of order, same timestamp) and plan revisions.
    const a = task("a");
    decisionRow.run(
      a,
      "d2",
      3,
      payload("d2", "update_plan", "Shared reason."),
      "pending",
      "2026-01-01T00:00:00Z",
    );
    decisionRow.run(
      a,
      "d1",
      2,
      payload("d1", "propose_work", "Shared reason."),
      "approved",
      "2026-01-01T00:00:00Z",
    );
    saveState(a, {
      ...emptyWorkflow(),
      planRevisions: [
        // x is the step the next revision drops (its title comes from this revision).
        {
          decisionId: "d1",
          steps: [step("s1"), step("x", "X")],
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          decisionId: "d2",
          steps: [step("s1"), step("s2")],
          createdAt: "2026-01-02T00:00:00Z",
          messageIds: ["m1"],
          dropped: [{ id: "x", title: "X" }],
        },
      ],
      lastDecision: { action: "update_plan", reason: "Shared reason.", at: "2026-01-02T00:00:00Z" },
    });
    // Transcript rows: d1 has exactly one (linked); d2 has two (ambiguous, left unlinked).
    const transcript = db.raw.prepare(
      "INSERT INTO task_messages (id, task_id, role, kind, text, status, created_at, payload_json) VALUES (?, ?, 'lead', 'message', 'answer', 'delivered', 't', ?)",
    );
    transcript.run("msg_d1", a, JSON.stringify({ leadDecisionId: "d1" }));
    transcript.run("msg_d2a", a, JSON.stringify({ leadDecisionId: "d2" }));
    transcript.run("msg_d2b", a, JSON.stringify({ leadDecisionId: "d2" }));
    // Task B: a lastDecision with no command record, whose reason equals one of A's.
    const b = task("b");
    saveState(b, {
      ...emptyWorkflow(),
      lastDecision: { action: "reply", reason: "Shared reason.", at: "2026-01-03T00:00:00Z" },
    });
    // Task C: an untyped permission change row.
    const c = task("c");
    saveState(c, emptyWorkflow());
    db.raw
      .prepare(
        "INSERT INTO orchestration_journal (task_id, generation, revision, kind, payload_json, created_at) VALUES (?, 1, 1, 'permission_changed', ?, '2026-01-04T00:00:00Z')",
      )
      .run(c, JSON.stringify({ from: "workspace", to: "full" }));
    db.close();
  } finally {
    MIGRATIONS.push(...later);
  }
  return { dir, path, tasks, open: () => new Database(path, logger) };
}

describe("migration 43 decision facts", () => {
  it("decision with orchestration_decisions row -> decision_accepted with same id; lastDecision without matching command -> decision_summary historical; never matched by reason text", () => {
    const legacy = legacyDatabase();
    const db = legacy.open();
    try {
      expect(currentSchemaVersion(db.raw)).toBeGreaterThanOrEqual(43);
      const journal = new TaskJournal(db);
      // Migration 44's general history snapshot is not part of the decision backfill.
      const all = (taskId: string) =>
        journal
          .facts(taskId, { limit: 100, order: "asc" })
          .filter(
            ({ fact }) => !(fact.kind === "history_snapshot" && fact.scope === "history-backfill"),
          )
          .map(({ fact, at }) => ({ fact, at }));
      const { a, b, c } = legacy.tasks as Record<string, string>;
      const factsA = all(a!).filter(({ fact }) => fact.kind !== "history_snapshot");
      expect(factsA.map(({ fact }) => fact)).toEqual([
        {
          kind: "decision_accepted",
          v: 1,
          decisionId: "d1",
          action: "propose_work",
          reason: "Shared reason.",
          approval: "approved",
          revision: 2,
          transcriptId: "msg_d1",
          approvalObservedAt: "migration",
          // Migration 47 moved the command row's payload here (its one owner).
          decision: {
            protocolVersion: 1,
            id: "d1",
            generation: 1,
            expectedRevision: 0,
            reason: "Shared reason.",
            action: "propose_work",
          },
        },
        {
          kind: "decision_accepted",
          v: 1,
          decisionId: "d2",
          action: "update_plan",
          reason: "Shared reason.",
          approval: "pending",
          revision: 3,
          approvalObservedAt: "migration",
          // Migration 47 moved the command row's payload here (its one owner).
          decision: {
            protocolVersion: 1,
            id: "d2",
            generation: 1,
            expectedRevision: 0,
            reason: "Shared reason.",
            action: "update_plan",
          },
        },
        {
          kind: "plan_revised",
          v: 1,
          decisionId: "d1",
          revision: 1,
          steps: [step("s1"), step("x", "X")],
          droppedStepIds: [],
          messageIds: [],
          // Migration 47 recorded the saved titles of the dropped steps.
          dropped: [],
        },
        {
          kind: "plan_revised",
          v: 1,
          decisionId: "d2",
          revision: 2,
          steps: [step("s1"), step("s2")],
          droppedStepIds: ["x"],
          messageIds: ["m1"],
          dropped: [{ id: "x", title: "X" }],
        },
      ]);
      expect(factsA[0]!.at).toBe("2026-01-01T00:00:00Z");
      expect(factsA.some(({ fact }) => fact.kind === "decision_summary")).toBe(false);
      expect(all(b!).map(({ fact, at }) => ({ fact, at }))).toEqual([
        {
          fact: {
            kind: "decision_summary",
            v: 1,
            action: "reply",
            reason: "Shared reason.",
            at: "2026-01-03T00:00:00Z",
            historical: true,
          },
          at: "2026-01-03T00:00:00Z",
        },
      ]);
      // Keyed by the untyped row's id; migration 46 then removes that row (one owner).
      expect(
        db.raw
          .prepare(
            "SELECT COUNT(*) AS n FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' AND schema_version = 0",
          )
          .get(c!),
      ).toEqual({ n: 0 });
      expect(all(c!).map(({ fact }) => fact)).toEqual([
        {
          kind: "permission_changed",
          v: 1,
          changeId: expect.stringMatching(/^\d+$/),
          from: "workspace",
          to: "full",
          allowed: 0,
        },
      ]);
      expect(new OrchestrationStore(db).permissionChanges(c!)).toHaveLength(1);

      // Rerun is a no-op.
      const count = () => db.raw.prepare("SELECT COUNT(*) AS n FROM orchestration_journal").get();
      const before = count();
      expect(applyMigrations(db.raw).applied).toEqual([]);
      expect(count()).toEqual(before);
    } finally {
      db.close();
      rmSync(legacy.dir, { recursive: true, force: true });
    }
    // Re-running 43 adds nothing (on a database at 46: migration 47 retires the payload it reads).
    const again = legacyDatabase();
    const raw = new DatabaseSync(again.path);
    try {
      const later = MIGRATIONS.splice(MIGRATIONS.findIndex(({ version }) => version > 46));
      try {
        applyMigrations(raw);
      } finally {
        MIGRATIONS.push(...later);
      }
      const count = () => raw.prepare("SELECT COUNT(*) AS n FROM orchestration_journal").get();
      const before = count();
      const migration = MIGRATIONS.find(({ version }) => version === 43)!;
      raw.exec("BEGIN");
      runMigrationUp(raw, migration);
      expect(migrateDecisionFacts(raw).ambiguous).toBe(1);
      raw.exec("COMMIT");
      expect(count()).toEqual(before);
    } finally {
      raw.close();
      rmSync(again.dir, { recursive: true, force: true });
    }
  });

  it("planRevisions snapshots -> plan_revised with frozen steps", () => {
    const legacy = legacyDatabase();
    const db = legacy.open();
    try {
      const a = legacy.tasks.a!;
      // Later edits to the live plan do not change the recorded revision.
      const workflows = new WorkflowStore(db);
      const state = workflows.get(a)!;
      state.plan = [step("s1", "Changed")];
      workflows.save(a, state);
      expect(workflows.planRevisions(a)[0]!.steps).toEqual([step("s1"), step("x", "X")]);
      const facts = new TaskJournal(db).facts(a, {
        kinds: ["plan_revised"],
        limit: 10,
        order: "asc",
      });
      expect(facts[0]!.fact).toMatchObject({ steps: [step("s1"), step("x", "X")] });
    } finally {
      db.close();
      rmSync(legacy.dir, { recursive: true, force: true });
    }
  });

  it("an injected failure rolls back to schema 42 with the data unchanged", () => {
    const legacy = legacyDatabase();
    const index = MIGRATIONS.findIndex(({ version }) => version === 43);
    const real = MIGRATIONS[index]!;
    const snapshot = () => {
      const db = new (require("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(
        legacy.path,
      );
      try {
        return {
          version: currentSchemaVersion(db),
          journal: db.prepare("SELECT * FROM orchestration_journal ORDER BY id").all(),
          workflows: db.prepare("SELECT * FROM orchestration_workflows ORDER BY task_id").all(),
        };
      } finally {
        db.close();
      }
    };
    const before = snapshot();
    MIGRATIONS[index] = {
      ...real,
      up: (raw) => {
        runMigrationUp(raw, real);
        throw new Error("injected decision backfill failure");
      },
    };
    try {
      expect(() => legacy.open()).toThrow(/injected decision backfill failure/);
    } finally {
      MIGRATIONS[index] = real;
    }
    const after = snapshot();
    expect(after).toEqual(before);
    expect(after.version).toBe(42);
    rmSync(legacy.dir, { recursive: true, force: true });
  });
});

describe("stale decisions", () => {
  afterEach(cleanup);
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  // Same scenario as lead-inbox-flow's stale review: the review target goes away while the lead
  // reads, so Kith converts its review_result to a reply.
  it("a stale-converted decision is recorded as decision_accepted with action reply", async () => {
    const workers = gate();
    const lead = gate();
    let started = 0;
    let reading = false;
    let askedWorker = "";
    const { app, taskId } = await fixture({
      delegate: true,
      onWorkerTurn: async () => {
        started++;
        await workers.promise;
      },
      onLeadTurn: async (text) => {
        if (!text.includes("CURRENT STAGE: reviewing a worker result.")) return;
        reading = true;
        await lead.promise;
      },
      onWorkerReview: () => ({
        action: "review_result",
        assignmentId: askedWorker,
        verdict: "accept",
        message: "I looked at the result.",
      }),
    });
    const { coordinator } = app;
    try {
      await coordinator.start(taskId);
      await until(() => started === 2);
      const generation = coordinator.core.get(taskId)!.generation;
      const decisionSlot = coordinator.slotLimits.bind(coordinator);
      coordinator.slotLimits = () => ({ ...decisionSlot(), loginCap: () => 1 });
      coordinator.workflows.mutate(taskId, generation, (value) => {
        const worker = value.workers[0]!;
        askedWorker = worker.input.id;
        worker.dispatchState = "completed";
        worker.reviewState = "reported";
      });
      coordinator.slotLimits = decisionSlot;
      await until(() => reading);
      await coordinator.start(taskId, "Did you see the result?");
      coordinator.workflows.mutate(taskId, generation, (value) => {
        value.workers[0]!.dispatchState = "cancelled";
        value.workers[1]!.dispatchState = "completed";
        value.workers[1]!.reviewState = "reported";
      });
      coordinator.slotLimits = () => ({ ...decisionSlot(), loginCap: () => 1 });
      lead.resolve();
      await until(() =>
        coordinator.core.history(taskId, 0, 500).some(({ kind }) => kind === "lead_decision_stale"),
      );
      const answer = coordinator.transcript
        .list(taskId)
        .find(({ text }) => text === "I looked at the result.")!;
      // The reply links to its decision through the fact.
      const accepted = new TaskJournal(coordinator.core.database)
        .facts(taskId, { kinds: ["decision_accepted"], limit: 100, order: "asc" })
        .map(({ fact }) => fact)
        .find((fact) => fact.kind === "decision_accepted" && fact.transcriptId === answer.id);
      expect(accepted).toMatchObject({
        kind: "decision_accepted",
        action: "reply",
        transcriptId: answer.id,
      });
      expect(accepted).not.toHaveProperty("approvalObservedAt");
      await coordinator.stop(taskId, true);
    } finally {
      workers.resolve();
      lead.resolve();
    }
  });
});
