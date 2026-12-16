import type {
  LinearIssue,
  Project,
  ProjectAgent,
  RuntimeSelection,
  Task,
  TaskWorkflow,
} from "@kith/contracts";
import { EnginePolicySchema, workflowStages, wouldCreateLoop } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { runtimeLabel } from "./components/HelperList.js";
import {
  fallbackRows,
  removeFromFallback,
  WorkerFallbackSetting,
} from "./components/WorkerFallbackSetting.js";
import { ADVANCED_DEFAULTS } from "./forms.js";
import {
  changedFromProject,
  type NewTaskSettings,
  type ProjectDefaults,
} from "./newTask/changed.js";
import { HowItRunsStep } from "./newTask/HowItRunsStep.js";
import {
  defaultWorkflowName,
  type ImportedTask,
  mergeRunsAfter,
  recommendWorkflow,
  runsAfterFromIssues,
  sharedOf,
  toWorkflowItems,
  withoutRow,
} from "./newTask/importOrder.js";
import { issueRowState, LinearIssueList, pickerKeyDown } from "./newTask/LinearIssuePicker.js";
import { leadOptionLabel } from "./newTask/lead.js";
import { NewTaskForm, startCreated } from "./newTask/NewTaskForm.js";
import { ProjectProblem } from "./newTask/ProjectProblem.js";
import { SettingsCards } from "./newTask/ReviewStep.js";
import { loopNote, RunsAfterEditor } from "./newTask/RunsAfterEditor.js";
import {
  clampStep,
  inFolderNotes,
  isolatedAvailable,
  keyTarget,
  newTaskHeading,
  projectCheck,
  stepGate,
  stepKeyAction,
} from "./newTask/steps.js";
import {
  advancedSummary,
  agentFullLabel,
  helperRowSummary,
  helperShortLabel,
  ordinal,
  permissionDetail,
  skillsSummary,
  workerFallbackLine,
  workersSummary,
} from "./newTask/summaries.js";
import type { NewTaskState, TaskSettingsEdit } from "./newTask/useNewTaskState.js";
import {
  createdView,
  formLocked,
  keepsLinks,
  runCreate,
  startFailed,
  taskWorkerModels,
} from "./newTask/useNewTaskState.js";
import { draftFromTask, fallbackOrder, type TaskDraft, TaskDraftSchema } from "./taskDraft.js";

const openCode: RuntimeSelection = {
  runtime: "opencode",
  profileId: null,
  provider: null,
  model: "deepseek-v4.1-flash",
  reasoningEffort: null,
};
const haiku: RuntimeSelection = {
  runtime: "claude",
  profileId: null,
  provider: null,
  model: "haiku",
  reasoningEffort: null,
};
const label = (row: RuntimeSelection) => (row.runtime === "opencode" ? "OpenCode" : "Claude haiku");

const agent = {
  id: "a1",
  runtime: "claude",
  profileId: null,
  provider: null,
  model: "haiku",
  reasoningEffort: "low",
} as ProjectAgent;
const defaults: ProjectDefaults = {
  agent,
  baseRef: "main",
  permissionLevel: "ask",
  localSockets: false,
  helpersEnabled: true,
  helperAgents: [openCode, haiku],
  skillIds: ["s1", "s2"],
  workspace: "isolated",
};
const settings: NewTaskSettings = {
  agentId: "a1",
  selection: {
    runtime: "claude",
    profileId: null,
    provider: null,
    model: "haiku",
    reasoningEffort: "low",
  },
  workspace: "isolated",
  baseRef: "main",
  permissionLevel: "ask",
  localSockets: false,
  continueAutomatically: false,
  helpersEnabled: true,
  helperAgents: [openCode, haiku],
  workers: [],
  skillIds: ["s2", "s1"],
  advanced: ADVANCED_DEFAULTS,
};

describe("New task summaries", () => {
  it("ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 21, 22].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "21st",
      "22nd",
    ]);
  });
  it("folded row summaries", () => {
    expect(helperRowSummary(true, [openCode, haiku], label)).toBe(
      "On · 1st choice OpenCode, 2nd Claude haiku",
    );
    expect(helperRowSummary(false, [openCode], label)).toBe("Off");
    expect(helperRowSummary(true, [openCode, haiku], helperShortLabel)).toBe(
      "On · 1st choice OpenCode, 2nd Claude haiku",
    );
    expect(helperShortLabel({ ...haiku, model: null })).toBe("Claude");
    const sonnet = { ...haiku, model: "claude-sonnet-5" };
    const bare = { ...haiku, model: null };
    expect(
      helperRowSummary(true, [sonnet, bare], (row) => helperShortLabel(row, [sonnet, bare])),
    ).toBe("On · 1st choice Claude claude-sonnet-5, 2nd Claude default model");
    expect(helperShortLabel({ ...haiku, runtime: "codex", model: "gpt-6-luna" })).toBe("Codex");
    expect(workersSummary(true, 2)).toBe("On · 2 workers");
    expect(workersSummary(true, 1)).toBe("On · 1 worker");
    expect(helperRowSummary(true, [], label)).toBe("On · no helpers chosen");
    expect(workersSummary(false, 0)).toBe("Off");
    expect(skillsSummary(0)).toBe("None");
    expect(skillsSummary(1)).toBe("1 skill");
    expect(skillsSummary(3)).toBe("3 skills");
    expect(advancedSummary(ADVANCED_DEFAULTS)).toBe("Defaults");
    expect(advancedSummary({ ...ADVANCED_DEFAULTS, maxHelperAgents: 2 })).toBe(
      "Max helper agents 2",
    );
  });
  it("review card lines", () => {
    expect(agentFullLabel(openCode)).toBe("OpenCode · deepseek-v4.1-flash");
    expect(agentFullLabel(haiku)).toBe("Claude Code · haiku");
    expect(agentFullLabel({ runtime: "codex", model: null })).toBe("Codex");
    expect(permissionDetail("ask")).toBe(
      "New websites and folders outside the task's folder still ask you.",
    );
    expect(permissionDetail("workspace")).toBe(permissionDetail("ask"));
    expect(permissionDetail("full")).toBe(
      "Agents can run any command and change files anywhere on this machine without asking; only deleting your system or home folder is refused.",
    );
  });
});

describe("leadOptionLabel", () => {
  const codex = { ...agent, id: "c1", name: "Codex lead", runtime: "codex" } as ProjectAgent;
  const claude = { ...agent, id: "c2", name: "Reviewer", runtime: "claude" } as ProjectAgent;
  const codex2 = { ...codex, id: "c3", name: "Fast codex" } as ProjectAgent;
  it("names the provider, not the agent", () => {
    expect(leadOptionLabel(codex, [codex, claude])).toBe("Codex");
    expect(leadOptionLabel(claude, [codex, claude])).toBe("Claude Code");
  });
  it("adds the agent's name when two agents share a provider", () => {
    expect(leadOptionLabel(codex, [codex, codex2, claude])).toBe("Codex (Codex lead)");
    expect(leadOptionLabel(codex2, [codex, codex2, claude])).toBe("Codex (Fast codex)");
  });
});

describe("changedFromProject", () => {
  it("is all false for the project's own values", () => {
    expect(Object.values(changedFromProject(settings, defaults))).not.toContain(true);
  });
  it("ignores base ref when working in the project folder", () => {
    expect(
      changedFromProject({ ...settings, workspace: "project", baseRef: "dev" }, defaults),
    ).toMatchObject({
      workspace: true,
      baseRef: false,
    });
  });
  it("does not flag the project folder when it is the only place the project offers", () => {
    // A folder without Git (or without a commit): the project folder is the default.
    const folderOnly = { ...defaults, workspace: "project" as const };
    expect(changedFromProject({ ...settings, workspace: "project" }, folderOnly).workspace).toBe(
      false,
    );
  });
  it("flags helper rows reordered from the project's", () => {
    expect(
      changedFromProject({ ...settings, helperAgents: [haiku, openCode] }, defaults).helpers,
    ).toBe(true);
  });
  it("flags turning the plan check off", () => {
    expect(
      changedFromProject({ ...settings, continueAutomatically: true }, defaults).planCheck,
    ).toBe(true);
  });
  it("flags lead agent, model and effort changes", () => {
    expect(changedFromProject({ ...settings, agentId: "a2" }, defaults).lead).toBe(true);
    expect(
      changedFromProject(
        { ...settings, selection: { ...settings.selection, model: "opus" } },
        defaults,
      ).lead,
    ).toBe(true);
    expect(
      changedFromProject(
        {
          ...settings,
          selection: { ...settings.selection, reasoningEffort: "high" },
        },
        defaults,
      ).lead,
    ).toBe(true);
  });
  it("flags permission, workers, skills and advanced", () => {
    expect(
      changedFromProject(
        {
          ...settings,
          permissionLevel: "full",
          workers: ["a2"],
          skillIds: ["s1"],
          advanced: { ...ADVANCED_DEFAULTS, maxRepairs: 3 },
          baseRef: "dev",
        },
        defaults,
      ),
    ).toMatchObject({
      permission: true,
      workers: true,
      skills: true,
      advanced: true,
      baseRef: true,
    });
  });
  it("flags local sockets against the project's default", () => {
    expect(changedFromProject({ ...settings, localSockets: true }, defaults).localSockets).toBe(
      true,
    );
    expect(
      changedFromProject({ ...settings, localSockets: true }, { ...defaults, localSockets: true })
        .localSockets,
    ).toBe(false);
  });
  it("ignores helper rows while helpers are off in both", () => {
    expect(
      changedFromProject(
        { ...settings, helpersEnabled: false, helperAgents: [] },
        { ...defaults, helpersEnabled: false },
      ).helpers,
    ).toBe(false);
  });
});

describe("step helpers", () => {
  const t26 = { key: "KIT-26", title: "A", prompt: "x", acceptance: "" };
  const t28 = { key: "KIT-28", title: "B", prompt: "y", acceptance: "" };
  it("stepGate names the first missing field", () => {
    expect(stepGate([{ key: null, title: "", prompt: "x", acceptance: "" }])).toEqual({
      ok: false,
      message: "Add a title to continue.",
    });
    expect(stepGate([{ key: null, title: "a", prompt: "", acceptance: "" }])).toEqual({
      ok: false,
      message: "Add a description to continue.",
    });
    expect(stepGate([t26, { ...t28, prompt: " " }])).toEqual({
      ok: false,
      message: "KIT-28 needs a description.",
    });
    expect(stepGate([t26, { ...t28, key: null, title: "" }])).toEqual({
      ok: false,
      message: "Task 2 needs a title.",
    });
    expect(stepGate([t26, t28])).toEqual({ ok: true });
  });
  it("clampStep sends a draft without title back to Describe", () => {
    expect(clampStep(3, stepGate([{ key: null, title: "", prompt: "", acceptance: "" }]))).toBe(1);
    expect(clampStep(3, { ok: true })).toBe(3);
  });
  it("Enter in the description does not advance", () => {
    expect(stepKeyAction({ key: "Enter", target: "textarea", step: 1, ok: true })).toBeNull();
    expect(stepKeyAction({ key: "Enter", target: "input", step: 2, ok: true })).toBe("next");
    expect(stepKeyAction({ key: "Enter", target: "input", step: 1, ok: false })).toBeNull();
    expect(stepKeyAction({ key: "Enter", target: "other", step: 3, ok: true })).toBeNull();
    expect(stepKeyAction({ key: "Escape", target: "other", step: 3, ok: true })).toBe("close");
  });
  it("Enter on a button, link, select or checkbox does not advance", () => {
    for (const target of ["button", "a", "select", "summary"]) {
      expect(keyTarget({ tagName: target.toUpperCase() })).toBe("control");
    }
    expect(keyTarget({ tagName: "INPUT", type: "checkbox" })).toBe("control");
    expect(keyTarget({ tagName: "INPUT", type: "radio" })).toBe("control");
    expect(keyTarget({ tagName: "INPUT", type: "text" })).toBe("input");
    expect(keyTarget({ tagName: "TEXTAREA" })).toBe("textarea");
    expect(keyTarget({ tagName: "DIV" })).toBe("other");
    expect(stepKeyAction({ key: "Enter", target: "control", step: 1, ok: true })).toBeNull();
    expect(stepKeyAction({ key: "Escape", target: "control", step: 1, ok: true })).toBe("close");
  });
  it("newTaskHeading pluralises", () => {
    expect(newTaskHeading(1)).toBe("New task");
    expect(newTaskHeading(3)).toBe("New tasks");
  });
});

const issue = (n: number, title: string): LinearIssue => ({
  id: `id-${n}`,
  identifier: `KIT-${n}`,
  title,
  description: null,
  url: `https://linear.app/kit/issue/KIT-${n}`,
  state: "Todo",
  stateType: "unstarted",
  blockedBy: [],
  kithTaskId: null,
  project: null,
  cycle: null,
});
const ref = (i: LinearIssue) => ({ id: i.id, identifier: i.identifier });
const kit26 = issue(26, "Package texttools with pyproject.toml");
const kit27 = issue(27, "Add CLI");
const kit28 = issue(28, "Add docs");
const kit30 = issue(30, "Release");
const imported = (i: LinearIssue): ImportedTask => ({
  id: i.id,
  issue: i,
  title: `${i.identifier}: ${i.title}`,
  prompt: "",
  acceptance: "",
});

describe("Linear issue picker", () => {
  const kit24 = issue(24, "Set up repo");
  const blocked = { ...kit27, blockedBy: [ref(kit26)] };
  it("greys out issues already linked to a Kith task", () => {
    expect(issueRowState({ ...kit24, kithTaskId: "task_1" }, [])).toEqual({
      disabled: true,
      note: "Already a Kith task",
    });
    expect(issueRowState(kit26, [kit26.id]).disabled).toBe(true);
    expect(issueRowState(kit24, [])).toEqual({ disabled: false, note: null });
  });
  it("renders blocked-by and the Add button count", () => {
    const html = renderToStaticMarkup(
      createElement(LinearIssueList, {
        issues: [kit26, blocked],
        checked: new Set([kit26.id, blocked.id]),
        exclude: [],
      }),
    );
    expect(html).toContain("blocked by KIT-26");
    expect(html).toContain("Add 2 issues");
    expect(html).toContain("2 selected");
  });
  it("Esc closes only the picker", () => {
    const calls: string[] = [];
    const event = (key: string) => ({ key, stopPropagation: () => calls.push(`stop ${key}`) });
    pickerKeyDown(event("Escape"), () => calls.push("cancel"));
    pickerKeyDown(event("Enter"), () => calls.push("cancel"));
    expect(calls).toEqual(["stop Escape", "cancel"]);
  });
  it("says Add 1 issue and disables Add at 0", () => {
    const one = renderToStaticMarkup(
      createElement(LinearIssueList, {
        issues: [kit26],
        checked: new Set([kit26.id]),
        exclude: [],
      }),
    );
    expect(one).toContain("Add 1 issue<");
    const none = renderToStaticMarkup(
      createElement(LinearIssueList, { issues: [kit26], checked: new Set<string>(), exclude: [] }),
    );
    expect(none).toMatch(/<button[^>]*disabled=""[^>]*>Add 0 issues/);
  });
});

describe("import order", () => {
  it("runsAfterFromIssues ignores relations to unselected issues", () => {
    const { runsAfter, notes } = runsAfterFromIssues([
      kit26,
      { ...kit27, blockedBy: [ref(kit26), ref(kit30)] },
      { ...kit28, blockedBy: [ref(kit26)] },
    ]);
    expect(runsAfter).toEqual({ [kit26.id]: [], [kit27.id]: [kit26.id], [kit28.id]: [kit26.id] });
    expect(notes).toEqual(["KIT-27 is also blocked by KIT-30, which isn't imported"]);
  });
  it("runsAfterFromIssues drops duplicate blockers and self-references", () => {
    const { runsAfter, notes } = runsAfterFromIssues([
      kit26,
      { ...kit27, blockedBy: [ref(kit26), ref(kit27), ref(kit26), ref(kit30), ref(kit30)] },
    ]);
    expect(runsAfter[kit27.id]).toEqual([kit26.id]);
    expect(notes).toEqual(["KIT-27 is also blocked by KIT-30, which isn't imported"]);
  });
  it("recommends a workflow only when something waits", () => {
    expect(recommendWorkflow({ a: [], b: [] })).toBe(false);
    expect(recommendWorkflow({ a: [], b: ["a"] })).toBe(true);
  });
  it("names the workflow after the project, cycle, or first title", () => {
    const tasks = [kit26, kit27, kit28].map(imported);
    expect(defaultWorkflowName(tasks, { project: "texttools packaging", cycle: "C1" })).toBe(
      "texttools packaging",
    );
    expect(defaultWorkflowName(tasks, { project: null, cycle: "Cycle 4" })).toBe("Cycle 4");
    expect(defaultWorkflowName(tasks, { project: null, cycle: null })).toBe(
      "KIT-26: Package texttools with pyproject.toml and 2 more",
    );
  });
  it("toWorkflowItems feeds stages and loop checks", () => {
    const items = toWorkflowItems(["id-26", "id-27", "id-28"], {
      "id-26": [],
      "id-27": ["id-26"],
      "id-28": ["id-26"],
    });
    expect(items).toEqual([
      { taskId: "id-26", after: [] },
      { taskId: "id-27", after: ["id-26"] },
      { taskId: "id-28", after: ["id-26"] },
    ]);
    expect(workflowStages(items)).toEqual([["id-26"], ["id-27", "id-28"]]);
    expect(wouldCreateLoop(items, "id-26", "id-27")).toBe(true);
  });
});

describe("NewTaskForm · Describe step", () => {
  const project = {
    id: "p1",
    name: "texttools",
    folderMissing: false,
    baseRef: "main",
    permissionLevel: "ask",
    helpersEnabled: false,
    helperAgents: [],
    skillDefaults: [],
    enabledRuntimes: ["claude"],
    defaultSelection: haiku,
    canonicalPath: "/tmp/texttools",
  } as unknown as Project;
  const kit26: LinearIssue = {
    id: "i26",
    identifier: "KIT-26",
    title: "Add a stats command",
    description: null,
    url: "https://linear.app/x/KIT-26",
    state: "Todo",
    stateType: "unstarted",
    blockedBy: [],
    kithTaskId: null,
    project: null,
    cycle: null,
  };
  const draft = (over: Partial<TaskDraft> = {}): TaskDraft => ({
    projectId: "p1",
    title: "Add a stats command",
    prompt: "Print lines, words and characters.",
    acceptance: "",
    selection: haiku,
    agentId: null,
    baseRef: "main",
    selectedSkillIds: [],
    created: null,
    ...over,
  });
  const render = (props: {
    initialDraft: TaskDraft;
    initialStep?: 1 | 2 | 3;
    edit?: {
      draft: TaskDraft;
      readOnly: boolean;
      livePermissions?: TaskSettingsEdit["livePermissions"];
      liveFallback?: TaskSettingsEdit["liveFallback"];
      onSave: () => Promise<void>;
    };
  }) =>
    renderToStaticMarkup(
      createElement(NewTaskForm, {
        projects: [project],
        inventory: null,
        onNavigate: () => {},
        ...props,
      }),
    );

  it("opens on Describe with the three steps", () => {
    const html = render({ initialDraft: draft({ title: "", prompt: "" }) });
    expect(html).toContain("1 · Describe");
    expect(html).toContain("2 · How it runs");
    expect(html).toContain("3 · Review");
    expect(html).toContain("Import from ▾");
    expect(html).toContain("+ Acceptance criteria");
    expect(html).toContain("Worktree (recommended)");
    expect(html).toContain("Auto-approve in the task&#x27;s folder");
    expect(html).toContain("Permissions");
    expect(html).not.toContain('role="tab"');
  });
  it("Allow local sockets sits under Permissions: off by default, its warning only when on", () => {
    const off = render({ initialDraft: draft() });
    expect(off).toContain("Execution environment");
    expect(off).toContain("Allow local sockets");
    expect(off).toContain("Allow multiprocessing and access to local services.");
    expect(off).not.toMatch(/aria-label="Allow local sockets"[^>]*checked/);
    expect(off).not.toContain("through their sockets.");
    const on = render({ initialDraft: draft({ allowLocalSockets: true }) });
    expect(on).toMatch(/aria-label="Allow local sockets"[^>]*checked/);
    expect(on).toContain("Agents can reach services on this computer through their sockets.");
  });
  it("Allow local sockets follows the project's default", () => {
    const html = renderToStaticMarkup(
      createElement(NewTaskForm, {
        projects: [
          {
            ...project,
            agentAccess: {
              projectOnlyReads: false,
              noDevices: false,
              noLocalServices: false,
              localSockets: true,
            },
          },
        ],
        inventory: null,
        onNavigate: () => {},
        initialDraft: draft(),
      }),
    );
    expect(html).toMatch(/aria-label="Allow local sockets"[^>]*checked/);
  });
  it("at Full access local sockets are always allowed and locked", () => {
    const html = render({ initialDraft: draft({ permissionLevel: "full" }) });
    expect(html).toContain("Always allowed at Full access (no sandbox).");
    expect(html).toMatch(
      /aria-label="Allow local sockets"[^>]*checked[^>]*disabled|aria-label="Allow local sockets"[^>]*disabled[^>]*checked/,
    );
  });
  it("Describe footer disables Skip to Review until title and description", () => {
    const html = render({ initialDraft: draft({ title: "Add a stats command", prompt: "" }) });
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Skip to Review/);
    expect(html).toContain("Add a description to continue.");
  });
  it("in-place mode hides Starting from", () => {
    expect(render({ initialDraft: draft({ workspace: "project" }) })).not.toContain(
      "Starting from",
    );
    expect(render({ initialDraft: draft({ workspace: "isolated" }) })).toContain(
      "branch or commit the worktree starts from",
    );
  });
  it("Import from ▾ offers Page… beside Linear issue…; a linked issue keeps Page… off", () => {
    const html = render({ initialDraft: draft({ title: "", prompt: "" }) });
    expect(html).toMatch(/>Linear issue…<\/button><button[^>]*>Page…<\/button>/);
    const linked = render({ initialDraft: draft({ linkedIssue: kit26 }) });
    expect(linked).toContain(
      'title="A page can be imported into a single task without a Linear issue.">Page…',
    );
    expect(linked).not.toContain("Linked to page");
  });
  it("shows the linked issue bar and keeps fields editable", () => {
    const html = render({ initialDraft: draft({ linkedIssue: kit26 }) });
    expect(html).toContain("Linked to KIT-26");
    expect(html).toContain("Unlink ✕");
    expect(html).toContain("Filled from the issue — edit freely.");
  });
  it("every step section can take focus when there is no heading", () => {
    for (const [step, name] of [
      [1, "Describe"],
      [2, "How it runs"],
      [3, "Review"],
    ] as const) {
      const html = render({ initialStep: step, initialDraft: draft() });
      expect(html).toMatch(
        new RegExp(
          `<section[^>]*aria-label="${name}"[^>]*tabindex="-1"|<section[^>]*tabindex="-1"[^>]*aria-label="${name}"`,
        ),
      );
    }
  });
  it("restores the draft's step", () => {
    const html = render({ initialDraft: draft({ step: 2 }) });
    expect(html).toContain("Next: Review →");
    expect(html).not.toContain("Import from ▾");
  });

  describe("How it runs step", () => {
    it("shows the lead agent, the plan check and folded options with summaries", () => {
      const html = render({
        initialStep: 2,
        initialDraft: draft({
          helpersEnabled: true,
          helperAgents: [openCode, haiku],
          maxHelperAgents: 2,
        }),
      });
      expect(html).toContain("All optional — the project&#x27;s defaults are already filled in.");
      expect(html).toContain("Lead agent");
      expect(html).not.toContain("Who leads?");
      const workers = html.indexOf(">Delegate to worker agents</strong>");
      const helpers = html.indexOf(">Helper agents</strong>");
      expect(workers).toBeGreaterThan(-1);
      expect(helpers).toBeGreaterThan(workers);
      expect(html).toContain("Plans the task, answers you in Chat, and reviews the work.");
      expect(html).toContain(
        "Lets the lead assign steps to workers who edit files in separate worktrees.",
      );
      expect(html).toContain("Look things up and report back. Their access is read-only.");
      expect(html).toContain('aria-label="About delegating to workers"');
      expect(html).toContain('aria-label="About helper agents"');
      expect(html).toMatch(
        /aria-label="Delegate to worker agents"[^>]*><span class="switch-track"[^>]*><span[^>]*><\/span><\/span><\/label><\/summary>/,
      );
      expect(html).toMatch(
        /aria-label="Helper agents on" checked=""\/><span class="switch-track"[^>]*><span[^>]*><\/span><\/span><\/label><\/summary>/,
      );
      expect(html).toContain("They never edit files. New websites still ask you first.");
      expect(html).toContain(
        "Cheap models (haiku, gpt-6-luna, deepseek flash) are usually enough.",
      );
      expect(html).toContain("Up to 2 run at once per task (change it in Advanced settings).");
      expect(html).toContain("This project has no skills yet.");
      expect(html).toContain("Create one in the project&#x27;s Skills tab →");
      expect(html).toContain("Ask me to approve any proposed work plan");
      expect(html).toContain("MORE OPTIONS · all optional");
      expect(html).toContain("On · 1st choice OpenCode, 2nd Claude haiku");
      expect(html).toMatch(
        /<details class="exec-card option-row" open=""><summary><span><span class="row wrap"><strong class="option-name">Helper agents/,
      );
      expect(html).toContain("Max helper agents 2");
      expect(html).toContain("None");
      expect(html).toContain("← Back");
      expect(html).toContain("Next: Review →");
      expect(html).not.toContain("(for this task)");
      expect(html).not.toContain("Approve plans automatically");
      expect(html).toContain("Choose a lead agent above.");
    });
    it("allows worker delegation for a direct-folder draft", () => {
      const html = render({
        initialStep: 2,
        initialDraft: draft({ workspace: "project", allowMultipleAgents: true }),
      });
      expect(html).not.toContain("Worker delegation requires Worktree mode.");
      expect(html).not.toContain("Unavailable");
      expect(html).toContain("workers take their steps one at a time");
    });

    it("marks a section Changed when it differs from the project", () => {
      expect(render({ initialStep: 2, initialDraft: draft({ maxHelperAgents: 2 }) })).toMatch(
        /Advanced settings.*Changed.*Max helper agents 2/s,
      );
    });
    it("plan check switch is on when plans are not auto-approved", () => {
      expect(
        render({ initialStep: 2, initialDraft: draft({ continueAutomatically: false }) }),
      ).toMatch(/aria-label="Ask me to approve any proposed work plan"[^>]*checked/);
      expect(
        render({ initialStep: 2, initialDraft: draft({ continueAutomatically: true }) }),
      ).not.toMatch(/aria-label="Ask me to approve any proposed work plan"[^>]*checked/);
    });
  });

  describe("Review step", () => {
    const cards = [
      "Lead agent",
      "Works in",
      "Permissions",
      "Plan approval",
      "Delegate to worker agents",
      "Helper agents",
      "Skills",
      "Advanced settings",
    ];
    it("shows the Task card and one card per setting, each with Edit", () => {
      const html = render({
        initialStep: 3,
        initialDraft: draft({
          title: "Add a stats command",
          prompt: "Add a `stats` command…",
          linkedIssue: kit26,
          acceptance: "a\nb",
          permissionLevel: "workspace",
          continueAutomatically: false,
          helpersEnabled: true,
          helperAgents: [openCode, haiku],
          maxHelperAgents: 2,
        }),
      });
      for (const title of ["Task", ...cards])
        expect(html).toMatch(new RegExp(`<h4>${title}</h4><button[^>]*>Edit</button>`));
      for (const text of [
        "<strong>Add a stats command</strong>",
        "Acceptance criteria:</span> 2 items",
        "KIT-26</span> · Kith posts progress there",
        "Worktree, from <b>main</b> branch",
        "Your folder changes only when you merge",
        "Auto-approve in the task&#x27;s folder",
        "New websites and folders outside the task&#x27;s folder still ask you.",
        "You approve the plan first",
        "It waits for your OK before changing files",
        "1st OpenCode · deepseek-v4.1-flash",
        "2nd Claude Code · haiku",
        "The lead does all the work itself",
        'Max helper agents: 2 <span class="muted">(default 4)</span>',
        "Everything else: project defaults",
        "Start right away",
      ])
        expect(html).toContain(text);
      expect(html).not.toContain(" lead lead");
      expect(html).not.toContain("exec-summary");
      expect(html).toMatch(/>Create<\/button>/);
    });
    it("in place, autonomous, helpers off and defaults read plainly", () => {
      const html = render({
        initialStep: 3,
        initialDraft: draft({
          workspace: "project",
          permissionLevel: "full",
          continueAutomatically: true,
          helpersEnabled: false,
        }),
      });
      for (const text of [
        "Acceptance criteria:</span> none",
        "Your project folder",
        "Your files change as it works",
        "Full access",
        "Agents can run any command and change files anywhere on this machine without asking; only deleting your system or home folder is refused.",
        "Starts right away",
        "You still review and merge the result",
        "Helper agents</h4>",
        "Project defaults",
      ])
        expect(html).toContain(text);
      expect(html).toMatch(/Helper agents<\/h4>.*?<div class="review-card-body"><div>Off<\/div>/s);
      expect(html).toMatch(/Skills<\/h4>.*?<div class="review-card-body"><div>None<\/div>/s);
      expect(html).not.toContain("Linked issue");
      expect(html).not.toContain("Everything else");
    });
    it("helpers on with none chosen", () => {
      const html = render({
        initialStep: 3,
        initialDraft: draft({ helpersEnabled: true, helperAgents: [] }),
      });
      expect(html).toContain("On, none chosen");
    });
    it("edit mode shows the cards without Create or Start right away", () => {
      const saved = draft();
      const html = render({
        initialStep: 3,
        initialDraft: saved,
        edit: { draft: saved, readOnly: false, onSave: async () => {} },
      });
      for (const title of cards) expect(html).toContain(`<h4>${title}</h4>`);
      expect(html).not.toContain("Start right away");
      expect(html).not.toMatch(/>Create<\/button>/);
    });
    it("read-only edit mode hides every Edit link", () => {
      const saved = draft();
      const html = render({
        initialStep: 3,
        initialDraft: saved,
        edit: { draft: saved, readOnly: true, onSave: async () => {} },
      });
      for (const title of cards) expect(html).toContain(`<h4>${title}</h4>`);
      expect(html).toContain("Settings are fixed once a task starts.");
      expect(html).not.toContain(">Edit<");
    });
    it("a running task keeps only Permissions editable in Describe", () => {
      const saved = draft();
      const html = render({
        initialStep: 1,
        initialDraft: saved,
        edit: {
          draft: saved,
          readOnly: true,
          livePermissions: {
            taskId: "t",
            level: "workspace",
            place: { kind: "isolated", path: null },
            onChanged: () => {},
          },
          onSave: async () => {},
        },
      });
      expect(html).toContain("can change while running");
      expect(html).toContain("Greyed-out settings are fixed once a task starts.");
      expect(html).not.toContain("PERMISSIONS");
      const perm = html.slice(html.indexOf('aria-label="Permissions"'));
      expect(perm.slice(0, perm.indexOf("</fieldset>"))).not.toContain("disabled");
      expect(html.match(/<fieldset[^>]*disabled/g)?.length).toBe(2);
    });
    it("a running task greys out How it runs but keeps the worker-fallback switch live", () => {
      const saved = { ...draft(), allowMultipleAgents: true };
      const html = render({
        initialStep: 2,
        initialDraft: saved,
        edit: {
          draft: saved,
          readOnly: true,
          liveFallback: {
            taskId: "t",
            value: { enabled: false, order: [] },
            onChanged: () => {},
          },
          onSave: async () => {},
        },
      });
      // Every other section of How it runs sits in a disabled fieldset; the switch does not.
      expect(html.match(/<fieldset[^>]*disabled/g)?.length).toBeGreaterThanOrEqual(3);
      const lead = html.slice(html.indexOf("Lead agent"));
      expect(html.slice(0, html.indexOf("Lead agent")).lastIndexOf("disabled")).toBeGreaterThan(-1);
      expect(lead.length).toBeGreaterThan(0);
      expect(html).not.toContain("All optional");
    });
  });
});

describe("startCreated", () => {
  const a = { id: "t1" } as Task;
  const b = { id: "t2" } as Task;
  const wf = { id: "w1" } as TaskWorkflow;
  const recorder = () => {
    const calls: string[] = [];
    const api = {
      startLead: async (id: string) => void calls.push(`task ${id}`),
      startWorkflow: async (id: string) => void calls.push(`wf ${id}`),
    };
    return { calls, api: api as never };
  };
  it("startCreated starts the workflow, not its tasks", async () => {
    const { calls, api } = recorder();
    await startCreated({ tasks: [a, b], workflow: wf }, true, api);
    expect(calls).toEqual([`wf ${wf.id}`]);
  });
  it("starts each task without a workflow", async () => {
    const { calls, api } = recorder();
    await startCreated({ tasks: [a, b], workflow: null }, true, api);
    expect(calls).toEqual(["task t1", "task t2"]);
  });
  it("startCreated does nothing when Start right away is off", async () => {
    const { calls, api } = recorder();
    await startCreated({ tasks: [a, b], workflow: wf }, false, api);
    expect(calls).toEqual([]);
  });
});

describe("several tasks from Linear", () => {
  const project = {
    id: "p1",
    name: "texttools",
    folderMissing: false,
    baseRef: "main",
    permissionLevel: "ask",
    helpersEnabled: false,
    helperAgents: [],
    skillDefaults: [],
    enabledRuntimes: ["claude"],
    defaultSelection: haiku,
    canonicalPath: "/tmp/texttools",
  } as unknown as Project;
  const row = (i: LinearIssue, acceptance = "") => ({
    id: i.id,
    issue: i,
    title: i.title,
    prompt: `Do ${i.identifier}.`,
    acceptance,
  });
  const r26 = row(kit26, "a\nb");
  const r27 = row(kit27);
  const r28 = row(kit28);
  const order = { [kit26.id]: [], [kit27.id]: [kit26.id], [kit28.id]: [kit26.id] };
  const draft = (over: Partial<TaskDraft> = {}): TaskDraft => ({
    projectId: "p1",
    title: "",
    prompt: "",
    acceptance: "",
    selection: haiku,
    agentId: null,
    baseRef: "main",
    selectedSkillIds: [],
    created: null,
    ...over,
  });
  const render = (props: { initialDraft: TaskDraft; initialStep?: 1 | 2 | 3 }) =>
    renderToStaticMarkup(
      createElement(NewTaskForm, {
        projects: [project],
        inventory: null,
        onNavigate: () => {},
        ...props,
      }),
    );
  const tasks = [kit26, kit27, kit28].map(imported);

  it("restores the step, rows and order from a draft", () => {
    const html = render({
      initialDraft: draft({ step: 3, imported: [r26, r27, r28], runsAfter: order }),
    });
    expect(html).toContain('aria-label="Review"');
    expect(html).toContain("Stage 2 · side by side");
    // The same draft without its descriptions cannot open on Review.
    const empty = render({
      initialDraft: draft({ step: 3, imported: [{ ...r26, prompt: "" }, r27], runsAfter: order }),
    });
    expect(empty).toContain('aria-label="Describe"');
  });
  it("lists several tasks with waits-for and applies-to-all", () => {
    const html = render({ initialDraft: draft({ imported: [r26, r27, r28], runsAfter: order }) });
    expect(html).toContain("New tasks");
    expect(html).toContain("3 tasks from Linear");
    expect(html).toContain("waits for KIT-26");
    expect(html).toContain("applies to all");
    expect(html).toContain("· 2 criteria");
    expect(html).toContain("Working directory");
    expect(html).toContain("Execution environment");
  });
  it("Review asks how they should run and previews stages", () => {
    const html = render({
      initialStep: 3,
      initialDraft: draft({
        imported: [r26, r27, r28],
        runsAfter: order,
        runAs: "workflow",
        workflowName: "texttools packaging",
      }),
    });
    for (const t of [
      "3 tasks · texttools · each linked to its Linear issue",
      "<h4>Lead agent</h4>",
      "<h4>Advanced settings</h4>",
      "How should they run?",
      "As a workflow",
      "recommended — these issues depend on each other",
      "As separate tasks",
      "Workflow name",
      "Stage 1",
      "Stage 2 · side by side",
      "Nothing — starts first",
      "Tasks in the same stage run side by side. You can also change the order later on the Workflows page.",
    ])
      expect(html).toContain(t);
    expect(html).toMatch(/>Create workflow<\/button>/);
  });
  it("separate tasks create N tasks without the order editor", () => {
    const html = render({
      initialStep: 3,
      initialDraft: draft({ imported: [r26, r27, r28], runsAfter: order, runAs: "separate" }),
    });
    expect(html).toMatch(/>Create 3 tasks<\/button>/);
    expect(html).not.toContain("Nothing — starts first");
  });
  it("a loop from Linear shows the note and disables Create", () => {
    const html = render({
      initialStep: 3,
      initialDraft: draft({
        imported: [r26, r27],
        runsAfter: { [kit26.id]: [kit27.id], [kit27.id]: [kit26.id] },
        runAs: "workflow",
        workflowName: "w",
      }),
    });
    expect(html).toContain("KIT-26 can&#x27;t run after KIT-27 — it already waits for KIT-26.");
    expect(html).not.toContain("Stage 1");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Create workflow/);
  });
  it("disables loop-making choices in + add", () => {
    const html = renderToStaticMarkup(
      createElement(RunsAfterEditor, {
        tasks,
        runsAfter: order,
        notes: [],
        onChange() {},
        openMenuFor: kit26.id,
      }),
    );
    expect(html.match(/disabled[^>]*>[^<]*KIT-2[78][\s\S]*?would create a loop/g)?.length).toBe(2);
  });
  it("shows notes about issues that aren't imported", () => {
    const html = renderToStaticMarkup(
      createElement(RunsAfterEditor, {
        tasks,
        runsAfter: order,
        notes: ["KIT-27 is also blocked by KIT-30, which isn't imported"],
        onChange() {},
      }),
    );
    expect(html).toContain("KIT-27 is also blocked by KIT-30, which isn&#x27;t imported");
    expect(html).toContain("KIT-26 ✕");
    expect(html).toContain("+ add");
  });
  it("loopNote", () => {
    expect(loopNote("KIT-26", ["KIT-27", "KIT-28"])).toBe(
      "KIT-26 can't run after KIT-27 or KIT-28 — they already wait for KIT-26.",
    );
    expect(loopNote("KIT-26", ["KIT-27"])).toBe(
      "KIT-26 can't run after KIT-27 — it already waits for KIT-26.",
    );
  });
  it("importing more keeps edited order for existing rows", () => {
    const prev = { [kit26.id]: [], [kit27.id]: [] };
    const computed = { [kit26.id]: [], [kit27.id]: [kit26.id], [kit28.id]: [kit27.id] };
    expect(mergeRunsAfter(prev, computed)).toEqual({
      [kit26.id]: [],
      [kit27.id]: [],
      [kit28.id]: [kit27.id],
    });
  });
  it("removing a row drops it from every Runs after", () => {
    expect(withoutRow(order, kit26.id)).toEqual({ [kit27.id]: [], [kit28.id]: [] });
  });
  it("names the shared Linear project", () => {
    expect(sharedOf([{ ...kit26, project: { id: "p", name: "Pkg" } }, kit27])).toEqual({
      project: null,
      cycle: null,
    });
    const p = { id: "p", name: "Pkg" };
    expect(
      sharedOf([
        { ...kit26, project: p },
        { ...kit27, project: p },
      ]).project,
    ).toBe("Pkg");
  });
  it("after creating a workflow opens it with a confirmation", () => {
    const wf = { id: "w1", name: "texttools packaging" } as TaskWorkflow;
    const t = [{ id: "t1" }, { id: "t2" }] as Task[];
    expect(createdView({ tasks: t, workflow: wf }, ["KIT-26", "KIT-27"], true)).toEqual({
      name: "workflows",
      id: "w1",
      notice: 'Created workflow "texttools packaging" with 2 tasks from Linear (KIT-26, KIT-27).',
    });
    expect(createdView({ tasks: t, workflow: null }, [], true)).toEqual({ name: "tasks" });
    expect(createdView({ tasks: [t[0] as Task], workflow: null }, [], true)).toEqual({
      name: "task",
      id: "t1",
    });
  });
  it("mixed rows with a typed task don't claim to be from Linear", () => {
    const typed = { id: "typed", issue: null, title: "Typed", prompt: "Do it.", acceptance: "" };
    const step1 = render({ initialDraft: draft({ imported: [typed, r26] }) });
    expect(step1).toContain("2 tasks<");
    expect(step1).not.toContain("tasks from Linear");
    const review = render({
      initialStep: 3,
      initialDraft: draft({ imported: [typed, r26], runAs: "separate" }),
    });
    expect(review).toContain("2 tasks · texttools<");
    expect(review).not.toContain("each linked to its Linear issue");
    const wf = { id: "w1", name: "w" } as TaskWorkflow;
    expect(
      createdView({ tasks: [{ id: "a" }, { id: "b" }] as Task[], workflow: wf }, ["KIT-26"], false),
    ).toMatchObject({ notice: 'Created workflow "w" with 2 tasks (KIT-26).' });
  });
  it("folded rows preview the issue's own text, and a typed row its description", () => {
    const issue = { ...kit26, description: "Count words in a file." };
    const typed = { id: "typed", issue: null, title: "Typed", prompt: "Do it.", acceptance: "" };
    const html = render({
      initialDraft: draft({
        imported: [typed, { ...r26, issue, prompt: "Linear issue KIT-26 preamble" }],
      }),
    });
    expect(html).toContain("Count words in a file.");
    expect(html).toContain("Do it.");
    expect(html).not.toContain("preamble");
  });
  it("a project change clears Linear links; a restored draft keeps them", () => {
    expect(keepsLinks("p1", "p1")).toBe(true);
    expect(keepsLinks(null, "p2")).toBe(false);
    expect(keepsLinks("p1", "p2")).toBe(false);
    expect(render({ initialDraft: draft({ imported: [r26, r27] }) })).toContain(
      "2 tasks from Linear",
    );
  });
  it("locks the form once the batch is created", () => {
    expect(formLocked({ readOnly: false, busy: false, created: true })).toBe(true);
    expect(formLocked({ readOnly: false, busy: false, created: false })).toBe(false);
  });
  it("a created batch restored from a draft stays locked and Create only starts it", async () => {
    const made = { tasks: [{ id: "a" }, { id: "b" }] as Task[], workflow: null };
    const html = render({ initialDraft: draft({ imported: [r26, r27], created: made }) });
    expect(html).toContain("Created — only starting is left.");
    expect(html).toMatch(/<fieldset class="task-form-fields" disabled/);
    const calls: string[] = [];
    const steps = {
      make: async () => {
        calls.push("create");
        return made;
      },
      keep: () => calls.push("keep"),
      start: async () => {
        calls.push("start");
        throw new Error("Lead busy.");
      },
    };
    // First Create: made, kept, then the start fails.
    expect(await runCreate(null, steps)).toEqual({
      made,
      error: "Tasks were created but could not start: Lead busy. Click Create again to retry.",
    });
    // After reopening, the restored batch is only started again.
    calls.length = 0;
    await runCreate(made, steps);
    expect(calls).toEqual(["start"]);
  });
  it("says once that one task could not start, with one period", () => {
    expect(startFailed(1, "No agent.")).toBe(
      "Task was created but could not start: No agent. Click Create again to retry.",
    );
  });
});

describe("agent fallback setting", () => {
  const workers = [
    { id: "a1", label: "Claude Code · haiku" },
    { id: "a2", label: "OpenCode · deepseek-v4.1-flash" },
    { id: "a3", label: "Codex · gpt-6-luna" },
  ];
  const draw = (over: Partial<Parameters<typeof WorkerFallbackSetting>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(WorkerFallbackSetting, {
        value: { enabled: true, order: ["a1", "a2", "a3"] },
        workers,
        heldAgentIds: new Map(),
        onChange: () => {},
        ...over,
      }),
    );
  it("keeps the order to exactly the selected workers", () => {
    expect(fallbackOrder(["a2", "a1"], ["a1", "a2", "a3"])).toEqual(["a2", "a1", "a3"]);
    expect(fallbackOrder(["a2", "a1", "a3"], ["a1", "a3"])).toEqual(["a1", "a3"]);
    expect(fallbackOrder([], ["a1", "a2"])).toEqual(["a1", "a2"]);
  });
  it("shows the copy, a numbered list and edge buttons disabled", () => {
    const html = draw();
    expect(html).toContain("Switch agents when a login runs out");
    expect(html).toContain("Try in this order:");
    expect(html).toContain("Claude Code · haiku");
    expect(html).toContain("If a lead or worker reaches its usage limit");
    expect(html).toMatch(/aria-label="Move Claude Code · haiku up"[^>]*disabled/);
    expect(html).toMatch(/aria-label="Move Codex · gpt-6-luna down"[^>]*disabled/);
    expect(html).not.toMatch(/aria-label="Move OpenCode · deepseek-v4.1-flash up"[^>]*disabled/);
  });
  it("shows the default order (every enabled agent) with arrows when none is chosen", () => {
    const html = draw({ value: { enabled: true, order: [] } });
    expect(html).toContain("All project agents, by default");
    expect(html).toMatch(/Claude Code · haiku[\s\S]*OpenCode[\s\S]*Codex/);
    expect(html).toContain('aria-label="Move OpenCode · deepseek-v4.1-flash up"');
    // Everything is already listed: nothing to add.
    expect(html).not.toContain("+ Add agent");
  });
  it("hides the list while off and marks used-up logins", () => {
    expect(draw({ value: { enabled: false, order: [] } })).not.toContain("Try in this order:");
    const html = draw({ heldAgentIds: new Map([["a3", "Codex"]]) });
    expect(html).toContain("skipped now · Codex login used up");
  });
  it("Review reads On with the order, or Off", () => {
    const names = new Map(workers.map((worker) => [worker.id, worker.label]));
    expect(workerFallbackLine({ enabled: true, order: ["a1", "a2"] }, names)).toBe(
      "Switch agents when a login runs out: On (Claude Code · haiku → OpenCode · deepseek-v4.1-flash)",
    );
    expect(workerFallbackLine({ enabled: false, order: [] }, names)).toBe(
      "Switch agents when a login runs out: Off",
    );
  });
  it("is offered in New task even while delegation is off", () => {
    const html = renderToStaticMarkup(
      createElement(NewTaskForm, {
        projects: [{ id: "p1" } as never],
        inventory: null,
        onNavigate: () => {},
        initialStep: 2,
        initialDraft: {
          projectId: "p1",
          title: "t",
          prompt: "p",
          acceptance: "",
          selection: haiku,
          agentId: null,
          baseRef: "main",
          selectedSkillIds: [],
          created: null,
        },
      }),
    );
    expect(html).toContain("Switch agents when a login runs out");
  });
});

describe("agent fallback in drafts and policy", () => {
  const fb = { enabled: true, order: ["a2", "a1"] };
  it("the draft schema keeps workerFallback through save and restore", () => {
    const draft = {
      projectId: "p1",
      title: "t",
      prompt: "p",
      acceptance: "",
      selection: haiku,
      agentId: null,
      baseRef: "main",
      selectedSkillIds: [],
      created: null,
      workerFallback: fb,
    };
    expect(TaskDraftSchema.parse(JSON.parse(JSON.stringify(draft))).workerFallback).toEqual(fb);
  });
  it("draftFromTask preserves the policy's legacy worker fallback", () => {
    const policy = EnginePolicySchema.parse({
      leadAgentId: "a1",
      allowMultipleAgents: true,
      allowInternalCommits: true,
      workerAgentIds: ["a1", "a2"],
      workerFallback: fb,
    });
    const task = { projectId: "p1", title: "T", prompt: "P", acceptanceCriteria: null } as never;
    expect(draftFromTask(task, policy, undefined).agentFallback).toEqual(fb);
  });
  it("draftFromTask keeps a task's own local sockets choice; the project's default reads as default", () => {
    const task = { projectId: "p1", title: "T", prompt: "P", acceptanceCriteria: null } as never;
    const project = {
      permissionLevel: "ask",
      agentAccess: { projectOnlyReads: false, noDevices: false, noLocalServices: false },
    } as never;
    const policy = (allowLocalSockets?: boolean) =>
      EnginePolicySchema.parse({
        leadAgentId: "a1",
        ...(allowLocalSockets === undefined ? {} : { allowLocalSockets }),
      });
    expect(draftFromTask(task, policy(true), project).allowLocalSockets).toBe(true);
    expect(draftFromTask(task, policy(false), project).allowLocalSockets).toBeNull();
    expect(draftFromTask(task, policy(), project).allowLocalSockets).toBeNull();
  });
  it("accepts fallback for a task with no delegated workers", () => {
    const policy = EnginePolicySchema.parse({
      leadAgentId: "a1",
      agentFallback: { enabled: true, order: ["a2"] },
    });
    expect(policy.agentFallback).toEqual({ enabled: true, order: ["a2"] });
  });
});

describe("the project must be ready before leaving Describe", () => {
  const ready = { projectId: "p1", usable: 1, folderMissing: false, git: null } as const;
  it("passes a project with Git and a commit", () => {
    expect(projectCheck(ready)).toEqual({ ok: true });
  });
  it("names each problem", () => {
    const kind = (input: Partial<Parameters<typeof projectCheck>[0]>) => {
      const result = projectCheck({ ...ready, ...input });
      return result.ok ? "ok" : result.kind;
    };
    expect(kind({ projectId: "", usable: 0 })).toBe("no-projects");
    expect(kind({ projectId: "" })).toBe("none-chosen");
    expect(kind({ folderMissing: true, git: "repository" })).toBe("folder-missing");
    // Any folder takes tasks: a task in the folder runs no Git (an isolated one needs Git and a
    // commit, and the form offers it only then).
    expect(kind({ git: "repository" })).toBe("ok");
    expect(kind({ git: "commit" })).toBe("ok");
    expect(kind({ git: "checking" })).toBe("checking");
  });
  it("shows a problem as an alert", () => {
    const render = (input: Partial<Parameters<typeof projectCheck>[0]>) => {
      const problem = projectCheck({ ...ready, ...input });
      if (problem.ok) throw new Error("expected a problem");
      return renderToStaticMarkup(createElement(ProjectProblem, { problem }));
    };
    const none = render({ projectId: "", usable: 0 });
    expect(none).toContain('role="alert"');
    expect(none).toContain("add a project in Projects first");
    expect(none).not.toContain("Initialize Git");
    expect(render({ folderMissing: true })).toContain("folder is missing");
    // A Git check in progress is not an error.
    const checking = render({ git: "checking" });
    expect(checking).not.toContain('role="alert"');
    expect(checking).toContain("Checking the project folder");
  });
});

describe("a task in the project folder, as the form describes it", () => {
  it("works in any folder; isolated needs Git and a commit", () => {
    expect(isolatedAvailable(null)).toBe(true);
    expect(isolatedAvailable("repository")).toBe(false);
    expect(isolatedAvailable("commit")).toBe(false);
  });
  it("says Kith keeps no copy, and warns when the repository has uncommitted changes", () => {
    const text = inFolderNotes("/p", { git: null, dirty: true }).join(" ");
    expect(text).toContain("The agent edits your real files in /p");
    expect(text).toContain("Kith keeps no copy and commits nothing");
    expect(text).toContain(
      "This repository has uncommitted changes: yours and the task's will be mixed in git diff.",
    );
    expect(inFolderNotes("/p", { git: null, dirty: false }).join(" ")).not.toContain(
      "uncommitted changes",
    );
    expect(inFolderNotes("/p", { git: "repository", dirty: false }).join(" ")).toContain(
      "nothing tracks what changed",
    );
  });
});

describe("worker models and agent fallback are separate", () => {
  const make = (id: string, runtime: string, model: string) =>
    ({
      id,
      name: runtimeLabel(runtime),
      runtime,
      profileId: null,
      provider: null,
      model,
      reasoningEffort: null,
      enabled: true,
    }) as unknown as ProjectAgent;
  // The user's setup: Codex leads, OpenCode and Claude Code are workers, pi is not ticked.
  const codex = make("codex", "codex", "gpt-6");
  const oc = make("oc", "opencode", "deepseek-v4.1-flash");
  const pi = make("pi", "pi", "pi-model");
  const cc = make("cc", "claude", "sonnet");
  const agents = [codex, oc, pi, cc];
  const leadSelection: RuntimeSelection = {
    runtime: "codex",
    profileId: null,
    provider: null,
    model: "gpt-6",
    reasoningEffort: null,
  };
  // An older draft kept a model for pi from when fallback-only agents had a row.
  const stale = { pi: { provider: null, model: "pi-old", reasoningEffort: "high" } };
  const state = (over: Partial<NewTaskState> = {}) =>
    ({
      inventory: null,
      selection: leadSelection,
      setSelection: () => {},
      effortChosen: false,
      setEffortChosen: () => {},
      agents,
      agentId: "codex",
      setAgentId: () => {},
      workerAgentIds: ["codex", "oc", "cc"],
      setWorkerAgentIds: () => {},
      selectedWorkerIds: ["codex", "oc", "cc"],
      agentFallback: { enabled: true, order: [] },
      setAgentFallback: () => {},
      multipleEnabled: true,
      setAllowMultipleAgents: () => {},
      helpersEnabled: false,
      setHelpersEnabled: () => {},
      helperRows: [],
      setHelperRows: () => {},
      enabledRuntimes: ["codex", "opencode", "claude", "pi"],
      continueAutomatically: true,
      setContinueAutomatically: () => {},
      project: null,
      advanced: ADVANCED_DEFAULTS,
      setAdvanced: () => {},
      availableSkills: [],
      selectedSkillIds: [],
      setSelectedSkillIds: () => {},
      changed: {
        lead: false,
        planCheck: false,
        workers: false,
        helpers: false,
        skills: false,
        advanced: false,
      },
      edit: null,
      profiles: [],
      modelAccess: [],
      globalDefaults: [],
      workerModels: stale,
      setWorkerModels: () => {},
      defaults: { agent: codex },
      noGlobalProviders: false,
      workspace: "isolated",
      permissionLevel: "ask",
      folderPlaces: {},
      several: false,
      linkedPage: null,
      ...over,
    }) as unknown as NewTaskState;
  const howItRuns = (over: Partial<NewTaskState> = {}) =>
    renderToStaticMarkup(
      createElement(HowItRunsStep, { state: state(over), onNavigate: () => {} }),
    );
  const modelRows = (html: string) =>
    [...html.matchAll(/aria-label="Model for ([^"]+)"/g)].map((match) => match[1]);

  it("the worker table shows only ticked workers, whatever the fallback list says", () => {
    for (const order of [[], ["pi", "oc"], ["cc", "pi", "codex", "oc"]]) {
      const html = howItRuns({ agentFallback: { enabled: true, order } });
      expect(modelRows(html)).toEqual(["Codex", "OpenCode", "Claude Code"]);
      expect(html).not.toContain("(fallback)");
    }
  });
  it("a fallback-only agent gets no model row, with delegation on or off", () => {
    const off = howItRuns({ multipleEnabled: false, selectedWorkerIds: [] });
    expect(modelRows(off)).toEqual([]);
    expect(off).not.toContain("(fallback)");
    // It is listed in the fallback order with its own model, not an old task choice.
    expect(off).toContain("pi · pi-model");
    expect(off).not.toContain("pi-old");
    const on = howItRuns();
    expect(on).toContain("pi · pi-model");
    expect(on).not.toContain("pi-old");
  });
  it("the default fallback list shows every project agent, in order, with a by-default line", () => {
    const html = howItRuns();
    expect(html).toContain("All project agents, by default");
    const list = html.slice(html.indexOf('aria-label="Try in this order"'));
    expect(list).toMatch(/Codex[\s\S]*OpenCode[\s\S]*pi[\s\S]*Claude Code/);
    expect(list).toMatch(/aria-label="Remove pi · pi-model[^"]*from the switch order"/);
    // A chosen order is not the default.
    expect(howItRuns({ agentFallback: { enabled: true, order: ["oc"] } })).not.toContain(
      "by default",
    );
  });
  it("removing one from the default list makes it a chosen order without that agent", () => {
    const value = { enabled: true, order: [] };
    const workers = agents.map((agent) => ({ id: agent.id, label: agent.name }));
    const { rows, usingDefault } = fallbackRows(value, workers);
    expect(usingDefault).toBe(true);
    expect(rows.map((row) => row.id)).toEqual(["codex", "oc", "pi", "cc"]);
    expect(removeFromFallback(value, rows, "pi")).toEqual({
      enabled: true,
      order: ["codex", "oc", "cc"],
    });
  });
  it("the task saves model choices only for its workers", () => {
    const models = { ...stale, oc: { provider: null, model: "x", reasoningEffort: null } };
    expect(taskWorkerModels(models, ["codex", "oc", "cc"])).toEqual({ oc: models.oc });
    expect(taskWorkerModels(models, [])).toEqual({});
  });
  it("Review lists the agents fallback will try and no fallback-only model", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsCards, { state: state(), onEdit: () => {} }),
    );
    const card = html.slice(html.indexOf("<h4>Agent fallback</h4>"));
    expect(card.slice(0, card.indexOf("</section>") + 1 || undefined)).toContain(
      "On · all project agents, by default (Codex · gpt-6 → OpenCode · deepseek-v4.1-flash → pi · pi-model → Claude Code · sonnet)",
    );
    expect(html).not.toContain("pi-old");
    expect(html).not.toContain("(fallback)");
  });
  it("summaries: a default list reads as every agent, a chosen one as its order", () => {
    const names = new Map(agents.map((agent) => [agent.id, agent.name]));
    expect(workerFallbackLine({ enabled: true, order: [] }, names)).toBe(
      "Switch agents when a login runs out: On · all project agents, by default (Codex → OpenCode → pi → Claude Code)",
    );
    expect(workerFallbackLine({ enabled: true, order: ["cc", "oc"] }, names)).toBe(
      "Switch agents when a login runs out: On (Claude Code → OpenCode)",
    );
  });
});
