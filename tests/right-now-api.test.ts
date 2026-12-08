import type { RuntimeAdapterContext, SessionStartInput } from "@kith/adapter-contract";
import { type HelperQuestion, RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Turn = { input: SessionStartInput; text: string; context: RuntimeAdapterContext };

const question: HelperQuestion = {
  id: "q1",
  number: 1,
  question: "Which version?",
  agentIndex: 0,
  selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
  status: "waiting",
  waitingReason: null,
  askedAt: new Date().toISOString(),
  startedAt: null,
  endedAt: null,
  answer: null,
  askedInDecisionRound: 1,
  usedInStepIds: [],
  attemptId: null,
  askedBy: { role: "lead" },
};

describe("task API helper payloads", () => {
  it("reports helper, right now and needs you, and a question's events", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ctx = await fixture(
      {
        helpers: async (turn: Turn) => {
          await held;
          await submitWorkflowCommand(turn.text, {
            status: "answered",
            answer: "Version 2.",
            sources: ["README.md"],
            confidence: "high",
          });
          turn.context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
        },
      },
      { continueAutomatically: false },
    );
    const coordinator = ctx.app.coordinator;
    await coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    coordinator.workflows.mutate(ctx.taskId, coordinator.core.get(ctx.taskId)!.generation, (s) => {
      s.helpers.push(question);
    });
    await coordinator.startHelper(ctx.taskId);
    const byId = () => coordinator.context(ctx.taskId)!.helpers.find((q) => q.id === "q1")!;
    await until(() => byId().status === "running", 8000);

    const task = (await (await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}`)).json()) as any;
    expect(task.helpers).toMatchObject([{ id: "q1", status: "running" }]);
    expect(task.rightNow.sentence).toBe("Waiting for you: plan approval.");
    expect(task.rightNow.active).toContainEqual(
      expect.objectContaining({
        kind: "helper",
        label: "Helper 1 (asked by lead): Which version?",
      }),
    );
    expect(task.rightNow.limits).toContainEqual(
      expect.objectContaining({ label: "Helper agents (this task)" }),
    );
    expect(task.needs).toContainEqual(expect.objectContaining({ kind: "plan" }));

    release();
    await until(() => byId().status === "answered", 8000);
    const attemptId = byId().attemptId;
    const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/helpers/q1/events`);
    expect(response.status).toBe(200);
    const events = (await response.json()) as Array<{ attemptId: string | null }>;
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.attemptId === attemptId)).toBe(true);

    // Watch reads the task's own journal: a later helper event shows, others' events don't.
    const core = ctx.app.coordinator.core;
    core.recordEvent(ctx.taskId, core.get(ctx.taskId)!.generation, "runtime_event", {
      attemptId,
      role: "helper",
      helperId: "q1",
      event: { type: "message.delta", text: "late" },
    });
    core.recordEvent(ctx.taskId, core.get(ctx.taskId)!.generation, "runtime_event", {
      attemptId: "someone-else",
      role: "helper",
      helperId: "q2",
      event: { type: "message.delta", text: "other" },
    });
    const after = (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/helpers/q1/events`)
    ).json()) as Array<{ payload: { event: { text?: string } } }>;
    expect(after.at(-1)!.payload.event.text).toBe("late");
    expect(after).toHaveLength(events.length + 1);

    const missing = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/helpers/nope/events`);
    expect(missing.status).toBe(404);
  });
});
