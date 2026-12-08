import {
  assignmentDependencies,
  RuntimeSelectionSchema,
  StructuredWorkerReportSchema,
} from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { isToolCache } from "../apps/server/src/orchestration/tool-caches.js";
import { emptyWorkflow, WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";
import { withinScope } from "../apps/server/src/orchestration/workflow-workspace.js";
import { processStartTimeMs } from "../apps/server/src/util/process.js";

describe("workflow policy and evidence", () => {
  it("audits globs without broadening their suffixes or directory boundaries", () => {
    expect(withinScope("src/main.ts", ["src/*.ts"])).toBe(true);
    expect(withinScope("src/mainXts", ["src/*.ts"])).toBe(false);
    expect(withinScope("src/main.js", ["src/*.ts"])).toBe(false);
    expect(withinScope("src/nested/main.ts", ["src/*.ts"])).toBe(false);
    expect(withinScope("src/nested/main.ts", ["src/**/*.ts"])).toBe(true);
    expect(withinScope("src/main.ts", ["src/**/*.ts"])).toBe(true);
    expect(withinScope("source/file.ts", ["src"])).toBe(false);
  });
  it("recognizes regenerable tool caches but not project files", () => {
    expect(isToolCache("__pycache__/temperature.cpython-314.pyc")).toBe(true);
    expect(isToolCache("pkg/__pycache__/x.pyc")).toBe(true);
    expect(isToolCache(".pytest_cache/v/cache/lastfailed")).toBe(true);
    expect(isToolCache("src/.DS_Store")).toBe(true);
    expect(isToolCache("temperature.py")).toBe(false);
    expect(isToolCache("my__pycache__notes.md")).toBe(false);
    expect(isToolCache("docs/pycache.md")).toBe(false);
  });
  it("preserves structured blocked reports and rejects mixed narrative", () => {
    const report = StructuredWorkerReportSchema.parse(
      JSON.parse(
        '{"outcome":"blocked","summary":"Need input {from user}","checks":[],"blockers":[{"kind":"input","detail":"Confirm API contract"}]}',
      ),
    );
    expect(report.outcome).toBe("blocked");
    expect(report.blockers).toEqual([{ kind: "input", detail: "Confirm API contract" }]);
    expect(() => JSON.parse('Report follows: {"outcome":"done","summary":"one"}')).toThrow();
  });
  it("uses a stable native process identity between inspections", async () => {
    const first = processStartTimeMs(process.pid);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(processStartTimeMs(process.pid)).toBe(first);
  });
  it("preserves superseded work and makes dependencies follow verified repairs", () => {
    const store = new WorkflowStore(null as never);
    const state = emptyWorkflow();
    state.approved = true;
    state.plan = [
      { id: "build", title: "Build result", status: "pending", dependsOn: [], outcome: null },
      { id: "ship", title: "Ship it", status: "pending", dependsOn: ["build"], outcome: null },
    ];
    const selection = RuntimeSelectionSchema.parse({ runtime: "codex" });
    const pool = new Map([["agent", selection]]);
    const assignment = (id: string, stepIds: string[]) => ({
      id,
      objective: id,
      stepIds,
      agentId: "agent",
      scope: [id],
      successCriteria: ["Works"],
    });
    store.addWorkers(
      state,
      [assignment("base", ["build"]), assignment("dependent", ["ship"])],
      pool,
    );
    state.workers[0]!.dispatchState = "failed";
    store.addWorkers(
      state,
      [{ ...assignment("repair", ["build"]), supersedesAssignmentId: "base" }],
      pool,
    );
    expect(state.workers[0]!.reviewState).toBe("superseded");
    expect(state.workers).toHaveLength(3);
    expect(store.readyWorkers(state).map((worker) => worker.input.id)).toEqual(["repair"]);
    expect(assignmentDependencies(state.plan, state.workers).get("dependent")).toEqual(["repair"]);
    state.workers[2]!.dispatchState = "completed";
    state.workers[2]!.integrationState = "verified";
    state.plan[0]!.status = "completed";
    expect(store.readyWorkers(state).map((worker) => worker.input.id)).toEqual(["dependent"]);
  });
  it("reports workers that only wait for the lead to sign off a reported step", () => {
    const store = new WorkflowStore(null as never);
    const state = emptyWorkflow();
    state.approved = true;
    state.plan = [
      { id: "inspect", title: "Inspect", status: "reported", dependsOn: [], outcome: "done" },
      { id: "build", title: "Build", status: "pending", dependsOn: ["inspect"], outcome: null },
    ];
    const pool = new Map([["agent", RuntimeSelectionSchema.parse({ runtime: "opencode" })]]);
    store.addWorkers(
      state,
      [
        {
          id: "impl",
          objective: "Build it",
          stepIds: ["build"],
          agentId: "agent",
          scope: ["src"],
          successCriteria: ["Works"],
        },
      ],
      pool,
    );
    expect(store.readyWorkers(state)).toEqual([]);
    expect(store.waitingOnLeadReview(state)).toBe(true);
    state.plan[0]!.status = "completed";
    expect(store.waitingOnLeadReview(state)).toBe(false);
    expect(store.readyWorkers(state).map((worker) => worker.input.id)).toEqual(["impl"]);
  });
});
