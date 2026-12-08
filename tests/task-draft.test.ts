import { afterEach, describe, expect, it, vi } from "vitest";
import {
  draftKey,
  hasSavedDraft,
  leadForAgents,
  listTaskDrafts,
  readTaskDraft,
  saveTaskDraft,
  type TaskDraft,
} from "../apps/web/src/taskDraft.js";

afterEach(() => vi.unstubAllGlobals());

function storage() {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  return values;
}

const draft: TaskDraft = {
  projectId: "project",
  title: "Draft title",
  prompt: "Work in progress",
  acceptance: "Keep my text",
  selection: {
    runtime: "codex",
    profileId: null,
    provider: null,
    model: null,
    reasoningEffort: null,
  },
  agentId: null,
  baseRef: "main",
  selectedSkillIds: ["skill"],
  created: null,
};

function draftProject(id: string) {
  return {
    id,
    folderMissing: false,
    baseRef: "main",
    skillDefaults: [],
    helpersEnabled: false,
    helperAgents: [],
    agentFallback: { enabled: true, order: [] },
    defaultSelection: draft.selection,
  };
}

describe("new task drafts", () => {
  it("restores all fields across form lifetimes and clears explicitly", () => {
    storage();
    const key = draftKey();
    saveTaskDraft(key, draft);
    expect(readTaskDraft(key)).toEqual(draft);
    saveTaskDraft(key, null);
    expect(readTaskDraft(key)).toBeNull();
  });
  it("shares a project draft across both task creation entry points", () => {
    storage();
    saveTaskDraft(draftKey("project"), draft);
    expect(readTaskDraft(draftKey())).toEqual(draft);
    expect(readTaskDraft(draftKey("other"))).toBeNull();
  });
  it("restores a Tasks-page draft from its project page", () => {
    storage();
    saveTaskDraft(draftKey(), draft);
    expect(readTaskDraft(draftKey(draft.projectId))).toEqual(draft);
  });
  it("keeps separate project drafts while the global entry restores the most recently edited", () => {
    storage();
    const other = { ...draft, projectId: "other", title: "Another task" };
    saveTaskDraft(draftKey("project"), draft);
    saveTaskDraft(draftKey("other"), other);
    expect(readTaskDraft(draftKey())).toEqual(other);
    expect(readTaskDraft(draftKey("project"))).toEqual(draft);
    saveTaskDraft(draftKey("project"), null);
    expect(readTaskDraft(draftKey())).toEqual(other);
    expect(readTaskDraft(draftKey("project"))).toBeNull();
  });
  it("does not replace typed content when opening an empty form for another project", () => {
    storage();
    saveTaskDraft(draftKey("project"), draft);
    saveTaskDraft(draftKey("other"), {
      ...draft,
      projectId: "other",
      title: "",
      prompt: "",
      acceptance: "",
    });
    expect(readTaskDraft(draftKey())).toEqual(draft);
  });
  it("clears both entry points after discard or successful creation", () => {
    storage();
    saveTaskDraft(draftKey(), draft);
    saveTaskDraft(draftKey("project"), null);
    expect(readTaskDraft(draftKey())).toBeNull();
    expect(readTaskDraft(draftKey("project"))).toBeNull();
  });
  it("preserves option-only drafts from the Tasks page", () => {
    storage();
    const options = { ...draft, title: "", prompt: "", acceptance: "", baseRef: "feature" };
    saveTaskDraft(draftKey(), options);
    expect(readTaskDraft(draftKey())).toEqual(options);
    expect(readTaskDraft(draftKey("project"))).toEqual(options);
  });
  it("restores drafts from the old all-projects storage format", () => {
    const values = storage();
    values.set(draftKey(), JSON.stringify(draft));
    expect(readTaskDraft(draftKey("project"))).toEqual(draft);
  });
  it("ignores invalid stored drafts and unavailable browser storage", () => {
    const values = storage();
    values.set(draftKey(), '{"title":5}');
    expect(readTaskDraft(draftKey())).toBeNull();
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("disabled");
      },
      setItem: () => {
        throw new Error("disabled");
      },
    });
    expect(readTaskDraft(draftKey())).toBeNull();
    expect(() => saveTaskDraft(draftKey(), draft)).not.toThrow();
  });
  it("restores lead workflow and approval policy without invalidating older drafts", () => {
    storage();
    saveTaskDraft(draftKey(), { ...draft, continueAutomatically: true });
    expect(readTaskDraft(draftKey("project"))).toMatchObject({ continueAutomatically: true });
    saveTaskDraft(draftKey(), draft);
    expect(readTaskDraft(draftKey())).toEqual(draft);
  });

  it("offers the next most recent project draft when the latest draft is removed", () => {
    storage();
    const projects = ["p1", "p2", "p3"].map(draftProject);
    const drafts = projects.map(({ id }, index) => ({
      ...draft,
      projectId: id,
      savedAt: index + 1,
    }));
    for (const saved of drafts) saveTaskDraft(draftKey(saved.projectId), saved);
    expect(listTaskDrafts(projects)).toEqual([drafts[2], drafts[1], drafts[0]]);
    saveTaskDraft(draftKey("p3"), null);
    expect(listTaskDrafts(projects)).toEqual([drafts[1], drafts[0]]);
  });

  it("distinguishes a legacy blank form from an options-only draft", () => {
    const project = draftProject("project");
    const blank = { ...draft, title: "", prompt: "", acceptance: "", selectedSkillIds: [] };
    expect(hasSavedDraft(blank, project)).toBe(false);
    expect(hasSavedDraft({ ...blank, baseRef: "feature" }, project)).toBe(true);
    expect(hasSavedDraft({ ...blank, maxRepairs: 2 }, project)).toBe(true);
    expect(
      hasSavedDraft({ ...blank, selection: { ...blank.selection, model: "chosen" } }, project),
    ).toBe(true);
    expect(hasSavedDraft({ ...blank, savedAt: 1 }, project)).toBe(true);
  });
});

describe("several-task drafts", () => {
  const issue = (n: number) => ({
    id: `id-${n}`,
    identifier: `KIT-${n}`,
    title: `Issue ${n}`,
    description: null,
    url: "",
    state: "Todo",
    stateType: "unstarted",
    blockedBy: [],
    kithTaskId: null,
    project: null,
    cycle: null,
  });
  const kit26 = issue(26);
  const kit27 = issue(27);
  const r26 = { id: kit26.id, issue: kit26, title: "a", prompt: "b", acceptance: "" };
  const r27 = { id: kit27.id, issue: kit27, title: "c", prompt: "d", acceptance: "" };
  const base = { ...draft, title: "", prompt: "", acceptance: "" };
  it("restores the step, rows and order from a draft", () => {
    storage();
    saveTaskDraft(draftKey("p1"), {
      ...base,
      projectId: "p1",
      step: 2,
      imported: [r26, r27],
      runsAfter: { [kit27.id]: [kit26.id] },
      runAs: "workflow",
      workflowName: "w",
    });
    expect(readTaskDraft(draftKey("p1"))).toMatchObject({
      step: 2,
      runAs: "workflow",
      runsAfter: { [kit27.id]: [kit26.id] },
    });
  });
  it("keeps a created batch and the rows' ids", () => {
    storage();
    const created = { tasks: [], workflow: null };
    saveTaskDraft(draftKey("p1"), {
      ...base,
      projectId: "p1",
      imported: [{ ...r26, id: "typed", issue: null }, r27],
      runsAfter: { [kit27.id]: ["typed"] },
      created,
    });
    expect(readTaskDraft(draftKey("p1"))).toMatchObject({
      created,
      imported: [{ id: "typed" }, { id: kit27.id }],
      runsAfter: { [kit27.id]: ["typed"] },
    });
  });
  it("imported rows count as typed content for the recent draft", () => {
    storage();
    saveTaskDraft(draftKey("project"), draft);
    const rows = { ...base, projectId: "other", imported: [r26, r27] };
    saveTaskDraft(draftKey("other"), rows);
    expect(readTaskDraft(draftKey())).toEqual(rows);
  });
});

describe("restoring a draft's lead", () => {
  const agent = (id: string, runtime: "claude" | "opencode", isDefault = false) => ({
    id,
    projectId: "project",
    name: id,
    runtime,
    profileId: null,
    provider: runtime === "opencode" ? "openrouter" : "anthropic",
    model: `${runtime}-model`,
    reasoningEffort: null,
    enabled: true,
    isDefault,
    color: "#fff",
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
  });
  const opencodeDraft = {
    agentId: "oc",
    selection: {
      runtime: "opencode" as const,
      profileId: null,
      provider: "openrouter",
      model: "chosen-model",
      reasoningEffort: null,
    },
    workerAgentIds: ["oc", "claude"],
  };

  it("keeps the draft's lead and model while that agent is still enabled", () => {
    const choice = leadForAgents(
      [agent("claude", "claude", true), agent("oc", "opencode")],
      opencodeDraft,
    );
    expect(choice.agentId).toBe("oc");
    expect(choice.selection?.model).toBe("chosen-model");
    expect(choice.workerAgentIds).toEqual(["oc", "claude"]);
  });

  it("falls back to the preferred agent and its model when the draft's lead is gone", () => {
    const choice = leadForAgents([agent("claude", "claude", true)], opencodeDraft);
    expect(choice.agentId).toBe("claude");
    expect(choice.selection).toMatchObject({ runtime: "claude", model: "claude-model" });
    expect(choice.workerAgentIds).toEqual([]);
    expect(leadForAgents([agent("claude", "claude", true)], null)).toEqual(choice);
  });

  it("has no lead when no agent is enabled", () => {
    expect(leadForAgents([], opencodeDraft)).toEqual({
      agentId: null,
      selection: null,
      workerAgentIds: [],
    });
  });
});
