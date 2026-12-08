import { EnginePolicySchema, type LeadStep, RuntimeSelectionSchema } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { type LeadStage, validActions } from "../apps/server/src/orchestration/lead-stage.js";
import { mergePlanRevision } from "../apps/server/src/orchestration/plan-revision.js";
import { emptyWorkflow, WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";

const step = (
  id: string,
  status: LeadStep["status"] = "pending",
  dependsOn: string[] = [],
  outcome: string | null = null,
): LeadStep => ({ id, title: `Do ${id}`, status, dependsOn, outcome });

// Past: done, reported, running. Future: pending a, b, c (c after b).
const current = [
  step("done", "completed", [], "Built it"),
  step("told", "reported", ["done"], "Says it worked"),
  step("busy", "running", ["done"]),
  step("a", "pending", ["done"]),
  step("b"),
  step("c", "pending", ["b"]),
];
const past = current.slice(0, 3);

function workersOn(stepId: string, dispatchState = "queued") {
  const state = emptyWorkflow();
  state.approved = true;
  state.plan = structuredClone(current);
  new WorkflowStore(null as never).addWorkers(
    state,
    [
      {
        id: `w-${stepId}`,
        objective: "x",
        stepIds: [stepId],
        agentId: "agent",
        scope: ["x"],
        successCriteria: ["ok"],
      },
    ],
    new Map([["agent", RuntimeSelectionSchema.parse({ runtime: "opencode" })]]),
  );
  state.workers[0]!.dispatchState = dispatchState;
  return state.workers;
}

const ids = (steps: LeadStep[]) => steps.map((entry) => entry.id);

describe("plan revisions: the future is the lead's", () => {
  it("a running step waiting for the lead's repair may name another agent, nothing else", () => {
    const next = current.map((entry) =>
      entry.id === "busy" ? { ...entry, title: "Renamed", agent: "other" } : entry,
    );
    const repair = mergePlanRevision(current, next, workersOn("busy", "failed")).plan;
    expect(repair.find((entry) => entry.id === "busy")).toMatchObject({
      title: "Do busy",
      agent: "other",
    });
    // While its worker still runs, the step stays exactly as it is.
    const live = mergePlanRevision(current, next, workersOn("busy", "running")).plan;
    expect(live.find((entry) => entry.id === "busy")!.agent).toBeUndefined();
    // The lead's own running step (no worker) stays as it is too.
    expect(mergePlanRevision(current, next, []).plan.find((e) => e.id === "busy")!.agent).toBe(
      undefined,
    );
  });
  it("drops an unstarted step the lead leaves out, such as one earlier work already did", () => {
    const result = mergePlanRevision(
      current,
      [...past, step("a", "pending", ["done"]), step("b")],
      [],
    );
    expect(ids(result.dropped)).toEqual(["c"]);
    expect(ids(result.plan)).toEqual(["done", "told", "busy", "a", "b"]);
  });
  it("merges, splits, renames and re-wires unstarted steps", () => {
    const next = [
      ...past,
      { ...current[3]!, title: "Do a, renamed" },
      step("b1"),
      step("b2", "pending", ["b1"]),
      step("c", "pending", ["b2"]),
    ];
    const result = mergePlanRevision(current, next, []);
    expect(ids(result.dropped)).toEqual(["b"]);
    expect(result.plan.find((entry) => entry.id === "a")?.title).toBe("Do a, renamed");
    expect(result.plan.find((entry) => entry.id === "c")?.dependsOn).toEqual(["b2"]);
  });
  it("orders steps by dependency, whatever order the lead lists them in", () => {
    const result = mergePlanRevision(
      current,
      [step("c", "pending", ["b"]), step("b"), ...past],
      [],
    );
    expect(ids(result.plan).indexOf("b")).toBeLessThan(ids(result.plan).indexOf("c"));
  });
  it("drops a step whose only worker failed", () => {
    expect(
      ids(
        mergePlanRevision(current, [...past, current[3]!, step("c")], workersOn("b", "failed"))
          .dropped,
      ),
    ).toEqual(["b"]);
  });
});

describe("plan revisions: Kith keeps the past itself", () => {
  it("keeps finished, reported and running steps even when the lead leaves them out", () => {
    const result = mergePlanRevision(current, current.slice(3), []);
    expect(result.plan.slice(0, 3)).toEqual(past);
    expect(result.dropped).toEqual([]);
  });
  it("ignores what the lead says about past steps: titles, outcomes and statuses", () => {
    const rewritten = past.map((entry) => ({
      ...entry,
      title: "Rewritten history",
      outcome: "Better story",
      status: "pending" as const,
    }));
    expect(
      mergePlanRevision(current, [...rewritten, ...current.slice(3)], []).plan.slice(0, 3),
    ).toEqual(past);
  });
  it("keeps a step assigned to a live worker", () => {
    const result = mergePlanRevision(current, [...past, current[3]!, step("c")], workersOn("b"));
    expect(ids(result.plan)).toContain("b");
    expect(result.dropped).toEqual([]);
  });
  it("never lets the lead mark a step done; new steps start pending", () => {
    const cheat = [
      ...current.map((entry) =>
        entry.id === "a" ? { ...entry, status: "completed" as const } : entry,
      ),
      step("new", "completed", [], "claimed"),
    ];
    const plan = mergePlanRevision(current, cheat, []).plan;
    expect(plan.find((entry) => entry.id === "a")?.status).toBe("pending");
    expect(plan.find((entry) => entry.id === "new")).toMatchObject({
      status: "pending",
      outcome: null,
    });
  });
  it("forgets dependencies on dropped steps, and rejects only facts: unknown ids and cycles", () => {
    const rewired = mergePlanRevision(
      current,
      [...past, current[3]!, step("c", "pending", ["b"])],
      [],
    );
    expect(rewired.plan.find((entry) => entry.id === "c")?.dependsOn).toEqual([]);
    expect(() =>
      mergePlanRevision(current, [...current, step("d", "pending", ["nope"])], []),
    ).toThrow('Step d depends on "nope", which isn\'t a step in this plan.');
    expect(() =>
      mergePlanRevision(
        current,
        [...past, step("x", "pending", ["y"]), step("y", "pending", ["x"])],
        [],
      ),
    ).toThrow("These steps depend on each other in a loop: x → y → x.");
  });
});

describe("the lead can always revise the future", () => {
  it("offers update_plan in every stage where it is asked to act on a plan", () => {
    const policy = EnginePolicySchema.parse({
      leadAgentId: "lead",
      allowMultipleAgents: true,
      workerAgentIds: ["w"],
      allowInternalCommits: true,
    });
    const stages: LeadStage[] = [
      { kind: "revise" },
      { kind: "review_worker", workerId: "w" },
      { kind: "assess_step", stepIds: ["s"] },
      { kind: "repair_worker", workerId: "w" },
      { kind: "choose_step", stepIds: ["s"] },
      { kind: "assess_completion" },
      { kind: "stuck", reason: "" },
    ];
    for (const stage of stages)
      expect(validActions(stage, policy), stage.kind).toContain("update_plan");
  });
});

describe("plan revisions: a step's page section", () => {
  it("keeps the page section through revisions, and takes a new one from the lead", () => {
    const first = mergePlanRevision(
      [],
      [{ ...step("a"), pageSection: "trials" }, step("b")],
      [],
    ).plan;
    expect(first.find((entry) => entry.id === "a")!.pageSection).toBe("trials");
    // The lead re-sends the plan without the field: the section stays.
    const again = mergePlanRevision(first, [step("a"), step("b")], []).plan;
    expect(again.find((entry) => entry.id === "a")!.pageSection).toBe("trials");
    // The lead names another section for an open step.
    const moved = mergePlanRevision(
      again,
      [{ ...step("a"), pageSection: "goal" }, step("b")],
      [],
    ).plan;
    expect(moved.find((entry) => entry.id === "a")!.pageSection).toBe("goal");
    // A finished step keeps its section whatever the lead sends.
    const done = moved.map((entry) =>
      entry.id === "a" ? { ...entry, status: "completed" as const } : entry,
    );
    const locked = mergePlanRevision(
      done,
      [{ ...step("a"), pageSection: "other" }, step("b")],
      [],
    ).plan;
    expect(locked.find((entry) => entry.id === "a")!.pageSection).toBe("goal");
  });
});
