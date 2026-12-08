/**
 * Scope by evidence: the lead plans what the user asked; only the user takes a part out, a part
 * stays across revisions, a failed step shows its part blocked, and the lead's own step can run a
 * long job like a worker.
 */
import type { LeadStep, RequestPart } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { checkRequest, partState } from "../apps/server/src/orchestration/request-scope.js";
import { sandboxAvailable } from "../apps/server/src/sandbox/sandbox-manager.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

const step = (id: string, status: LeadStep["status"] = "pending"): LeadStep => ({
  id,
  title: id,
  dependsOn: [],
  status,
  outcome: null,
});
const part = (id: string, steps: string[], notDoneMessageId?: string): RequestPart => ({
  id,
  part: `part ${id}`,
  steps,
  ...(notDoneMessageId ? { notDoneMessageId } : {}),
});
const users = new Set(["msg-user"]);

describe("the request in parts", () => {
  it("a part needs steps: the fine-tuning case (runner planned, training left out) is sent back", () => {
    const plan = [step("runner"), step("eval")];
    expect(() =>
      checkRequest(undefined, [part("tune", []), part("sweep", ["runner"])], plan, users),
    ).toThrow(/part tune .* has no steps.*let it be tried/);
  });

  it("only the user's message takes a part out", () => {
    const plan = [step("runner")];
    expect(() => checkRequest(undefined, [part("tune", [], "msg-lead")], plan, users)).toThrow(
      /isn't the user's message/,
    );
    expect(
      checkRequest(undefined, [part("tune", [], "msg-user"), part("x", ["runner"])], plan, users),
    ).toHaveLength(2);
  });

  it("parts recorded before stay across revisions", () => {
    const before = [part("tune", ["train"]), part("sweep", ["runner"])];
    expect(() =>
      checkRequest(before, [part("sweep", ["runner"])], [step("runner")], users),
    ).toThrow(/parts recorded before are missing: tune/);
    // Steps may change; the part stays.
    expect(
      checkRequest(
        before,
        [part("tune", ["train2"]), part("sweep", ["runner"])],
        [step("runner"), step("train2")],
        users,
      ),
    ).toHaveLength(2);
  });

  it("every unstarted step delivers a part: a leftover placeholder step is sent back", () => {
    // Live (DeepSeek Flash): a plan with a 4th step "x" / "placeholder" that no part listed.
    const plan = [step("s1"), step("s2"), step("s3"), { ...step("s4"), title: "x" }];
    const parts = [part("r1", ["s1", "s2"]), part("r2", ["s3"])];
    expect(() => checkRequest(undefined, parts, plan, users)).toThrow(
      /steps s4 \("x"\) deliver no part of the request/,
    );
    expect(checkRequest(undefined, parts, plan.slice(0, 3), users)).toHaveLength(2);
    // A step that already ran stays in the plan as it was; it isn't checked.
    expect(
      checkRequest(undefined, parts, [...plan.slice(0, 3), step("old", "completed")], users),
    ).toHaveLength(2);
  });

  it("steps must be in the plan, and a part is blocked when its step failed", () => {
    expect(() => checkRequest(undefined, [part("a", ["ghost"])], [step("x")], users)).toThrow(
      /not in the plan: ghost/,
    );
    const plan = [step("train", "failed"), step("runner", "completed")];
    expect(partState(part("tune", ["train"]), plan)).toBe("blocked");
    expect(partState(part("sweep", ["runner"]), plan)).toBe("done");
    expect(partState(part("x", [], "msg-user"), plan)).toBe("not_done");
  });

  it("a plan with a leftover step is sent back before it's accepted; the lead's next plan goes through", async () => {
    let first = true;
    const ctx = await fixture({
      onDecision: (decision) => {
        if (decision.action !== "propose_work" || !first || !decision.plan) return;
        first = false;
        // The lead's slip (live, DeepSeek): a placeholder step no part lists.
        decision.plan = [
          ...decision.plan,
          {
            id: "x",
            title: "x",
            details: "placeholder",
            dependsOn: [],
            status: "pending",
            outcome: null,
          },
        ];
        decision.request = [
          {
            id: "r1",
            part: "The requested result",
            steps: decision.plan.slice(0, -1).map((step) => step.id),
          },
        ];
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(first).toBe(false);
    // The junk step never reached the plan; the task ran its real steps.
    expect(state.plan.some((step) => step.id === "x")).toBe(false);
    expect(state.plan.length).toBeGreaterThan(0);
    expect(state.plan.every((step) => step.status === "completed")).toBe(true);
  });

  it("a plan without its parts is sent back to the lead, which then corrects it", async () => {
    let first = true;
    const ctx = await fixture({
      onDecision: (decision) => {
        if (decision.action !== "propose_work" || !first) return;
        first = false;
        // The lead leaves the main part without steps.
        decision.request = [{ id: "r1", part: "Train the model", steps: [] }];
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.request?.[0]?.steps.length).toBeGreaterThan(0);
  });
});

const available = (await sandboxAvailable()).ok;
describe.skipIf(!available)("the lead's own step runs a long job", () => {
  it("with delegation off: it starts a job, waits, is woken with the result, then reports", async () => {
    const ctx = await fixture({
      leadStartJob: "sleep 2; echo trained > model.txt; echo 'val_loss 0.12'",
    });
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [job] = state.jobs ?? [];
    expect(job).toMatchObject({ state: "exited", exitCode: 0, name: "lead job" });
    expect(job!.workerId).toMatch(/^lead-step:/);
    expect(ctx.behavior.jobNotes?.[0]).toContain("val_loss 0.12");
    expect(state.leadWaitingJob ?? null).toBeNull();
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_review");
  }, 90_000);

  it("while the lead's own step waits for its job, Kith goes on by itself (Pause, not Resume)", async () => {
    const ctx = await fixture({ leadStartJob: "sleep 120" });
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    const coordinator = ctx.app.coordinator;
    const waiting = () =>
      Boolean(coordinator.workflows.get(ctx.taskId)?.leadWaitingJob) &&
      !coordinator.isActive(ctx.taskId);
    for (let i = 0; i < 1200 && !waiting(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(waiting()).toBe(true);
    // As in the user's screenshot: phase "working", no session running, a job running.
    expect(coordinator.core.get(ctx.taskId)!.phase).toBe("working");
    // It stays so across scheduling rounds, not only for a moment.
    for (let round = 0; round < 10; round++) {
      expect(coordinator.inMotion(ctx.taskId)).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
    }
    await coordinator.stop(ctx.taskId, true);
    expect(coordinator.inMotion(ctx.taskId)).toBe(false);
  }, 90_000);

  it("Kith checks in on the lead's own job too: it looks, waits again, then finishes", async () => {
    const ctx = await fixture({
      leadStartJob: "for i in $(seq 1 16); do echo tick $i; sleep 0.25; done; echo 'val_loss 0.12'",
    });
    ctx.app.coordinator.jobCheckInMs = (count) => [800][count] ?? 600_000;
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () => ctx.app.coordinator.core.get(ctx.taskId)!.phase === "awaiting_review",
      30_000,
    );
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.jobs![0]).toMatchObject({ state: "exited", exitCode: 0, checkIns: 1 });
    expect(ctx.behavior.checkIns).toHaveLength(1);
    expect(ctx.behavior.checkIns![0]).toMatch(/tick \d+/);
    expect(ctx.behavior.jobNotes?.[0]).toContain("val_loss 0.12");
    expect(state.leadWaitingJob ?? null).toBeNull();
  }, 90_000);
});
