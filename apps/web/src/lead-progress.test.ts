import type { ProjectAgent } from "@kith/contracts";
import { EnginePolicySchema } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { LeadContext } from "./api.js";
import { LeadSubtasks } from "./components/LeadSubtasks.js";
import { LeadPlanHistory, leadPhaseLabel } from "./components/LeadTaskPanel.js";
import { WorkflowProgress } from "./components/WorkflowProgress.js";
import { projectedEntries, serverItems } from "./projectedTimeline.fixture.js";

function context(): LeadContext {
  return {
    run: {
      taskId: "task",
      policy: EnginePolicySchema.parse({ leadAgentId: "lead" }),
      phase: "waiting_workers",
      revision: 1,
      generation: 1,
    },
    decisions: [
      {
        decision: {
          protocolVersion: 1,
          id: "decision",
          generation: 1,
          expectedRevision: 0,
          action: "request_assignments",
          reason: "Storage must exist before CLI implementation.",
          assignments: [],
        },
        revision: 1,
        approval: "approved",
      },
    ],
    assignments: ["Storage", "CLI"].map((objective, index) => ({
      input: {
        id: String(index),
        objective,
        agentId: "worker",
        scope: ["todo.py"],
        stepIds: [objective.toLowerCase()],
        successCriteria: ["Tests pass"],
      },
      dispatchState: index ? "queued" : "completed",
      reviewState: "reported",
      integrationState: "pending",
      attemptId: null,
      attemptedAgentIds: [],
      attemptFailures: [],
      agentSwitches: [],
      fallbackTried: [],
      fallbackExhausted: null,
      worktreePath: null,
      branch: null,
      report: null,
      startedAt: null,
      finishedAt: null,
    })),
    permissionChanges: [],
    turnLevels: [],
    active: true,
    moving: true,
  };
}

/** The workers' view with the plan their order comes from: CLI's step depends on Storage's. */
function subtasks(lead: LeadContext, storage = "pending"): string {
  const plan = [
    { id: "storage", title: "Storage", dependsOn: [], status: storage, outcome: null },
    { id: "cli", title: "CLI", dependsOn: ["storage"], status: "pending", outcome: null },
  ];
  return renderToStaticMarkup(
    createElement(LeadSubtasks, {
      lead: { ...lead, workflow: { plan } as unknown as LeadContext["workflow"] },
      agents: [],
      events: [],
    }),
  );
}

describe("lead plan and progress", () => {
  it("does not count a worker report as integrated completion or show dependent work as ready", () => {
    const html = renderToStaticMarkup(
      createElement(LeadPlanHistory, { lead: context(), agents: [], events: [] }),
    );
    expect(html).toContain("0/2 completed");
    expect(html).toContain("Integrating: Storage");
    expect(subtasks(context())).toContain("CLI — waiting for Storage");
    expect(html).toContain("Storage must exist before CLI implementation.");
    expect(html).toContain("no automatic lead reassessment runs yet");
  });
  it("shows integrated progress and the next ready assignment", () => {
    const lead = context();
    lead.assignments[0]!.integrationState = "verified";
    const html = renderToStaticMarkup(
      createElement(LeadPlanHistory, { lead, agents: [], events: [] }),
    );
    expect(html).toContain("1/2 completed");
    expect(html).toContain("Ready");
    expect(subtasks(lead, "completed")).not.toContain("CLI — waiting for Storage");
  });
  it("cleans a folder a later attempt adopted only through that attempt", () => {
    const lead = context();
    lead.run.phase = "awaiting_review";
    lead.active = false;
    for (const assignment of lead.assignments) {
      assignment.worktreePath = "/kith/worker";
      assignment.input.stepIds = ["storage"];
    }
    const html = renderToStaticMarkup(
      createElement(LeadSubtasks, {
        lead,
        agents: [],
        events: [],
        onCleanupWorker: () => {},
      }),
    );
    expect(html).toContain("Folder continues in 1.");
    expect(html.match(/Clean up worker workspace/g)).toHaveLength(1);
  });
  it("labels interrupted work and retains prior decisions", () => {
    const lead = context();
    lead.run.phase = "paused";
    lead.active = false;
    lead.assignments[0]!.dispatchState = "blocked";
    lead.decisions.push({
      ...lead.decisions[0]!,
      decision: {
        ...lead.decisions[0]!.decision,
        id: "replacement",
        reason: "Keep the partial implementation.",
      },
      revision: 2,
    });
    const html = renderToStaticMarkup(
      createElement(LeadPlanHistory, { lead, agents: [], events: [] }),
    );
    expect(html).toContain("After resume: Storage");
    expect(html).toContain("Interrupted · resume needed");
    expect(html).toContain("Earlier decisions (1)");
    expect(html).toContain("Keep the partial implementation.");
    expect(html).toContain("Storage must exist before CLI implementation.");
  });
  it("shows a finished worker's review and integration before marking the step done", () => {
    const lead = context();
    const step = {
      id: "storage",
      title: "Storage",
      dependsOn: [],
      status: "running",
      outcome: null,
    };
    lead.workflow = {
      plan: [step],
      planRevisions: [
        {
          decisionId: "first",
          createdAt: "2026-11-11T00:00:00Z",
          steps: [{ ...step, status: "pending" }],
        },
        { decisionId: "latest", createdAt: "2026-11-12T00:00:00Z", steps: [step] },
      ],
      verification: { status: "not_run", runIds: [] },
      criteria: [],
    } as unknown as LeadContext["workflow"];
    const assignment = lead.assignments[0]!;
    lead.assignments.unshift({
      ...assignment,
      input: { ...assignment.input, id: "old" },
      dispatchState: "running",
      reviewState: "superseded",
    });
    const render = () =>
      renderToStaticMarkup(createElement(LeadPlanHistory, { lead, agents: [], events: [] }));
    assignment.dispatchState = "running";
    expect(render()).toContain('plan-step-badge">Working · retried 1×');
    assignment.dispatchState = "completed";
    const reviewing = render();
    expect(reviewing).toContain('plan-step-badge">Awaiting lead review · retried 1×');
    expect(reviewing).toContain("1 in review or integration");
    expect(reviewing).toContain("0 of 1 steps done");
    expect(reviewing).toContain('Storage<span class="muted small"> Awaiting lead review');
    expect(reviewing).toContain('Storage<span class="muted small"> Planned');
    assignment.reviewState = "accepted";
    expect(render()).toContain('plan-step-badge">Waiting to integrate · retried 1×');
    assignment.integrationState = "integrated";
    expect(render()).toContain('plan-step-badge">Checking integrated changes · retried 1×');
    assignment.integrationState = "verified";
    step.status = "reported";
    expect(render()).toContain('plan-step-badge">Done · being checked · retried 1×');
    step.status = "completed";
    expect(render()).toContain('plan-step-badge">Done · retried 1×');
    expect(render()).toContain("1 of 1 steps done");
  });
  it("shows single-agent plans, independent evidence and revisions without a redundant worker view", () => {
    const lead = context();
    lead.assignments = [];
    lead.workflow = {
      version: 2,
      plan: [
        {
          id: "build",
          title: "Build CLI",
          dependsOn: [],
          status: "reported",
          outcome: "Implemented; checks pending",
        },
      ],
      planRevisions: [
        {
          decisionId: "decision",
          createdAt: "2026-11-11T00:00:00Z",
          steps: [
            { id: "build", title: "Build CLI", dependsOn: [], status: "pending", outcome: null },
          ],
        },
      ],
      workspace: { kind: "project", path: "/project", baseSha: "base", branch: "main" },
      next: "verification",
      // The server's historical decision summary (its "What happened" row comes from that fact).
      lastDecision: {
        action: "assess_step",
        reason: "Reviewed implementation; run independent checks next.",
        at: "2026-11-12T14:00:00Z",
      },
      stepId: "build",
      blocker: null,
      consumedMs: 1000,
      repairs: 0,
      noProgress: 0,
      verification: { status: "skipped", runIds: [], fingerprint: null },
      criteria: [
        {
          criterion: "CLI works",
          outcome: "unverified",
          reason: "No configured command",
          evidence: [],
        },
      ],
      reviewReady: false,
    } as unknown as LeadContext["workflow"];
    const timeline = { items: serverItems({ lead, agents: [], runs: [], messages: [] }) };
    const html = renderToStaticMarkup(
      createElement(LeadPlanHistory, { lead, agents: [], events: [], timeline }),
    );
    expect(html).toContain("Build CLI");
    expect(html).toContain("Done · being checked");
    expect(html).toContain("What happened");
    expect(html).toContain("Lead checked step 1");
    expect(leadPhaseLabel("inspecting", lead.workflow)).toBe("Assessing progress");
    expect(leadPhaseLabel("reviewing", lead.workflow)).toBe("Assessing results");
    expect(html).toContain("Reviewed implementation; run independent checks next.");
    expect(html).toContain("Stage 1");
    expect(html).toContain("No checks configured");
    expect(html).toContain("Plan revisions (1)");
    expect(html).toContain("your project folder");
    expect(html).not.toContain("No worker subtasks yet");
    expect(html).not.toContain("no automatic lead reassessment runs yet");
  });
});

describe("timeline lead verdicts", () => {
  // Captured from a real task: the lead accepted the worker's diff (review_result),
  // then confirmed the integrated step (assess_step). Two decisions, one step.
  function acceptedTwice(): LeadContext {
    const lead = context();
    const decision = (fields: Record<string, unknown>) => ({
      decision: {
        protocolVersion: 1,
        generation: 1,
        expectedRevision: 0,
        assignments: [],
        verdict: "accept",
        ...fields,
      },
      revision: 1,
      approval: "approved",
    });
    lead.decisions = [
      decision({
        id: "review",
        action: "review_result",
        assignmentId: "work",
        reason: "The saved diff implements the change.",
      }),
      decision({
        id: "assess",
        action: "assess_step",
        stepId: "dodge",
        reason: "The accepted implementation is integrated and reported verified.",
      }),
    ] as unknown as LeadContext["decisions"];
    lead.assignments = [
      { input: { id: "work", stepIds: ["dodge"] }, attemptFailures: [] },
    ] as unknown as LeadContext["assignments"];
    lead.workflow = {
      plan: [{ id: "dodge", title: "Dodge", dependsOn: [], status: "done" }],
      criteria: [],
      verification: { status: "passed" },
      lastDecision: null,
    } as unknown as LeadContext["workflow"];
    return lead;
  }
  const decisionTitles = (lead: LeadContext) =>
    projectedEntries({ lead, agents: [], runs: [], messages: [] })
      .filter((entry) => entry.key.startsWith("decision:"))
      .map((entry) => String(entry.title));
  it("labels the diff acceptance and the step confirmation differently", () => {
    const titles = decisionTitles(acceptedTwice());
    expect(titles).toEqual(["Lead accepted step 1's changes", "Lead confirmed step 1 is done"]);
    for (let i = 1; i < titles.length; i++) expect(titles[i]).not.toBe(titles[i - 1]);
  });
  it("words rejections by decision kind too", () => {
    const lead = acceptedTwice();
    for (const entry of lead.decisions) entry.decision.verdict = "reject";
    const titles = decisionTitles(lead);
    expect(titles).toEqual(["Lead asked for changes to step 1", "Lead found step 1 not done yet"]);
  });
});

describe("Plan & progress after a worker switch", () => {
  it("names the agent that took over and the one that ran out", () => {
    const lead = context();
    const agents = [
      { id: "codex", name: "Codex gpt-6", runtime: "codex" },
      { id: "oc", name: "OpenCode big", runtime: "opencode" },
    ] as unknown as ProjectAgent[];
    lead.assignments[0]!.input.agentId = "oc";
    lead.assignments[0]!.dispatchState = "running";
    lead.assignments[0]!.agentSwitches = [
      { from: "codex", to: "oc", at: "2026-01-01T00:00:00Z", resetsAt: null, started: true },
    ];
    lead.assignments[0]!.input.stepIds = ["storage"];
    lead.workflow = {
      plan: [{ id: "storage", title: "Storage", dependsOn: [], status: "running", outcome: null }],
      planRevisions: [],
      criteria: [],
      verification: { status: "not_run" },
      stepId: "storage",
    } as unknown as LeadContext["workflow"];
    const html = renderToStaticMarkup(createElement(WorkflowProgress, { lead, agents }));
    expect(html).toContain("OpenCode big · switched from Codex (login used up)");
  });
});

describe("Plan & progress: a step queued for a work slot", () => {
  /** Step 1 done, step 2 working, step 3 (after step 1) queued: both work slots in use. */
  function render(waits: NonNullable<LeadContext["rightNow"]>["workerWaits"]) {
    const lead = context();
    const base = lead.assignments[0]!;
    lead.assignments = (["completed", "running", "queued"] as const).map((dispatchState, i) => ({
      ...base,
      input: { ...base.input, id: `w${i + 1}`, objective: `Step ${i + 1}`, stepIds: [`s${i + 1}`] },
      dispatchState,
      reviewState: dispatchState === "completed" ? "accepted" : "pending",
      integrationState: dispatchState === "completed" ? "integrated" : "pending",
    })) as LeadContext["assignments"];
    lead.workflow = {
      plan: [
        { id: "s1", title: "One", dependsOn: [], status: "completed", outcome: null },
        { id: "s2", title: "Two", dependsOn: ["s1"], status: "running", outcome: null },
        { id: "s3", title: "Three", dependsOn: ["s1"], status: "pending", outcome: null },
      ],
      planRevisions: [],
      criteria: [],
      verification: { status: "not_run" },
      stepId: null,
    } as unknown as LeadContext["workflow"];
    lead.queueReason = "Waiting: 2 of 2 work sessions in use (Max concurrent work sessions)";
    lead.rightNow = {
      sentence: "1 worker is working on step 2.",
      lead: null,
      active: [],
      limits: [],
      waitingMessages: 0,
      waitingOn: "work session limit",
      ...(waits ? { workerWaits: waits } : {}),
    };
    return renderToStaticMarkup(createElement(WorkflowProgress, { lead }));
  }

  it("shows the worker's own reason with live usage and no finished prerequisite", () => {
    const html = render({
      w3: { kind: "work_slot", label: "Waiting for a work slot", detail: "2 of 2 in use" },
    });
    expect(html).toContain("Waiting for a work slot");
    expect(html).toContain("2 of 2 in use");
    expect(html).not.toContain("Waiting to start");
    expect(html).not.toContain("waits for 1");
  });

  it("names a full account instead of the work slot limit", () => {
    const html = render({
      w3: { kind: "account", label: "Waiting for an account slot", detail: "1 of 1 in use" },
    });
    expect(html).toContain("Waiting for an account slot");
    expect(html).not.toContain("Waiting for a work slot");
  });
});

describe("Plan & progress of a task in the project folder", () => {
  function render(kind: "project" | "isolated") {
    const lead = context();
    lead.workflow = {
      plan: [
        { id: "a", title: "A", dependsOn: [], status: "running", outcome: null },
        { id: "b", title: "B", dependsOn: [], status: "pending", outcome: null },
      ],
      planRevisions: [],
      criteria: [],
      verification: { status: "not_run" },
      stepId: null,
      workspace: { kind, path: "/p" },
    } as unknown as LeadContext["workflow"];
    return renderToStaticMarkup(createElement(WorkflowProgress, { lead }));
  }

  it("says its steps take turns in the folder, not that they run at the same time", () => {
    const html = render("project");
    expect(html).toContain("Steps take turns in your folder");
    expect(html).toContain("· 2 steps, one at a time");
    expect(html).not.toContain("in parallel");
    expect(html).not.toContain("run at the same time");
    const isolated = render("isolated");
    expect(isolated).toContain("· 2 steps in parallel");
    expect(isolated).toContain("Steps in the same stage run at the same time");
  });
});
