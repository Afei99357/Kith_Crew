/**
 * The command channel in a real session: requests in the `kind` form, objects Kith did not
 * understand refused without spending the answer's allowance, and the prompt naming the forms.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { CommandReply } from "../apps/server/src/orchestration/command-bridge.js";
import { cleanup, finished, fixture, until, WorkflowAdapter } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;
const failure = (reply: CommandReply) =>
  reply.ok ? "" : `${(reply as { error: { message: string } }).error.message}`;
const events = (ctx: Ctx, type: string) =>
  ctx.app.coordinator.core.history(ctx.taskId).filter((entry) => entry.kind === type);

/** One step turn that sends `objects` in order, then lets the fake report as usual. */
async function stepTurn(objects: unknown[]) {
  const replies: CommandReply[] = [];
  const prompts: string[] = [];
  const ctx: Ctx = await fixture({
    onImplementationTurn: async (text) => {
      if (prompts.length) return;
      prompts.push(text);
      for (const object of objects) replies.push(await submitWorkflowCommand(text, object));
    },
  });
  await ctx.app.coordinator.start(ctx.taskId);
  const state = await finished(ctx.app, ctx.taskId);
  return { ctx, replies, prompts, state };
}

describe("the command channel", () => {
  it('{"kind":"page_instructions"} returns the page instructions', async () => {
    const { replies } = await stepTurn([{ kind: "page_instructions" }]);
    expect(replies[0]!.ok, failure(replies[0]!)).toBe(true);
    expect(JSON.stringify(replies[0])).toContain("Where to write");
  });

  it("the Mac's misspellings are near misses: told the form, no rejected answer, the report still goes through", async () => {
    const { ctx, replies, state } = await stepTurn([
      { type: "page_instructions" },
      { action: "page_instructions" },
      { command: "page_instructions" },
    ]);
    for (const reply of replies) {
      expect(reply.ok).toBe(false);
      expect(failure(reply)).toBe(
        'Kith did not understand this. Send it as {"kind":"page_instructions"}.',
      );
    }
    expect(events(ctx, "command_not_understood")).toHaveLength(3);
    expect(events(ctx, "answer_rejected")).toHaveLength(0);
    expect(state.plan.every((step) => step.status === "completed")).toBe(true);
  });

  it("objects not understood do not spend the answer's allowance", async () => {
    const wrong = { outcome: "finished", summary: "x" };
    const { ctx, replies, state } = await stepTurn([{}, { foo: 1 }, "text", wrong, wrong]);
    expect(replies.map((reply) => reply.ok)).toEqual([false, false, false, false, false]);
    expect(failure(replies[0]!)).toContain('To send your report: {"outcome":');
    expect(failure(replies[0]!)).toContain('{"kind":"page_instructions"}');
    expect(events(ctx, "command_not_understood")).toHaveLength(3);
    expect(events(ctx, "answer_rejected")).toHaveLength(2);
    // The fake's own report is the answer's third attempt: accepted.
    expect(state.plan.every((step) => step.status === "completed")).toBe(true);
  });

  it("past the limit of objects not understood, the turn must end", async () => {
    const { replies } = await stepTurn(Array.from({ length: 11 }, () => ({ foo: 1 })));
    expect(failure(replies[9]!)).toContain("Kith did not understand this.");
    expect(failure(replies[10]!)).toContain("End this turn.");
  });

  it("the prompt lists the requests this session can send, in the kind form", async () => {
    const { prompts } = await stepTurn([]);
    expect(prompts[0]).toContain("Requests you can send at any time during your turn");
    expect(prompts[0]).toContain('- {"kind":"page_instructions"}: ');
    expect(prompts[0]).toContain(
      '{"kind":"job","command":"<shell command>","name":"<short name>"}',
    );
    expect(prompts[0]).not.toMatch(
      /\{"job":\{|\{"page_instructions":|\{"submit_page":|\{"job_stop":/,
    );
  });

  it("a lead's decision turn is not told of jobs or pages, and cannot start a job", async () => {
    const replies: CommandReply[] = [];
    const prompts: string[] = [];
    const ctx: Ctx = await fixture({
      onLeadTurn: async (text) => {
        if (prompts.length) return;
        prompts.push(text);
        replies.push(await submitWorkflowCommand(text, { kind: "page_instructions" }));
        replies.push(await submitWorkflowCommand(text, { kind: "job", command: "true" }));
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    // Its own page (no step) is still possible, as before.
    expect(replies[0]!.ok, failure(replies[0]!)).toBe(true);
    expect(failure(replies[1]!)).toBe("Only a session doing a step can start or check a job.");
    expect(prompts[0]).not.toContain('- {"kind":"page_instructions"}');
    expect(prompts[0]).not.toContain('{"kind":"job"');
  });

  it("through the native tool: its description lists the requests, and the same refusals", async () => {
    const proto = WorkflowAdapter.prototype as unknown as { supportsCommandTool?: boolean };
    proto.supportsCommandTool = true;
    let description = "";
    const replies: Array<{ ok: boolean; text: string }> = [];
    try {
      const ctx = await fixture({
        onLeadTurn: async () => {
          if (description) return;
          const tool = ctx.behavior.sessionInputs!.at(-1)!.commandTool!;
          description = tool.description;
          for (const object of [{ type: "page_instructions" }, {}, { kind: "helper_answers" }])
            replies.push(await tool.call(object));
        },
      });
      await ctx.app.coordinator.start(ctx.taskId);
      await until(() => replies.length === 3);
    } finally {
      delete proto.supportsCommandTool;
    }
    // A lead with helpers off and no attachments has no request to send: the tool says none.
    expect(description).toContain(
      "(a supervisor decision, or an implementation or worker report). ",
    );
    expect(description).not.toContain("one of these requests");
    expect(replies.map((reply) => reply.ok)).toEqual([false, false, true]);
    expect(replies[0]!.text).toContain(
      'Kith did not understand this. Send it as {\\"kind\\":\\"page_instructions\\"}.',
    );
    expect(replies[1]!.text).toContain("To send your decision:");
  });
});
