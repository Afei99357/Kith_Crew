/**
 * The lead's "ask the user" waits until its turn ends: a decision it sends after it in the same
 * turn replaces it (a lead that asked by mistake and corrected itself), and an ask nothing
 * replaced stands.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;
function kinds(ctx: Ctx) {
  const all: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  let after = 0;
  for (;;) {
    const batch = ctx.app.coordinator.core.history(ctx.taskId, after, 200) as unknown as Array<{
      id: number;
      kind: string;
      payload: Record<string, unknown>;
    }>;
    all.push(...batch);
    if (batch.length < 200) return all;
    after = batch[batch.length - 1]!.id;
  }
}

describe("the lead's question to the user", () => {
  it("asked by mistake, then the real decision in the same turn: the decision wins", async () => {
    const ctx = await fixture({ mistakenAsk: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [held, real] = ctx.behavior.mistakenAskReplies as Array<{
      ok: boolean;
      result?: Record<string, unknown>;
    }>;
    expect(held).toMatchObject({ ok: true, result: { accepted: true, held: true } });
    expect(real).toMatchObject({ ok: true, result: { accepted: true } });
    // The placeholder never reached the user: the task went on with its plan.
    expect(state.blocker ?? "").not.toContain("placeholder");
    expect(state.plan.length).toBeGreaterThan(0);
    const journal = kinds(ctx);
    expect(journal.some((entry) => entry.kind === "lead_ask_withdrawn")).toBe(true);
    expect(
      journal.some(
        (entry) =>
          entry.kind === "command_accepted" &&
          JSON.stringify(entry.payload).includes("chk-gitlog-1"),
      ),
    ).toBe(false);
  });

  it("a question nothing replaced stands when the turn ends", async () => {
    let asked = false;
    const ctx = await fixture({
      onDecision: (decision) => {
        if (asked) return;
        asked = true;
        decision.action = "request_human";
        decision.reason = "Which dataset should the fine-tuning use?";
        decision.blocker = { kind: "input", detail: "Which dataset should the fine-tuning use?" };
        delete decision.plan;
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).toBe("needs_attention");
    expect(state.blocker).toContain("Which dataset");
    const journal = kinds(ctx);
    expect(journal.some((entry) => entry.kind === "lead_ask_held")).toBe(true);
    expect(journal.some((entry) => entry.kind === "lead_ask_withdrawn")).toBe(false);
  });
});
