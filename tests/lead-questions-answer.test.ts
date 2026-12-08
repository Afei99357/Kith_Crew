/**
 * The user answers the lead's questions: from the card (the needs route) or with a Chat message.
 * The answer reaches the lead as a user message, and the steps it holds are released once the
 * lead has handled it. Approving a plan takes the suggested answers; cancelling closes them.
 */
import type { LeadDecision } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { leadStage } from "../apps/server/src/orchestration/lead-stage.js";
import { cleanup, finished, fixture, restart, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Question = NonNullable<LeadDecision["questions"]>[number];
const ask = (over: Partial<Question> = {}): Question => ({
  id: "q1",
  text: "Which?",
  options: [{ label: "Timed run" }, { label: "Exploration goal" }],
  suggested: 0,
  waits: ["b"],
  ...over,
});

const step = (id: string, dependsOn: string[] = []) => ({
  id,
  title: `Build ${id}`,
  status: "pending" as const,
  dependsOn,
  outcome: null,
  scope: [`${id}.txt`],
});

/**
 * The fake lead: plans a, b and c (c after b) and asks these questions with its first plan. It
 * answers every user message with update_plan (same plan) and outcome `answered`.
 */
function lead(questions: Question[], seen: string[][] = []) {
  let ids: string[] = [];
  let asked = false;
  return {
    onLeadTurn: async (text: string) => {
      const match = text.match(/^Message IDs in order: (.+)$/m);
      if (match) ids = JSON.parse(match[1]!);
    },
    onDecision: (decision: LeadDecision) => {
      if (decision.action !== "propose_work" || asked) return;
      asked = true;
      decision.plan = [step("a"), step("b"), step("c", ["b"])];
      decision.questions = questions;
    },
    onMessages: (messages: string[], state: { plan: LeadDecision["plan"] }) => {
      seen.push(messages);
      return {
        action: "update_plan" as const,
        reason: "Took the answer.",
        plan: state.plan,
        message: "Thanks, going on.",
        messageOutcomes: ids.map((messageId) => ({ messageId, kind: "answered" as const })),
      };
    },
  };
}

type Ctx = Awaited<ReturnType<typeof fixture>>;
const workflow = (ctx: Ctx) => ctx.app.coordinator.workflows.get(ctx.taskId)!;
const question = (ctx: Ctx, ref = "q1") =>
  workflow(ctx).questions!.find((entry) => entry.ref === ref)!;
const status = (ctx: Ctx, id: string) =>
  workflow(ctx).plan.find((entry) => entry.id === id)?.status;
const settled = (ctx: Ctx, kind: string) =>
  until(() => leadStage(workflow(ctx)).kind === kind && !ctx.app.coordinator.isActive(ctx.taskId));
const inbox = (ctx: Ctx) => ctx.app.coordinator.context(ctx.taskId)!.inbox;
const needId = (ctx: Ctx, ref = "q1") => `leadq:${question(ctx, ref).id}`;

/** Start the task and wait until step a is done and b waits for the answer. */
async function waiting(ctx: Ctx) {
  await ctx.app.coordinator.start(ctx.taskId);
  await until(() => status(ctx, "a") === "completed");
  await settled(ctx, "waiting_answers");
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("lead questions: answering", () => {
  it("answering with an option reaches the lead and releases the steps after its update", async () => {
    const seen: string[][] = [];
    const ctx = await fixture({ delegate: true, ...lead([ask()], seen) }, {}, false);
    await waiting(ctx);
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 1,
    });
    await until(() => status(ctx, "b") === "completed");
    expect(seen.flat()).toContain("Answer to your question “Which?”: Exploration goal");
    expect(question(ctx)).toMatchObject({
      status: "handled",
      answer: { option: 1, text: null },
    });
    expect(question(ctx).answer?.messageId).toBe(inbox(ctx)[0]?.id);
  });

  it("Something else: the typed text is the answer", async () => {
    const seen: string[][] = [];
    const ctx = await fixture({ delegate: true, ...lead([ask()], seen) }, {}, false);
    await waiting(ctx);
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      text: "A timed tower",
    });
    await until(() => question(ctx).status === "handled");
    expect(seen.flat()[0]).toMatch(/: A timed tower$/);
    expect(question(ctx).answer).toMatchObject({ option: null, text: "A timed tower" });
  });

  it("a Chat message answers the oldest open question", async () => {
    const ctx = await fixture(
      {
        delegate: true,
        ...lead([ask(), ask({ id: "q2", text: "Which colour?", waits: ["c"] })]),
      },
      {},
      false,
    );
    await waiting(ctx);
    // Typed in the task's Chat box (its route).
    const sent = await ctx.call(`/api/lead/tasks/${ctx.taskId}/messages`, {
      text: "Desktop",
      fromChat: true,
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    await until(() => status(ctx, "b") === "completed");
    await settled(ctx, "waiting_answers");
    expect(question(ctx, "q1")).toMatchObject({
      status: "handled",
      answer: { option: null, text: "Desktop" },
    });
    expect(question(ctx, "q2").status).toBe("open");
    expect(status(ctx, "c")).toBe("pending");
    expect(leadStage(workflow(ctx))).toEqual({ kind: "waiting_answers", stepIds: ["c"] });
  });

  it("an answer sent during the lead's turn is kept and handled next", async () => {
    const held = gate();
    const entered = gate();
    const base = lead([ask()]);
    let holding = false;
    const ctx = await fixture(
      {
        delegate: true,
        ...base,
        onLeadTurn: async (text) => {
          await base.onLeadTurn(text);
          // Hold the first lead turn after the plan (its review of step a).
          if (!holding && ctx.behavior.calls === 1) {
            holding = true;
            entered.resolve();
            await held.promise;
          }
        },
      },
      {},
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await entered.promise;
    expect(question(ctx).status).toBe("open");
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 0,
    });
    expect(inbox(ctx)).toMatchObject([{ status: "queued" }]);
    expect(question(ctx).status).toBe("answered");
    expect(status(ctx, "b")).toBe("pending");
    held.resolve();
    await until(() => question(ctx).status === "handled");
    await until(() => status(ctx, "b") === "completed");
  });

  it("an answer reaches the lead after a restart; the plan update releases the steps", async () => {
    const held = gate();
    const entered = gate();
    const base = lead([ask()]);
    let holding = true;
    const ctx = await fixture(
      {
        delegate: true,
        ...base,
        onLeadTurn: async (text) => {
          await base.onLeadTurn(text);
          // The first message turn never finishes: Kith restarts during it.
          if (holding && text.includes("MESSAGES FROM THE USER")) {
            holding = false;
            entered.resolve();
            await held.promise;
          }
        },
      },
      {},
      false,
    );
    await waiting(ctx);
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 1,
    });
    await entered.promise;
    const stopping = restart(ctx);
    held.resolve();
    await stopping;
    expect(question(ctx)).toMatchObject({ status: "answered", answer: { option: 1 } });
    expect(inbox(ctx)).toMatchObject([{ status: "queued" }]);
    expect(status(ctx, "b")).toBe("pending");
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => status(ctx, "b") === "completed");
    expect(question(ctx).status).toBe("handled");
  });

  it("approving with open questions takes the suggestions", async () => {
    const ctx = await fixture(
      {
        delegate: true,
        ...lead([ask(), ask({ id: "q2", text: "Which colour?", suggested: null, waits: ["c"] })]),
      },
      { continueAutomatically: false },
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const plan = ctx.app.coordinator.taskNow(ctx.taskId).needs.find(({ kind }) => kind === "plan")!;
    await ctx.app.coordinator.answerNeed(ctx.taskId, plan.id, { action: "approve" });
    expect(question(ctx, "q1")).toMatchObject({
      status: "handled",
      answer: { option: 0, text: null, messageId: null, suggestedTaken: true },
    });
    expect(question(ctx, "q2").status).toBe("open");
    await until(() => status(ctx, "b") === "completed");
    await settled(ctx, "waiting_answers");
    expect(status(ctx, "a")).toBe("completed");
    expect(status(ctx, "c")).toBe("pending");
  });

  it("answering during plan approval revises the plan", async () => {
    const ctx = await fixture(
      { delegate: true, ...lead([ask()]) },
      { continueAutomatically: false },
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 1,
    });
    expect(question(ctx).status).not.toBe("open");
    expect(question(ctx).answer).toMatchObject({ option: 1 });
    const revisions = ctx.app.db.raw
      .prepare(
        "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'proposal_revision_requested'",
      )
      .all(ctx.taskId) as Array<{ payload_json: string }>;
    expect(revisions.map((row) => JSON.parse(row.payload_json))).toEqual([
      { text: "Answer to your question “Which?”: Exploration goal" },
    ]);
    await until(() => question(ctx).status === "handled");
  });

  it("cancelling closes open questions; pausing keeps them", async () => {
    const ctx = await fixture({ delegate: true, ...lead([ask()]) }, {}, false);
    await waiting(ctx);
    await ctx.app.coordinator.stop(ctx.taskId);
    expect(question(ctx).status).toBe("open");
    expect(ctx.app.coordinator.taskNow(ctx.taskId).needs.map(({ id }) => id)).toContain(
      needId(ctx),
    );
    await ctx.app.coordinator.stop(ctx.taskId, true);
    expect(question(ctx).status).toBe("closed");
    await expect(
      ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), { action: "answer", option: 0 }),
    ).rejects.toThrow("This question was already answered.");
  });

  it("answering a paused task resumes it", async () => {
    const seen: string[][] = [];
    const ctx = await fixture({ delegate: true, ...lead([ask()], seen) }, {}, false);
    await waiting(ctx);
    await ctx.app.coordinator.stop(ctx.taskId);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).toBe("paused");
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 0,
    });
    await until(() => seen.length === 1);
    expect(seen[0]).toEqual(["Answer to your question “Which?”: Timed run"]);
    await until(() => status(ctx, "b") === "completed");
    expect(question(ctx).status).toBe("handled");
  });

  it("text Kith writes itself leaves the question open: a stop's 'continue without'", async () => {
    const seen: string[][] = [];
    const ctx = await fixture({ delegate: true, ...lead([ask()], seen) }, {}, false);
    await waiting(ctx);
    await ctx.app.coordinator.stop(ctx.taskId);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    ctx.app.coordinator.workflows.mutate(ctx.taskId, run.generation, (state) => {
      state.blocker = "The agent couldn't reach pypi.org.";
      state.blockerAction = {
        kind: "permission",
        stepId: null,
        workerId: null,
        access: [{ kind: "site", value: "pypi.org" }],
      };
    });
    await ctx.app.coordinator.answerBlocker(ctx.taskId, "continue_without");
    await until(() => seen.length === 1);
    expect(seen[0]).toEqual(["Continue without access to site pypi.org."]);
    expect(question(ctx).status).toBe("open");
    expect(question(ctx).answer).toBeUndefined();
    expect(status(ctx, "b")).toBe("pending");
  });

  it("a plan revision typed in Needs you leaves the question open", async () => {
    const ctx = await fixture(
      { delegate: true, ...lead([ask()]) },
      { continueAutomatically: false },
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const plan = ctx.app.coordinator.taskNow(ctx.taskId).needs.find(({ kind }) => kind === "plan")!;
    await ctx.app.coordinator.answerNeed(ctx.taskId, plan.id, {
      action: "revise",
      text: "Make step a smaller.",
    });
    expect(question(ctx).status).toBe("open");
    // The revise route without fromChat (the "Revise approach" button) leaves it open too.
    await until(
      () =>
        ctx.app.coordinator.core.get(ctx.taskId)!.phase === "awaiting_approval" &&
        !ctx.app.coordinator.isActive(ctx.taskId),
    );
    const revise = async (body: Record<string, unknown>) => {
      await until(
        () =>
          ctx.app.coordinator.core.get(ctx.taskId)!.phase === "awaiting_approval" &&
          !ctx.app.coordinator.isActive(ctx.taskId),
      );
      const current = ctx.app.coordinator.core.get(ctx.taskId)!;
      const sent = await ctx.call(`/api/lead/tasks/${ctx.taskId}/revise`, {
        generation: current.generation,
        revision: current.revision,
        ...body,
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    };
    await revise({ text: "Keep the steps short." });
    expect(question(ctx).status).toBe("open");
    // Typed in the Chat box (fromChat), the same route answers it.
    await revise({ text: "Exploration, please.", fromChat: true });
    expect(question(ctx)).toMatchObject({
      status: "answered",
      answer: { option: null, text: "Exploration, please." },
    });
  });

  it("the needs list shows each open question", async () => {
    const ctx = await fixture({ delegate: true, ...lead([ask()]) }, {}, false);
    await waiting(ctx);
    const item = ctx.app.coordinator.taskNow(ctx.taskId).needs.find(({ id }) => id === needId(ctx));
    expect(item).toMatchObject({
      kind: "question",
      who: "The lead",
      title: "The lead asks",
      detail: "Which?",
      since: question(ctx).askedAt,
      leadQuestion: { questionId: question(ctx).id },
      actions: [{ id: "answer", label: "Answer", tone: "primary", needsText: true }],
    });
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 0,
    });
    expect(
      ctx.app.coordinator.taskNow(ctx.taskId).needs.some(({ id }) => id.startsWith("leadq:")),
    ).toBe(false);
  });

  it("answering twice is refused; an answer must pick or say something", async () => {
    const ctx = await fixture({ delegate: true, ...lead([ask()]) }, {}, false);
    await waiting(ctx);
    const id = needId(ctx);
    await expect(
      ctx.app.coordinator.answerNeed(ctx.taskId, id, {
        action: "answer",
        option: 0,
        files: ["a.txt"],
      }),
    ).rejects.toThrow("An answer to the lead's question takes no files.");
    await expect(
      ctx.app.coordinator.answerNeed(ctx.taskId, id, { action: "answer", text: "  " }),
    ).rejects.toThrow("Pick an option or write your answer.");
    await expect(
      ctx.app.coordinator.answerNeed(ctx.taskId, id, { action: "answer", option: 2 }),
    ).rejects.toThrow("That option isn't one of the question's.");
    await ctx.app.coordinator.answerNeed(ctx.taskId, id, { action: "answer", option: 0 });
    await expect(
      ctx.app.coordinator.answerNeed(ctx.taskId, id, { action: "answer", option: 1 }),
    ).rejects.toThrow("This question was already answered.");
  });

  it("the route takes an option", async () => {
    const ctx = await fixture({ delegate: true, ...lead([ask()]) }, {}, false);
    await waiting(ctx);
    const path = `/api/lead/tasks/${ctx.taskId}/needs/${encodeURIComponent(needId(ctx))}`;
    expect((await ctx.call(path, { action: "answer", option: 4 })).status).toBe(400);
    const answered = await ctx.call(path, { action: "answer", option: 1 });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(question(ctx).answer).toMatchObject({ option: 1 });
  });

  it("an answer to a question on a task in review clears the review", async () => {
    const ctx = await fixture({ delegate: true, ...lead([ask({ waits: "nothing" })]) }, {}, false);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => workflow(ctx).plan.every((entry) => entry.status === "completed"));
    await settled(ctx, "waiting_answers");
    // A state the lead can't reach (completion waits for open questions), made by hand: the
    // answer still goes through start, which clears the review like any message.
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    ctx.app.coordinator.workflows.mutate(ctx.taskId, run.generation, (state) => {
      state.completion = { id: "review-1", kind: "implemented", status: "review" };
    });
    expect(ctx.app.coordinator.context(ctx.taskId)!.reviewReady).toBe(true);
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 0,
    });
    expect(ctx.app.coordinator.context(ctx.taskId)!.reviewReady).toBe(false);
  });
});

describe("lead questions: final review fixes", () => {
  it("an answer sent while the lead can't start runs once the lead can", async () => {
    const seen: string[][] = [];
    const ctx = await fixture({ delegate: true, ...lead([ask()], seen) }, {}, false);
    await waiting(ctx);
    // The lead's next turn (the answer's) hits its login's usage limit, which resets soon.
    ctx.behavior.leadUsageLimitInMs = 1500;
    ctx.behavior.leadUsageLimitTurns = (ctx.behavior.leadTurns ?? 0) + 1;
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 1,
    });
    await until(() => ctx.app.repos.listLoginHolds().length > 0);
    expect(seen).toEqual([]);
    // The answer waits in line for the lead, not dropped from it until a restart.
    await until(() => seen.length === 1, 10_000);
    expect(seen[0]).toEqual(["Answer to your question “Which?”: Exploration goal"]);
    await until(() => status(ctx, "b") === "completed");
  });

  it("the lead's prompt keeps the answers it handled and the suggestions taken at approval", async () => {
    const prompts: string[] = [];
    const base = lead([
      ask(),
      ask({
        id: "q2",
        text: "Which colour?",
        options: [{ label: "Red" }, { label: "Blue" }],
        suggested: 1,
        waits: ["c"],
      }),
    ]);
    const ctx = await fixture(
      {
        delegate: true,
        ...base,
        onLeadTurn: async (text) => {
          prompts.push(text);
          await base.onLeadTurn(text);
        },
      },
      { continueAutomatically: false },
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 1,
      text: "with a timer",
    });
    await until(() => question(ctx).status === "handled");
    await until(() => !ctx.app.coordinator.isActive(ctx.taskId));
    const plan = ctx.app.coordinator.taskNow(ctx.taskId).needs.find(({ kind }) => kind === "plan")!;
    const before = prompts.length;
    await ctx.app.coordinator.answerNeed(ctx.taskId, plan.id, { action: "approve" });
    await until(() => status(ctx, "c") === "completed");
    const later = prompts.slice(before);
    expect(later.length).toBeGreaterThan(0);
    const line = `Answers so far: ${JSON.stringify([
      { id: "q1", text: "Which?", answer: "Exploration goal (with a timer)" },
      { id: "q2", text: "Which colour?", answer: "Blue", taken: true },
    ])}`;
    for (const prompt of later) expect(prompt).toContain(line);
  });

  it("a finished task closes its questions: no Answer is offered", async () => {
    const ctx = await fixture({ delegate: true, ...lead([ask({ waits: "nothing" })]) }, {}, false);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => workflow(ctx).plan.every((entry) => entry.status === "completed"));
    await settled(ctx, "waiting_answers");
    expect(question(ctx).status).toBe("open");
    const task = ctx.app.repos.getTask(ctx.taskId)!;
    ctx.app.repos.completeTask(ctx.taskId, [task.status], { kind: "already_satisfied" }, "Done.");
    expect(question(ctx).status).toBe("closed");
    expect(ctx.app.coordinator.needsOf(ctx.taskId).map(({ id }) => id)).not.toContain(
      `leadq:${question(ctx).id}`,
    );
  });

  it("the history of an answer with an option and text keeps the text", async () => {
    const ctx = await fixture({ delegate: true, ...lead([ask()]) }, {}, false);
    await waiting(ctx);
    await ctx.app.coordinator.answerNeed(ctx.taskId, needId(ctx), {
      action: "answer",
      option: 1,
      text: "with a timer",
    });
    const answers = ctx.app.coordinator.core
      .needAnswers(ctx.taskId)
      .filter((entry) => String(entry.itemId).startsWith("leadq:"));
    expect(answers.map((entry) => entry.answer)).toEqual(["Exploration goal (with a timer)"]);
  });

  it("the plan's approval says approving takes the suggested answers", async () => {
    const ctx = await fixture(
      { delegate: true, ...lead([ask()]) },
      { continueAutomatically: false },
      false,
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const plan = ctx.app.coordinator.taskNow(ctx.taskId).needs.find(({ kind }) => kind === "plan")!;
    expect(plan.detail).toBe("3 steps · Approving takes the suggested answers");
  });
});
