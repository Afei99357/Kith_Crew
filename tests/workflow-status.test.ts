import type { Task, TaskWorkflow } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import {
  workflowBlocker,
  workflowBlockers,
  workflowTaskStatus,
} from "../apps/web/src/workflowStatus.js";

const task = (id: string, title: string, status: string) =>
  ({ id, title, status }) as unknown as Task;
const flow = (state: TaskWorkflow["state"]): TaskWorkflow => ({
  id: "w",
  projectId: "p",
  name: "v1",
  state,
  items: [
    { taskId: "a", after: [] },
    { taskId: "b", after: ["a"] },
  ],
  pausedTaskIds: [],
  createdAt: "",
  updatedAt: "",
});

describe("how a task stands in its workflow", () => {
  it("says what a task waits for, by its Linear key when it has one", () => {
    const tasks = new Map([
      ["a", task("a", "KIT-5: Add --version", "running")],
      ["b", task("b", "KIT-6: Counts", "draft")],
    ]);
    expect(workflowTaskStatus(flow("running"), flow("running").items[1]!, tasks)).toEqual({
      label: "Waiting for KIT-5",
      tone: "muted",
    });
    expect(workflowTaskStatus(flow("draft"), flow("draft").items[1]!, tasks).label).toBe(
      "Not started",
    );
    expect(workflowTaskStatus(flow("running"), flow("running").items[0]!, tasks).label).toBe(
      "Running",
    );
  });

  it.each([
    ["failed", "it failed"],
    ["cancelled", "it was cancelled"],
    ["interrupted", "it stopped"],
    ["needs_attention", "it needs your attention"],
    ["stopped", "it stopped"],
  ])("says plainly when a %s task holds the workflow up", (status, why) => {
    const tasks = new Map([
      ["a", task("a", "alpha", status)],
      ["b", task("b", "beta", "draft")],
    ]);
    const text = `Waiting on "alpha": ${why}. Open it to fix it, or pause the workflow and remove it.`;
    const label = "Blocked";
    for (const state of ["running", "paused"] as const) {
      expect(workflowBlocker(flow(state), flow(state).items[1]!, tasks)).toEqual({
        taskId: "a",
        text,
        label,
        tone: "danger",
      });
      expect(workflowTaskStatus(flow(state), flow(state).items[1]!, tasks)).toEqual({
        label,
        tone: "danger",
        detail: text,
      });
      expect(workflowBlockers(flow(state), tasks)).toEqual([
        { taskId: "a", text, label, tone: "danger" },
      ]);
    }
    // A workflow that has not started, and a task already started, are not held up.
    expect(workflowBlocker(flow("draft"), flow("draft").items[1]!, tasks)).toBeNull();
    expect(workflowBlockers(flow("draft"), tasks)).toEqual([]);
    expect(workflowBlocker(flow("running"), flow("running").items[0]!, tasks)).toBeNull();
  });

  it("asks you to review and merge a task that waits for review", () => {
    const tasks = new Map([
      ["a", task("a", "alpha", "awaiting_review")],
      ["b", task("b", "beta", "draft")],
    ]);
    const text = 'Waiting for you to review and merge "alpha".';
    expect(workflowBlocker(flow("running"), flow("running").items[1]!, tasks)).toEqual({
      taskId: "a",
      text,
      label: "Waiting for merge",
      tone: "warn",
    });
    expect(workflowTaskStatus(flow("running"), flow("running").items[1]!, tasks).label).toBe(
      "Waiting for merge",
    );
  });

  it("asks you to resolve a merge conflict", () => {
    const tasks = new Map([
      ["a", task("a", "alpha", "merge_conflict")],
      ["b", task("b", "beta", "draft")],
    ]);
    expect(workflowBlocker(flow("running"), flow("running").items[1]!, tasks)).toEqual({
      taskId: "a",
      text: 'Waiting for you to resolve the merge conflict in "alpha".',
      label: "Waiting for merge",
      tone: "warn",
    });
  });

  it("asks you to resume a task you paused", () => {
    const tasks = new Map([
      ["a", task("a", "alpha", "interrupted")],
      ["b", task("b", "beta", "draft")],
    ]);
    const workflow = { ...flow("running"), pausedTaskIds: ["a"] };
    expect(workflowBlocker(workflow, workflow.items[1]!, tasks)).toEqual({
      taskId: "a",
      text: `Waiting on "alpha": it's paused. Resume it to continue.`,
      label: "Blocked",
      tone: "warn",
    });
  });

  it("is not held up while what it waits for still runs", () => {
    const tasks = new Map([
      ["a", task("a", "alpha", "running")],
      ["b", task("b", "beta", "draft")],
    ]);
    expect(workflowBlocker(flow("running"), flow("running").items[1]!, tasks)).toBeNull();
    expect(workflowBlockers(flow("running"), tasks)).toEqual([]);
  });

  it("shows a running task paused on your permission as needing you", () => {
    const tasks = new Map([
      ["a", task("a", "alpha", "running")],
      ["b", task("b", "beta", "draft")],
    ]);
    const item = flow("running").items[0]!;
    expect(workflowTaskStatus(flow("running"), item, tasks, new Set(["a"]))).toEqual({
      label: "Needs you",
      tone: "warn",
    });
    expect(workflowTaskStatus(flow("running"), item, tasks, new Set()).label).toBe("Running");
  });

  it("shows a task held back for a free session as waiting, not running", () => {
    const tasks = new Map([
      ["a", task("a", "alpha", "running")],
      ["b", task("b", "beta", "draft")],
    ]);
    const item = flow("running").items[0]!;
    const held = { a: 'Waiting for OpenCode login "work" (at most 1 at once; in use by beta)' };
    expect(workflowTaskStatus(flow("running"), item, tasks, new Set(), held)).toEqual({
      label: 'Waiting for OpenCode login "work"',
      tone: "muted",
    });
    // Needing you wins over waiting for a session.
    expect(workflowTaskStatus(flow("running"), item, tasks, new Set(["a"]), held).label).toBe(
      "Needs you",
    );
  });
});
