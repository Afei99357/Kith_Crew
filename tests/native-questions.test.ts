import {
  NATIVE_QUESTION_REFUSAL,
  NATIVE_QUESTION_REFUSAL_WORKER,
  type RuntimeAdapterContext,
} from "@kith/adapter-contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpAdapter,
  openCodePermission,
  openCodeReadOnlyPermission,
} from "../apps/server/src/adapters/acp/acp-adapter.js";
import { ALWAYS_DISALLOWED } from "../apps/server/src/adapters/claude/claude-adapter.js";
import { CodexAdapter } from "../apps/server/src/adapters/codex/codex-adapter.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Private = {
  context: unknown;
  kithQuestions: "lead" | "worker" | null;
  handleServerRequest?(method: string, params: unknown): Promise<unknown>;
  handleAgentRequest?(method: string, params: unknown): Promise<unknown>;
};

describe("native question tools in task sessions", () => {
  it("Codex: requestUserInput in a task session is refused with the pointer", async () => {
    const asked: unknown[] = [];
    const context = {
      emit: () => {},
      requestInteraction: async (request: unknown) => {
        asked.push(request);
        return { response: "answer", answers: [["yes"]] };
      },
    } as unknown as RuntimeAdapterContext;
    const adapter = new CodexAdapter({} as never) as unknown as Private;
    adapter.context = context;
    const params = { itemId: "i1", questions: [{ id: "q1", question: "Which?" }] };
    adapter.kithQuestions = "lead";
    await expect(
      adapter.handleServerRequest!("item/tool/requestUserInput", params),
    ).rejects.toThrow(NATIVE_QUESTION_REFUSAL);
    expect(asked).toHaveLength(0);
    adapter.kithQuestions = null;
    await adapter.handleServerRequest!("item/tool/requestUserInput", params);
    expect(asked).toHaveLength(1);
  });

  it("OpenCode: question is denied in task sessions", () => {
    expect(openCodePermission("ask", true, "lead").question).toBe("deny");
    expect(openCodeReadOnlyPermission(null, true, "lead").question).toBe("deny");
    expect(openCodePermission("ask", true).question).toBe("allow");
    expect(openCodeReadOnlyPermission(null, true).question).toBe("allow");
  });

  it("Cursor: ask_question is skipped with the pointer", async () => {
    const adapter = new AcpAdapter({ spec: { runtime: "cursor" } } as never) as unknown as Private;
    adapter.kithQuestions = "lead";
    expect(await adapter.handleAgentRequest!("cursor/ask_question", {})).toEqual({
      outcome: "skipped",
      reason: NATIVE_QUESTION_REFUSAL,
    });
    adapter.kithQuestions = null;
    expect(await adapter.handleAgentRequest!("cursor/ask_question", {})).toMatchObject({
      outcome: "skipped",
    });
  });

  it("Claude: AskUserQuestion stays disallowed", () => {
    expect(ALWAYS_DISALLOWED).toContain("AskUserQuestion");
  });

  it("task sessions start with kithQuestions", async () => {
    const ctx = await fixture({ sessionInputs: [] });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const starts = ctx.behavior.sessionInputs ?? [];
    expect(starts.some((input) => input.readOnly)).toBe(true);
    expect(starts.some((input) => !input.readOnly)).toBe(true);
    for (const input of starts)
      expect(input.kithQuestions).toBe(input.readOnly ? "lead" : "worker");
  });

  it("a worker is told to put its question in its report, not to plan", async () => {
    expect(NATIVE_QUESTION_REFUSAL_WORKER).not.toContain("propose_work");
    expect(NATIVE_QUESTION_REFUSAL_WORKER).toContain("report");
    const context = {
      emit: () => {},
      requestInteraction: async () => ({ response: "answer", answers: [["yes"]] }),
    } as unknown as RuntimeAdapterContext;
    const codex = new CodexAdapter({} as never) as unknown as Private;
    codex.context = context;
    codex.kithQuestions = "worker";
    await expect(
      codex.handleServerRequest!("item/tool/requestUserInput", {
        itemId: "i1",
        questions: [{ id: "q1", question: "Which?" }],
      }),
    ).rejects.toThrow(NATIVE_QUESTION_REFUSAL_WORKER);
    const cursor = new AcpAdapter({ spec: { runtime: "cursor" } } as never) as unknown as Private;
    cursor.kithQuestions = "worker";
    expect(await cursor.handleAgentRequest!("cursor/ask_question", {})).toEqual({
      outcome: "skipped",
      reason: NATIVE_QUESTION_REFUSAL_WORKER,
    });
    expect(openCodePermission("ask", true, "worker").question).toBe("deny");
    expect(openCodeReadOnlyPermission(null, true, "worker").question).toBe("deny");
  });
});
