import { LeadCommandSchema, LeadStepSchema } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import {
  describeLeadAnswer,
  dropInapplicable,
  leadAnswerSchema,
  normalizeLeadAnswer,
  parseLeadAnswer,
} from "../apps/server/src/orchestration/lead-answer-schema.js";

/** Codex strict mode rejects any object whose `required` omits a property (seen live). */
function assertStrict(schema: unknown, path = "$"): void {
  if (!schema || typeof schema !== "object") return;
  const node = schema as Record<string, unknown>;
  if (node.type === "object") {
    const keys = Object.keys(node.properties as object);
    expect(node.required, path).toEqual(keys);
    expect(node.additionalProperties, path).toBe(false);
  }
  for (const [key, value] of Object.entries(node))
    if (Array.isArray(value)) {
      for (const [i, entry] of value.entries()) assertStrict(entry, `${path}.${key}[${i}]`);
    } else assertStrict(value, `${path}.${key}`);
}

describe("lead answer schema", () => {
  it("offers only the given actions and satisfies strict mode at every level", () => {
    const schema = leadAnswerSchema(["assess_step", "request_human"]);
    const properties = schema.properties as Record<string, { enum?: string[] }>;
    expect(properties.action!.enum).toEqual(["assess_step", "request_human"]);
    assertStrict(schema);
  });

  it("exposes Chat outcomes only while handling inbox messages", () => {
    const review = leadAnswerSchema(["review_result"]);
    expect(review.properties).not.toHaveProperty("messageOutcomes");
    expect(review.required).not.toContain("messageOutcomes");
    const messages = leadAnswerSchema(["reply", "update_plan", "request_human"], true);
    expect(messages.properties).toHaveProperty("messageOutcomes");
    expect(messages.required).toContain("messageOutcomes");
    assertStrict(messages);
  });

  it("turns a strict-mode answer into a valid Kith command", () => {
    const answer = {
      id: "d1",
      action: "propose_work",
      reason: "Small plan",
      plan: [
        {
          id: "a",
          title: "Build",
          dependsOn: [],
          status: "pending",
          outcome: null,
        },
      ],
      // Strict mode sends every field: an unused one is null.
      request: [{ id: "r1", part: "Build it", steps: ["a"], notDoneMessageId: null }],
      assignments: null,
      stepId: null,
      assignmentId: null,
      verdict: null,
      criteria: null,
    };
    const command = normalizeLeadAnswer(answer) as Record<string, unknown>;
    expect(command.assignments).toEqual([]);
    expect(command.stepId).toBeUndefined();
    expect((command.plan as Array<{ outcome: unknown }>)[0]!.outcome).toBeNull();
    const parsed = LeadCommandSchema.safeParse({
      ...command,
      protocolVersion: 1,
      generation: 1,
      expectedRevision: 0,
    });
    expect(parsed.success).toBe(true);
  });

  it("drops null optional assignment fields and empty step lists", () => {
    const command = normalizeLeadAnswer({
      id: "d2",
      action: "request_assignments",
      reason: "Delegate",
      assignments: [
        {
          id: "w1",
          objective: "Do it",
          agentId: "agent",
          scope: ["src"],
          stepIds: [],
          supersedesAssignmentId: null,
          successCriteria: ["Works"],
        },
      ],
    }) as { assignments: Array<Record<string, unknown>> };
    expect(command.assignments[0]).not.toHaveProperty("supersedesAssignmentId");
    expect(command.assignments[0]).not.toHaveProperty("stepIds");
  });

  it("accepts the live Codex answer that filled criteria on assess_step", () => {
    // Verbatim shape from a live run: a correct assess_step that also filled `criteria`.
    const live = JSON.stringify({
      id: "assess-implement",
      action: "assess_step",
      reason: "Accepting this implementation step.",
      plan: null,
      assignments: null,
      stepId: "implement",
      assignmentId: null,
      verdict: "accept",
      criteria: [
        {
          criterion: "Use only the standard library",
          outcome: "met",
          evidence: ["imports"],
          reason: "ok",
        },
      ],
    });
    const parsed = LeadCommandSchema.safeParse({
      ...(parseLeadAnswer(live) as object),
      protocolVersion: 1,
      generation: 1,
      expectedRevision: 0,
    });
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data).not.toHaveProperty("criteria");
  });
  it("reads the final message, including a fenced JSON block, and rejects prose", () => {
    expect(
      parseLeadAnswer('```json\n{"id":"x","action":"request_human","reason":"r"}\n```'),
    ).toMatchObject({ action: "request_human" });
    expect(parseLeadAnswer("I think we should continue.")).toBeNull();
  });
});

describe("describeLeadAnswer", () => {
  it("shows a plan as numbered steps with their order, not JSON", () => {
    const text = describeLeadAnswer({
      action: "propose_work",
      reason: "Three suites are independent.",
      plan: [
        { id: "a", title: "Wolf tests", dependsOn: [] },
        { id: "b", title: "Inventory tests", dependsOn: [] },
        { id: "c", title: "Register suites", dependsOn: ["a", "b"] },
      ],
    });
    expect(text).toBe(
      "Three suites are independent.\n\nPlan:\n1. Wolf tests\n2. Inventory tests\n3. Register suites (after step 1, 2)",
    );
    expect(text).not.toContain("{");
  });
  it("describes criteria outcomes and the action", () => {
    const text = describeLeadAnswer({
      action: "propose_complete",
      reason: "All done.",
      criteria: [{ criterion: "Tests pass", outcome: "met", reason: "Suite passed" }],
    });
    expect(text).toContain("The task looks complete.");
    expect(text).toContain("✓ Tests pass — Suite passed");
  });
});

describe("a step's page section", () => {
  const stepOf = (schema: Record<string, unknown>) => {
    const plan = (schema.properties as Record<string, { anyOf: Array<{ items?: unknown }> }>).plan!;
    return plan.anyOf[0]!.items as { properties: Record<string, unknown> };
  };

  it("is offered in the strict schema only for a task that started from a page", () => {
    expect(stepOf(leadAnswerSchema(["propose_work"])).properties).not.toHaveProperty("pageSection");
    const linked = leadAnswerSchema(["propose_work"], false, true);
    expect(stepOf(linked).properties).toHaveProperty("pageSection");
    assertStrict(linked);
  });

  const command = (pageSection: unknown) =>
    LeadCommandSchema.safeParse({
      ...(normalizeLeadAnswer({
        id: "d1",
        action: "propose_work",
        reason: "Plan",
        plan: [
          {
            id: "a",
            title: "Build the trials table",
            details: null,
            dependsOn: [],
            status: "pending",
            outcome: null,
            scope: ["src"],
            agent: null,
            pageSection,
          },
        ],
        request: [{ id: "r1", part: "Build it", steps: ["a"], notDoneMessageId: null }],
      }) as object),
      protocolVersion: 1,
      generation: 1,
      expectedRevision: 0,
    });

  it("is kept as a section id, dropped when null; the contract refuses others", () => {
    const named = command("trials");
    expect(named.success, JSON.stringify(named.error?.issues)).toBe(true);
    expect((named.data as { plan: Array<{ pageSection?: string }> }).plan[0]!.pageSection).toBe(
      "trials",
    );
    const none = command(null);
    expect(none.success).toBe(true);
    expect((none.data as { plan: Array<object> }).plan[0]).not.toHaveProperty("pageSection");
    // The contract itself refuses one that is not a section id (Kith drops it first: below).
    const raw = (pageSection: string) =>
      LeadStepSchema.safeParse({ id: "a", title: "T", pageSection }).success;
    expect(raw("trials")).toBe(true);
    expect(raw("Trials and errors")).toBe(false);
    expect(raw("a".repeat(65))).toBe(false);
  });
});

describe("a step's page section that is not a section id", () => {
  const answer = (pageSection: unknown) => ({
    id: "d1",
    action: "propose_work",
    reason: "Plan",
    plan: [
      {
        id: "a",
        title: "Train",
        dependsOn: [],
        status: "pending",
        outcome: null,
        pageSection,
      },
    ],
    request: [{ id: "r1", part: "Train it", steps: ["a"] }],
  });
  const valid = (value: unknown) =>
    LeadCommandSchema.safeParse({
      ...(value as object),
      protocolVersion: 1,
      generation: 1,
      expectedRevision: 0,
    });

  it("is dropped, never failing the answer, on the output-schema and the command path", () => {
    for (const bad of ["Training plan", "#trials", 7, "a".repeat(65)]) {
      for (const cleaned of [
        normalizeLeadAnswer(answer(bad)),
        dropInapplicable(answer(bad)),
        parseLeadAnswer(JSON.stringify(answer(bad))),
      ]) {
        const parsed = valid(cleaned);
        expect(parsed.success, `${String(bad)}: ${JSON.stringify(parsed.error?.issues)}`).toBe(
          true,
        );
        expect((parsed.data as { plan: object[] }).plan[0]).not.toHaveProperty("pageSection");
      }
    }
  });

  it("is dropped when it names a section the task was not given", () => {
    const given = ["prep", "trials"];
    expect(
      (
        valid(dropInapplicable(answer("report"), given)).data as {
          plan: object[];
        }
      ).plan[0],
    ).not.toHaveProperty("pageSection");
    expect(
      (
        valid(dropInapplicable(answer("trials"), given)).data as {
          plan: Array<{ pageSection?: string }>;
        }
      ).plan[0]!.pageSection,
    ).toBe("trials");
    // Not known (no page link): only the id's form is checked.
    expect(
      (
        valid(dropInapplicable(answer("report"), null)).data as {
          plan: Array<{ pageSection?: string }>;
        }
      ).plan[0]!.pageSection,
    ).toBe("report");
  });

  it("keeps a valid one", () => {
    const parsed = valid(dropInapplicable(answer("trials")));
    expect((parsed.data as { plan: Array<{ pageSection?: string }> }).plan[0]!.pageSection).toBe(
      "trials",
    );
  });

  it("startOver belongs to review_result and repair only", () => {
    const envelope = { protocolVersion: 1, generation: 1, expectedRevision: 1 };
    const repair = { ...envelope, id: "d", action: "repair", reason: "again" };
    const reply = { ...envelope, id: "d", action: "reply", reason: "ok", message: "hi" };
    expect(LeadCommandSchema.safeParse({ ...repair, startOver: true }).success).toBe(true);
    expect(LeadCommandSchema.safeParse({ ...reply, startOver: true }).success).toBe(false);
    expect(dropInapplicable({ ...reply, startOver: true })).not.toHaveProperty("startOver");
    expect(dropInapplicable({ ...repair, startOver: true })).toHaveProperty("startOver", true);
  });
});
