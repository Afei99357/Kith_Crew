import { describe, expect, it } from "vitest";
import { findLoop, workflowStages, wouldCreateLoop } from "./workflow-order.js";

const items = [
  { taskId: "26", after: [] },
  { taskId: "27", after: ["26"] },
  { taskId: "28", after: ["26"] },
];

describe("workflow order", () => {
  it("workflowStages groups tasks that can run side by side", () => {
    expect(workflowStages(items)).toEqual([["26"], ["27", "28"]]);
    expect(workflowStages([...items.slice(0, 2), { taskId: "28", after: ["26", "27"] }])).toEqual([
      ["26"],
      ["27"],
      ["28"],
    ]);
  });

  it("wouldCreateLoop refuses an edge that closes a cycle", () => {
    expect(wouldCreateLoop(items, "26", "27")).toBe(true);
    expect(wouldCreateLoop(items, "28", "27")).toBe(false);
    expect(wouldCreateLoop(items, "27", "27")).toBe(true);
  });

  it("findLoop still reports the loop path", () => {
    expect(
      findLoop([
        { taskId: "a", after: ["b"] },
        { taskId: "b", after: ["a"] },
      ]),
    ).toEqual(["a", "b", "a"]);
  });
});
