import { withWorkerModel } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

afterEach(cleanup);

const base = {
  runtime: "claude" as const,
  profileId: "p",
  provider: "anthropic",
  model: "opus",
  reasoningEffort: "low",
};

describe("worker models", () => {
  it("keeps the agent's default unless the task chose a model or thinking level", () => {
    expect(withWorkerModel(base)).toEqual(base);
    expect(
      withWorkerModel(base, { provider: "anthropic", model: "sonnet", reasoningEffort: null }),
    ).toEqual({ ...base, model: "sonnet" });
    expect(withWorkerModel(base, { provider: null, model: null, reasoningEffort: "high" })).toEqual(
      { ...base, reasoningEffort: "high" },
    );
  });

  it("starts a delegated worker on the thinking level chosen for it in the task", async () => {
    const ctx = await fixture({ delegate: true, sessionInputs: [] });
    const worker = ctx.behavior.workers[1]!;
    const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        policy: {
          leadAgentId: ctx.leadId,
          continueAutomatically: true,
          allowMultipleAgents: true,
          workerAgentIds: ctx.behavior.workers,
          allowInternalCommits: true,
          workerModels: { [worker]: { provider: null, model: null, reasoningEffort: "high" } },
        },
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const writers = (ctx.behavior.sessionInputs ?? []).filter((input) => !input.readOnly);
    const opencode = writers.filter((input) => input.selection.runtime === "opencode");
    expect(opencode.length).toBeGreaterThan(0);
    for (const input of opencode) expect(input.selection.reasoningEffort).toBe("high");
    // The other worker kept its own default.
    for (const input of writers.filter((entry) => entry.selection.runtime === "codex"))
      expect(input.selection.reasoningEffort).not.toBe("high");
  });

  it("refuses a model for an agent the task doesn't run (not a worker, not a fallback agent)", async () => {
    const ctx = await fixture({ delegate: true });
    const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        policy: {
          leadAgentId: ctx.leadId,
          allowMultipleAgents: true,
          workerAgentIds: ctx.behavior.workers,
          allowInternalCommits: true,
          agentFallback: { enabled: false, order: [] },
          workerModels: {
            agt_not_a_worker: { provider: null, model: null, reasoningEffort: "high" },
          },
        },
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("an agent this task runs");
  });
});
