/**
 * Worker and helper history has one mechanism: each transition records its fact at its own site.
 * This guard drives the real coordinator (fake adapter) through every kind of transition and,
 * for every save of the workflow, works out which transitions the save made. Each transition
 * must have exactly one matching fact, no fact may lack a transition, and saves that change
 * none of these fields write no fact.
 */
import type { TaskFact } from "@kith/contracts";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import type { CommandReply } from "../apps/server/src/orchestration/command-bridge.js";
import { HELPER_RESTARTED } from "../apps/server/src/orchestration/helpers.js";
import {
  type WorkflowState,
  WorkflowStore,
} from "../apps/server/src/orchestration/workflow-store.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";
import { helper } from "./fixtures/history-world.js";
import {
  apps,
  cleanup,
  finished,
  fixture,
  until,
  WorkflowAdapter,
} from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

const TERMINAL = ["completed", "failed"];
const ENDED = ["answered", "partial", "failed"];

/** The transitions one save makes, by identity (what the fact for each is keyed by). */
function transitions(before: WorkflowState | null, after: WorkflowState): string[] {
  const out: string[] = [];
  const workers = new Map((before?.workers ?? []).map((worker) => [worker.input.id, worker]));
  for (const worker of after.workers) {
    const previous = workers.get(worker.input.id);
    if (worker.attemptId && worker.attemptId !== previous?.attemptId)
      out.push(`start:${worker.input.id}:${worker.attemptId}`);
    const finished = (entry: typeof worker | undefined) =>
      !!entry?.attemptId && !!entry.report && TERMINAL.includes(entry.dispatchState);
    if (
      finished(worker) &&
      !(previous && previous.attemptId === worker.attemptId && finished(previous))
    )
      out.push(`report:${worker.input.id}:${worker.attemptId}`);
  }
  const helpers = new Map((before?.helpers ?? []).map((question) => [question.id, question]));
  for (const question of after.helpers) {
    const previous = helpers.get(question.id);
    if (!previous) out.push(`asked:${question.id}`);
    if (ENDED.includes(question.status) && !ENDED.includes(previous?.status ?? ""))
      out.push(`answered:${question.id}`);
  }
  const review = (state: WorkflowState | null) =>
    state?.completion?.status === "review" ? state.completion.id : null;
  if (review(after) && review(after) !== review(before)) out.push(`review:${review(after)}`);
  return out;
}

/** The identity of a fact of the kinds this guard covers. */
function identity(fact: TaskFact): string | null {
  switch (fact.kind) {
    case "worker_started":
      return `start:${fact.workerId}:${fact.attemptId}`;
    case "worker_reported":
      return `report:${fact.workerId}:${fact.attemptId}`;
    case "helper_asked":
      return `asked:${fact.questionId}`;
    case "helper_answered":
      return `answered:${fact.questionId}`;
    case "completion_recorded":
      return fact.status === "review" ? `review:${fact.completionId}` : null;
    default:
      return null;
  }
}

/** Watches every workflow save of the app; returns the transitions seen per task. */
function watchSaves() {
  const seen = new Map<string, string[]>();
  const original = WorkflowStore.prototype.save;
  vi.spyOn(WorkflowStore.prototype, "save").mockImplementation(function (
    this: WorkflowStore,
    taskId: string,
    state: WorkflowState,
  ) {
    const before = this.get(taskId);
    original.call(this, taskId, state);
    const list = seen.get(taskId) ?? [];
    list.push(...transitions(before, structuredClone(state)));
    seen.set(taskId, list);
  });
  return seen;
}

type Ctx = Awaited<ReturnType<typeof fixture>>;
const facts = (ctx: Ctx) =>
  (
    ctx.app.coordinator.workflows.database.raw
      .prepare(
        "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND schema_version > 0 ORDER BY id",
      )
      .all(ctx.taskId) as Array<{ payload_json: string }>
  ).map((row) => JSON.parse(row.payload_json) as TaskFact);

/**
 * Each transition has exactly one fact; every covered fact but an attempt's end recorded before
 * a retry, requeue or stop (`reportAttempt`, which no save shows) has a transition.
 */
function expectOneFactPerTransition(ctx: Ctx, seen: Map<string, string[]>) {
  const made = seen.get(ctx.taskId) ?? [];
  expect(new Set(made).size, `a transition was saved twice: ${made}`).toBe(made.length);
  const all = facts(ctx);
  const ids = all.flatMap((fact) => identity(fact) ?? []);
  for (const transition of made)
    expect(
      ids.filter((id) => id === transition),
      `${transition} has one fact`,
    ).toHaveLength(1);
  const extra = all.filter((fact) => {
    const id = identity(fact);
    return id && !made.includes(id);
  });
  for (const fact of extra) {
    expect(fact.kind, JSON.stringify(fact)).toBe("worker_reported");
    expect(["interrupted", "cancelled", "failed", "blocked", "needs_input"]).toContain(
      (fact as { verdict?: string }).verdict,
    );
  }
  return made;
}

/** Saves that change none of the covered fields write no fact. */
function expectNoOpSavesWriteNothing(ctx: Ctx) {
  const workflows = ctx.app.coordinator.workflows;
  const count = facts(ctx).length;
  workflows.save(ctx.taskId, workflows.get(ctx.taskId)!);
  workflows.transaction(() => workflows.save(ctx.taskId, workflows.get(ctx.taskId)!));
  workflows.mutateQuietly(
    ctx.taskId,
    ctx.app.coordinator.core.get(ctx.taskId)!.generation,
    () => {},
  );
  expect(facts(ctx)).toHaveLength(count);
}

const reply = (value: CommandReply) => {
  if (!value.ok) throw new Error(JSON.stringify(value.error));
  return value.result as Record<string, unknown>;
};

describe("worker and helper history: one fact per transition, recorded at its site", () => {
  it("workers: start, a failed attempt, its retry, finished reports and the result for review", async () => {
    const seen = watchSaves();
    const ctx = await fixture({ delegate: true, failFirstWorker: true });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady).toBe(true);
    const made = expectOneFactPerTransition(ctx, seen);
    expect(made.filter((id) => id.startsWith("start:")).length).toBeGreaterThanOrEqual(2);
    expect(made.filter((id) => id.startsWith("report:")).length).toBeGreaterThanOrEqual(2);
    expect(made.filter((id) => id.startsWith("review:"))).toHaveLength(1);
    expectNoOpSavesWriteNothing(ctx);
  });

  it("a result already satisfied at the baseline is ready for review once", async () => {
    const seen = watchSaves();
    const ctx = await fixture({ alreadySatisfied: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const made = expectOneFactPerTransition(ctx, seen);
    expect(made.filter((id) => id.startsWith("review:"))).toHaveLength(1);
    expectNoOpSavesWriteNothing(ctx);
  });

  it("helpers: asked, answered, failed at once, and stopped while waiting", async () => {
    const seen = watchSaves();
    const rows = [
      RuntimeSelectionSchema.parse({ runtime: "codex", reasoningEffort: "low" }),
      RuntimeSelectionSchema.parse({ runtime: "opencode", provider: "fake", model: "fake-model" }),
    ];
    let turns = 0;
    let held = false;
    const ctx: Ctx = await fixture(
      {
        helpers: async (turn) => {
          if (turn.text.includes("Hold?")) {
            held = true;
            return new Promise(() => {});
          }
          await submitWorkflowCommand(turn.text, {
            status: "answered",
            answer: "Found it",
            sources: ["README.md"],
            confidence: "high",
          });
          turn.context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
        },
        onLeadTurn: async (text) => {
          if (turns++ !== 0) return;
          // Agent 1 shares the lead's account (cap 1): that question fails at once.
          reply(
            await submitWorkflowCommand(text, {
              kind: "ask_helpers",
              questions: [
                { question: "Mine?", agent: 1 },
                { question: "Elsewhere?", agent: 2 },
              ],
            }),
          );
          reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
          reply(
            await submitWorkflowCommand(text, {
              kind: "ask_helpers",
              questions: [{ question: "Hold?", agent: 2 }],
            }),
          );
        },
      },
      { continueAutomatically: false, helperAgents: rows },
    );
    const login = ctx.app.repos
      .listRuntimeProfiles()
      .find((profile) => profile.runtime === "codex" && profile.isDefault)!;
    ctx.app.repos.updateRuntimeProfile(login.id, { maxSessions: 1 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => held, 8000);
    // The asker's turn ends without collecting the held question: Kith stops it (failed).
    await until(
      () =>
        ctx.app.coordinator
          .context(ctx.taskId)!
          .helpers.every((question) => !["waiting", "running"].includes(question.status)),
      8000,
    );
    const made = expectOneFactPerTransition(ctx, seen);
    expect(made.filter((id) => id.startsWith("asked:"))).toHaveLength(3);
    expect(made.filter((id) => id.startsWith("answered:"))).toHaveLength(3);
    const statuses = ctx.app.coordinator.context(ctx.taskId)!.helpers.map(({ status }) => status);
    expect(statuses).toEqual(["failed", "answered", "failed"]);
    expectNoOpSavesWriteNothing(ctx);
  });

  it("restart recovery: a running helper ends once, as restarted, in a new coordinator", async () => {
    const ctx: Ctx = await fixture({}, { continueAutomatically: false });
    const { app, taskId, behavior } = ctx;
    await app.coordinator.start(taskId);
    await finished(app, taskId);
    // A helper question was running when Kith stopped.
    const run = app.coordinator.core.get(taskId)!;
    app.coordinator.workflows.mutate(taskId, run.generation, (state) => {
      const question = helper("q-restart", {
        askedAt: new Date().toISOString(),
        askedBy: { role: "lead", planning: true },
        status: "running",
        startedAt: new Date().toISOString(),
      });
      state.helpers.push(question);
      app.coordinator.workflows.recordHelperAsked(taskId, state, question);
    });
    const answered = (target: typeof app) =>
      (
        target.db.raw
          .prepare(
            "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'helper_answered' AND schema_version > 0 AND json_extract(payload_json, '$.questionId') = 'q-restart'",
          )
          .all(taskId) as Array<{ payload_json: string }>
      ).map((row) => JSON.parse(row.payload_json) as TaskFact);
    expect(answered(app)).toEqual([]);
    // Restart: a new app (and coordinator) over the same database recovers the task.
    const config = app.config;
    await app.shutdown();
    apps.splice(apps.indexOf(app), 1);
    const next = await createApp(
      {
        dataDir: config.dataDir,
        projectsRoot: config.projectsRoot,
        port: 0,
        defaultMemoryReserveMb: 0,
      },
      {
        skipDiscovery: true,
        inventory: {
          runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
          refreshedAt: new Date().toISOString(),
        },
        prepareSandbox: async () => undefined,
        prepareCheckSandbox: async () => undefined,
        adapterFactory: () => new WorkflowAdapter(behavior),
      },
    );
    apps.push(next);
    await until(
      () =>
        next.coordinator.workflows.get(taskId)!.helpers.find(({ id }) => id === "q-restart")
          ?.status === "failed",
    );
    expect(answered(next)).toEqual([
      {
        kind: "helper_answered",
        v: 1,
        helperId: "0",
        questionId: "q-restart",
        status: "failed",
        answer: HELPER_RESTARTED,
        confidence: "low",
      },
    ]);
    // A further save writes nothing more for it.
    next.coordinator.workflows.save(taskId, next.coordinator.workflows.get(taskId)!);
    expect(answered(next)).toHaveLength(1);
  });
});
