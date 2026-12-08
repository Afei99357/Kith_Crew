/**
 * The lead asks the user questions inside its plan (propose_work / update_plan). Kith records them
 * in the workflow state, and an open question holds only the steps that wait for its answer.
 */
import { type LeadDecision, waitsLabel } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertStepNotHeld,
  MAX_OPEN_QUESTIONS,
  openQuestions,
  QUESTIONS_FORMAT,
  recordQuestions,
} from "../apps/server/src/orchestration/lead-questions.js";
import {
  leadStage,
  readySteps,
  stageQuestion,
} from "../apps/server/src/orchestration/lead-stage.js";
import { nextJobs } from "../apps/server/src/orchestration/next-jobs.js";
import {
  emptyWorkflow,
  type WorkflowState,
} from "../apps/server/src/orchestration/workflow-store.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Question = NonNullable<LeadDecision["questions"]>[number];
const ask = (over: Partial<Question> = {}): Question => ({
  id: "q1",
  text: "Which storage format?",
  options: [{ label: "JSON" }, { label: "SQLite" }],
  suggested: 0,
  waits: "plan",
  ...over,
});

type Status = WorkflowState["plan"][number]["status"];
const step = (id: string, dependsOn: string[] = [], status: Status = "pending") => ({
  id,
  title: `Build ${id}`,
  status,
  dependsOn,
  outcome: null,
  scope: [`${id}.txt`],
});
/** Three steps: a, b, and c depending on b. */
const threeSteps = () => [step("a"), step("b"), step("c", ["b"])];

/** The fake lead plans a, b, c and asks these questions with its first plan. */
function planWith(questions: Question[]) {
  let asked = false;
  return (decision: LeadDecision) => {
    if (decision.action !== "propose_work" || asked) return;
    asked = true;
    decision.plan = threeSteps();
    decision.questions = questions;
  };
}

type Ctx = Awaited<ReturnType<typeof fixture>>;
const workflow = (ctx: Ctx) => ctx.app.coordinator.workflows.get(ctx.taskId)!;
function jobs(ctx: Ctx) {
  const run = ctx.app.coordinator.core.get(ctx.taskId)!;
  return nextJobs({
    phase: run.phase,
    state: workflow(ctx),
    policy: run.policy,
    queuedMessages: 0,
    leadRestart: false,
    active: [],
  });
}
const settled = (ctx: Ctx, kind: string) =>
  until(() => leadStage(workflow(ctx)).kind === kind && !ctx.app.coordinator.isActive(ctx.taskId));
const status = (ctx: Ctx, id: string) =>
  workflow(ctx).plan.find((entry) => entry.id === id)?.status;

describe("lead questions: recording and holding steps", () => {
  it("waits plan holds every step until the answer", async () => {
    const ctx = await fixture({ delegate: true, onDecision: planWith([ask()]) }, {}, false);
    await ctx.app.coordinator.start(ctx.taskId);
    await settled(ctx, "waiting_answers");
    const state = workflow(ctx);
    expect(state.workers).toHaveLength(0);
    expect(state.plan.every((entry) => entry.status === "pending")).toBe(true);
    expect(state.questions).toMatchObject([
      { id: "decision-1:q1", ref: "q1", status: "open", decisionId: "decision-1" },
    ]);
    expect(leadStage(state)).toEqual({ kind: "waiting_answers", stepIds: ["a", "b", "c"] });
    expect(jobs(ctx).outcome).toBe("idle");
  });

  it("waits on a step holds it and what depends on it; the rest run", async () => {
    const ctx = await fixture(
      { delegate: true, onDecision: planWith([ask({ waits: ["b"] })]) },
      {},
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => status(ctx, "a") === "completed");
    await settled(ctx, "waiting_answers");
    expect(status(ctx, "b")).toBe("pending");
    expect(status(ctx, "c")).toBe("pending");
    expect(readySteps(workflow(ctx))).not.toContain("b");
    expect(jobs(ctx).outcome).toBe("idle");
  });

  it("waits nothing runs everything with the suggestion", async () => {
    const ctx = await fixture(
      { delegate: true, onDecision: planWith([ask({ waits: "nothing", suggested: 1 })]) },
      {},
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => workflow(ctx).plan.every((entry) => entry.status === "completed"));
    await settled(ctx, "waiting_answers");
    expect(workflow(ctx).questions?.[0]?.status).toBe("open");
    expect(workflow(ctx).completion).toBeNull();
    expect(jobs(ctx).outcome).toBe("idle");
  });

  it("waits must name pending steps of the plan", async () => {
    let refused: unknown;
    const ctx = await fixture(
      {
        delegate: true,
        onLeadTurn: async (text) => {
          if (refused) return;
          refused = await submitWorkflowCommand(text, {
            protocolVersion: 1,
            id: "zzz-plan",
            generation: 1,
            expectedRevision: 0,
            action: "propose_work",
            reason: "Plan with a question.",
            assignments: [],
            plan: threeSteps(),
            request: [{ id: "r1", part: "The requested result", steps: ["a", "b", "c"] }],
            questions: [ask({ waits: ["zzz"] })],
          });
        },
      },
      {},
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => !!refused);
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_COMMAND",
        message: "Question q1 waits on zzz, which isn't a step of this plan that hasn't started.",
      },
    });
    // A completed step is refused the same way.
    const state = { ...emptyWorkflow(), plan: [step("a", [], "completed"), step("b")] };
    expect(() =>
      recordQuestions(
        state,
        { id: "d1", action: "update_plan", questions: [ask({ waits: ["a"] })] } as LeadDecision,
        "2026-11-27T00:00:00.000Z",
      ),
    ).toThrow("Question q1 waits on a, which isn't a step of this plan that hasn't started.");
  });

  it("a sixth open question is refused", () => {
    const state: WorkflowState = { ...emptyWorkflow(), plan: threeSteps() };
    recordQuestions(
      state,
      {
        id: "d1",
        action: "propose_work",
        questions: [1, 2, 3, 4, 5].map((n) => ask({ id: `q${n}` })),
      } as LeadDecision,
      "2026-11-27T00:00:00.000Z",
    );
    expect(MAX_OPEN_QUESTIONS).toBe(5);
    expect(openQuestions(state)).toHaveLength(5);
    expect(() =>
      recordQuestions(
        state,
        { id: "d2", action: "update_plan", questions: [ask({ id: "q6" })] } as LeadDecision,
        "2026-11-27T00:01:00.000Z",
      ),
    ).toThrow("At most 5 questions can be open; wait for answers before asking more.");
  });

  it("two questions with one id are refused", () => {
    const state: WorkflowState = { ...emptyWorkflow(), plan: threeSteps() };
    const at = "2026-11-27T00:00:00.000Z";
    expect(() =>
      recordQuestions(
        state,
        { id: "d1", action: "propose_work", questions: [ask(), ask()] } as LeadDecision,
        at,
      ),
    ).toThrow("Question ids must be unique among your open questions: q1.");
    recordQuestions(
      state,
      { id: "d1", action: "propose_work", questions: [ask()] } as LeadDecision,
      at,
    );
    expect(() =>
      recordQuestions(
        state,
        { id: "d2", action: "update_plan", questions: [ask()] } as LeadDecision,
        at,
      ),
    ).toThrow("Question ids must be unique among your open questions: q1.");
  });

  it("a revision that drops the waited step releases the question's hold", async () => {
    const ctx = await fixture(
      {
        delegate: true,
        onDecision: planWith([ask({ waits: ["b"] })]),
        onMessages: (_messages, state) => ({
          action: "update_plan",
          reason: "The user did b already; c no longer needs it.",
          plan: state.plan
            .filter((entry) => entry.id !== "b")
            .map((entry) => (entry.id === "c" ? { ...entry, dependsOn: [] } : entry)),
        }),
      },
      {},
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => status(ctx, "a") === "completed");
    await settled(ctx, "waiting_answers");
    await ctx.app.coordinator.start(ctx.taskId, "I already did b by hand.");
    await until(() => !workflow(ctx).plan.some((entry) => entry.id === "b"));
    await until(() => status(ctx, "c") === "completed");
    const state = workflow(ctx);
    expect(waitsLabel(state.questions![0]!, state.plan)).toBe(
      "nothing (the lead goes on with the suggested answer)",
    );
  });

  it("implement_step refuses a held step", () => {
    const state: WorkflowState = { ...emptyWorkflow(), approved: true, plan: threeSteps() };
    recordQuestions(
      state,
      { id: "d1", action: "propose_work", questions: [ask({ waits: ["b"] })] } as LeadDecision,
      "2026-11-27T00:00:00.000Z",
    );
    expect(() => assertStepNotHeld(state, "a")).not.toThrow();
    expect(() => assertStepNotHeld(state, "b")).toThrow(
      "Step b waits for the user's answer to your question q1.",
    );
  });

  it("implement_step refuses a held step: the lead's own steps wait too (delegation off)", async () => {
    const ctx = await fixture({ onDecision: planWith([ask({ waits: ["b"] })]) }, {}, false);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => status(ctx, "a") === "completed");
    await settled(ctx, "waiting_answers");
    expect(status(ctx, "b")).toBe("pending");
    expect(jobs(ctx).outcome).toBe("idle");
  });

  it("a clarification needs a question", async () => {
    let ids: string[] = [];
    let turns = 0;
    const prompts: string[] = [];
    const refusal =
      "Ask the clarification as a question in update_plan (questions), not with request_human.";
    const clarify = () =>
      ids.map((messageId) => ({
        messageId,
        kind: "clarification" as const,
        note: "Which footer text?",
      }));
    const ctx = await fixture({
      onLeadTurn: async (text) => {
        prompts.push(text);
        if (text.includes("MESSAGES FROM THE USER"))
          ids = JSON.parse(text.match(/^Message IDs in order: (.+)$/m)![1]!);
      },
      onMessages: (_messages, state) =>
        ++turns === 1
          ? {
              action: "request_human",
              reason: "Which footer text should I use?",
              blocker: { kind: "input", detail: "Which footer text should I use?" },
              message: "Which footer text should I use?",
              messageOutcomes: clarify(),
            }
          : {
              action: "update_plan",
              reason: "Ask which footer text to use.",
              plan: state.plan,
              message: "Which footer text should I use?",
              questions: [ask({ text: "Which footer text should I use?" })],
              messageOutcomes: clarify(),
            },
    });
    const context = () => ctx.app.coordinator.context(ctx.taskId)!;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    await ctx.app.coordinator.start(ctx.taskId, "Change the footer.");
    // Refused, the lead is asked again with the reason, and asks in its plan instead.
    await until(() => workflow(ctx).questions?.length === 1);
    expect(turns).toBe(2);
    expect(prompts.some((text) => text.includes(refusal))).toBe(true);
    await until(() =>
      context().inbox.every((message) => message.outcome?.kind === "clarification"),
    );
  });

  it("the lead's prompt explains questions", async () => {
    const prompts: string[] = [];
    const ctx = await fixture({
      delegate: true,
      onLeadTurn: async (text) => {
        prompts.push(text);
      },
      onDecision: planWith([ask()]),
      onMessages: () => ({ action: "reply", message: "Waiting for your answer." }),
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await settled(ctx, "waiting_answers");
    expect(prompts[0]).toContain(QUESTIONS_FORMAT);
    expect(prompts[0]).not.toContain("Your questions to the user");
    // A Chat message answers the open question; the lead sees it answered, still holding.
    await ctx.call(`/api/lead/tasks/${ctx.taskId}/messages`, {
      text: "JSON, please.",
      fromChat: true,
    });
    await until(() => prompts.length === 2);
    expect(prompts[1]).toContain(
      `Your questions to the user (answers arrive as messages): ${JSON.stringify([
        { id: "q1", text: "Which storage format?", waits: "plan", status: "answered" },
      ])}`,
    );
    expect(prompts[1]).toContain(
      JSON.stringify("Answer to your question “Which storage format?”: JSON, please."),
    );
    // The questions are in that line only, not repeated in the persisted workflow.
    const persisted = JSON.parse(prompts[1]!.match(/Persisted workflow: (.+)\nAvailable/)![1]!);
    expect(persisted).not.toHaveProperty("questions");
    expect(persisted).not.toHaveProperty("settled");
  });

  it("waiting_answers names the held steps and their dependents", () => {
    const state: WorkflowState = { ...emptyWorkflow(), approved: true, plan: threeSteps() };
    recordQuestions(
      state,
      { id: "d1", action: "propose_work", questions: [ask({ waits: ["b"] })] } as LeadDecision,
      "2026-11-27T00:00:00.000Z",
    );
    state.plan[0]!.status = "completed";
    const stage = leadStage(state);
    expect(stage).toEqual({ kind: "waiting_answers", stepIds: ["b", "c"] });
    expect(stageQuestion(stage, state)).toMatch(/^Steps b and c wait for the user's answers/);
    state.plan = state.plan.filter((entry) => entry.id !== "c");
    const one = leadStage(state);
    expect(one).toEqual({ kind: "waiting_answers", stepIds: ["b"] });
    expect(stageQuestion(one, state)).toMatch(/^Step b waits for the user's answers/);
  });

  it("a step blocked by something other than a question is still stuck", () => {
    const state: WorkflowState = {
      ...emptyWorkflow(),
      approved: true,
      plan: [step("a", [], "completed"), step("b"), step("c", ["b"]), step("d", ["gone"])],
    };
    recordQuestions(
      state,
      { id: "d1", action: "propose_work", questions: [ask({ waits: ["b"] })] } as LeadDecision,
      "2026-11-27T00:00:00.000Z",
    );
    expect(leadStage(state).kind).toBe("stuck");
  });
});

describe("lead questions: final review fixes", () => {
  /** A task whose plan waits for the answer to q1 (waits plan), in its workspace. */
  const waitingState = (): WorkflowState => {
    const state: WorkflowState = {
      ...emptyWorkflow(),
      approved: true,
      plan: threeSteps(),
      workspace: { path: "/tmp/kith-none" } as WorkflowState["workspace"],
    };
    recordQuestions(
      state,
      { id: "d1", action: "propose_work", questions: [ask()] } as LeadDecision,
      "2026-11-27T00:00:00.000Z",
    );
    return state;
  };
  const facts = (queuedMessages: number, leadUnavailable: boolean) => ({
    phase: "working" as const,
    state: waitingState(),
    policy: { allowMultipleAgents: true },
    queuedMessages,
    leadRestart: false,
    active: [],
    leadUnavailable,
  });

  it("an answer queued while the lead can't start keeps the task in line", () => {
    expect(leadStage(waitingState()).kind).toBe("waiting_answers");
    expect(nextJobs(facts(1, true)).outcome).toBe("wait");
    expect(nextJobs(facts(1, false))).toEqual({ outcome: "run", jobs: [{ kind: "lead_turn" }] });
    expect(nextJobs(facts(0, false)).outcome).toBe("idle");
    expect(nextJobs(facts(0, true)).outcome).toBe("idle");
  });

  it("one page question asked twice in a plan is refused", () => {
    const state: WorkflowState = { ...emptyWorkflow(), plan: threeSteps() };
    const many = Array.from({ length: 20 }, (_, n) => ask({ id: `q${n}`, pageQuestion: "pq1" }));
    expect(() =>
      recordQuestions(
        state,
        { id: "d1", action: "propose_work", questions: many } as LeadDecision,
        "2026-11-27T00:00:00.000Z",
      ),
    ).toThrow("Page question pq1 is asked more than once; ask each page question once.");
    expect(state.questions ?? []).toEqual([]);
  });

  it("a page question still waiting for its answer can't be asked again", () => {
    const state: WorkflowState = { ...emptyWorkflow(), plan: threeSteps() };
    const at = "2026-11-27T00:00:00.000Z";
    recordQuestions(
      state,
      {
        id: "d1",
        action: "propose_work",
        questions: [ask({ pageQuestion: "pq1" })],
      } as LeadDecision,
      at,
    );
    const again = {
      id: "d2",
      action: "update_plan",
      questions: [ask({ id: "q2", pageQuestion: "pq1" })],
    } as LeadDecision;
    expect(() => recordQuestions(state, again, at)).toThrow(
      "Page question pq1 is already asked (q1) and waits for the user's answer.",
    );
    // Answered but not yet handled: it still holds.
    state.questions![0]!.status = "answered";
    expect(() => recordQuestions(state, again, at)).toThrow(
      "Page question pq1 is already asked (q1) and waits for the user's answer.",
    );
    // Handled: asking it again is allowed.
    state.questions![0]!.status = "handled";
    recordQuestions(state, again, at);
    expect(openQuestions(state).map((question) => question.ref)).toEqual(["q2"]);
  });

  it("the card sorts after the plan message that asked it", async () => {
    const ctx = await fixture({ delegate: true, onDecision: planWith([ask()]) }, {}, false);
    // Writing the lead's message takes a moment: the question must not be dated before it.
    const conversations = (
      ctx.app.coordinator as unknown as {
        conversations: { createMessage: (...args: unknown[]) => { id: string } };
      }
    ).conversations;
    const create = conversations.createMessage.bind(conversations);
    conversations.createMessage = (...args: unknown[]) => {
      const start = Date.now();
      while (Date.now() - start < 5) {
        /* a slow write */
      }
      return create(...args);
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await settled(ctx, "waiting_answers");
    const asked = workflow(ctx).questions![0]!;
    const planMessage = ctx.app.coordinator.transcript
      .list(ctx.taskId)
      .filter((message) => message.role === "assistant")
      .at(-1)!;
    expect(asked.askedAt >= planMessage.createdAt).toBe(true);
  });
});
