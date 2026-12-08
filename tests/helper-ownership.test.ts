/**
 * A helper question belongs to the agent that asked it: it cannot deadlock that agent's own account,
 * it stops when the asker's turn or the task's generation ends, and the asker collects its
 * answers before it decides.
 */
import type { RuntimeAdapterContext, SessionStartInput, TurnInput } from "@kith/adapter-contract";
import { type HelperAnswer, RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandReply } from "../apps/server/src/orchestration/command-bridge.js";
import { cleanup, fixture, until, WorkflowAdapter } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Turn = { input: SessionStartInput; text: string; context: RuntimeAdapterContext };
const rows = [
  RuntimeSelectionSchema.parse({ runtime: "codex", reasoningEffort: "low" }),
  RuntimeSelectionSchema.parse({ runtime: "opencode", provider: "fake", model: "fake-model" }),
];
const reply = (value: CommandReply) => {
  if (!value.ok) throw new Error(JSON.stringify(value.error));
  return value.result as Record<string, unknown>;
};
const ask = (...questions: Array<{ question: string; agent?: number }>) => ({
  kind: "ask_helpers",
  questions,
});
const ACCOUNT_FULL =
  "Helper agent 1's account is full because the agent asking uses it. Add a helper row on another account or raise Max agents per account.";
const NOT_COLLECTED = "Not collected: the agent that asked finished without waiting for it.";
const COLLECT_FIRST = "Collect your helper answers first (helper_answers).";

/** Helper agents that hold their answer until `release()`. */
function helpers() {
  let open = false;
  const waiters: Array<() => void> = [];
  const prompts: Turn[] = [];
  return {
    prompts,
    release() {
      open = true;
      for (const resolve of waiters.splice(0)) resolve();
    },
    async helper(turn: Turn) {
      prompts.push(turn);
      if (!open) await new Promise<void>((resolve) => waiters.push(resolve));
      const answer: HelperAnswer = {
        status: "answered",
        answer: "Found it",
        sources: ["README.md"],
        confidence: "high",
      };
      await submitWorkflowCommand(turn.text, answer);
      turn.context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
    },
  };
}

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
  /** Max agents per account on the provider's default login. */
  const cap = (runtime: string, maxSessions: number) => {
    const login = ctx.app.repos
      .listRuntimeProfiles()
      .find((profile) => profile.runtime === runtime && profile.isDefault)!;
    ctx.app.repos.updateRuntimeProfile(login.id, { maxSessions });
  };
  // The phase changes when the lead's decision is recorded, but the lead's turn (and its
  // session slot) ends a little later; wait for both so a revise is not refused as busy.
  const decided = () =>
    until(
      () =>
        ["awaiting_approval", "needs_attention"].includes(
          coordinator.core.get(ctx.taskId)!.phase,
        ) &&
        !coordinator.workflows
          .runningSessions()
          .some((session) => session.taskId === ctx.taskId && session.kind === "agent"),
    );
  return { ...ctx, coordinator, agents, state, byId, cap, decided };
}

describe("helpers and the asker's own account", () => {
  it("cap 1 on the asker's account: a question to that row fails at once", async () => {
    let result: Record<string, unknown> = {};
    const ctx = await setup(async (text) => {
      result = reply(await submitWorkflowCommand(text, ask({ question: "Mine?", agent: 1 })));
    });
    ctx.cap("codex", 1);
    await ctx.coordinator.start(ctx.taskId);
    await ctx.decided();
    expect(result.queued).toEqual([
      expect.objectContaining({ agent: 1, status: "failed", error: ACCOUNT_FULL }),
    ]);
    expect(ctx.byId("helper-1").answer?.answer).toBe(ACCOUNT_FULL);
    expect(ctx.agents.prompts).toHaveLength(0);
  });

  it("cap 1 with a row on another account: an unnamed question uses the other row", async () => {
    let result: Record<string, unknown> = {};
    const ctx = await setup(async (text) => {
      result = reply(await submitWorkflowCommand(text, ask({ question: "Elsewhere?" })));
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    ctx.cap("codex", 1);
    await ctx.coordinator.start(ctx.taskId);
    await ctx.decided();
    expect(result.queued).toEqual([expect.objectContaining({ agent: 2, status: "running" })]);
    expect(ctx.byId("helper-1").status).toBe("answered");
  });

  it("cap 2: a question waits normally when the other slot is someone else's", async () => {
    let result: Record<string, unknown> = {};
    const ctx = await setup(async (text) => {
      result = reply(
        await submitWorkflowCommand(
          text,
          ask({ question: "First?", agent: 1 }, { question: "Second?", agent: 1 }),
        ),
      );
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    ctx.cap("codex", 2);
    await ctx.coordinator.start(ctx.taskId);
    await ctx.decided();
    expect(result.queued).toEqual([
      expect.objectContaining({ status: "running" }),
      expect.objectContaining({ status: "waiting" }),
    ]);
    expect((result.queued as Array<{ waitingReason: string }>)[1]!.waitingReason).toContain(
      "account full",
    );
    expect(ctx.state().helpers.map((entry) => entry.status)).toEqual(["answered", "answered"]);
    // Each helper_finished names the attempt that ran the question.
    const finishedEvents = ctx.coordinator.core
      .history(ctx.taskId, 0, 200)
      .filter((entry) => entry.kind === "helper_finished")
      .map((entry) => entry.payload as { helperId: string; attemptId: string | null });
    expect(finishedEvents).toHaveLength(2);
    for (const event of finishedEvents) {
      expect(event.attemptId).toEqual(expect.any(String));
      expect(event.attemptId).toBe(ctx.byId(event.helperId).attemptId);
    }
  });
});

describe("helper questions end with their asker", () => {
  it("questions the asker never collected stop when its turn ends", async () => {
    const ctx = await setup(async (text) => {
      reply(await submitWorkflowCommand(text, ask({ question: "Forgotten?" })));
      await until(() => ctx.agents.prompts.length === 1);
      // Then the lead's turn ends without collecting it.
    });
    await ctx.coordinator.start(ctx.taskId);
    await ctx.decided();
    await until(() => ctx.byId("helper-1").status === "failed");
    expect(ctx.byId("helper-1").answer?.answer).toBe(NOT_COLLECTED);
    // The helper session is gone: nothing of the task keeps it active (approve/merge free).
    await until(() => !ctx.coordinator.isActive(ctx.taskId));
    expect(
      ctx.coordinator.workflows.runningSessions().filter((s) => s.kind === "helper"),
    ).toHaveLength(0);
  });

  it("revise stops helper of the old generation", async () => {
    const ctx = await setup(async () => {});
    await ctx.coordinator.start(ctx.taskId);
    await ctx.decided();
    const run = ctx.coordinator.core.get(ctx.taskId)!;
    ctx.coordinator.workflows.mutate(ctx.taskId, run.generation, (value) => {
      value.helpers.push({
        id: "helper-1",
        number: 1,
        question: "Old?",
        agentIndex: 0,
        selection: rows[1]!,
        status: "waiting",
        waitingReason: null,
        askedAt: new Date().toISOString(),
        startedAt: null,
        endedAt: null,
        answer: null,
        askedInDecisionRound: 0,
        usedInStepIds: [],
        attemptId: null,
        askedBy: { role: "lead" },
      });
    });
    await ctx.coordinator.startHelper(ctx.taskId);
    await until(() => ctx.agents.prompts.length === 1);
    const now = ctx.coordinator.core.get(ctx.taskId)!;
    await ctx.coordinator.revise(ctx.taskId, now.generation, now.revision, "Smaller, please.");
    await until(() => ctx.byId("helper-1").status === "failed");
    await until(
      () =>
        !ctx.coordinator.workflows.runningSessions().some((session) => session.kind === "helper"),
    );
    // The stale session was closed, not left running unbounded.
    const attemptId = ctx.byId("helper-1").attemptId!;
    await until(
      () =>
        ctx.app.repos.listAttempts(ctx.taskId).find((attempt) => attempt.id === attemptId)
          ?.state === "interrupted",
    );
    expect(ctx.byId("helper-1").answer?.answer).toBe(
      "Helper agent stopped: the proposal is being revised.",
    );
  });
});

describe("collect helper answers before deciding", () => {
  it("a lead's decision waits until its questions finish", async () => {
    let refused: CommandReply | null = null;
    const ctx = await setup(async (text) => {
      reply(await submitWorkflowCommand(text, ask({ question: "Before?" })));
      refused = await submitWorkflowCommand(text, {
        id: "early",
        action: "request_human",
        reason: "Too early",
        assignments: [],
      });
      ctx.agents.release();
      reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
    });
    await ctx.coordinator.start(ctx.taskId);
    await ctx.decided();
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "NOT_READY", message: COLLECT_FIRST },
    });
    expect(ctx.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_approval");
    expect(ctx.coordinator.core.decisions(ctx.taskId)[0]!.decision.helperIds).toEqual(["helper-1"]);
  });

  it("a failed question counts as finished", async () => {
    const ctx = await setup(async (text) => {
      reply(await submitWorkflowCommand(text, ask({ question: "Mine?", agent: 1 })));
    });
    ctx.cap("codex", 1);
    await ctx.coordinator.start(ctx.taskId);
    await ctx.decided();
    expect(ctx.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_approval");
    expect(ctx.behavior.leadTurns).toBe(1);
  });

  it("a worker's report waits until its questions finish", async () => {
    let refused: CommandReply | null = null;
    let asked = false;
    const ctx = await setup(
      async () => {},
      {},
      {
        delegate: true,
        onWorkerTurn: async (text) => {
          if (asked) return;
          asked = true;
          reply(await submitWorkflowCommand(text, ask({ question: "Field?" })));
          refused = await submitWorkflowCommand(text, {
            outcome: "done",
            summary: "early",
            checks: [],
            blockers: [],
          });
          ctx.agents.release();
          reply(await submitWorkflowCommand(text, { kind: "helper_answers" }));
        },
      },
    );
    await ctx.coordinator.start(ctx.taskId);
    await ctx.decided();
    await until(() => !ctx.coordinator.workflows.runningSessions().some((s) => s.kind === "agent"));
    const run = ctx.coordinator.core.get(ctx.taskId)!;
    const proposal = ctx.coordinator.core
      .decisions(ctx.taskId)
      .find((entry) => entry.approval === "pending")!;
    await ctx.coordinator.approve(ctx.taskId, run.generation, run.revision, proposal.decision.id);
    await until(() => refused !== null);
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "NOT_READY", message: COLLECT_FIRST },
    });
    await until(() =>
      ctx.state().workers.some((worker) => worker.report?.helperIds?.includes("helper-1")),
    );
  });

  it("an output-schema lead refused for running helper collects it in the retry turn", async () => {
    const proto = WorkflowAdapter.prototype as unknown as {
      supportsOutputSchema?: boolean;
      startTurn: (input: TurnInput, context: RuntimeAdapterContext) => Promise<void>;
    };
    const original = proto.startTurn;
    let schemaTurns = 0;
    let stillRunning: string | null = null;
    let collected: Record<string, unknown> = {};
    let ctx: Awaited<ReturnType<typeof setup>> | null = null;
    proto.supportsOutputSchema = true;
    proto.startTurn = async function (
      this: WorkflowAdapter,
      input: TurnInput,
      context: RuntimeAdapterContext,
    ) {
      if (this.input.readOnly && input.text.includes("Answer format:")) {
        const turn = schemaTurns++;
        if (turn === 0) {
          reply(await submitWorkflowCommand(input.text, ask({ question: "Pending?" })));
          context.emit({
            type: "message.completed",
            text: JSON.stringify({ id: "early", action: "request_human", reason: "Too early" }),
            itemId: "reply",
          });
          context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
          return;
        }
        if (turn === 1) {
          expect(input.text).toContain(COLLECT_FIRST);
          stillRunning = ctx!.byId("helper-1").status;
          ctx!.agents.release();
          collected = reply(await submitWorkflowCommand(input.text, { kind: "helper_answers" }));
        }
      }
      return original.call(this, input, context);
    };
    try {
      ctx = await setup(async () => {});
      await ctx.coordinator.start(ctx.taskId);
      await ctx.decided();
      const rejected = ctx.coordinator.core
        .history(ctx.taskId)
        .filter((entry) => entry.kind === "answer_rejected")
        .map((entry) => (entry.payload as { problem: string }).problem);
      expect(rejected).toContain(COLLECT_FIRST);
      expect(stillRunning).toBe("running");
      expect(collected).toMatchObject({ done: true, questions: [{ status: "answered" }] });
      const decisions = ctx.coordinator.core.decisions(ctx.taskId);
      expect(decisions.map((d) => d.decision.id)).not.toContain("early");
      expect(decisions[0]!.decision.helperIds).toEqual(["helper-1"]);
    } finally {
      delete proto.supportsOutputSchema;
      proto.startTurn = original;
    }
  });

  it("an output-schema lead out of corrections stops the questions it kept", async () => {
    const proto = WorkflowAdapter.prototype as unknown as {
      supportsOutputSchema?: boolean;
      startTurn: (input: TurnInput, context: RuntimeAdapterContext) => Promise<void>;
    };
    const original = proto.startTurn;
    let schemaTurns = 0;
    proto.supportsOutputSchema = true;
    proto.startTurn = async function (
      this: WorkflowAdapter,
      input: TurnInput,
      context: RuntimeAdapterContext,
    ) {
      if (this.input.readOnly && input.text.includes("Answer format:")) {
        // Every turn answers early, never collecting its question: the retry is used up too.
        if (schemaTurns++ === 0)
          reply(await submitWorkflowCommand(input.text, ask({ question: "Pending?" })));
        context.emit({
          type: "message.completed",
          text: JSON.stringify({ id: "early", action: "request_human", reason: "Too early" }),
          itemId: "reply",
        });
        context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
        return;
      }
      return original.call(this, input, context);
    };
    try {
      const ctx = await setup(async () => {});
      await ctx.coordinator.start(ctx.taskId);
      await until(() => ctx.coordinator.core.get(ctx.taskId)!.phase === "needs_attention");
      expect(schemaTurns).toBeGreaterThan(1);
      await until(() => ctx.byId("helper-1").status === "failed");
      expect(ctx.byId("helper-1").answer?.answer).toBe(NOT_COLLECTED);
      // Nothing keeps the task active: approve and merge are not held up by the question.
      await until(() => !ctx.coordinator.isActive(ctx.taskId));
      expect(
        ctx.coordinator.workflows.runningSessions().filter((s) => s.kind === "helper"),
      ).toHaveLength(0);
    } finally {
      delete proto.supportsOutputSchema;
      proto.startTurn = original;
    }
  });
});
