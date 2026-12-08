import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, retireSavedRouting } from "../apps/server/src/db/migrations.js";
import { type JobFacts, nextJobs } from "../apps/server/src/orchestration/next-jobs.js";
import {
  emptyWorkflow,
  type WorkerRecord,
  type WorkflowState,
} from "../apps/server/src/orchestration/workflow-store.js";
import { cleanup, finished, fixture, restart, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

type Status = WorkflowState["plan"][number]["status"];
const step = (id: string, status: Status = "pending", dependsOn: string[] = []) => ({
  id,
  title: id,
  dependsOn,
  status,
  outcome: null,
});

function workflow(patch: Partial<WorkflowState> = {}): WorkflowState {
  return {
    ...emptyWorkflow(),
    approved: true,
    workspace: {
      kind: "isolated",
      path: "/tmp/w",
      branch: "b",
      baseSha: "a",
      baselineSha: "a",
      commonDir: "/tmp/c",
      fingerprint: "f",
    },
    ...patch,
  } as WorkflowState;
}

function worker(id: string, stepIds: string[], patch: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    input: { id, stepIds, agentId: "agent", objective: id, scope: ["."], successCriteria: [] },
    dispatchState: "queued",
    integrationState: "pending",
    reviewState: "pending",
    reviewed: false,
    report: null,
    attemptedAgentIds: [],
    agentSwitches: [],
    fallbackTried: [],
    fallbackExhausted: null,
    ...patch,
  } as unknown as WorkerRecord;
}

function plan(state: WorkflowState, facts: Partial<JobFacts> = {}) {
  return nextJobs({
    phase: "working",
    state,
    policy: { allowMultipleAgents: false },
    queuedMessages: 0,
    leadRestart: false,
    active: [],
    ...facts,
  });
}

describe("nextJobs: one place decides what can start", () => {
  it("gives a queued message the lead lane while a worker keeps the only work slot", () => {
    const state = workflow({
      plan: [step("a", "running")],
      workers: [worker("a-work", ["a"], { dispatchState: "running" })],
    });
    const active = [{ role: "worker", workerId: "a-work" }];
    expect(plan(state, { active, policy: { allowMultipleAgents: true } }).jobs).toEqual([]);
    expect(
      plan(state, { active, queuedMessages: 1, policy: { allowMultipleAgents: true } }).jobs,
    ).toEqual([{ kind: "lead_turn" }]);
  });

  it("never overlaps a lead turn with the lead's own step, integration or checks", () => {
    const busy = [{ role: "supervisor", workerId: null }];
    // The lead's selected step, accepted work to merge and pending checks all wait for the turn.
    for (const state of [
      workflow({ plan: [step("a", "pending")], stepId: "a" }),
      workflow({
        plan: [step("a", "running")],
        workers: [worker("a-work", ["a"], { dispatchState: "completed", reviewed: true })],
      }),
      workflow({ plan: [step("a", "completed")] }),
    ])
      expect(plan(state, { active: busy, queuedMessages: 1 })).toEqual({
        outcome: "wait",
        jobs: [],
      });
    // And a message waits while any of those runs.
    for (const role of ["implementation", "integration", "verification"])
      expect(
        plan(workflow({ plan: [step("a", "running")], stepId: "a" }), {
          active: [{ role, workerId: null }],
          queuedMessages: 1,
        }).outcome,
      ).toBe("wait");
  });

  it("integrates one accepted result only when nothing else runs, before dispatching more", () => {
    const state = workflow({
      plan: [step("a", "running"), step("b")],
      workers: [
        worker("a-work", ["a"], { dispatchState: "completed", reviewed: true }),
        worker("b-work", ["b"]),
      ],
    });
    const delegated = { policy: { allowMultipleAgents: true } };
    expect(plan(state, delegated).jobs).toEqual([{ kind: "integrate", workerId: "a-work" }]);
    expect(plan(state, { ...delegated, active: [{ role: "worker", workerId: "x" }] }).jobs).toEqual(
      [{ kind: "start_worker", workerId: "b-work" }],
    );
  });

  it("dispatches ready steps and keeps a dependent step waiting for its prerequisite", () => {
    const delegated = { policy: { allowMultipleAgents: true } };
    const fresh = workflow({ plan: [step("a"), step("b"), step("c", "pending", ["a"])] });
    expect(plan(fresh, delegated).jobs).toEqual([{ kind: "assign_steps", stepIds: ["a", "b"] }]);
    // Integrated and reported, but not yet assessed by the lead: c still waits.
    const reported = workflow({
      plan: [step("a", "reported"), step("b", "completed"), step("c", "pending", ["a"])],
    });
    expect(plan(reported, delegated).jobs).toEqual([{ kind: "lead_turn" }]);
  });

  it("without delegation the lead does one step at a time, a fresh step before a retry", () => {
    const state = workflow({ plan: [step("a", "failed"), step("b")] });
    expect(plan(state).jobs).toEqual([{ kind: "implement", stepId: "b", begin: true }]);
    expect(plan(workflow({ plan: [step("a", "failed")] })).jobs).toEqual([
      { kind: "implement", stepId: "a", begin: true },
    ]);
  });

  it("resumes the selected lead step a pause put back to pending, without a retry", () => {
    const state = workflow({ plan: [step("a"), step("b")], stepId: "b" });
    expect(plan(state).jobs).toEqual([{ kind: "implement", stepId: "b", begin: false }]);
    // A message still gets the lead lane first.
    expect(plan(state, { queuedMessages: 1 }).jobs).toEqual([{ kind: "lead_turn" }]);
  });

  it("runs pending checks, and checks freshness before the lead assesses completion", () => {
    const done = workflow({ plan: [step("a", "completed")] });
    expect(plan(done).jobs).toEqual([{ kind: "verify", stale: false }]);
    const passed = workflow({
      plan: [step("a", "completed")],
      verification: { status: "passed", runIds: ["r"], fingerprint: "f" },
    });
    expect(plan(passed).jobs).toEqual([{ kind: "check_freshness" }]);
    expect(plan(passed, { checksFresh: true }).jobs).toEqual([{ kind: "lead_turn" }]);
    expect(plan(passed, { checksFresh: false }).jobs).toEqual([{ kind: "verify", stale: true }]);
    // A message that arrived during the read still goes first.
    expect(plan(passed, { checksFresh: false, queuedMessages: 1 }).jobs).toEqual([
      { kind: "lead_turn" },
    ]);
  });

  it("verifies an already-satisfied result, then sends it to review", () => {
    const completion = {
      id: "r",
      kind: "already_satisfied",
      status: "verifying",
    } as WorkflowState["completion"];
    expect(plan(workflow({ completion })).jobs).toEqual([{ kind: "verify", stale: false }]);
    const review = { ...completion!, status: "review" } as WorkflowState["completion"];
    expect(plan(workflow({ completion: review })).jobs).toEqual([{ kind: "review" }]);
  });

  it("holds approval and review gates open only for Chat", () => {
    const state = workflow({ plan: [step("a")], approved: false });
    expect(plan(state, { phase: "awaiting_approval" }).outcome).toBe("idle");
    expect(plan(state, { phase: "awaiting_approval", queuedMessages: 1 }).jobs).toEqual([
      { kind: "lead_turn" },
    ]);
    expect(plan(state, { phase: "awaiting_review", leadRestart: true }).jobs).toEqual([
      { kind: "lead_turn" },
    ]);
    expect(plan(state, { phase: "paused", queuedMessages: 1 }).outcome).toBe("idle");
  });

  it("tells waiting from stuck", () => {
    const delegated = { policy: { allowMultipleAgents: true } };
    // A worker that runs: wait.
    const running = workflow({
      plan: [step("a", "running")],
      workers: [worker("a-work", ["a"], { dispatchState: "running" })],
    });
    expect(
      plan(running, { ...delegated, active: [{ role: "worker", workerId: "a-work" }] }),
    ).toEqual({ outcome: "wait", jobs: [] });
    // A ready worker held by a login or a full slot is retried, not reported stuck.
    const queued = workflow({ plan: [step("a")], workers: [worker("a-work", ["a"])] });
    expect(plan(queued, delegated).jobs).toEqual([{ kind: "start_worker", workerId: "a-work" }]);
    // No step can start: the lead is asked to replan.
    const blocked = workflow({ plan: [step("a", "completed"), step("b", "pending", ["c"])] });
    expect(plan(blocked).jobs).toEqual([{ kind: "lead_turn" }]);
    // A worker recorded as running with no session behind it: nothing can start, Kith stops.
    expect(plan(running, delegated)).toMatchObject({
      outcome: "stuck",
      reason: expect.stringContaining("Kith expected worker assignments to run"),
    });
  });
});

describe("migration 48 retires the saved routing field", () => {
  function database(states: Record<string, Record<string, unknown>>) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE orchestration_workflows (task_id TEXT PRIMARY KEY, state_json TEXT)");
    const insert = db.prepare("INSERT INTO orchestration_workflows VALUES (?, ?)");
    for (const [id, state] of Object.entries(states)) insert.run(id, JSON.stringify(state));
    const read = () =>
      Object.fromEntries(
        (
          db.prepare("SELECT task_id, state_json FROM orchestration_workflows").all() as Array<{
            task_id: string;
            state_json: string;
          }>
        ).map((row) => [row.task_id, JSON.parse(row.state_json)]),
      );
    return { db, read };
  }
  const base = {
    plan: [step("a", "completed"), step("b", "pending")],
    verification: { status: "passed", runIds: ["r1"], fingerprint: "f" },
    blocker: "kept",
    workers: [{ input: { id: "w" }, integrationState: "integrated" }],
  };

  it("maps each of the five values onto the facts that resume the same work", () => {
    const { db, read } = database({
      paused: { ...base, next: "implementation", stepId: "b" },
      running: { ...base, plan: [step("a", "running")], next: "implementation", stepId: null },
      checks: { ...base, next: "verification", stepId: "a" },
      workers: { ...base, next: "workers", stepId: "a" },
      lead: { ...base, next: "supervisor", stepId: "a" },
      idle: { ...base, next: "idle", stepId: "b" },
    });
    expect(retireSavedRouting(db)).toBe(6);
    const after = read();
    for (const state of Object.values(after)) {
      expect(state).not.toHaveProperty("next");
      // Blockers, workers (and their integration state) and the plan are untouched.
      expect(state.blocker).toBe("kept");
      expect(state.workers).toEqual(base.workers);
    }
    // A paused lead step stays selected although the plan shows it pending.
    expect(after.paused.stepId).toBe("b");
    expect(after.paused.plan).toEqual(base.plan);
    expect(after.running.stepId).toBe("a");
    // Interrupted checks run again; the earlier result no longer counts.
    expect(after.checks.verification).toEqual({ ...base.verification, status: "not_run" });
    expect(after.checks.stepId).toBeNull();
    for (const id of ["workers", "lead", "idle"]) {
      expect(after[id].stepId).toBeNull();
      expect(after[id].verification).toEqual(base.verification);
    }
    // A second startup finds nothing to change.
    expect(retireSavedRouting(db)).toBe(0);
  });
});

describe("pause, restart and resume pick up the same unfinished work", () => {
  /** Turns an upgraded record back into a saved pre-Phase-3 one, so the next start migrates it. */
  function downgrade(
    ctx: { app: Awaited<ReturnType<typeof fixture>>["app"] },
    taskId: string,
    patch: Record<string, unknown>,
  ) {
    const raw = ctx.app.db.raw;
    const row = raw
      .prepare("SELECT state_json FROM orchestration_workflows WHERE task_id = ?")
      .get(taskId) as { state_json: string };
    const state = { ...JSON.parse(row.state_json), ...patch };
    raw
      .prepare("UPDATE orchestration_workflows SET state_json = ? WHERE task_id = ?")
      .run(JSON.stringify(state), taskId);
    raw.prepare("DELETE FROM schema_migrations WHERE version = 48").run();
  }

  it("a paused lead step saved with the old routing field resumes as the same step after an upgrade", async () => {
    const ctx = await fixture({ multiStep: true, delay: 600 });
    const { taskId } = ctx;
    await ctx.app.coordinator.start(taskId);
    // Pause while the lead implements its second step.
    await until(
      () =>
        ctx.app.coordinator.context(taskId)!.plan.filter((s) => s.status === "completed").length ===
          1 && ctx.app.coordinator.context(taskId)!.next === "implementation",
      15000,
    );
    await ctx.app.coordinator.stop(taskId);
    const paused = ctx.app.coordinator.workflows.get(taskId)!;
    const selected = paused.stepId!;
    expect(paused.plan.find((s) => s.id === selected)!.status).toBe("pending");
    const prompts = ctx.behavior.writerPrompts!.length;
    const history = ctx.app.coordinator.workflows.leadInbox.list(taskId).length;
    downgrade(ctx, taskId, { next: "implementation" });
    await restart(ctx);
    expect(
      ctx.app.db.raw.prepare("SELECT version AS v FROM schema_migrations WHERE version = 48").get(),
    ).toEqual({ v: 48 });
    expect(ctx.app.coordinator.workflows.get(taskId)).not.toHaveProperty("next");
    expect(ctx.app.coordinator.workflows.get(taskId)!.stepId).toBe(selected);
    await ctx.app.coordinator.start(taskId);
    const state = await finished(ctx.app, ctx.taskId);
    // The first writing session after the resume was the paused step; no retry was counted.
    expect(ctx.behavior.writerPrompts![prompts]).toContain(`Implement only step ${selected}`);
    expect(ctx.app.coordinator.workflows.get(taskId)!.repairs).toBe(0);
    expect(state.reviewReady).toBe(true);
    expect(ctx.app.coordinator.workflows.leadInbox.list(taskId).length).toBe(history);
    // A second startup on the upgraded database applies nothing.
    await restart(ctx);
    expect(ctx.app.coordinator.context(taskId)!.reviewReady).toBe(true);
  }, 40000);

  it("a restart during the completion checks runs them again on resume and reaches review", async () => {
    const ctx = await fixture();
    const { taskId } = ctx;
    // A deterministic check that stays active long enough to restart during it.
    ctx.app.repos.updateProject(ctx.project.id, {
      verificationCommands: [
        {
          name: "slow-check",
          kind: "test",
          argv: [process.execPath, "-e", "setTimeout(() => {}, 1500)"],
          cwd: null,
          timeoutMs: 10000,
          required: true,
          enabled: true,
        },
      ],
    });
    await ctx.app.coordinator.start(taskId);
    await until(
      () =>
        ctx.app.coordinator.context(taskId)!.next === "verification" &&
        ctx.app.coordinator.isActive(taskId),
      15000,
    );
    await restart(ctx);
    expect(ctx.app.coordinator.workflows.get(taskId)!.verification.status).toBe("not_run");
    await ctx.app.coordinator.start(taskId);
    const state = await finished(ctx.app, taskId);
    expect(state.reviewReady).toBe(true);
    expect(state.verification.status).toBe("passed");
  }, 40000);

  it("checks interrupted while re-running stale results (old saved record) run again after the upgrade", async () => {
    const ctx = await fixture();
    const { taskId } = ctx;
    await ctx.app.coordinator.start(taskId);
    await finished(ctx.app, taskId);
    // Saved by the old routing as "re-running checks whose result went stale".
    await ctx.app.coordinator.stop(taskId);
    const before = ctx.app.coordinator.workflows.get(taskId)!.verification.runIds;
    downgrade(ctx, taskId, { next: "verification", completion: null });
    await restart(ctx);
    expect(ctx.app.coordinator.workflows.get(taskId)!.verification.status).toBe("not_run");
    await ctx.app.coordinator.start(taskId);
    const state = await finished(ctx.app, taskId);
    expect(state.reviewReady).toBe(true);
    expect(state.verification.runIds).not.toEqual(before);
  }, 40000);
});

it("migration 48 applies once on a fresh database and not on a second startup", () => {
  const db = new DatabaseSync(":memory:");
  expect(applyMigrations(db).applied).toContain(48);
  expect(applyMigrations(db).applied).toEqual([]);
});

it("concurrent wakeups during a delegated run start each assignment once", async () => {
  const ctx = await fixture({ delegate: true, multiStep: true, delay: 300 });
  const coordinator = ctx.app.coordinator as unknown as { pump(): Promise<void> };
  await ctx.app.coordinator.start(ctx.taskId);
  let done = false;
  const storm = (async () => {
    while (!done) {
      await Promise.all([coordinator.pump(), coordinator.pump(), coordinator.pump()]);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })();
  const state = await finished(ctx.app, ctx.taskId);
  done = true;
  await storm;
  expect(state.blocker).toBeNull();
  expect(state.reviewReady).toBe(true);
  // One session per assignment: no assignment was claimed twice.
  const cwds = (ctx.behavior.workerTurns ?? []).map((turn) => turn.cwd);
  expect(state.workers.length).toBeGreaterThan(1);
  expect(cwds.length).toBe(state.workers.length);
  expect(new Set(cwds).size).toBe(cwds.length);
}, 40000);

it("a held lead login keeps a Chat question waiting but not Kith's checks (as on main)", async () => {
  const { accountKeyOf } = await import("../apps/server/src/orchestration/session-slots.js");
  const ctx = await fixture();
  const { taskId } = ctx;
  await ctx.app.coordinator.start(taskId);
  await finished(ctx.app, taskId);
  const before = ctx.app.coordinator.workflows.get(taskId)!.verification.runIds;
  const agent = ctx.app.agents
    .enabled(ctx.app.repos.getTask(taskId)!.projectId)
    .find((entry) => entry.id === ctx.leadId)!;
  ctx.app.repos.setLoginHold({
    accountKey: accountKeyOf(ctx.app.agents.selectionOf(agent)),
    until: null,
    reason: "Usage limit reached.",
    createdAt: new Date().toISOString(),
  });
  // The question reopens the review: the checks must run again before the lead can assess.
  await ctx.app.coordinator.start(taskId, "Is the result file there?");
  await until(() => {
    const state = ctx.app.coordinator.workflows.get(taskId)!;
    return state.verification.status === "passed" && !ctx.app.coordinator.isActive(taskId);
  }, 15000);
  const state = ctx.app.coordinator.workflows.get(taskId)!;
  expect(state.verification.runIds).not.toEqual(before);
  // The question still waits for the lead's login.
  expect(ctx.app.coordinator.workflows.leadInbox.queued(taskId)).toHaveLength(1);
}, 40000);
