import type {
  EventEnvelope,
  ExecutionSettings,
  HelperQuestion,
  Project,
  ProviderSettings,
  RightNow as RightNowData,
  RuntimeInventory,
  RuntimeName,
  RuntimeSelection,
} from "@kith/contracts";
import { createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { LeadContext } from "./api.js";
import { AgentSettings } from "./components/AgentSettings.js";
import { GlobalProvidersSettings } from "./components/GlobalProvidersSettings.js";
import {
  HelperAgentRows,
  helperRowTurnedOff,
  helperSaveState,
  TURNED_OFF_WARNING,
} from "./components/HelperAgentRows.js";
import {
  askedByLabel,
  HelperChatNote,
  HelperList,
  helperActivity,
  helperChatNotes,
  helperGroups,
} from "./components/HelperList.js";
import { actionLine, HelperWaitBlock } from "./components/HelperWaitBlock.js";
import { LeadPlanHistory, LeadTaskPanel } from "./components/LeadTaskPanel.js";
import { NeedsList } from "./components/NeedsList.js";
import { PriorityActions } from "./components/PriorityActions.js";
import { RightNow } from "./components/RightNow.js";
import { WorkflowProgress } from "./components/WorkflowProgress.js";
import {
  ADVANCED_DEFAULTS,
  advancedChangesSummary,
  TaskAdvancedSettings,
  TaskHelperCard,
} from "./forms.js";
import { sandboxNote } from "./permissions.js";
import { projectedEntries, serverItems } from "./projectedTimeline.fixture.js";
import { TaskDraftSchema } from "./taskDraft.js";

describe("Settings → Providers limit names", () => {
  const html = renderToStaticMarkup(
    createElement(GlobalProvidersSettings, {
      inventory: null,
      profiles: [],
      settings: {} as ProviderSettings,
      execution: { maxLeadWorkerAgents: 2 } as ExecutionSettings,
      holds: [],
      onChanged: async () => {},
    }),
  );

  it("names the global limit and no longer uses the old labels", () => {
    expect(html).toContain("Max concurrent work sessions");
    expect(html).not.toContain("Agents at once");
    expect(html).not.toContain("At most at once");
  });

  it("explains each limit in its own ⓘ", () => {
    expect(html).toContain('aria-label="About Max concurrent work sessions"');
    expect(html).toContain(
      "Counts workers doing assigned work and leads making changes. Planning, Chat replies, reviews, and helper agents use separate limits.",
    );
    expect(html).not.toContain("How the limits work together");
  });

  it("explains the account cap beside each Max agents per account", () => {
    const providers = renderToStaticMarkup(
      createElement(GlobalProvidersSettings, {
        inventory: {
          runtimes: [
            {
              runtime: "codex",
              available: true,
              version: "1",
              models: [],
              account: { state: "signed_in", logins: [] },
            },
          ],
        } as unknown as RuntimeInventory,
        profiles: [],
        settings: {
          enabled: ["codex"],
          defaultModels: [],
        } as unknown as ProviderSettings,
        execution: { maxLeadWorkerAgents: 2 } as ExecutionSettings,
        holds: [],
        onChanged: async () => {},
        // Agent defaults (with Max agents) are inside the expanded provider card.
        initialProvider: "codex",
      }),
    );
    expect(providers).toContain('aria-label="About Max agents per account"');
    expect(providers).toContain(
      "The most agents on this account at once: leads, workers and helpers together. Leave empty for no limit.",
    );
  });
});

describe("HelperAgentRows", () => {
  const lead: RuntimeSelection = {
    runtime: "codex",
    profileId: null,
    provider: "openai",
    model: "gpt-lead",
    reasoningEffort: "medium",
  };
  const cheap: RuntimeSelection = {
    ...lead,
    model: "gpt-cheap",
    reasoningEffort: null,
  };
  const inventory = {
    runtimes: [
      {
        runtime: "codex",
        available: true,
        version: "1",
        models: [
          {
            provider: "openai",
            id: "gpt-lead",
            displayName: "gpt-lead",
            reasoningEfforts: ["low", "medium"],
          },
          {
            provider: "openai",
            id: "gpt-cheap",
            displayName: "gpt-cheap",
            reasoningEfforts: [],
          },
        ],
      },
    ],
  } as unknown as RuntimeInventory;

  const props = (rows: RuntimeSelection[], onChange = (_: RuntimeSelection[]) => {}) => ({
    rows,
    onChange,
    inventory,
    enabledRuntimes: ["codex"] as RuntimeName[],
    newRow: lead,
  });

  /** Find a button in the (hook-free) component's element tree by label or text. */
  function findButton(
    node: unknown,
    match: string,
    nth = 0,
  ): { onClick: () => void; disabled?: boolean } {
    const found: { onClick: () => void; disabled?: boolean }[] = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) return value.forEach(walk);
      if (!isValidElement(value)) return;
      if (value.type === PriorityActions)
        return walk(PriorityActions(value.props as Parameters<typeof PriorityActions>[0]));
      const p = value.props as Record<string, unknown>;
      const text = [p.children].flat().join("");
      if (value.type === "button" && (p["aria-label"] === match || text === match)) {
        found.push(p as unknown as { onClick: () => void; disabled?: boolean });
      }
      walk(p.children);
    };
    walk(node);
    const hit = found[nth];
    if (!hit) throw new Error(`no button ${match} #${nth}`);
    return hit;
  }

  it("numbers rows without the old preference label", () => {
    const html = renderToStaticMarkup(createElement(HelperAgentRows, props([cheap, lead])));
    expect(html).toContain('<span class="helper-row-number">1st choice</span>');
    expect(html).toContain('<span class="helper-row-number">2nd choice</span>');
    expect(html).not.toContain("In order of preference");
  });

  it("moves row 2 up and disables the edge moves", () => {
    let next: RuntimeSelection[] = [];
    const tree = HelperAgentRows(props([cheap, lead], (rows) => (next = rows)));
    expect(findButton(tree, "Move up (tried earlier)", 0).disabled).toBe(true);
    expect(findButton(tree, "Move down (tried later)", 1).disabled).toBe(true);
    findButton(tree, "Move up (tried earlier)", 1).onClick();
    expect(next).toEqual([lead, cheap]);
  });

  it("labels rows with ordinal choices", () => {
    const many = Array.from({ length: 22 }, () => cheap);
    const html = renderToStaticMarkup(createElement(HelperAgentRows, props(many)));
    const labels = [...html.matchAll(/helper-row-number">([^<]+)</g)].map((m) => m[1]);
    for (const [at, want] of [
      [0, "1st"],
      [1, "2nd"],
      [2, "3rd"],
      [3, "4th"],
      [10, "11th"],
      [11, "12th"],
      [12, "13th"],
      [20, "21st"],
      [21, "22nd"],
    ] as const)
      expect(labels[at]).toBe(`${want} choice`);
  });

  it("labels the move and remove buttons", () => {
    const html = renderToStaticMarkup(createElement(HelperAgentRows, props([cheap, lead])));
    expect(html).toContain('aria-label="Move up (tried earlier)" title="Move up (tried earlier)"');
    expect(html).toContain('aria-label="Move down (tried later)" title="Move down (tried later)"');
    expect(html).toContain('aria-label="Remove" title="Remove"');
  });

  it("adds a copy of the default lead", () => {
    let next: RuntimeSelection[] = [];
    const tree = HelperAgentRows(props([cheap], (rows) => (next = rows)));
    findButton(tree, "+ Add helper agent").onClick();
    expect(next).toEqual([cheap, lead]);
  });

  it("keeps the last row: its remove button is disabled while helpers are on", () => {
    expect(findButton(HelperAgentRows(props([cheap])), "Remove").disabled).toBe(true);
    let next: RuntimeSelection[] = [];
    const two = HelperAgentRows(props([cheap, lead], (rows) => (next = rows)));
    expect(findButton(two, "Remove").disabled).toBe(false);
    findButton(two, "Remove").onClick();
    expect(next).toEqual([lead]);
  });

  it("flags a row whose provider is turned off", () => {
    const html = renderToStaticMarkup(
      createElement(HelperAgentRows, props([{ ...lead, runtime: "claude" }])),
    );
    expect(html).toContain("Provider turned off");
  });

  it("knows when a row's provider is turned off", () => {
    expect(helperRowTurnedOff(lead, ["codex"])).toBe(false);
    expect(helperRowTurnedOff(lead, ["claude"])).toBe(true);
    expect(helperRowTurnedOff(lead, [])).toBe(true);
  });

  it("holds back saving while a row is turned off and saves once it is fixed", () => {
    const off = { ...lead, runtime: "claude" as const };
    expect(helperSaveState([cheap, off], ["codex"])).toEqual({
      canSave: false,
      warning: TURNED_OFF_WARNING,
    });
    expect(TURNED_OFF_WARNING).toContain("Changes here aren't saved");
    expect(helperSaveState([cheap, lead], ["codex"])).toEqual({
      canSave: true,
      warning: null,
    });
    expect(helperSaveState([], ["codex"])).toEqual({
      canSave: true,
      warning: null,
    });
  });

  it("neither flags nor saves before provider settings have loaded", () => {
    expect(helperSaveState([lead], null)).toEqual({
      canSave: false,
      warning: null,
    });
  });
});

describe("Project → Agents: Helper agents section", () => {
  const selection: RuntimeSelection = {
    runtime: "codex",
    profileId: null,
    provider: null,
    model: null,
    reasoningEffort: null,
  };
  const section = (helpersEnabled: boolean) =>
    renderToStaticMarkup(
      createElement(AgentSettings, {
        project: {
          id: "p",
          defaultSelection: selection,
          enabledRuntimes: ["codex"],
          helpersEnabled,
          helperAgents: [selection],
        } as unknown as Project,
        inventory: null,
        onChanged: () => {},
      }),
    );

  it("shows one block: title with switch, the two-line body and no old boxes", () => {
    const html = section(true);
    expect(html).toContain("Helper agents");
    expect(html).toMatch(/aria-label="Helper agents on"[^>]*checked=""/);
    expect(html).toContain(
      "Read-only helpers that look things up for the lead and workers. Order sets priority; remove any you don&#x27;t want used. The lead can still pick another.",
    );
    expect(html).toContain("Up to 4 run at once per task");
    for (const old of ["How it works", "Tip:", "Default helper agents", "Remove all rows"])
      expect(html).not.toContain(old);
  });

  it("keeps the rows out of view while helpers are off", () => {
    const html = section(false);
    expect(html).toContain("Helpers are off for new tasks in this project.");
    expect(html).not.toContain("helper-row-number");
  });
});

describe("New task → Helper agents and Advanced settings", () => {
  const lead: RuntimeSelection = {
    runtime: "codex",
    profileId: null,
    provider: "openai",
    model: "gpt-lead",
    reasoningEffort: null,
  };
  const card = (rows: RuntimeSelection[], enabled: RuntimeName[] | null = ["codex"], on = true) =>
    renderToStaticMarkup(
      createElement(TaskHelperCard, {
        enabled: on,
        rows,
        onChange: () => {},
        inventory: null,
        enabledRuntimes: enabled,
        newRow: lead,
        onReset: () => {},
      }),
    );

  it("shows helper priority and the reset link when expanded", () => {
    const html = card([lead]);
    expect(html).toContain("Order sets priority.");
    expect(html).toContain(">reset to project default</button>");
    expect(html).not.toContain("Remove all rows");
    expect(html).toContain('class="helper-row-number">1st choice<');
  });

  it("hides the rows and says helpers are off when the switch is off", () => {
    const html = card([lead], ["codex"], false);
    expect(html).toContain("Helpers are off for this task.");
    expect(html).not.toContain("helper-row-number");
    expect(html).not.toContain('checked=""');
  });

  it("warns when a row's provider is turned off", () => {
    expect(card([lead], ["opencode"])).toContain("Provider turned off");
    expect(helperSaveState([lead], ["opencode"]).canSave).toBe(false);
  });

  it("lists the helper limits with their hints", () => {
    const html = renderToStaticMarkup(
      createElement(TaskAdvancedSettings, {
        values: ADVANCED_DEFAULTS,
        onChange: () => {},
      }),
    );
    expect(html).not.toContain("Limits");
    expect(html).not.toContain("Total assignments");
    const field = (label: string, value: number, hint: string) => {
      expect(html).toContain(label);
      expect(html).toContain(`value="${value}"`);
      expect(html).toContain(hint);
    };
    field("Max helper agents", 4, "How many can run at once for this task.");
    field("Max helper steps", 30, "After this many steps, it must answer with what it found.");
    field(
      "Helper hang limit (minutes)",
      20,
      "Stop a question that&#x27;s still running after this long.",
    );
  });

  it("renders Advanced settings as fields only and summarises changed values", () => {
    const html = renderToStaticMarkup(
      createElement(TaskAdvancedSettings, {
        values: ADVANCED_DEFAULTS,
        onChange: () => {},
      }),
    );
    expect(html).not.toContain("<details");
    expect(html).not.toContain("<summary");
    expect(advancedChangesSummary(ADVANCED_DEFAULTS)).toBe("");
    expect(
      advancedChangesSummary({ ...ADVANCED_DEFAULTS, maxHelperAgents: 2, maxRepairs: 0 }),
    ).toBe("Max helper agents 2 · Max retries 0");
  });

  it("keeps the helper fields in a restored task draft", () => {
    const draft = TaskDraftSchema.parse({
      projectId: "p",
      title: "",
      prompt: "",
      acceptance: "",
      selection: lead,
      agentId: null,
      baseRef: "",
      selectedSkillIds: [],
      created: null,
      helperAgents: [lead],
      maxHelperAgents: 6,
      maxHelperSteps: 40,
      helperHangMinutes: 15,
      maxSubtasks: 3,
    });
    expect(draft).toMatchObject({
      helperAgents: [lead],
      maxHelperAgents: 6,
      maxHelperSteps: 40,
      helperHangMinutes: 15,
    });
    expect(draft).not.toHaveProperty("maxSubtasks");
  });
});

// ---- Task 10: the task page ----
const T0 = Date.parse("2026-11-16T10:30:00Z");
const at = (minutes: number, seconds = 0) =>
  new Date(T0 + minutes * 60_000 + seconds * 1000).toISOString();
const question = (over: Partial<HelperQuestion>): HelperQuestion => ({
  id: "r1",
  number: 1,
  question: 'pyproject "scripts"',
  agentIndex: 0,
  selection: {
    runtime: "opencode",
    profileId: null,
    provider: null,
    model: "deepseek-v4.1-flash",
    reasoningEffort: null,
  },
  status: "waiting",
  waitingReason: null,
  askedAt: at(1),
  startedAt: null,
  endedAt: null,
  answer: null,
  askedInDecisionRound: 1,
  usedInStepIds: [],
  attemptId: null,
  askedBy: { role: "lead" },
  ...over,
});
const claude = {
  runtime: "claude" as const,
  profileId: null,
  provider: null,
  model: "haiku",
  reasoningEffort: null,
};
const helpers: HelperQuestion[] = [
  question({
    id: "r1",
    status: "answered",
    startedAt: at(1),
    endedAt: at(1, 41),
    usedInStepIds: ["s1"],
    answer: {
      status: "answered",
      answer: 'Add [project.scripts] texttools = "texttools.cli:main".',
      sources: ["https://packaging.python.org/en/latest/guides/"],
      confidence: "high",
    },
  }),
  question({
    id: "r2",
    number: 2,
    question: "Is <b>texttools</b> taken on PyPI?",
    selection: claude,
    status: "waiting",
    waitingReason: "account full",
  }),
  question({
    id: "r3",
    number: 3,
    question: "Which Python versions does CI test?",
    status: "running",
    startedAt: at(9),
    askedAt: at(9),
    askedInDecisionRound: 2,
    askedBy: { role: "worker", workerId: "w2", stepIds: ["s2"] },
  }),
  question({
    id: "r4",
    number: 4,
    question: "Old question",
    status: "failed",
    askedAt: at(9),
    askedInDecisionRound: 2,
    askedBy: { role: "worker", workerId: "w2", stepIds: ["s2"] },
  }),
];
const plan = [
  {
    id: "s1",
    title: "Add pyproject.toml",
    dependsOn: [],
    status: "completed",
    outcome: "ok",
  },
  {
    id: "s2",
    title: "Document installation",
    dependsOn: ["s1"],
    status: "running",
    outcome: null,
  },
];
const leadWith = (over: Partial<LeadContext> = {}, permissionLevel = "workspace"): LeadContext =>
  ({
    run: {
      taskId: "t1",
      phase: "working",
      revision: 1,
      generation: 1,
      policy: {
        permissionLevel,
        leadAgentId: "a1",
        maxWallClockMs: 4 * 3600_000,
        maxRepairs: 3,
        maxNoProgress: 3,
        helpersEnabled: true,
        helperAgents: [claude, claude, claude],
        maxHelperAgents: 4,
      },
    },
    decisions: [
      {
        decision: {
          id: "d1",
          action: "propose_work",
          reason: "Plan it.",
          plan: [{ title: "Add pyproject.toml" }, { title: "Document installation" }],
          helperIds: ["r1", "r2"],
        },
        approval: "approved",
        revision: 1,
        createdAt: at(3),
      },
    ],
    assignments: [
      {
        input: { id: "w2", agentId: "a2", stepIds: ["s2"], objective: "Implement step 2" },
        selection: claude,
        attemptFailures: [],
        startedAt: at(5),
        finishedAt: null,
        dispatchState: "running",
        attemptId: "att2",
      },
    ],
    workflow: {
      version: 2,
      plan,
      planRevisions: [],
      workspace: null,
      next: "",
      stepId: null,
      blocker: null,
      consumedMs: 0,
      repairs: 0,
      noProgress: 0,
      verification: { status: "not_run", runIds: [], fingerprint: null },
      criteria: [],
      reviewReady: false,
    },
    helpers,
    permissionChanges: [],
    turnLevels: [],
    active: true,
    enabled: true,
    ...over,
  }) as unknown as LeadContext;

const running: RightNowData = {
  lead: null,
  waitingMessages: 0,
  sentence: "The lead is waiting for 2 helper answers before planning step 2.",
  active: [
    {
      kind: "helper",
      label: 'Helper: "Which Python versions does CI test?"',
      who: "OpenCode",
      sinceMs: 60_000,
    },
  ],
  limits: [{ label: "Claude Code account", value: "2 of 2 · full", full: true }],
  waitingOn: "account full",
};

describe("Task page: Right now", () => {
  it("says what the task is doing while active", () => {
    const html = renderToStaticMarkup(createElement(RightNow, { rightNow: running }));
    expect(html).toContain("The lead is waiting for 2 helper answers before planning step 2.");
    expect(html).toContain("OpenCode, 1 min");
    expect(html).toContain("2 of 2 · full");
  });
  it("shows nothing once the task is not active", () => {
    expect(renderToStaticMarkup(createElement(RightNow, { rightNow: null }))).toBe("");
  });
});

describe("Task page: Needs you", () => {
  const lead = {
    ...leadWith(),
    needs: [
      {
        id: "i1",
        kind: "permission",
        topic: "internet",
        who: "Step 2's worker",
        title: "Allow this task to use the internet?",
        detail: "The agent wants to reach huggingface.co",
        actions: [
          { id: "always", label: "Always allow this site", tone: "plain" },
          { id: "deny", label: "Deny", tone: "danger" },
          { id: "task", label: "Allow all sites for this task", tone: "primary" },
        ],
        since: "2026-11-22T20:34:03Z",
      },
      {
        id: "plan:d1",
        kind: "plan",
        who: "The lead",
        title: "The lead's plan is waiting for your approval",
        detail: "2 steps",
        actions: [
          {
            id: "approve",
            label: "Approve plan",
            tone: "primary",
            unavailable: "The task's workspace isn't available.",
          },
          { id: "revise", label: "Request a revision", tone: "plain", needsText: true },
        ],
        since: "2026-11-22T20:35:00Z",
      },
    ],
  } as LeadContext;
  const html = renderToStaticMarkup(
    createElement(NeedsList, {
      taskId: "t1",
      lead,
      busy: false,
      onAnswered: () => {},
      onError: () => {},
      onOpenReview: () => {},
    }),
  );
  it("lists every waiting item with who asks and its answers", () => {
    expect(html).toContain("Needs you (2)");
    expect(html).toContain("Step 2&#x27;s worker");
    for (const label of ["Always allow this site", "Deny", "Allow all sites for this task"])
      expect(html).toContain(label);
  });
  it("shows an unavailable answer disabled, with the reason", () => {
    expect(html).toMatch(
      /disabled="" title="The task&#x27;s workspace isn&#x27;t available\.">Approve plan/,
    );
    expect(html).toContain("Approve plan: The task&#x27;s workspace isn&#x27;t available.");
  });
  it("shows nothing when nothing waits", () => {
    expect(
      renderToStaticMarkup(
        createElement(NeedsList, {
          taskId: "t1",
          lead: { ...leadWith(), needs: [] } as LeadContext,
          busy: false,
          onAnswered: () => {},
          onError: () => {},
          onOpenReview: () => {},
        }),
      ),
    ).toBe("");
  });
});

describe("Task page: Helpers section", () => {
  const lead = leadWith();
  const html = renderToStaticMarkup(createElement(HelperList, { lead, taskId: "t1" }));
  it("shows each question's status", () => {
    for (const text of [
      "Waiting: account full",
      "Running",
      "Answered",
      "Failed",
      "Watch ›",
      "Answer ›",
    ])
      expect(html).toContain(text);
  });
  it("shows who asked", () => {
    expect(html).toContain("Asked by lead");
    expect(html).toContain("Asked by step 2 (Claude Code worker)");
  });
  it("says in which phase or step the lead asked", () => {
    const withPlan = leadWith({
      workflow: { ...lead.workflow!, plan: [{ id: "s1" }, { id: "s2" }] },
    } as Partial<LeadContext>);
    expect(askedByLabel(withPlan, question({ askedBy: { role: "lead", planning: true } }))).toBe(
      "Asked by lead (planning)",
    );
    expect(askedByLabel(withPlan, question({ askedBy: { role: "lead", stepIds: ["s2"] } }))).toBe(
      "Asked by lead (step 2)",
    );
    const groups = helperGroups(
      [
        question({ id: "p", askedBy: { role: "lead", planning: true } }),
        question({ id: "w", askedInDecisionRound: 2, askedBy: { role: "lead", stepIds: ["s1"] } }),
      ],
      (id) => ({ s1: 1, s2: 2 })[id],
    );
    expect(groups.map((group) => group.who)).toEqual(["Lead (planning)", "Lead (step 1)"]);
  });
  it("renders the question as plain text", () => {
    expect(html).toContain("Is &lt;b&gt;texttools&lt;/b&gt; taken on PyPI?");
  });
  it("shows the answer's facts when expanded", () => {
    const open = renderToStaticMarkup(
      createElement(HelperList, { lead, taskId: "t1", initiallyOpen: true }),
    );
    expect(open).toContain(
      "Confidence: high · Sources: packaging.python.org · Took 41 s · Used by the lead in step 1",
    );
  });
  it("says read-only by its tools at Full permission", () => {
    expect(html).not.toContain("read-only by its tools");
    const full = renderToStaticMarkup(
      createElement(HelperList, { lead: leadWith({}, "full"), taskId: "t1" }),
    );
    expect(full).toContain("read-only by its tools");
  });
});

describe("Task page: timeline, progress, Chat and header", () => {
  const lead = leadWith();
  const entries = projectedEntries({ lead, agents: [], runs: [], messages: [] });
  const text = entries
    .map(
      (entry) =>
        `${typeof entry.title === "string" ? entry.title : ""} ${entry.short ?? ""} ${entry.extra ? renderToStaticMarkup(entry.extra as never) : ""}`,
    )
    .join("\n");
  it("adds helper entries", () => {
    expect(text).toContain("Lead asked 2 helper questions → OpenCode, Claude Code");
    expect(text).toContain('Helper agent answered: pyproject "scripts" (high confidence)');
    expect(text).toContain("Step 2's worker asked 2 helper questions → OpenCode");
  });
  it("says what the plan was based on", () => {
    const planEntry = entries.find((entry) => entry.key === "decision:d1")!;
    expect(renderToStaticMarkup(entry(planEntry))).toContain("Based on 2 helper answers");
  });
  it("adds helper answers to the progress line and limits fold", () => {
    const html = renderToStaticMarkup(createElement(WorkflowProgress, { lead }));
    expect(html).toContain("· 1 helper answer");
    const two = leadWith({
      helpers: [helpers[0]!, { ...helpers[0]!, id: "r9" }],
    });
    const twoHtml = renderToStaticMarkup(createElement(WorkflowProgress, { lead: two }));
    expect(twoHtml).toContain("· 2 helper answers");
    expect(twoHtml).toContain("up to 4 helper agents");
  });
  it("puts one line in Chat linking to Helpers", () => {
    const notes = helperChatNotes(helpers);
    const html = renderToStaticMarkup(
      createElement(HelperChatNote, { note: notes[0]!, onOpen: () => {} }),
    );
    expect(html).toContain("Lead asked 2 helper questions — see Helpers");
    expect(html).toContain('aria-controls="helpers"');
  });
  it("shows the helper chip in the header", () => {
    const html = renderToStaticMarkup(
      createElement(LeadTaskPanel, {
        lead,
        busy: false,
        workspaceAvailable: true,
        onApprove: () => {},
        onStart: () => {},
        onPause: () => {},
        onReview: () => {},
        taskStatus: "running",
      }),
    );
    expect(html).toContain("Helpers: 3");
  });
  const panel = (over: Partial<LeadContext>, props: { onOpenJob?: () => void } = {}) =>
    renderToStaticMarkup(
      createElement(LeadTaskPanel, {
        lead: { ...lead, ...over },
        busy: false,
        workspaceAvailable: true,
        onApprove: () => {},
        onStart: () => {},
        onPause: () => {},
        onReview: () => {},
        taskStatus: "running",
        ...props,
      }),
    );
  it("says where approving a plan lets the agents change files", () => {
    const waiting = (kind: "project" | "isolated") =>
      panel({
        needs: [
          {
            id: "plan:d1",
            kind: "plan",
            who: "The lead",
            title: "The lead's plan is waiting for your approval",
            detail: "2 steps",
            actions: [{ id: "approve", label: "Approve plan", primary: true }],
            since: at(3),
          },
        ] as unknown as LeadContext["needs"],
        workflow: { ...lead.workflow!, workspace: { kind, path: "/p" } } as LeadContext["workflow"],
      });
    expect(waiting("project")).toContain("Approving lets it change files in your project folder.");
    expect(waiting("project")).not.toContain("task worktree");
    expect(waiting("isolated")).toContain("Approving lets it change files in the task worktree.");
  });
  const job = {
    id: "job-1",
    workerId: "lead-step:s2",
    stepId: "s2",
    name: "era5-land-sample-download",
    command: "python fetch.py",
    startedAt: at(1, 0),
    state: "running" as const,
  };
  const named = (id: string, name: string) => ({ ...job, id, name });
  it("waiting for a job with no agent running: Pause and the job, never Resume", () => {
    const html = panel({
      active: false,
      moving: true,
      queueReason: null,
      workflow: { ...lead.workflow!, jobs: [job] },
    });
    expect(html).toContain(">Pause<");
    expect(html).not.toContain("Resume lead");
    expect(html).toContain("1 job running");
    expect(html).toContain("era5-land-sample-download");
    expect(html).toContain("Kith continues when it ends");
  });
  it("paused with a job running: Resume lead, and the job still running, unaffected", () => {
    const html = panel({
      active: false,
      moving: false,
      run: { ...lead.run, phase: "paused" },
      workflow: { ...lead.workflow!, jobs: [job] },
    });
    expect(html).toContain("Resume lead");
    expect(html).not.toContain(">Pause<");
    expect(html).toContain("Conversation and workspace preserved.");
    expect(html).toContain("1 job still running");
    expect(html).toContain("Unaffected by pause");
  });
  it("names up to two jobs, then links to the list; no line once none runs", () => {
    const two = panel(
      {
        moving: true,
        workflow: {
          ...lead.workflow!,
          jobs: [named("a", "train-model"), named("b", "download-era5")],
        },
      },
      { onOpenJob: () => {} },
    );
    expect(two).toContain("2 jobs running");
    expect(two).toContain("train-model ↗");
    expect(two).toContain("download-era5 ↗");
    const four = panel({
      moving: true,
      workflow: {
        ...lead.workflow!,
        jobs: ["a", "b", "c", "d"].map((id) => named(id, `job ${id}`)),
      },
    });
    expect(four).toContain("4 jobs running");
    expect(four).not.toContain("job a");
    const fourLinked = panel(
      {
        moving: true,
        workflow: { ...lead.workflow!, jobs: ["a", "b", "c"].map((id) => named(id, `job ${id}`)) },
      },
      { onOpenJob: () => {} },
    );
    expect(fourLinked).toContain("View jobs ↗");
    const ended = panel({
      moving: false,
      run: { ...lead.run, phase: "paused" },
      workflow: { ...lead.workflow!, jobs: [{ ...job, state: "exited" as const }] },
    });
    expect(ended).not.toContain("still running");
  });
  it("waiting for free memory: a box that says so, with a way to the setting", () => {
    const html = renderToStaticMarkup(
      createElement(LeadTaskPanel, {
        lead: {
          ...lead,
          active: false,
          moving: true,
          queueReason:
            "Waiting: free memory is below the 2.0 GiB to keep free (Settings → Resources → Limits)",
        },
        busy: false,
        workspaceAvailable: true,
        onApprove: () => {},
        onStart: () => {},
        onPause: () => {},
        onReview: () => {},
        taskStatus: "running",
        navigate: () => {},
      }),
    );
    expect(html).toContain("Waiting for free memory");
    expect(html).toContain("Free memory is below the 2.0 GiB to keep free. New agents start");
    expect(html).toContain("Lead agent · Waiting");
    expect(html).toContain("Open Limits");
    expect(html).toContain(">Pause<");
  });
  it("the sandbox line names the folder: the worktree, or your project folder", () => {
    const tip = (kind: "project" | "isolated", path: string | null) =>
      sandboxNote("workspace", { kind, path });
    expect(tip("project", "/home/me/proj")).toBe(
      "Runs in Kith's sandbox: writes only in your project folder (/home/me/proj), asks before new websites or folders.",
    );
    expect(tip("isolated", null)).toBe(
      "Runs in Kith's sandbox: writes only in the task's worktree (its own copy of the project), asks before new websites or folders.",
    );
    expect(sandboxNote("full", { kind: "project", path: null })).toBe("Internet: open, no sandbox");
  });
});

function entry(value: { extra?: unknown }) {
  return createElement("div", null, value.extra as never);
}

describe("Watch: a helper session's recorded events", () => {
  // The shape helpers.ts appends: process.output envelopes tagged with the attempt, carrying the
  // runtime's normalized event (adapter-contract NormalizedRuntimeEvent).
  const envelope = (id: number, event: Record<string, unknown>) =>
    ({
      id,
      type: "process.output",
      taskId: "t1",
      attemptId: "att-r1",
      timestamp: at(1, id),
      payload: { role: "helper", agentName: "Helper · Q1", event },
    }) as unknown as EventEnvelope;
  const events = [
    envelope(1, {
      type: "session.created",
      nativeSessionId: "s",
      nativeThreadId: null,
    }),
    envelope(2, {
      type: "tool.started",
      tool: "webfetch",
      callId: "c1",
      payload: { name: "WebFetch", input: { query: "pyproject scripts" } },
    }),
    envelope(3, {
      type: "tool.completed",
      tool: "webfetch",
      callId: "c1",
      payload: { name: "WebFetch" },
    }),
    envelope(4, {
      type: "tool.started",
      tool: "read",
      callId: "c2",
      payload: { name: "Read", input: { file_path: "pyproject.toml" } },
    }),
    envelope(5, {
      type: "tool.completed",
      tool: "read",
      callId: "c2",
      payload: { name: "Read" },
    }),
    envelope(6, {
      type: "message.completed",
      text: "The scripts table maps a command to module:function.",
      itemId: null,
    }),
  ];
  it("shows the agent's actions and what it said, in order", () => {
    const activity = helperActivity(events);
    expect(activity.map((item) => item.kind)).toEqual(["action", "action", "message"]);
    expect(activity[0]).toMatchObject({
      action: { kind: "fetch", target: "pyproject scripts", status: "ok" },
    });
    expect(activity[1]).toMatchObject({
      action: { kind: "read", target: "pyproject.toml" },
    });
    expect(activity[2]).toMatchObject({
      text: "The scripts table maps a command to module:function.",
    });
  });
});

describe("Task page before a plan exists", () => {
  const prePlan = [
    question({ id: "p1", status: "running", startedAt: at(1) }),
    question({
      id: "p2",
      number: 2,
      question: "Which venv tool?",
      status: "running",
      startedAt: at(1),
    }),
  ];
  const planning = (over: Partial<LeadContext> = {}) =>
    leadWith({
      run: { ...leadWith().run, phase: "planning" },
      decisions: [],
      assignments: [],
      helpers: prePlan,
      rightNow: running,
      ...over,
    } as Partial<LeadContext>);
  const base = leadWith().workflow!;
  it("shows Right now, Helpers and the timeline entry while planning (empty plan)", () => {
    const lead = planning({ workflow: { ...base, plan: [] } } as Partial<LeadContext>);
    const timeline = { items: serverItems({ lead, agents: [], runs: [], messages: [] }) };
    const html = renderToStaticMarkup(createElement(WorkflowProgress, { lead, timeline }));
    expect(html).toContain(" of 0 steps done");
    expect(html).toContain("Right now");
    expect(html).toContain('id="helpers"');
    expect(html).toContain("Which venv tool?");
    expect(html).toContain("Lead asked 2 helper questions");
  });
  it("shows Right now and Helpers before the lead has a workflow", () => {
    const lead = planning({ workflow: null } as Partial<LeadContext>);
    const html = renderToStaticMarkup(
      createElement(LeadPlanHistory, { lead, agents: [], events: [] }),
    );
    expect(html).toContain("Right now");
    expect(html).toContain("Which venv tool?");
  });
});

describe("Chat: waiting for helpers block", () => {
  const now = Date.parse(at(2, 5));
  const group = (questions: HelperQuestion[]) => helperGroups(questions)[0]!;
  const render = (questions: HelperQuestion[], latest = new Map<string, string>()) =>
    renderToStaticMarkup(
      createElement(HelperWaitBlock, {
        group: group(questions),
        taskId: "t1",
        onOpenHelpers: () => {},
        now,
        latest,
      }),
    );
  const runningOne = question({ id: "p1", status: "running", startedAt: at(1) });
  const waitingTwo = question({
    id: "p2",
    number: 2,
    selection: claude,
    status: "waiting",
    waitingReason: "account full",
  });
  it("lists each helper with provider, model, elapsed time and its latest action", () => {
    const html = render([runningOne, waitingTwo], new Map([["p1", "▸ Reading texttools/cli.py"]]));
    expect(html).toContain("⏳ Waiting for 2 helpers");
    expect(html).toContain("Helper 1 · OpenCode deepseek-v4.1-flash · 1m 05s");
    expect(html).toContain("▸ Reading texttools/cli.py");
    expect(html).toContain("Helper 2 · Claude Code haiku");
    expect(html).toContain("Waiting: account full");
    expect(html).toContain("Watch all ›");
  });
  it("marks finished helpers while others still run", () => {
    const html = render([
      helpers[0]!,
      runningOne,
      question({
        id: "f",
        number: 3,
        status: "failed",
        answer: { status: "failed", answer: "Timed out", sources: [], confidence: "low" },
      }),
    ]);
    expect(html).toContain("⏳ Waiting for 1 helper");
    expect(html).toContain("✓ Answered (high confidence)");
    expect(html).toContain("Answer ›");
    expect(html).toContain("Failed: Timed out");
  });
  it("becomes a compact summary once all are answered", () => {
    const html = render([helpers[0]!, { ...helpers[0]!, id: "r9", number: 2 }]);
    expect(html).toContain("2 helpers answered");
    expect(html).toContain("Answers ›");
    expect(html).not.toContain("Helper 1 ·");
  });
  it("words the latest action like Watch does", () => {
    const base = { id: "x", at: at(1), status: "running", exitCode: null, output: null } as const;
    expect(actionLine({ ...base, kind: "run", target: "rg --files" })).toBe(
      "▸ Running: rg --files",
    );
    expect(actionLine({ ...base, kind: "web", target: "pyproject scripts" })).toBe(
      '▸ Searching the web: "pyproject scripts"',
    );
  });
});
