/**
 * What helpers already answered in a task reaches every later session of the task (lead turns,
 * the lead's step work, workers) as one "already known" record, so nobody asks again.
 */
import type { RuntimeAdapterContext, SessionStartInput } from "@kith/adapter-contract";
import { type HelperAnswer, type HelperQuestion, RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  KNOWN_ANSWER_CHARS,
  KNOWN_ANSWERS_HEADING,
  KNOWN_ANSWERS_RULE,
  knownAnswers,
} from "../apps/server/src/orchestration/helpers.js";
import type { WorkflowState } from "../apps/server/src/orchestration/workflow-store.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

const row = RuntimeSelectionSchema.parse({ runtime: "codex", reasoningEffort: "low" });
const ANSWER = "Use the v2 endpoint; v1 is deprecated.";

function question(
  number: number,
  askedBy: HelperQuestion["askedBy"],
  answer: HelperAnswer | null,
): HelperQuestion {
  return {
    id: `helper-${number}`,
    number,
    question: `Question ${number}?`,
    agentIndex: 0,
    selection: row,
    status: answer ? answer.status : "running",
    waitingReason: null,
    askedAt: "2026-11-16T00:00:00.000Z",
    startedAt: null,
    endedAt: null,
    answer,
    askedInDecisionRound: 0,
    usedInStepIds: [],
    attemptId: null,
    askedBy,
  };
}

describe("the already-known record", () => {
  const plan = [
    { id: "s1", title: "One", dependsOn: [], status: "completed", outcome: null },
    { id: "s2", title: "Two", dependsOn: [], status: "pending", outcome: null },
  ] as unknown as WorkflowState["plan"];

  it("is empty while nothing is finished", () => {
    const state = { plan, helpers: [question(1, { role: "lead", planning: true }, null)] };
    expect(knownAnswers(state as unknown as WorkflowState)).toBe("");
  });

  it("lists every finished question with answer, sources, confidence and who asked", () => {
    const long = "x".repeat(KNOWN_ANSWER_CHARS + 50);
    const state = {
      plan,
      helpers: [
        question(
          1,
          { role: "lead", planning: true },
          { status: "answered", answer: ANSWER, sources: ["docs/api.md"], confidence: "high" },
        ),
        question(
          2,
          { role: "lead", stepIds: ["s2"] },
          { status: "partial", answer: long, sources: [], confidence: "low" },
        ),
        question(
          3,
          { role: "worker", workerId: "w1", stepIds: ["s1"] },
          { status: "failed", answer: "Provider is off.", sources: [], confidence: "low" },
        ),
        question(4, { role: "lead" }, null),
      ],
    };
    const text = knownAnswers(state as unknown as WorkflowState);
    expect(text.startsWith(`${KNOWN_ANSWERS_HEADING}\n${KNOWN_ANSWERS_RULE}`)).toBe(true);
    expect(text).toContain(
      "- helper-1 (asked by lead (planning); answered, confidence high): Question 1?",
    );
    expect(text).toContain(`  Answer: ${ANSWER}`);
    expect(text).toContain("  Sources: docs/api.md");
    expect(text).toContain("- helper-2 (asked by lead (step 2); partly answered, confidence low)");
    expect(text).toContain('(full answer: helper_answers ids=["helper-2"])');
    expect(text).not.toContain(long);
    expect(text).toContain("Failed (not answered");
    expect(text).toContain("- helper-3 (asked by step 1): Question 3? — Provider is off.");
    // Still running: not known yet.
    expect(text).not.toContain("helper-4");
  });
});

type Turn = { input: SessionStartInput; text: string; context: RuntimeAdapterContext };
async function answerHelper(turn: Turn) {
  await submitWorkflowCommand(turn.text, {
    status: "answered",
    answer: ANSWER,
    sources: ["docs/api.md"],
    confidence: "high",
  });
  turn.context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
}

/** The lead's planning turn asks one question and collects its answer. */
async function askWhilePlanning(text: string) {
  await submitWorkflowCommand(text, {
    kind: "ask_helpers",
    questions: [{ question: "Which endpoint?" }],
  });
  for (;;) {
    const reply = await submitWorkflowCommand(text, { kind: "helper_answers" });
    if (reply.ok && (reply.result as { done?: boolean }).done) return;
  }
}

describe("every new session of the task gets the record", () => {
  it("the lead's step work receives its planning answers and does not ask again", async () => {
    const stepPrompts: string[] = [];
    let leadTurns = 0;
    let reasked = 0;
    const ctx = await fixture(
      {
        helpers: answerHelper,
        onLeadTurn: async (text) => {
          if (leadTurns++ === 0) await askWhilePlanning(text);
        },
        // Re-asks only when the planning answers are missing from its instructions.
        onImplementationTurn: async (text) => {
          stepPrompts.push(text);
          if (!text.includes(KNOWN_ANSWERS_RULE) || !text.includes(ANSWER)) {
            reasked++;
            await submitWorkflowCommand(text, {
              kind: "ask_helpers",
              questions: [{ question: "Which endpoint?" }],
            });
          }
        },
      },
      { continueAutomatically: false, helperAgents: [row] },
    );
    const coordinator = ctx.app.coordinator;
    await coordinator.start(ctx.taskId);
    await until(() => coordinator.core.get(ctx.taskId)!.phase === "awaiting_approval");
    await until(() => !coordinator.isActive(ctx.taskId));
    expect(coordinator.context(ctx.taskId)!.helpers[0]!.askedBy).toEqual({
      role: "lead",
      planning: true,
    });
    const run = coordinator.core.get(ctx.taskId)!;
    const pending = coordinator.core
      .decisions(ctx.taskId)
      .find((entry) => entry.approval === "pending")!;
    await coordinator.approve(ctx.taskId, run.generation, run.revision, pending.decision.id);
    await finished(ctx.app, ctx.taskId);
    expect(stepPrompts.length).toBeGreaterThan(0);
    expect(stepPrompts[0]).toContain(KNOWN_ANSWERS_HEADING);
    expect(stepPrompts[0]).toContain(
      "- helper-1 (asked by lead (planning); answered, confidence high): Which endpoint?",
    );
    expect(reasked).toBe(0);
    expect(coordinator.context(ctx.taskId)!.helpers).toHaveLength(1);
  });

  it("workers receive the lead's answers and later lead turns receive everything so far", async () => {
    const leadPrompts: string[] = [];
    const workerPrompts: string[] = [];
    const ctx = await fixture(
      {
        delegate: true,
        helpers: answerHelper,
        onLeadTurn: async (text) => {
          leadPrompts.push(text);
          if (leadPrompts.length === 1) await askWhilePlanning(text);
        },
        onWorkerTurn: async (text) => {
          workerPrompts.push(text);
          if (workerPrompts.length === 1) {
            await submitWorkflowCommand(text, {
              kind: "ask_helpers",
              questions: [{ question: "Which test runner?" }],
            });
            for (;;) {
              const reply = await submitWorkflowCommand(text, { kind: "helper_answers" });
              if (reply.ok && (reply.result as { done?: boolean }).done) break;
            }
          }
        },
      },
      { helperAgents: [row] },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(workerPrompts[0]).toContain(KNOWN_ANSWERS_RULE);
    expect(workerPrompts[0]).toContain("(asked by lead (planning); answered, confidence high)");
    // A lead turn after the worker asked knows both answers.
    const later = leadPrompts.find((text) => text.includes("Which test runner?"));
    expect(later).toBeDefined();
    expect(later).toContain("Which endpoint?");
    expect(later).toMatch(/helper-2 \(asked by step \d+; answered/);
  });

  it("includes known answers when helpers are off for the task", async () => {
    const prompts: string[] = [];
    let leadTurns = 0;
    const ctx = await fixture(
      {
        helpers: answerHelper,
        onLeadTurn: async (text) => {
          if (leadTurns++ === 0) await askWhilePlanning(text);
        },
        onImplementationTurn: async (text) => {
          prompts.push(text);
        },
      },
      { continueAutomatically: false, helperAgents: [row] },
    );
    const coordinator = ctx.app.coordinator;
    await coordinator.start(ctx.taskId);
    await until(() => coordinator.core.get(ctx.taskId)!.phase === "awaiting_approval");
    await until(() => !coordinator.isActive(ctx.taskId));
    // A task policy is fixed once it starts; switch helpers off underneath to check the record
    // does not depend on them.
    const policy = { ...coordinator.core.get(ctx.taskId)!.policy, helpersEnabled: false };
    ctx.app.db.raw
      .prepare("UPDATE orchestration_runs SET policy_json = ? WHERE task_id = ?")
      .run(JSON.stringify(policy), ctx.taskId);
    const record = coordinator.core.get(ctx.taskId)!;
    expect(record.policy.helpersEnabled).toBe(false);
    const pending = coordinator.core
      .decisions(ctx.taskId)
      .find((entry) => entry.approval === "pending")!;
    await coordinator.approve(ctx.taskId, record.generation, record.revision, pending.decision.id);
    await finished(ctx.app, ctx.taskId);
    expect(prompts[0]).toContain(KNOWN_ANSWERS_RULE);
    expect(prompts[0]).toContain(ANSWER);
    expect(prompts[0]).not.toContain("Helper agents answer questions");
  });
});
