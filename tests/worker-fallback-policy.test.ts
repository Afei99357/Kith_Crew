import { EnginePolicySchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

const pathsOf = (result: ReturnType<typeof EnginePolicySchema.safeParse>) =>
  result.success ? [] : result.error.issues.map((issue) => issue.path);

describe("workerFallback policy", () => {
  it("parses an old policy without workerFallback as off", () => {
    expect(EnginePolicySchema.parse({ leadAgentId: "a" }).workerFallback).toEqual({
      enabled: false,
      order: [],
    });
  });

  it("rejects an order with an agent that is not an allowed worker", () => {
    const base = {
      leadAgentId: "a",
      workerAgentIds: ["a", "b"],
      allowMultipleAgents: true,
      allowInternalCommits: true,
    };
    expect(
      pathsOf(
        EnginePolicySchema.safeParse({
          ...base,
          workerFallback: { enabled: true, order: ["c"] },
        }),
      ),
    ).toContainEqual(["workerFallback", "order"]);
    expect(
      pathsOf(
        EnginePolicySchema.safeParse({
          ...base,
          workerFallback: { enabled: true, order: ["a", "a"] },
        }),
      ),
    ).toContainEqual(["workerFallback", "order"]);
    expect(
      EnginePolicySchema.safeParse({
        ...base,
        workerFallback: { enabled: true, order: ["b", "a"] },
      }).success,
    ).toBe(true);
  });
});

const facts = (ctx: Awaited<ReturnType<typeof fixture>>) =>
  ctx.app.coordinator.core.database.raw
    .prepare(
      "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'worker_fallback_changed' AND schema_version > 0 ORDER BY id",
    )
    .all(ctx.taskId) as Array<{ payload_json: string }>;

describe("changing the agent fallback setting", () => {
  it("changes the setting on a running task and records one fact", async () => {
    const ctx = await fixture({ delegate: true, hang: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.isActive(ctx.taskId));
    const body = {
      enabled: true,
      order: [ctx.behavior.workers[1]!, ctx.behavior.workers[0]!],
    };
    const path = `/api/lead/tasks/${ctx.taskId}/agent-fallback`;
    const first = await ctx.call(path, body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.policy.agentFallback).toEqual(body);
    expect(facts(ctx)).toHaveLength(1);
    expect(JSON.parse(facts(ctx)[0]!.payload_json)).toMatchObject({
      kind: "worker_fallback_changed",
      changeId: "change-1",
      ...body,
    });
    const again = await ctx.call(path, body);
    expect(again.status).toBe(200);
    expect(facts(ctx)).toHaveLength(1);
  });

  it("rejects an order that is not within the task's workers and changes nothing", async () => {
    const ctx = await fixture({ delegate: true, hang: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.app.coordinator.isActive(ctx.taskId));
    const before = ctx.app.coordinator.core.get(ctx.taskId)!.policy.agentFallback;
    const reply = await ctx.call(`/api/lead/tasks/${ctx.taskId}/agent-fallback`, {
      enabled: true,
      order: ["unknown"],
    });
    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.body)).toContain("VALIDATION_ERROR");
    expect(JSON.stringify(reply.body)).toContain("Switch order must use enabled project agents");
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.policy.agentFallback).toEqual(before);
    expect(facts(ctx)).toHaveLength(0);
  });

  it("refuses the change on a draft and on a finished task", async () => {
    const ctx = await fixture({ delegate: true });
    const path = `/api/lead/tasks/${ctx.taskId}/agent-fallback`;
    const draft = await ctx.call(path, { enabled: true, order: [] });
    expect(draft.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(draft.body)).toContain(
      "This task has not started: change it in its settings.",
    );
    expect(JSON.stringify(draft.body)).toContain("INVALID_STATE_TRANSITION");
    ctx.app.coordinator.core.database.raw
      .prepare("UPDATE tasks SET status = 'completed' WHERE id = ?")
      .run(ctx.taskId);
    const done = await ctx.call(path, { enabled: true, order: [] });
    expect(done.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(done.body)).toContain(
      "This task has finished: its settings can no longer change.",
    );
  });
});
