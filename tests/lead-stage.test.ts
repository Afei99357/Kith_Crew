import { EnginePolicySchema, RuntimeSelectionSchema } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import {
  type LeadStage,
  leadStage,
  stageQuestion,
  validActions,
} from "../apps/server/src/orchestration/lead-stage.js";
import {
  emptyWorkflow,
  type WorkflowState,
  WorkflowStore,
} from "../apps/server/src/orchestration/workflow-store.js";

const policy = (allowMultipleAgents = true) =>
  EnginePolicySchema.parse({
    leadAgentId: "lead",
    allowMultipleAgents,
    workerAgentIds: allowMultipleAgents ? ["worker"] : [],
    allowInternalCommits: allowMultipleAgents,
  });

function plan(...steps: Array<[string, string, string[]?]>): WorkflowState {
  const state = emptyWorkflow();
  state.approved = true;
  state.plan = steps.map(([id, status, dependsOn = []]) => ({
    id,
    title: id,
    status: status as WorkflowState["plan"][number]["status"],
    dependsOn,
    outcome: null,
  }));
  return state;
}

function assign(state: WorkflowState, id: string, stepIds: string[]) {
  new WorkflowStore(null as never).addWorkers(
    state,
    [
      {
        id,
        objective: id,
        stepIds,
        agentId: "worker",
        scope: [id],
        successCriteria: ["Works"],
      },
    ],
    new Map([["worker", RuntimeSelectionSchema.parse({ runtime: "opencode" })]]),
  );
  return state.workers.at(-1)!;
}

describe("lead stage", () => {
  it("allows inspection before requiring a plan, and asks for a revision when a plan is not approved", () => {
    expect(leadStage(emptyWorkflow()).kind).toBe("plan");
    expect(validActions({ kind: "plan" }, policy())).toEqual([
      "propose_work",
      "propose_already_satisfied",
      "request_human",
    ]);
    const state = plan(["a", "pending"]);
    state.approved = false;
    expect(leadStage(state).kind).toBe("revise");
  });

  it("asks the lead to sign off a reported step that a queued worker waits on", () => {
    // The temperature-converter deadlock: implement waits on a reported inspect step.
    const state = plan(["inspect", "reported"], ["implement", "pending", ["inspect"]]);
    assign(state, "impl", ["implement"]);
    expect(leadStage(state)).toEqual({
      kind: "assess_step",
      stepIds: ["inspect"],
    });
    expect(validActions(leadStage(state), policy())).toEqual([
      "assess_step",
      "update_plan",
      "request_human",
    ]);
  });

  it("offers a repair for a failed worker instead of a dead end", () => {
    const state = plan(["implement", "pending"]);
    assign(state, "impl", ["implement"]).dispatchState = "failed";
    expect(leadStage(state)).toEqual({
      kind: "repair_worker",
      workerId: "impl",
    });
    expect(validActions(leadStage(state), policy())).toEqual([
      "repair",
      "update_plan",
      "request_human",
    ]);
  });

  it("never asks the lead to pick a ready step: Kith starts it", () => {
    // The temperature-converter ending: a pending "verify" step after completed work.
    const state = plan(["implement", "completed"], ["verify", "pending", ["implement"]]);
    expect(leadStage(state)).toEqual({
      kind: "choose_step",
      stepIds: ["verify"],
    });
    expect(validActions(leadStage(state), policy(false))).toEqual(["update_plan", "request_human"]);
  });

  it("does not treat a worker waiting on an unstarted step as busy", () => {
    const state = plan(["setup", "pending"], ["build", "pending", ["setup"]]);
    assign(state, "builder", ["build"]);
    expect(leadStage(state)).toEqual({
      kind: "choose_step",
      stepIds: ["setup"],
    });
  });

  it("is busy while a worker can start or runs, and never asks the lead then", () => {
    const state = plan(["build", "pending"]);
    const worker = assign(state, "builder", ["build"]);
    expect(leadStage(state).kind).toBe("busy");
    worker.dispatchState = "running";
    expect(leadStage(state).kind).toBe("busy");
    expect(validActions(leadStage(state), policy())).toEqual(["request_human"]);
  });

  it("asks for a review of a finished worker before anything else", () => {
    const state = plan(["build", "pending"]);
    assign(state, "builder", ["build"]).dispatchState = "completed";
    expect(leadStage(state)).toEqual({
      kind: "review_worker",
      workerId: "builder",
    });
  });

  it("assesses completion only when every step is completed", () => {
    expect(leadStage(plan(["a", "completed"], ["b", "completed", ["a"]])).kind).toBe(
      "assess_completion",
    );
    expect(validActions({ kind: "assess_completion" }, policy())).not.toContain(
      "request_verification",
    );
  });

  it("reports a plan that cannot move as stuck, with the reason", () => {
    const state = plan(["a", "blocked", ["missing"]]);
    const stage = leadStage(state);
    expect(stage.kind).toBe("stuck");
    expect(stage.kind === "stuck" && stage.reason).toContain("a (blocked)");
  });

  it("never offers the mechanical actions Kith now runs itself", () => {
    const stages = [
      { kind: "plan" },
      { kind: "revise" },
      { kind: "review_worker", workerId: "w" },
      { kind: "assess_step", stepIds: ["s"] },
      { kind: "repair_worker", workerId: "w" },
      { kind: "choose_step", stepIds: ["s"] },
      { kind: "assess_completion" },
      { kind: "busy", reason: "" },
      { kind: "stuck", reason: "" },
    ] satisfies LeadStage[];
    for (const stage of stages) {
      const actions = validActions(stage, policy());
      expect(actions).not.toContain("request_integration");
      expect(actions).not.toContain("request_verification");
      expect(actions).toContain("request_human");
    }
  });

  it("review and repair questions use the same sentence and no longer promise a fresh attempt", () => {
    const state = plan(["a", "pending"]);
    assign(state, "w", ["a"]).sourceSha = "s";
    const review = stageQuestion({ kind: "review_worker", workerId: "w" }, state);
    const repair = stageQuestion({ kind: "repair_worker", workerId: "w" }, state);
    expect(review).toContain("Set startOver: true only if");
    expect(repair).toContain("Set startOver: true only if");
    expect(repair).toContain("Answer repair with instructions in the reason");
    expect(repair).not.toContain("fresh attempt");
    expect(review).not.toContain("Kith redoes the step");
  });
});
