import {
  heldStepIds,
  LeadCommandSchema,
  type LeadQuestion,
  LeadQuestionInputSchema,
  waitsLabel,
} from "@kith/contracts";
import { describe, expect, it } from "vitest";
import {
  leadAnswerSchema,
  normalizeLeadAnswer,
} from "../apps/server/src/orchestration/lead-answer-schema.js";

const options = [{ label: "A" }, { label: "B" }];
const base = {
  id: "q1",
  text: "Which?",
  options,
  suggested: null as number | null,
};

function question(over: Partial<LeadQuestion>): LeadQuestion {
  return {
    id: "d1:q1",
    ref: "q1",
    text: "Which?",
    options: [],
    suggested: null,
    waits: "plan",
    decisionId: "d1",
    askedAt: "2026-11-27T00:00:00.000Z",
    status: "open",
    ...over,
  };
}
const plan = [
  { id: "s1", status: "pending" as const },
  { id: "s2", status: "pending" as const },
  { id: "s3", status: "completed" as const },
];

describe("lead questions contract", () => {
  it("a question with waits nothing needs a suggestion", () => {
    expect(LeadQuestionInputSchema.safeParse({ ...base, waits: "nothing" }).success).toBe(false);
    expect(
      LeadQuestionInputSchema.safeParse({
        ...base,
        suggested: 0,
        waits: "nothing",
      }).success,
    ).toBe(true);
  });

  it("suggested must name an option", () => {
    expect(
      LeadQuestionInputSchema.safeParse({
        ...base,
        suggested: 2,
        waits: "plan",
      }).success,
    ).toBe(false);
  });

  it("questions and settled apply only to plan actions", () => {
    const result = LeadCommandSchema.safeParse({
      protocolVersion: 1,
      id: "d1",
      generation: 1,
      expectedRevision: 0,
      reason: "r",
      action: "reply",
      message: "x",
      questions: [{ ...base, waits: "plan" }],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toContain(
      "questions is not applicable to reply.",
    );
  });

  it("heldStepIds holds the plan, named steps, or nothing", () => {
    expect(heldStepIds([question({ waits: "plan" })], plan)).toEqual(new Set(["s1", "s2"]));
    expect(heldStepIds([question({ waits: ["s2"] })], plan)).toEqual(new Set(["s2"]));
    expect(heldStepIds([question({ waits: "nothing" })], plan).size).toBe(0);
    expect(heldStepIds([question({ waits: "plan", status: "handled" })], plan).size).toBe(0);
    expect(heldStepIds(undefined, plan).size).toBe(0);
  });

  it("waitsLabel", () => {
    const steps = [{ id: "s1" }, { id: "s2" }, { id: "s3" }];
    expect(waitsLabel({ waits: "plan" }, steps)).toBe("the whole plan");
    expect(waitsLabel({ waits: ["s2"] }, steps)).toBe("step 2 only");
    expect(waitsLabel({ waits: ["s1", "s2"] }, steps)).toBe("steps 1 and 2");
    expect(waitsLabel({ waits: ["s1", "s2", "s3"] }, steps)).toBe("steps 1, 2 and 3");
    expect(waitsLabel({ waits: ["s3", "s2"] }, steps)).toBe("steps 2 and 3");
    expect(waitsLabel({ waits: ["s2", "s2"] }, steps)).toBe("step 2 only");
    expect(waitsLabel({ waits: ["s3", "s1", "s3", "s2"] }, steps)).toBe("steps 1, 2 and 3");
    const none = "nothing (the lead goes on with the suggested answer)";
    expect(waitsLabel({ waits: ["gone"] }, steps)).toBe(none);
    expect(waitsLabel({ waits: "nothing" }, steps)).toBe(none);
  });

  it("the strict lead schema offers questions and settled", () => {
    const schema = leadAnswerSchema(["propose_work"], false, true) as {
      properties: Record<string, unknown>;
    };
    expect(schema.properties.questions).toBeDefined();
    expect(schema.properties.settled).toBeDefined();
    const out = normalizeLeadAnswer({
      action: "propose_work",
      questions: [{ ...base, pageQuestion: null }],
    }) as { questions: Array<Record<string, unknown>> };
    expect(out.questions[0]).toHaveProperty("suggested", null);
    expect(out.questions[0]).not.toHaveProperty("pageQuestion");
  });
});
