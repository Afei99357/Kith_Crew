/**
 * A request that only asks is answered in Chat: the lead may `reply` on the first turn of any
 * task without acceptance criteria. Before any plan, that reply is the task's answer: the task is
 * done with "Answered in Chat.", nothing is planned or changed, and a new message reopens it.
 */
import { readdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

const ANSWER = "The folder holds one README with the project's name; nothing else yet.";
const QUESTION = "can you explore this project folder, what we have in this project so far";

/** The lead answers its first planning turn in Chat; later turns as the fake lead does. */
function answersFirst(decisions: string[]) {
  let first = true;
  return {
    criteria: "",
    onDecision: (decision: Record<string, unknown>) => {
      if (first && decision.action === "propose_work") {
        first = false;
        decision.action = "reply";
        decision.message = ANSWER;
        delete decision.plan;
        delete decision.request;
      }
      decisions.push(decision.action as string);
    },
  };
}

async function asked(options: ReturnType<typeof answersFirst>, policy = {}) {
  const ctx = await fixture(options as never, { continueAutomatically: true, ...policy });
  ctx.app.tasks.updateTask(ctx.taskId, { prompt: QUESTION });
  return ctx;
}

describe("a request that only asks is answered in Chat", () => {
  it("the first turn's reply ends the task: done, Answered in Chat., no plan, no file", async () => {
    const decisions: string[] = [];
    const ctx = await asked(answersFirst(decisions));
    const before = readdirSync(ctx.project.canonicalPath).sort();
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.core.get(ctx.taskId)?.phase === "done");
    expect(decisions).toEqual(["reply"]);
    const task = ctx.app.repos.getTask(ctx.taskId)!;
    expect(task.status).toBe("done");
    expect(task.lastResultSummary).toBe("Answered in Chat.");
    const state = ctx.app.coordinator.context(ctx.taskId)!;
    expect(state.plan).toEqual([]);
    expect(state.workers).toEqual([]);
    expect(state.answeredInChat).toBe(true);
    expect(ctx.app.pages.repository.listByTask(ctx.taskId)).toEqual([]);
    expect(readdirSync(ctx.project.canonicalPath).sort()).toEqual(before);
    const said = ctx.app.coordinator.transcript
      .list(ctx.taskId)
      .filter((message) => message.role === "assistant");
    expect(said.map((message) => message.text)).toEqual([ANSWER]);
  });

  it("the planning question says when to reply", async () => {
    const prompts: string[] = [];
    const ctx = await asked({
      ...answersFirst([]),
      onLeadTurn: async (text: string) => {
        prompts.push(text);
      },
    } as never);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.core.get(ctx.taskId)?.phase === "done");
    expect(prompts[0]).toContain(
      "If the request only asks for information (what is in the project, how something works, why something happens) and asks for no change, inspect what you need and answer it with reply",
    );
  });

  it("with acceptance criteria, the first turn cannot reply: the task is planned as before", async () => {
    const decisions: string[] = [];
    const prompts: string[] = [];
    const ctx = await fixture({
      onDecision: (decision) => {
        decisions.push(decision.action);
      },
      onLeadTurn: async (text) => {
        prompts.push(text);
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(decisions[0]).toBe("propose_work");
    expect(prompts[0]).not.toContain("If the request only asks for information");
    expect(ctx.app.repos.getTask(ctx.taskId)!.lastResultSummary).not.toBe("Answered in Chat.");
  });

  it("with a Chat message sent at the start, the reply that answers it ends the task in one turn", async () => {
    const decisions: string[] = [];
    const options = answersFirst(decisions);
    const ctx = await asked({
      ...options,
      onDecision: (decision: Record<string, unknown>) => {
        options.onDecision(decision);
        if (decision.action === "reply") {
          const run = ctx.app.coordinator.workflows.leadInbox.list(ctx.taskId, {
            status: ["reading"],
          });
          decision.messageOutcomes = run.map((message) => ({
            messageId: message.id,
            kind: "answered",
          }));
        }
      },
    } as never);
    // The message starts the task, its first turn handles it.
    const sent = await ctx.call(`/api/lead/tasks/${ctx.taskId}/messages`, { text: "Start." });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    await until(() => ctx.app.coordinator.core.get(ctx.taskId)?.phase === "done");
    expect(decisions).toEqual(["reply"]);
    expect(ctx.app.repos.getTask(ctx.taskId)!.lastResultSummary).toBe("Answered in Chat.");
  });

  it("a reply that promises work does not end the task", async () => {
    const decisions: string[] = [];
    const options = answersFirst(decisions);
    const ctx = await asked({
      ...options,
      onDecision: (decision: Record<string, unknown>) => {
        options.onDecision(decision);
        if (decision.action === "reply") {
          const run = ctx.app.coordinator.workflows.leadInbox.list(ctx.taskId, {
            status: ["reading"],
          });
          decision.messageOutcomes = run.map((message) => ({
            messageId: message.id,
            kind: "clarification",
            note: "Which folder?",
          }));
        }
      },
    } as never);
    await ctx.call(`/api/lead/tasks/${ctx.taskId}/messages`, { text: "Start." });
    await until(() => decisions.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(ctx.app.repos.getTask(ctx.taskId)!.lastResultSummary).not.toBe("Answered in Chat.");
  });

  it("a new message reopens the answered task and the lead can then plan work", async () => {
    const decisions: string[] = [];
    const ctx = await asked(answersFirst(decisions));
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.core.get(ctx.taskId)?.phase === "done");
    const sent = await ctx.call(`/api/lead/tasks/${ctx.taskId}/messages`, {
      text: "Now add a result file.",
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    await until(() => decisions.includes("propose_work"));
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.plan.length).toBeGreaterThan(0);
    expect(state.answeredInChat).toBeUndefined();
  });

  it("a task answered by an earlier Kith (documentAnswered) loads as answeredInChat", async () => {
    const ctx = await asked(answersFirst([]));
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.core.get(ctx.taskId)?.phase === "done");
    const store = ctx.app.coordinator.workflows;
    const saved = store.get(ctx.taskId)! as unknown as Record<string, unknown>;
    delete saved.answeredInChat;
    saved.documentAnswered = true;
    store.save(ctx.taskId, saved as never);
    const loaded = store.get(ctx.taskId)! as unknown as Record<string, unknown>;
    expect(loaded.answeredInChat).toBe(true);
    expect(loaded).not.toHaveProperty("documentAnswered");
  });
});
