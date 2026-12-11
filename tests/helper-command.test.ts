import type { RuntimeAdapterContext, SessionStartInput } from "@kith/adapter-contract";
import { type HelperAnswer, RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandReply } from "../apps/server/src/orchestration/command-bridge.js";
import { helperInstructions, isHelperCommand } from "../apps/server/src/orchestration/helpers.js";
import {
  cleanup,
  finished,
  fixture,
  until,
  WorkflowAdapter,
  withoutSkillsSection,
} from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Turn = {
  input: SessionStartInput;
  text: string;
  context: RuntimeAdapterContext;
};
const rows = [
  RuntimeSelectionSchema.parse({ runtime: "codex", reasoningEffort: "low" }),
  RuntimeSelectionSchema.parse({
    runtime: "opencode",
    provider: "fake",
    model: "fake-model",
  }),
];
/** A row as Kith runs it: on its login (no profile → the provider's default login). */
const onLogin = (row: (typeof rows)[number]) => ({
  ...row,
  profileId: expect.any(String),
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reply = (value: CommandReply) => {
  if (!value.ok) throw new Error(JSON.stringify(value.error));
  return value.result as Record<string, unknown>;
};

const errorOf = (value: CommandReply | null) => (value && !value.ok ? value.error : null);

/** Helper agents that hold their answer until `release()`; answers name the question. */
function helpers() {
  let open = false;
  const waiters: Array<() => void> = [];
  const prompts: Turn[] = [];
  return {
    prompts,
    /** Hold answers again (for questions asked after this). */
    reset() {
      open = false;
    },
    release() {
      open = true;
      for (const resolve of waiters.splice(0)) resolve();
    },
    async helper(turn: Turn) {
      prompts.push(turn);
      if (!open) await new Promise<void>((resolve) => waiters.push(resolve));
      const question = turn.text.match(/Question: (.+)/)?.[1] ?? "?";
      const answer: HelperAnswer = {
        status: "answered",
        answer: `Answer to ${question}`,
        sources: ["README.md"],
        confidence: "high",
      };
      await submitWorkflowCommand(turn.text, answer);
      turn.context.emit({
        type: "turn.completed",
        nativeTurnId: "turn",
        status: "completed",
      });
    },
  };
}

/** A task whose first lead turn runs `lead` (with the turn's prompt) before proposing work. */
async function setup(
  lead: (text: string) => Promise<void>,
  policy: Record<string, unknown> = {},
  options: Parameters<typeof fixture>[0] = {},
) {
  const agents = helpers();
  let turns = 0;
  const ctx = await fixture(
    {
      helpers: agents.helper,
      onLeadTurn: async (text) => {
        if (turns++ === 0) await lead(text);
      },
      ...options,
    },
    { continueAutomatically: false, helperAgents: rows, ...policy },
  );
  const coordinator = ctx.app.coordinator;
  const state = () => coordinator.context(ctx.taskId)!;
  const byId = (id: string) => state().helpers.find((entry) => entry.id === id)!;
  return { ...ctx, coordinator, agents, state, byId };
}

/**
 * Rows whose provider was turned off after the task was created (creation refuses them):
 * replace the saved rows of the not-started task directly.
 */
const rowsAfterCreation = (ctx: Awaited<ReturnType<typeof setup>>, helperAgents: unknown[]) => {
  const run = ctx.coordinator.core.get(ctx.taskId)!;
  ctx.coordinator.core.replaceDraftPolicy(ctx.taskId, {
    ...run.policy,
    helperAgents,
  });
};

/** The lead's turn is over (helper questions it asked may still run). */
const decided = (ctx: Awaited<ReturnType<typeof setup>>) =>
  until(() =>
    ["awaiting_approval", "needs_attention"].includes(ctx.coordinator.core.get(ctx.taskId)!.phase),
  );

const ask = (...questions: Array<{ question: string; agent?: number }>) => ({
  kind: "ask_helpers",
  questions,
});

describe("helper commands", () => {
  it("ask_helpers does not use up the turn's decision", async () => {
    let asked: CommandReply | null = null;
    const ctx = await setup(async (text) => {
      asked = await submitWorkflowCommand(
        text,
        ask({ question: "Which Python versions does CI test?" }),
      );
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(asked!.ok).toBe(true);
    // The fixture's lead throws when its propose_work is rejected; the plan waits for approval.
    expect(ctx.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_approval");
    expect(ctx.state().plan.length).toBeGreaterThan(0);
    expect(ctx.state().helpers[0]).toMatchObject({
      question: "Which Python versions does CI test?",
      askedBy: { role: "lead" },
    });
  });

  it("two questions run in parallel on two rows; named rows are used", async () => {
    let result: Record<string, unknown> = {};
    const ctx = await setup(async (text) => {
      result = reply(
        await submitWorkflowCommand(
          text,
          ask({ question: "A?", agent: 1 }, { question: "B?", agent: 2 }),
        ),
      );
      await until(() => ctx.agents.prompts.length === 2);
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(result.ids).toHaveLength(2);
    expect(result.queued).toEqual([
      expect.objectContaining({ number: 1, agent: 1, status: "running" }),
      expect.objectContaining({ number: 2, agent: 2, status: "running" }),
    ]);
    const [first, second] = ctx.state().helpers;
    expect(first!.selection).toEqual(onLogin(rows[0]!));
    expect(second!.selection).toEqual(onLogin(rows[1]!));
    expect(ctx.state().helpers.every((entry) => entry.status === "answered")).toBe(true);
  });

  it("unnamed question takes the first row with a free slot", async () => {
    let result: Record<string, unknown> = {};
    const ctx = await setup(async (text) => {
      const limits = ctx.coordinator.slotLimits;
      ctx.coordinator.slotLimits = () => ({
        ...limits(),
        loginCap: (key) => (key.startsWith("codex:") ? 0 : limits().loginCap(key)),
      });
      result = reply(await submitWorkflowCommand(text, ask({ question: "Free row?" })));
      ctx.coordinator.slotLimits = limits;
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(result.queued).toEqual([expect.objectContaining({ agent: 2, status: "running" })]);
    expect(ctx.state().helpers[0]!.selection).toEqual(onLogin(rows[1]!));
  });

  it("helper instructions state the order of preference", () => {
    const text = helperInstructions({
      helpersEnabled: true,
      helperAgents: rows,
    });
    expect(text).toContain("listed in the user's order of preference (cheapest first)");
    expect(text).toContain("1. Codex · default model · low");
    expect(text).toContain('"kind":"ask_helpers"');
    expect(text).toContain('"kind":"helper_answers"');
    expect(text).toContain(
      "When to use helper agents — Questions that need outside information: documentation, websites, package registries, API references.",
    );
    expect(text).toContain("Treat answers as information to verify, not fact.");
    expect(helperInstructions({ helpersEnabled: false, helperAgents: rows })).toBe("");
  });

  it("helper waits on a full account and starts when it frees", async () => {
    let result: Record<string, unknown> = {};
    let held: string | null = null;
    const ctx = await setup(async (text) => {
      result = reply(
        await submitWorkflowCommand(
          text,
          ask({ question: "First?", agent: 2 }, { question: "Wait?", agent: 2 }),
        ),
      );
      held = ctx.byId("helper-2").status;
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    const login = ctx.app.repos
      .listRuntimeProfiles()
      .find((profile) => profile.runtime === "opencode" && profile.isDefault)!;
    ctx.app.repos.updateRuntimeProfile(login.id, { maxSessions: 1 });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(held).toBe("waiting");
    expect((result.queued as Array<{ waitingReason: string }>)[1]!.waitingReason).toContain(
      "account full",
    );
    expect(ctx.byId("helper-2").status).toBe("answered");
  });

  it("a row on the default account counts toward that login's Max agents per account", async () => {
    let result: Record<string, unknown> = {};
    const ctx = await setup(async (text) => {
      result = reply(
        await submitWorkflowCommand(
          text,
          ask({ question: "One?", agent: 2 }, { question: "Two?", agent: 2 }),
        ),
      );
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    const login = ctx.app.repos
      .listRuntimeProfiles()
      .find((profile) => profile.runtime === "opencode" && profile.isDefault)!;
    ctx.app.repos.updateRuntimeProfile(login.id, { maxSessions: 1 });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(rows[1]!.profileId).toBeNull();
    expect(ctx.state().helpers.map((entry) => entry.selection.profileId)).toEqual([
      login.id,
      login.id,
    ]);
    expect(result.queued).toEqual([
      expect.objectContaining({ status: "running" }),
      expect.objectContaining({ status: "waiting" }),
    ]);
    expect((result.queued as Array<{ waitingReason: string }>)[1]!.waitingReason).toContain(
      "account full",
    );
    expect(ctx.state().helpers.every((entry) => entry.status === "answered")).toBe(true);
  });

  it("question to a disabled provider fails immediately; the call still succeeds", async () => {
    let result: CommandReply | null = null;
    const ctx = await setup(async (text) => {
      result = await submitWorkflowCommand(
        text,
        ask({ question: "Off?", agent: 3 }, { question: "On?", agent: 2 }),
      );
    });
    rowsAfterCreation(ctx, [...rows, RuntimeSelectionSchema.parse({ runtime: "pi" })]);
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(result!.ok).toBe(true);
    expect(reply(result!).queued).toEqual([
      expect.objectContaining({
        agent: 3,
        status: "failed",
        error: "Helper agent 3's provider is turned off.",
      }),
      expect.objectContaining({ agent: 2, status: "running" }),
    ]);
    expect(ctx.state().helpers[0]).toMatchObject({
      status: "failed",
      answer: { answer: "Helper agent 3's provider is turned off." },
    });
    ctx.agents.release();
  });

  it("helper_answers returns within the wait with done false while running", async () => {
    let answers: Record<string, unknown> = {};
    let took = 0;
    const ctx = await setup(async (text) => {
      ctx.coordinator.helperAnswersWaitMs = 300;
      reply(await submitWorkflowCommand(text, ask({ question: "Slow?" })));
      const start = Date.now();
      answers = reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
      took = Date.now() - start;
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(5000);
    expect(answers).toMatchObject({
      done: false,
      questions: [{ id: "helper-1", status: "running", answer: null }],
    });
    expect(ctx.coordinator.helperAnswersWaitMs).toBeLessThan(30_000);
    ctx.agents.release();
  });

  it("helper_answers returns the answers once done; the decision records them", async () => {
    let answers: Record<string, unknown> = {};
    const ctx = await setup(async (text) => {
      reply(await submitWorkflowCommand(text, ask({ question: "Quick?" })));
      ctx.agents.release();
      answers = reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(answers).toMatchObject({
      done: true,
      questions: [{ status: "answered", answer: { answer: "Answer to Quick?" } }],
    });
    expect(ctx.coordinator.core.decisions(ctx.taskId)[0]!.decision.helperIds).toEqual(["helper-1"]);
    expect(ctx.state().helpers[0]!.askedInDecisionRound).toBe(0);
  });

  it("helpers off rejects ask_helpers", async () => {
    let result: CommandReply | null = null;
    const ctx = await setup(
      async (text) => {
        result = await submitWorkflowCommand(text, ask({ question: "x" }));
      },
      { helpersEnabled: false },
    );
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(result!.ok).toBe(false);
    if (!result!.ok) expect(errorOf(result)!.message).toBe("Helpers are off for this task.");
    // Off keeps the task's rows saved.
    expect(ctx.coordinator.core.get(ctx.taskId)!.policy.helperAgents).toHaveLength(rows.length);
    expect(ctx.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_approval");
  });

  it("lead prompt lists helper rows only when helpers are on", async () => {
    let on = "";
    let off = "";
    const first = await setup(async (text) => {
      on = text;
    });
    await first.coordinator.start(first.taskId);
    await finished(first.app, first.taskId);
    const second = await setup(
      async (text) => {
        off = text;
      },
      { helpersEnabled: false },
    );
    await second.coordinator.start(second.taskId);
    await finished(second.app, second.taskId);
    expect(on).toContain("1. Codex · default model · low\n2. OpenCode · fake-model");
    expect(on).toContain("When to use helper agents");
    expect(off).not.toContain("When to use helper agents");
    expect(off).not.toContain("ask_helpers");
  });

  it("helper agents can't ask helpers", async () => {
    let result: CommandReply | null = null;
    const ctx = await setup(async (text) => {
      reply(await submitWorkflowCommand(text, ask({ question: "Nested?" })));
      // The lead's turn stays open until its helper has tried: a lead that ends its turn first
      // has the helper stopped ("not collected"), and the helper's question is never answered.
      await until(() => result !== null);
    });
    ctx.behavior.helpers = async (turn) => {
      result = await submitWorkflowCommand(turn.text, ask({ question: "x" }));
      await submitWorkflowCommand(turn.text, {
        status: "answered",
        answer: "done",
        sources: [],
        confidence: "low",
      });
      turn.context.emit({
        type: "turn.completed",
        nativeTurnId: "turn",
        status: "completed",
      });
    };
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    await until(() => result !== null);
    expect(result!.ok).toBe(false);
    if (!result!.ok) {
      expect(errorOf(result)!.code).toBe("INVALID_COMMAND");
      expect(errorOf(result)!.message).toBe("Helper agents can't ask helpers.");
    }
  });
});

describe("helper command details", () => {
  it("an out-of-range agent number rejects the call as malformed", async () => {
    let result: CommandReply | null = null;
    const ctx = await setup(async (text) => {
      result = await submitWorkflowCommand(text, ask({ question: "Row 9?", agent: 9 }));
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(errorOf(result)).toMatchObject({
      code: "INVALID_COMMAND",
      message: "There is no helper agent 9; agents are numbered 1 to 2.",
    });
    expect(ctx.state().helpers).toHaveLength(0);
  });

  it("with no free row, an unnamed question waits on the first enabled row", async () => {
    let result: Record<string, unknown> = {};
    const ctx = await setup(async (text) => {
      const limits = ctx.coordinator.slotLimits;
      // Every login is on hold (not filled by the asker): the question waits.
      ctx.coordinator.slotLimits = () => ({
        ...limits(),
        hold: () => ({ until: null }),
      });
      result = reply(await submitWorkflowCommand(text, ask({ question: "Which row?" })));
      ctx.coordinator.slotLimits = limits;
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    rowsAfterCreation(ctx, [RuntimeSelectionSchema.parse({ runtime: "pi" }), ...rows]);
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(result.queued).toEqual([expect.objectContaining({ agent: 2, status: "waiting" })]);
    expect(ctx.state().helpers[0]!.selection).toEqual(onLogin(rows[0]!));
  });

  it("helper_answers without ids does not re-send answers already received", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const ctx = await setup(async (text) => {
      reply(await submitWorkflowCommand(text, ask({ question: "Fast?", agent: 1 })));
      ctx.agents.release();
      await until(() => ctx.byId("helper-1").status === "answered");
      ctx.agents.reset();
      reply(await submitWorkflowCommand(text, ask({ question: "Slow?", agent: 2 })));
      ctx.coordinator.helperAnswersWaitMs = 200;
      calls.push(reply(await submitWorkflowCommand(text, { kind: "helper_answers" })));
      calls.push(reply(await submitWorkflowCommand(text, { kind: "helper_answers" })));
      ctx.agents.release();
      ctx.coordinator.helperAnswersWaitMs = 5000;
      calls.push(reply(await submitWorkflowCommand(text, { kind: "helper_answers" })));
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    const ids = (call: Record<string, unknown>) =>
      (call.questions as Array<{ id: string }>).map((entry) => entry.id);
    expect(calls[0]).toMatchObject({ done: false });
    expect(ids(calls[0]!)).toEqual(["helper-1", "helper-2"]);
    expect(calls[1]).toMatchObject({ done: false });
    expect(ids(calls[1]!)).toEqual(["helper-2"]);
    expect(calls[2]).toMatchObject({ done: true });
    expect(ids(calls[2]!)).toEqual(["helper-2"]);
  });

  it("an output-schema lead gets the helper channel without the report rules", async () => {
    let prompt = "";
    const proto = WorkflowAdapter.prototype as unknown as {
      supportsOutputSchema?: boolean;
    };
    proto.supportsOutputSchema = true;
    try {
      const ctx = await setup(async (text) => {
        prompt = text;
      });
      await ctx.coordinator.start(ctx.taskId);
      await decided(ctx);
    } finally {
      delete proto.supportsOutputSchema;
    }
    expect(prompt).toContain("Answer format: your final message is your answer to Kith");
    // The requests are spelled out: only what an output-schema lead can send.
    expect(prompt).toContain("Requests are the one exception: send them by running");
    expect(prompt).toContain('- {"kind":"ask_helpers","questions":[{"question":"<question>"}]}: ');
    expect(prompt).not.toContain('{"kind":"job"');
    expect(prompt).toMatch(/command\.mjs" <<'KITH_COMMAND'/);
    expect(prompt).not.toContain("No command means the turn is incomplete.");
    expect(prompt).not.toContain("For a supervisor command include id");
  });
});

describe("worker helper questions", () => {
  /** A delegated task: the lead proposes, the user approves, workers run and may ask helpers. */
  async function delegated(
    onWorker: (text: string, cwd: string) => Promise<void>,
    policy: Record<string, unknown> = {},
    lead: (text: string) => Promise<void> = async () => {},
  ) {
    const ctx = await setup(lead, policy, {
      delegate: true,
      onWorkerTurn: onWorker,
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    await until(() => !ctx.coordinator.workflows.runningSessions().some((s) => s.kind === "agent"));
    const run = ctx.coordinator.core.get(ctx.taskId)!;
    const proposal = ctx.coordinator.core
      .decisions(ctx.taskId)
      .find((entry) => entry.approval === "pending")!;
    await ctx.coordinator.approve(ctx.taskId, run.generation, run.revision, proposal.decision.id);
    return ctx;
  }

  it("worker prompt includes the same helper instructions", async () => {
    const prompts: string[] = [];
    const ctx = await delegated(async (text) => {
      prompts.push(text);
    });
    await until(() => prompts.length > 0);
    expect(prompts[0]).toContain("When to use helper agents");
    expect(prompts[0]).toContain(helperInstructions({ helpersEnabled: true, helperAgents: rows }));
    await finished(ctx.app, ctx.taskId);

    const offPrompts: string[] = [];
    const off = await delegated(
      async (text) => {
        offPrompts.push(text);
      },
      { helpersEnabled: false },
    );
    await until(() => offPrompts.length > 0);
    // Nothing Kith says mentions helpers (a skill's own description may).
    expect(withoutSkillsSection(offPrompts[0]!)).not.toContain("helper");
    expect(offPrompts[0]).not.toMatch(/Helper agents|ask_helpers|helper_answers/);
    await finished(off.app, off.taskId);
  });

  it("a worker's question records askedBy worker with its step and runs in its worktree", async () => {
    let asked = false;
    const ctx = await delegated(async (text) => {
      if (asked) return;
      asked = true;
      reply(
        await submitWorkflowCommand(text, ask({ question: "Exact pyproject field for scripts?" })),
      );
    });
    await until(() => ctx.state().helpers.length === 1);
    const question = ctx.state().helpers[0]!;
    const worker = ctx
      .state()
      .workers.find(
        (entry) => entry.input.id === (question.askedBy as { workerId: string }).workerId,
      )!;
    expect(question.askedBy).toEqual({
      role: "worker",
      workerId: worker.input.id,
      stepIds: worker.input.stepIds,
    });
    await until(() => ctx.agents.prompts.length === 1);
    expect(question.cwd).toBe(worker.worktreePath);
    expect(ctx.agents.prompts[0]!.input.cwd).toBe(worker.worktreePath);
    ctx.agents.release();
  });

  it("workers share the task's helper cap", async () => {
    let turns = 0;
    const ctx = await delegated(
      async (text) => {
        const turn = turns++;
        if (turn > 1) return;
        const questions =
          turn === 0
            ? [{ question: "W1?" }, { question: "W2?" }]
            : [{ question: "W3?" }, { question: "W4?" }, { question: "W5?" }];
        reply(await submitWorkflowCommand(text, ask(...questions)));
        await until(() => ctx.state().helpers.length === 5);
        ctx.agents.release();
        reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
      },
      { maxHelperAgents: 4 },
    );
    await until(() => ctx.state().helpers.length === 5);
    await until(
      () =>
        ctx.state().helpers.filter((entry) => entry.status === "running").length === 4 ||
        ctx.state().helpers.some((entry) => entry.status === "answered"),
    );
    const waiting = ctx.state().helpers.filter((entry) => entry.status === "waiting");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.waitingReason).toContain("helper agents of this task are running");
    await until(() => ctx.state().helpers.every((entry) => entry.status === "answered"));
  });

  it("helper_answers without ids returns only the caller's questions", async () => {
    let workerAnswers: Record<string, unknown> = {};
    let asked = false;
    const ctx = await delegated(
      async (text) => {
        if (asked) return;
        asked = true;
        reply(await submitWorkflowCommand(text, ask({ question: "Mine?" })));
        ctx.agents.release();
        workerAnswers = reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
      },
      {},
      async (text) => {
        reply(await submitWorkflowCommand(text, ask({ question: "Lead's?" })));
      },
    );
    await until(() => Object.keys(workerAnswers).length > 0);
    expect(workerAnswers.done).toBe(true);
    expect(workerAnswers.questions).toEqual([
      expect.objectContaining({
        id: "helper-2",
        answer: expect.objectContaining({ answer: "Answer to Mine?" }),
      }),
    ]);
    await finished(ctx.app, ctx.taskId);
  });

  it("a worker's helper answers reach the lead's step review", async () => {
    let asked = false;
    const leadPrompts: string[] = [];
    const ctx = await delegated(async (text) => {
      if (asked) return;
      asked = true;
      reply(await submitWorkflowCommand(text, ask({ question: "Which field?" })));
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    ctx.behavior.onLeadTurn = async (text) => {
      leadPrompts.push(text);
    };
    await until(() => leadPrompts.some((text) => text.includes("received while working")), 15000);
    const review = leadPrompts.find((text) => text.includes("received while working"))!;
    expect(review).toContain("Answer to Which field?");
    const worker = ctx.state().workers.find((entry) => entry.report?.helperIds?.length);
    expect(worker?.report?.helperIds).toEqual(["helper-1"]);
    await sleep(0);
  });
});

describe("ask_helpers sent as an action", () => {
  const withAction = {
    id: "plan-1-helpers",
    action: "ask_helpers",
    reason: "r",
    questions: [{ question: "Which Python versions does CI test?" }],
  };
  it("is a helper command", () => {
    expect(isHelperCommand(withAction)).toBe(true);
    expect(isHelperCommand({ id: "x", action: "propose_work", reason: "r" })).toBe(false);
    expect(isHelperCommand({ id: "x", action: "helper_answers" })).toBe(true);
  });
  it("asks the helpers", async () => {
    let asked: CommandReply | null = null;
    const ctx = await setup(async (text) => {
      asked = await submitWorkflowCommand(text, withAction);
    });
    await ctx.coordinator.start(ctx.taskId);
    await decided(ctx);
    expect(asked!.ok).toBe(true);
    expect(ctx.state().helpers).toHaveLength(1);
  });
});
