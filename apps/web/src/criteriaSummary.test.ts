import { describe, expect, it } from "vitest";
import { criteriaSummary } from "./criteriaSummary.js";

const workflow = (criteria: Array<{ criterion: string; outcome: string }>) =>
  ({ criteria: criteria.map((entry) => ({ ...entry, evidence: [], reason: "" })) }) as never;

describe("criteriaSummary", () => {
  it("reads 'judged by the lead' as done, not as a failure", () => {
    const summary = criteriaSummary(
      workflow([
        { criterion: "A", outcome: "unverified" },
        { criterion: "B", outcome: "unverified" },
      ]),
    )!;
    expect(summary.title).toBe("Done · the lead judged both criteria met");
    expect(summary.tone).toBe("neutral");
    expect(summary.badge).toBe("Not checked by Kith");
  });

  it("names the overall result when the task had no criteria", () => {
    expect(
      criteriaSummary(workflow([{ criterion: "Overall result", outcome: "unverified" }]))!.title,
    ).toBe("Done · the lead judged the task complete");
    expect(
      criteriaSummary(workflow([{ criterion: "The task objective", outcome: "met" }]))!.title,
    ).toBe("Done · the task is complete");
  });

  it("keeps real problems loud", () => {
    const summary = criteriaSummary(
      workflow([
        { criterion: "A", outcome: "met" },
        { criterion: "B", outcome: "unmet" },
      ]),
    )!;
    expect(summary.title).toBe("Lead finished · 1 of 2 criteria met");
    expect(summary.tone).toBe("warn");
  });

  it("all met with checks", () => {
    expect(
      criteriaSummary(
        workflow([
          { criterion: "A", outcome: "met" },
          { criterion: "B", outcome: "met" },
        ]),
      )!.title,
    ).toBe("Done · both acceptance criteria met");
  });
});
