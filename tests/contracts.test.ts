import {
  assertTransition,
  CreateTaskInputSchema,
  canTransition,
  EnginePolicySchema,
  ExecutionSettingsSchema,
  HelperAnswerSchema,
  LeadCommandSchema,
  nextTaskStatuses,
  RuntimeSelectionSchema,
} from "@kith/contracts";
import { describe, expect, it } from "vitest";

describe("task state machine", () => {
  it("allows the happy path", () => {
    const path = ["draft", "queued", "preparing", "running", "awaiting_review", "done"] as const;
    for (let index = 0; index < path.length - 1; index += 1) {
      expect(canTransition(path[index]!, path[index + 1]!)).toBe(true);
    }
  });

  it("rejects invalid transitions", () => {
    expect(() => assertTransition("done", "running")).toThrow(/Invalid task transition/);
    expect(canTransition("queued", "awaiting_review")).toBe(false);
    expect(nextTaskStatuses("done")).toEqual([]);
  });
});

describe("contract schemas", () => {
  it("parses task input with defaults", () => {
    const parsed = CreateTaskInputSchema.parse({
      projectId: "p1",
      title: "Do work",
      prompt: "Implement it",
    });
    expect(parsed.priority).toBe(2);
  });

  it("parses runtime selection", () => {
    expect(RuntimeSelectionSchema.parse({ runtime: "codex" })).toEqual({
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    });
  });
});

describe("formatHoldTime", () => {
  it("shows only the time when the reset is today and the day otherwise", async () => {
    const { formatHoldTime } = await import("@kith/contracts");
    const now = new Date(2026, 10, 15, 9, 0);
    expect(formatHoldTime(new Date(2026, 10, 15, 15, 14, 19).toISOString(), now)).toBe("3:14 PM");
    expect(formatHoldTime(new Date(2026, 10, 16, 15, 14, 19).toISOString(), now)).toBe(
      "Nov 16, 3:14 PM",
    );
    expect(formatHoldTime("not a date", now)).toBe("not a date");
  });
});

describe("helper contracts", () => {
  it("EnginePolicy defaults maxHelperAgents to 4 and helperAgents to []", () => {
    expect(EnginePolicySchema.parse({ leadAgentId: "a" })).toMatchObject({
      maxHelperAgents: 4,
      helperAgents: [],
      maxHelperSteps: 30,
      helperHangMinutes: 20,
    });
    const row = {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
    };
    // Omitted, the switch is on exactly when rows are given.
    expect(EnginePolicySchema.parse({ leadAgentId: "a" }).helpersEnabled).toBe(false);
    expect(EnginePolicySchema.parse({ leadAgentId: "a", helperAgents: [row] }).helpersEnabled).toBe(
      true,
    );
    expect(() =>
      EnginePolicySchema.parse({
        leadAgentId: "a",
        helpersEnabled: true,
        helperAgents: [],
      }),
    ).toThrow("Add a helper agent or turn helpers off.");
    expect(
      EnginePolicySchema.parse({
        leadAgentId: "a",
        helpersEnabled: false,
        helperAgents: [row],
      }),
    ).toMatchObject({ helpersEnabled: false, helperAgents: [row] });
    expect(() => EnginePolicySchema.parse({ leadAgentId: "a", maxHelperAgents: 17 })).toThrow();
    expect(() => EnginePolicySchema.parse({ leadAgentId: "a", maxHelperSteps: 4 })).toThrow();
    expect(() => EnginePolicySchema.parse({ leadAgentId: "a", helperHangMinutes: 121 })).toThrow();
  });

  it("HelperAnswerSchema rejects confidence 'certain'", () => {
    const answer = { status: "answered", answer: "Yes.", confidence: "high" };
    expect(HelperAnswerSchema.parse(answer)).toEqual({
      ...answer,
      sources: [],
    });
    expect(() => HelperAnswerSchema.parse({ ...answer, confidence: "certain" })).toThrow();
  });

  it("ExecutionSettings defaults maxLeadWorkerAgents to 2", () => {
    expect(
      ExecutionSettingsSchema.parse({
        memoryReserveMb: 0,
      }),
    ).toMatchObject({ maxLeadWorkerAgents: 2 });
  });
});

it("requires Chat text for a standalone lead reply", () => {
  const decision = {
    protocolVersion: 1,
    id: "reply",
    generation: 1,
    expectedRevision: 0,
    reason: "Answer the question.",
    action: "reply",
  };
  expect(LeadCommandSchema.safeParse({ ...decision, message: "We use unittest." }).success).toBe(
    true,
  );
  expect(LeadCommandSchema.safeParse(decision).error?.issues).toContainEqual(
    expect.objectContaining({ path: ["message"], message: "reply requires message." }),
  );
});
