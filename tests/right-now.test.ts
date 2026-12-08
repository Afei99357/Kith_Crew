import { EnginePolicySchema, type HelperQuestion, RuntimeSelectionSchema } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { buildRightNow, type RightNowInput } from "../apps/server/src/orchestration/right-now.js";
import type { SlotLimits } from "../apps/server/src/orchestration/session-slots.js";
import type { LeadRun } from "../apps/server/src/orchestration/store.js";
import {
  emptyWorkflow,
  type WorkflowState,
} from "../apps/server/src/orchestration/workflow-store.js";

import { worker } from "./fixtures/history-world.js";

const now = new Date("2026-11-16T12:00:00.000Z");
const claude = RuntimeSelectionSchema.parse({
  runtime: "claude",
  model: "opus",
});
const policy = EnginePolicySchema.parse({
  leadAgentId: "lead",
  maxWallClockMs: 60 * 60_000,
  helperAgents: [
    {
      runtime: "codex",
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    },
  ],
});
const run = (phase: LeadRun["phase"] = "working"): LeadRun => ({
  taskId: "task-1",
  policy,
  phase,
  revision: 1,
  generation: 1,
});
const limits: SlotLimits = {
  maxLeadWorkerAgents: 3,
  loginCap: (key) => (key === "claude:default" ? 2 : null),
  hold: () => null,
  helperCap: () => 4,
};

function helper(id: string, number: number, extra: Partial<HelperQuestion> = {}) {
  return {
    id,
    number,
    question: `Question ${number}?`,
    agentIndex: 0,
    selection: claude,
    status: "waiting",
    waitingReason: null,
    askedAt: "2026-11-16T11:50:00.000Z",
    startedAt: null,
    endedAt: null,
    answer: null,
    askedInDecisionRound: 1,
    usedInStepIds: [],
    attemptId: null,
    askedBy: { role: "lead", planning: true },
    ...extra,
  } as HelperQuestion;
}

function twoStepState(): WorkflowState {
  const state = emptyWorkflow();
  state.approved = true;
  state.consumedMs = 12 * 60_000;
  state.plan = [
    {
      id: "s1",
      title: "First",
      dependsOn: [],
      status: "completed",
      outcome: null,
    },
    {
      id: "s2",
      title: "Second",
      dependsOn: ["s1"],
      status: "pending",
      outcome: null,
    },
  ] as WorkflowState["plan"];
  state.helpers = [
    helper("r1", 1, {
      status: "running",
      startedAt: "2026-11-16T11:58:00.000Z",
      attemptId: "att-r1",
    }),
    helper("r2", 2, {
      waitingReason:
        'Waiting: account full — Claude Code "default" (2 of 2; Max agents per account)',
    }),
  ];
  return state;
}

const leadAskedTwo: RightNowInput = {
  silenceLimitMs: 300_000,
  state: twoStepState(),
  run: run(),
  executions: [
    {
      role: "helper",
      workerId: null,
      helperId: "r1",
      selection: claude,
      started: now.getTime() - 120_000,
    },
  ],
  running: [
    { taskId: "task-1", accountKey: "claude:default", kind: "helper" },
    { taskId: "task-2", accountKey: "claude:default", kind: "agent" },
  ],
  limits,
  accountLabels: () => "Claude Code",
  now,
};

const doneTask: RightNowInput = {
  ...leadAskedTwo,
  run: run("awaiting_review"),
};

describe("buildRightNow", () => {
  it("describes the live lead turn for Chat, including an inbox turn during review", () => {
    const input: RightNowInput = {
      ...leadAskedTwo,
      run: run("awaiting_review"),
      executions: [
        {
          role: "supervisor",
          leadStage: "assess_baseline",
          workerId: null,
          helperId: null,
          selection: claude,
          started: now.getTime(),
        },
      ],
    };
    expect(buildRightNow(input)?.lead?.chatActivity).toBe("Lead is checking the result…");
    expect(buildRightNow({ ...input, messages: [{ status: "reading" }] })?.lead?.chatActivity).toBe(
      "Lead is reading your message…",
    );
    expect(buildRightNow({ ...input, executions: [] })?.lead?.chatActivity).toBeUndefined();
    expect(
      buildRightNow({
        ...input,
        messages: [{ status: "answered" }],
        executions: [{ ...input.executions[0]!, handlingMessages: true }],
      })?.lead?.chatActivity,
    ).toBeUndefined();
    expect(buildRightNow({ ...input, run: run("paused") })?.lead?.chatActivity).toBeUndefined();
    expect(
      buildRightNow({
        ...input,
        executions: [{ ...input.executions[0]!, waitingForUser: true }],
      })?.lead?.chatActivity,
    ).toBeUndefined();
  });

  it("says the lead waits for helper answers before its next step", () => {
    expect(buildRightNow(leadAskedTwo)!.sentence).toBe(
      "The lead is waiting for 2 helper answers before planning step 2.",
    );
  });

  it("shows each limit, marking a full account", () => {
    const rightNow = buildRightNow(leadAskedTwo)!;
    expect(rightNow.limits).toContainEqual({
      label: "Claude Code account",
      value: "2 of 2 · full",
      full: true,
    });
    expect(rightNow.limits).toContainEqual({
      label: "Work sessions available",
      value: "2 of 3",
      full: false,
    });
    expect(rightNow.limits).toContainEqual({
      label: "Helper agents (this task)",
      value: "1 running · 1 waiting · max 4",
      full: false,
    });
    expect(rightNow.limits).toContainEqual({
      label: "Agent work",
      value: "12 of 60 min",
      full: false,
    });
    // The retry limit is the task's, shared by all steps: shown once, next to time.
    expect(rightNow.limits).toContainEqual(
      expect.objectContaining({
        label: "Retries used",
        value: expect.stringMatching(/^\d+ of \d+$/),
      }),
    );
    expect(rightNow.waitingOn).toBe("account full");
  });

  it("shows how long the task has been going next to the agents' working time", () => {
    const started = {
      ...leadAskedTwo,
      state: { ...twoStepState(), startedAt: "2026-11-16T08:48:00.000Z" },
    };
    const labels = buildRightNow(started)!.limits.map((row) => row.label);
    expect(buildRightNow(started)!.limits).toContainEqual({
      label: "Running for",
      value: "3 h 12 min",
      full: false,
    });
    expect(labels.indexOf("Running for")).toBe(labels.indexOf("Agent work") - 1);
    const short = {
      ...leadAskedTwo,
      state: { ...twoStepState(), startedAt: "2026-11-16T11:15:00.000Z" },
    };
    expect(buildRightNow(short)!.limits).toContainEqual(
      expect.objectContaining({ label: "Running for", value: "45 min" }),
    );
    // Not started yet: no row.
    expect(buildRightNow(leadAskedTwo)!.limits.map((row) => row.label)).not.toContain(
      "Running for",
    );
  });

  it("shows helper as off when the task's helper switch is off", () => {
    const off = { ...run(), policy: { ...policy, helpersEnabled: false } };
    expect(buildRightNow({ ...leadAskedTwo, run: off })!.limits).toContainEqual({
      label: "Helper agents (this task)",
      value: "off",
      full: false,
    });
  });

  it("lists the running helper questions with who and for how long", () => {
    expect(buildRightNow(leadAskedTwo)!.active).toEqual([
      {
        kind: "helper",
        label: "Helper 1 (asked by lead (planning)): Question 1?",
        who: "Claude Code · opus",
        sinceMs: 120_000,
      },
    ]);
  });

  it("is null when the task is not active", () => {
    expect(buildRightNow(doneTask)).toBeNull();
  });

  it("names the planning lead", () => {
    const state = emptyWorkflow();
    expect(
      buildRightNow({
        ...leadAskedTwo,
        state,
        executions: [
          {
            role: "supervisor",
            workerId: null,
            helperId: null,
            selection: claude,
            started: now.getTime() - 5_000,
          },
        ],
      })!.sentence,
    ).toBe("The lead is planning.");
  });

  describe("the running lead", () => {
    const lead = (role: "supervisor" | "implementation", state: WorkflowState) =>
      buildRightNow({
        ...leadAskedTwo,
        state,
        executions: [
          {
            role,
            workerId: null,
            helperId: null,
            selection: claude,
            started: now.getTime(),
          },
        ],
      })!.sentence;
    const planned = () => {
      const state = twoStepState();
      state.helpers = [];
      return state;
    };

    it("reviews a worker's result", () => {
      const state = planned();
      state.workers = [
        {
          input: { id: "w1", stepIds: ["s2"] },
          selection: claude,
          dispatchState: "completed",
          reviewState: "pending",
          reviewed: false,
        },
      ] as never;
      expect(lead("supervisor", state)).toBe("The lead is reviewing step 2.");
    });

    it("checks the finished work", () => {
      const state = planned();
      state.plan[1]!.status = "completed";
      expect(lead("supervisor", state)).toBe("The lead is checking the finished work.");
    });

    it("works on a step itself", () => {
      const state = planned();
      state.stepId = "s2";
      expect(lead("implementation", state)).toBe("The lead is working on step 2.");
    });

    it("falls back to working", () => {
      expect(lead("supervisor", planned())).toBe("The lead is working.");
    });
  });

  describe("a step waiting for its long job (no session runs)", () => {
    const job = (id: string, workerId: string) => ({
      id,
      workerId,
      stepId: "s2",
      name: "era5-download",
      command: "python fetch.py",
      folder: "/tmp/job",
      startedAt: "2026-11-16T11:50:00.000Z",
      state: "running" as const,
    });
    const idle = (state: WorkflowState) =>
      buildRightNow({ ...leadAskedTwo, state, executions: [], running: [] })!;

    it("the lead's own step: says so, never that the lead is working", () => {
      const state = twoStepState();
      state.helpers = [];
      state.stepId = "s2";
      state.jobs = [job("job-1", "lead-step:s2")] as WorkflowState["jobs"];
      state.leadWaitingJob = "job-1";
      const read = idle(state);
      expect(read.sentence).toBe(
        'The lead\'s step 2 waits for its job "era5-download"; Kith wakes the lead when it ends.',
      );
      expect(read.lead).toMatchObject({ state: "waiting_job", step: 2, job: "era5-download" });
    });

    it("a worker's step: names the step and the job", () => {
      const state = twoStepState();
      state.helpers = [];
      const waiting = worker("w2", "s2", "agent");
      waiting.dispatchState = "running";
      waiting.waitingJob = "job-2";
      state.workers = [waiting];
      state.jobs = [job("job-2", "w2")] as WorkflowState["jobs"];
      const read = idle(state);
      expect(read.sentence).toBe(
        'Step 2\'s worker waits for its job "era5-download"; Kith wakes it when the job ends.',
      );
      expect(read.lead?.state).toBe("free");
    });

    it("a job that already ended is not waited for", () => {
      const state = twoStepState();
      state.helpers = [];
      state.stepId = "s2";
      state.jobs = [{ ...job("job-1", "lead-step:s2"), state: "exited" }] as WorkflowState["jobs"];
      state.leadWaitingJob = "job-1";
      expect(idle(state).lead?.state).toBe("free");
    });
  });

  it("says which steps workers are working on", () => {
    const state = twoStepState();
    state.helpers = [];
    state.plan.push({
      id: "s3",
      title: "Third",
      dependsOn: ["s1"],
      status: "pending",
      outcome: null,
    } as never);
    state.workers = [
      { input: { id: "w1", stepIds: ["s2"] }, selection: claude },
      { input: { id: "w2", stepIds: ["s3"] }, selection: claude },
    ] as never;
    const execs = ["w1", "w2"].map((workerId) => ({
      role: "worker" as const,
      workerId,
      helperId: null,
      selection: claude,
      started: now.getTime() - 60_000,
    }));
    expect(buildRightNow({ ...leadAskedTwo, state, executions: execs })!.sentence).toBe(
      "2 workers are working on step 2 and 3.",
    );
  });

  it("says a worker waits for its helper", () => {
    const state = twoStepState();
    state.workers = [{ input: { id: "w1", stepIds: ["s2"] }, selection: claude }] as never;
    state.helpers = [
      helper("r1", 1, {
        askedBy: { role: "worker", workerId: "w1", stepIds: ["s2"] },
      }),
    ];
    expect(buildRightNow({ ...leadAskedTwo, state, executions: [] })!.sentence).toBe(
      "Step 2's worker is waiting for 1 helper answer.",
    );
  });

  it("says Kith runs the checks", () => {
    const state = twoStepState();
    state.helpers = [];
    expect(
      buildRightNow({
        ...leadAskedTwo,
        state,
        executions: [
          {
            role: "verification",
            workerId: null,
            helperId: null,
            selection: claude,
            started: now.getTime(),
          },
        ],
      })!.sentence,
    ).toBe("Kith is running the project's checks.");
  });

  it("says what the user is waited on for", () => {
    expect(buildRightNow({ ...leadAskedTwo, run: run("awaiting_approval") })!.sentence).toBe(
      "Waiting for you: plan approval.",
    );
  });

  it("gives a short waiting reason", () => {
    const state = twoStepState();
    state.helpers = [];
    expect(
      buildRightNow({
        ...leadAskedTwo,
        state,
        executions: [],
        waitingReason: "Waiting: 3 of 3 work sessions in use (Max concurrent work sessions)",
      })!.sentence,
    ).toBe("Waiting: 3 of 3 work sessions in use.");
  });

  it("sentence never contains agent text", () => {
    const state = twoStepState();
    state.blocker = "I will hack";
    state.helpers = state.helpers.map((entry) => ({
      ...entry,
      question: "I will hack",
    }));
    for (const phase of ["working", "needs_attention", "awaiting_approval"] as const) {
      const rightNow = buildRightNow({
        ...leadAskedTwo,
        state,
        run: run(phase),
      })!;
      expect(rightNow.sentence).not.toContain("hack");
    }
  });
});

describe("buildRightNow: silence", () => {
  it("says when the agent has been silent for half the limit", () => {
    const now = new Date("2026-11-17T10:10:00Z");
    const lead = {
      role: "implementation" as const,
      workerId: null,
      helperId: null,
      selection: leadAskedTwo.executions[0]!.selection,
      started: now.getTime() - 600_000,
    };
    const quiet = (silentFor: number) =>
      buildRightNow({
        ...leadAskedTwo,
        now,
        executions: [{ ...lead, silentSince: now.getTime() - silentFor }],
      })!.active[0]!;
    expect(quiet(149_000).silentMs).toBeUndefined();
    expect(quiet(150_000).silentMs).toBe(150_000);
  });
});

it("reports two distinct worker attempts and only the waiting worker's permission state", () => {
  const state = twoStepState();
  state.workers = [worker("a", "s1", "lead"), worker("b", "s2", "lead")];
  const base = {
    role: "worker" as const,
    helperId: null,
    selection: claude,
    started: now.getTime(),
  };
  const view = buildRightNow({
    ...leadAskedTwo,
    state,
    executions: [
      { ...base, workerId: "a", workerAttemptId: "att-a", workerActivity: "Reading README.md" },
      { ...base, workerId: "b", workerAttemptId: "att-b", waitingForUser: true },
      { ...base, workerId: "not-started" },
    ],
  });
  expect(view?.workers).toEqual([
    {
      attemptId: "att-a",
      step: 1,
      who: "Claude Code",
      currentActivity: "Reading README.md",
      waitingForUser: false,
    },
    {
      attemptId: "att-b",
      step: 2,
      who: "Claude Code",
      currentActivity: null,
      waitingForUser: true,
    },
  ]);
});

describe("Right now: each queued worker's own wait", () => {
  const input = (holds: NonNullable<RightNowInput["workerHolds"]>, used = 3): RightNowInput => ({
    ...leadAskedTwo,
    running: Array.from({ length: used }, (_, i) => ({
      taskId: `t${i}`,
      accountKey: i ? "codex:default" : "claude:default",
      kind: "agent" as const,
    })),
    workerHolds: holds,
  });

  it("tells a work slot, a full account and a used-up login apart, with live counts", () => {
    const value = buildRightNow(
      input([
        {
          workerId: "w3",
          reason: "Waiting: 3 of 3 work sessions in use (Max concurrent work sessions)",
          accountKey: "codex:default",
          usage: false,
        },
        {
          workerId: "w4",
          reason: 'Waiting: account full — Claude Code "default" (1 of 2; Max agents per account)',
          accountKey: "claude:default",
          usage: false,
        },
        {
          workerId: "w5",
          reason: 'Waiting: Claude Code login "default" reached its usage limit',
          accountKey: "claude:default",
          usage: true,
        },
      ]),
    )!;
    expect(value.workerWaits).toEqual({
      w3: { kind: "work_slot", label: "Waiting for a work slot", detail: "3 of 3 in use" },
      w4: { kind: "account", label: "Waiting for an account slot", detail: "1 of 2 in use" },
      w5: { kind: "login", label: "Waiting · login used up", detail: null },
    });
  });

  it("drops a worker's wait once it starts while another still waits", () => {
    const value = buildRightNow(
      input([
        {
          workerId: "w4",
          reason: 'Waiting: account full — Claude Code "default" (2 of 2; Max agents per account)',
          accountKey: "claude:default",
          usage: false,
        },
      ]),
    )!;
    expect(Object.keys(value.workerWaits ?? {})).toEqual(["w4"]);
  });
});
