import type { RuntimeAdapterContext } from "@kith/adapter-contract";
import { afterEach, describe, expect, it } from "vitest";
import { scaled } from "./fixtures/time-scale.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;
// Scaled on slow machines: a pause in the fake agent's normal flow must stay well under it.
const LIMIT = scaled(300);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const events = (ctx: Ctx, kind: string) =>
  ctx.app.coordinator.core.history(ctx.taskId, 0, 500).filter((event) => event.kind === kind);
const say = (context: RuntimeAdapterContext, text: string) =>
  context.emit({ type: "message.delta", text, itemId: "answer" });

/** A task whose lead's step turns run `during` (turn number, context) first. */
async function task(
  during: (turn: number, ctx: Ctx, context: RuntimeAdapterContext) => Promise<void>,
  options: Parameters<typeof fixture>[0] = {},
  policy: Record<string, unknown> = {},
) {
  let ctx!: Ctx;
  let turn = 0;
  ctx = await fixture(
    { ...options, onImplementationTurn: (_text, context) => during(++turn, ctx, context) },
    policy,
  );
  ctx.app.coordinator.turnSilenceMs = LIMIT;
  return ctx;
}
const writers = (ctx: Ctx) => (ctx.behavior.sessionInputs ?? []).filter((input) => !input.readOnly);

describe("an agent turn that goes silent", () => {
  it("resumes only after the silent process is gone, even when it never answers the interrupt", async () => {
    // Codex with a dead output channel: it holds its conversation and never acknowledges the
    // interrupt. Resuming while it lives fails ("thread … already has an active writer").
    const ctx = await task(
      async (turn, ctx, context) => {
        if (turn > 1) return;
        say(context, "Working on it: {");
        await until(() => events(ctx, "session_restart").length === 1, 5000);
      },
      { interruptHangs: true },
    );
    ctx.app.coordinator.runner.interruptMs = 50;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const lifecycle = ctx.behavior.lifecycle!;
    // The first writing session is disposed before the next one is created.
    const second = lifecycle.indexOf("create", lifecycle.indexOf("create") + 1);
    expect(lifecycle.slice(0, second)).toContain("dispose");
    expect(writers(ctx)[1]!.resumeSession?.nativeSessionId).toBeTruthy();
    expect(ctx.app.coordinator.context(ctx.taskId)!.reviewReady).toBe(true);
  });

  it("is resumed once in the same conversation, says why, and the task completes", async () => {
    const ctx = await task(async (turn, ctx, context) => {
      if (turn > 1) return;
      say(context, "Working on it: {");
      // The provider stops mid-answer; the session stays open.
      await until(() => events(ctx, "session_restart").length === 1, 5000);
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(events(ctx, "session_stalled")).toHaveLength(1);
    expect(events(ctx, "session_restart")).toHaveLength(1);
    const inputs = writers(ctx);
    expect(inputs[1]!.resumeSession?.nativeSessionId).toBeTruthy();
    expect(ctx.behavior.writerPrompts![1]).toContain("your previous answer stopped arriving");
    // Chat shows the part that arrived, then why it ends there.
    const messages = (await (
      await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/messages`)
    ).json()) as Array<{ text: string }>;
    const chat = messages.find((entry) => entry.text.startsWith("Working on it: {"))!;
    expect(chat.text).toBe(
      `Working on it: {\n\nNo reply from Codex for ${Math.max(1, Math.round(LIMIT / 1000))} s. Resuming the conversation.`,
    );
    const state = ctx.app.coordinator.context(ctx.taskId)!;
    // Not a retry and not a turn without progress.
    expect(state.repairs).toBe(0);
    expect(state.noProgress).toBe(0);
    expect(state.reviewReady).toBe(true);
  });

  it("silent twice in a row stops the task for you; Resume carries on", async () => {
    const ctx = await task(async (turn, ctx, context) => {
      if (turn === 1) say(context, "Starting");
      if (turn <= 2) await until(() => events(ctx, "session_stalled").length === turn, 5000);
      if (turn === 2)
        await until(
          () => ctx.app.coordinator.core.get(ctx.taskId)!.phase === "needs_attention",
          5000,
        );
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.core.get(ctx.taskId)!.phase === "needs_attention", 8000);
    await until(() => !ctx.app.coordinator.isActive(ctx.taskId), 8000);
    expect(ctx.app.coordinator.context(ctx.taskId)!.blocker).toBe(
      "Codex stopped responding mid-answer.",
    );
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("needs_attention");
    const resumed = await ctx.call(`/api/lead/tasks/${ctx.taskId}/resume`, {});
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.context(ctx.taskId)!.reviewReady).toBe(true);
    expect(ctx.app.coordinator.context(ctx.taskId)!.repairs).toBe(0);
  });

  it("a long silent command is not a stall", async () => {
    const ctx = await task(async (turn, _ctx, context) => {
      if (turn > 1) return;
      context.emit({ type: "tool.started", tool: "command", callId: "slow" });
      await pause(LIMIT * 3);
      context.emit({ type: "tool.completed", tool: "command", callId: "slow" });
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(events(ctx, "session_stalled")).toHaveLength(0);
    expect(writers(ctx)).toHaveLength(1);
  });

  it("a question waiting for you is not a stall", async () => {
    const ctx = await fixture({ permission: true });
    ctx.app.coordinator.turnSilenceMs = LIMIT;
    await ctx.app.coordinator.start(ctx.taskId);
    const waiting = () => ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
    await until(() => waiting().length === 1, 8000);
    await pause(LIMIT * 3);
    expect(events(ctx, "session_stalled")).toHaveLength(0);
    ctx.app.coordinator.respond(waiting()[0]!.id, { response: "once" });
    await finished(ctx.app, ctx.taskId);
    expect(events(ctx, "session_stalled")).toHaveLength(0);
  });

  it("a permission change during a stall restart makes exactly one restart", async () => {
    const ctx = await task(async (turn, ctx, context) => {
      if (turn > 1) return;
      say(context, "Half an answer");
      await until(() => events(ctx, "session_restart").length === 1, 5000);
    });
    // The user changes the level at the very moment the stall restarts the session.
    const coordinator = ctx.app.coordinator;
    const event = coordinator.event.bind(coordinator);
    coordinator.event = (taskId, kind, payload) => {
      event(taskId, kind, payload);
      if (kind === "session_stalled") coordinator.changePermission(taskId, "full");
    };
    await coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(events(ctx, "session_restart")).toHaveLength(1);
    expect(writers(ctx).map((input) => input.permissionLevel)).toEqual(["ask", "full"]);
  });

  it("the lead's planning turn is watched too", async () => {
    let ctx!: Ctx;
    let turns = 0;
    ctx = await fixture({
      onLeadTurn: async (_text, context) => {
        if (++turns > 1) return;
        say(context, "{");
        await until(() => events(ctx, "session_restart").length === 1, 5000);
      },
    });
    ctx.app.coordinator.turnSilenceMs = LIMIT;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(events(ctx, "session_stalled")).toHaveLength(1);
    expect(ctx.app.coordinator.context(ctx.taskId)!.reviewReady).toBe(true);
  });
});
