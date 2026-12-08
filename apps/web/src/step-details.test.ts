import { EnginePolicySchema, type EventEnvelope } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { LeadContext } from "./api.js";
import { duration } from "./components/ActionRow.js";
import { StepDetails, splitOutcome } from "./components/StepDetails.js";
import { looksLikePath } from "./readable.js";
import { workerActions } from "./workerActions.js";

describe("splitOutcome", () => {
  it("splits the notes Kith appended to a step, keeping multi-line text together", () => {
    const notes = splitOutcome(
      "\nRepair instructions: Start fresh.\nCover damage.\nRepair instructions: Retry again.\nwolf-work: Wrote tests/test_wolf.gd\nAssessment: Looks good.",
      ["wolf-work"],
    );
    expect(notes.map((note) => note.label)).toEqual([
      "Lead's instructions for a new attempt",
      "Lead's instructions for a new attempt",
      "Worker result",
      "Lead's assessment",
    ]);
    expect(notes[0]!.text).toBe("Start fresh.\nCover damage.");
    expect(notes[2]!.text).toBe("Wrote tests/test_wolf.gd");
  });
  it("keeps a plain report as a single result", () => {
    expect(splitOutcome("Did the work.\npassed: npm test", [])).toEqual([
      { label: "Result", lead: false, text: "Did the work.\npassed: npm test" },
    ]);
  });
});

describe("looksLikePath", () => {
  it("keeps file paths and drops sentences", () => {
    expect(looksLikePath("tests/test_wolf.gd")).toBe(true);
    expect(looksLikePath("README.md")).toBe(true);
    expect(looksLikePath("output/pdf/")).toBe(true);
    expect(looksLikePath("Produce multiple visually distinct resume layouts as PDFs")).toBe(false);
    expect(looksLikePath("notes")).toBe(false);
  });
});

describe("step details for a working step", () => {
  it("shows the goal and done-when first, and folds the files in scope", () => {
    const step = {
      id: "s1",
      title: "Namespace the fixture",
      dependsOn: [],
      status: "running",
      outcome: null,
      scope: ["crates/a.rs", "crates/b.rs", "crates/c.rs"],
    };
    const lead = {
      run: { taskId: "t", policy: EnginePolicySchema.parse({ leadAgentId: "lead" }) },
      assignments: [
        {
          input: {
            id: "w1",
            objective: "Move the fixture into its own module.",
            agentId: "codex",
            stepIds: ["s1"],
            successCriteria: ["Tests import the new module", "cargo test passes"],
          },
          dispatchState: "running",
          reviewState: "pending",
          integrationState: "pending",
          attemptId: "att-1",
          attemptFailures: [],
          report: null,
          startedAt: null,
        },
      ],
    } as unknown as LeadContext;
    const html = renderToStaticMarkup(
      createElement(StepDetails, {
        step: step as never,
        number: 1,
        stage: 1,
        total: 3,
        lead,
        agents: [],
        status: { label: "Working", tone: "badge-info" },
        onClose: () => {},
      }),
    );
    expect(html).toContain("Goal");
    expect(html).toContain("Move the fixture into its own module.");
    expect(html).toContain("Done when");
    expect(html).toContain("cargo test passes");
    expect(html).toContain("What the worker did");
    expect(html).toContain("Files in scope · 3");
    expect(html.indexOf("Goal")).toBeLessThan(html.indexOf("Files in scope"));
  });
});

describe("a worker action's timing", () => {
  it("records when a command finished, for its duration", () => {
    const envelope = (id: string, timestamp: string, event: Record<string, unknown>) =>
      ({ id, attemptId: "a", timestamp, payload: { event } }) as unknown as EventEnvelope;
    const [action] = workerActions(
      [
        envelope("1", "2026-11-19T10:00:00.000Z", {
          type: "tool.started",
          callId: "c",
          payload: { name: "Bash", input: { command: "cargo test" } },
        }),
        envelope("2", "2026-11-19T10:01:12.000Z", {
          type: "tool.completed",
          callId: "c",
          payload: { name: "Bash", output: "error", exitCode: 101 },
        }),
      ],
      "a",
    );
    expect(action).toMatchObject({ target: "cargo test", status: "failed", exitCode: 101 });
    expect(duration(action!.at, action!.endedAt)).toBe("1m 12s");
  });
});

describe("pi's worker actions", () => {
  it("shows the command pi ran (pi sends its tool input as args)", () => {
    const envelope = (id: string, event: Record<string, unknown>) =>
      ({
        id,
        attemptId: "a",
        timestamp: "2026-11-20T10:00:00.000Z",
        payload: { event },
      }) as unknown as EventEnvelope;
    const [ran, read] = workerActions(
      [
        envelope("1", {
          type: "tool.started",
          callId: "c1",
          tool: "command",
          payload: { name: "bash", args: { command: "sed -n '1,60p' README.md" } },
        }),
        envelope("2", {
          type: "tool.started",
          callId: "c2",
          tool: "read",
          payload: { name: "read", args: { path: "scripts/ui/hud.gd" } },
        }),
      ],
      "a",
    );
    expect(ran?.target).toBe("sed -n '1,60p' README.md");
    expect(read?.target).toBe("scripts/ui/hud.gd");
  });
});

describe("choosing an attempt to show", () => {
  const attempt = (id: string, agentId: string, model: string, extra: Record<string, unknown>) => ({
    input: { id, objective: "Show the mana drain.", agentId, stepIds: ["s3"], successCriteria: [] },
    selection: { model },
    reviewState: "pending",
    integrationState: "pending",
    attemptId: `att-${id}`,
    attemptFailures: [],
    report: null,
    startedAt: null,
    ...extra,
  });
  const render = (assignments: unknown[]) =>
    renderToStaticMarkup(
      createElement(StepDetails, {
        step: {
          id: "s3",
          title: "Mana drain",
          dependsOn: [],
          status: "running",
          outcome: null,
        } as never,
        number: 3,
        stage: 1,
        total: 5,
        lead: {
          run: { taskId: "t", policy: EnginePolicySchema.parse({ leadAgentId: "lead" }) },
          assignments,
        } as unknown as LeadContext,
        agents: [
          { id: "oc", name: "OpenCode" },
          { id: "pi", name: "pi" },
        ] as never,
        status: { label: "Working", tone: "badge-info" },
        onClose: () => {},
      }),
    );

  it("offers every attempt, newest first, with the current one shown", () => {
    const html = render([
      attempt("as3", "oc", "deepseek-v4.1-flash", {
        dispatchState: "completed",
        reviewState: "superseded",
      }),
      attempt("s3-repair-2", "pi", "Qwen3.8-27B", { dispatchState: "running" }),
    ]);
    expect(html).toContain('aria-label="Attempt to show"');
    const current = html.indexOf("Attempt 2 · pi · Qwen3.8-27B");
    const earlier = html.indexOf("Attempt 1 · OpenCode · deepseek-v4.1-flash");
    expect(current).toBeGreaterThan(-1);
    expect(earlier).toBeGreaterThan(current);
    expect(html).toContain("(current)");
    expect(html).not.toContain("Showing an earlier attempt");
  });

  it("has no picker when the step had one attempt", () => {
    const html = render([
      attempt("as3", "oc", "deepseek-v4.1-flash", { dispatchState: "running" }),
    ]);
    expect(html).not.toContain('aria-label="Attempt to show"');
  });
});
