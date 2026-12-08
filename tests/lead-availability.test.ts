import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

type Ctx = Awaited<ReturnType<typeof fixture>>;
type Entry = {
  agentId: string;
  name: string;
  role: string;
  model: string;
  canStartNow: boolean;
  why: string | null;
};

const running = (ctx: Ctx) =>
  ctx.app.coordinator
    .context(ctx.taskId)!
    .workers.filter((worker) => worker.dispatchState === "running");

function availability(ctx: Ctx): Entry[] {
  const prompt = ctx.app.coordinator.supervisorPrompt(ctx.taskId);
  const line = prompt.split("\n").find((entry) => entry.startsWith("Agent availability: "));
  expect(line, "prompt has an availability line").toBeDefined();
  return JSON.parse(line!.slice("Agent availability: ".length)) as Entry[];
}

describe("what the lead is told", () => {
  it("lead availability matches what Kith enforces: login cap", async () => {
    const ctx = await fixture({ delegate: true, delay: 3000 });
    const profile = ctx.app.repos
      .listRuntimeProfiles()
      .find((candidate) => candidate.runtime === "codex" && candidate.isDefault)!;
    ctx.app.repos.updateRuntimeProfile(profile.id, { label: "Work", maxSessions: 1 });
    const [codexAgent, opencodeAgent] = ctx.behavior.workers;
    ctx.app.settings.update({ maxLeadWorkerAgents: 4 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => running(ctx).some((worker) => worker.input.agentId === codexAgent));
    const entries = availability(ctx);
    const codex = entries.find((entry) => entry.agentId === codexAgent)!;
    const other = entries.find((entry) => entry.agentId === opencodeAgent)!;
    expect(codex.canStartNow).toBe(false);
    expect(codex.why).toMatch(
      /^Waiting: account full — Codex "Work" \(1 of 1; Max agents per account\)$/,
    );
    expect(other.canStartNow).toBe(true);
    expect(other.why).toBeNull();
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("lead availability matches what Kith enforces: global full", async () => {
    const ctx = await fixture({ delegate: true, delay: 3000 });
    ctx.app.settings.update({ maxLeadWorkerAgents: 1 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => running(ctx).length === 1);
    const entries = availability(ctx);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.canStartNow).toBe(false);
      expect(entry.why).toBe("Waiting: 1 of 1 work sessions in use (Max concurrent work sessions)");
    }
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("lead prompt explains ordering", async () => {
    const ctx = await fixture({ delegate: true });
    const prompt = ctx.app.coordinator.supervisorPrompt(ctx.taskId);
    // One place says how steps run in parallel and in order: the planning rules.
    expect(prompt).toContain("steps that don't depend on each other can run at the same time");
    expect(prompt).toContain("when two steps change the same files, make one depend on the other");
    expect(prompt.match(/Planning rules/g)).toHaveLength(1);
    expect(prompt).not.toContain('stepIds:["plan-step-id"],dependsOn');
    expect(prompt).not.toContain("maxParallelWorkers");
  });

  it("worker prompt carries the task", async () => {
    const ctx = await fixture({ delegate: true, delay: 50 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => (ctx.behavior.workerPrompts?.length ?? 0) > 0);
    const prompt = ctx.behavior.workerPrompts![0]!;
    expect(prompt).toContain("Task: Build result");
    expect(prompt).toContain("Result exists");
    expect(prompt).toMatch(/Your plan steps: .*Build result\d/);
    expect(prompt.indexOf("Task:")).toBeLessThan(prompt.indexOf("Assignment:"));
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });
});
