import { describe, expect, it } from "vitest";
import { checkRunPurpose } from "./checkRunLabel.js";

const lead = {
  assignments: [{ input: { id: "a1", stepIds: ["s2"] } }],
  workflow: { plan: [{ id: "s1" }, { id: "s2" }], verification: { runIds: ["final-1"] } },
} as never;

describe("checkRunPurpose", () => {
  it("names the final check and the worker checks", () => {
    expect(checkRunPurpose({ id: "final-1", assignmentId: null }, lead)).toEqual({
      final: true,
      label: "final check before finishing",
    });
    expect(checkRunPurpose({ id: "r2", assignmentId: "a1" }, lead).label).toBe(
      "after merging step 2",
    );
    expect(checkRunPurpose({ id: "r3", assignmentId: "x" }, lead).label).toBe(
      "after merging a worker's result",
    );
    expect(checkRunPurpose({ id: "r4", assignmentId: null }, lead).label).toBe("on the task");
  });
});
