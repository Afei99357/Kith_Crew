import { readFileSync } from "node:fs";
import { EnginePolicySchema, type Project, type Task } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { LeadContext } from "./api.js";
import { LivePermissions, PermissionChangeDialog } from "./components/LivePermissions.js";
import { resolvedLabel } from "./pages/TaskWorkspace.js";
import { permissionConfirmation, type TaskPlace } from "./permissions.js";
import { projectedEntries } from "./projectedTimeline.fixture.js";
import { draftFromTask } from "./taskDraft.js";

const worktree = { kind: "isolated" as const, path: "/data/worktrees/task" };
const inPlace = { kind: "project" as const, path: "/home/me/texttools" };

const dialog = (from: "ask" | "workspace", to: "workspace" | "full", place: TaskPlace = worktree) =>
  renderToStaticMarkup(
    createElement(PermissionChangeDialog, {
      confirmation: permissionConfirmation(from, to, place)!,
      busy: false,
      error: null,
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );

describe("changing permissions while a task runs", () => {
  it("tightening applies without a question", () => {
    expect(permissionConfirmation("full", "ask", worktree)).toBeNull();
    expect(permissionConfirmation("full", "workspace", worktree)).toBeNull();
    expect(permissionConfirmation("workspace", "ask", inPlace)).toBeNull();
    expect(permissionConfirmation("ask", "ask", worktree)).toBeNull();
  });

  it("asks lightly before Auto-approve, naming the worktree or the project folder", () => {
    const html = dialog("ask", "workspace");
    expect(html).toContain("Auto-approve in its worktree?");
    expect(html).toContain(
      "From the agents&#x27; next action, they edit files and run commands inside this task&#x27;s worktree without asking you. New websites and folders outside the worktree still ask.",
    );
    expect(html).toContain(
      "Applies to the agents&#x27; next action. A running agent restarts briefly to pick it up; work so far is kept.",
    );
    expect(html).toContain(">Cancel<");
    expect(html).toContain('class="primary"');
    expect(html).toContain(">Change permissions<");
    expect(html).not.toContain("permission-change-warning");

    const project = permissionConfirmation("ask", "workspace", inPlace)!;
    expect(project.title).toBe("Auto-approve in its project folder?");
    expect(project.text).toContain("inside this task's project folder");
    expect(project.text).toContain("outside the project folder still ask");
  });

  it("warns strongly before Full access, naming the folder of an in-place task", () => {
    const copy = dialog("workspace", "full");
    expect(copy).toContain("Give this task Full access?");
    expect(copy).toContain(
      "Full access: no sandbox, no protected files, no questions. Kith only refuses deleting your whole system or home folder.",
    );
    expect(copy).toContain(
      "From the agents&#x27; next action they can run any command, change any file your user can reach (agent settings and Git&#x27;s own files included) and open any website, and Kith commits what they did.",
    );
    expect(copy).not.toContain("so your real files can change");
    expect(copy).toContain(
      "Applies to the agents&#x27; next action. A running agent restarts briefly to pick it up; work so far is kept. You can lower this again at any time. Kith&#x27;s own commits and merges for this task skip your git hooks unless every agent session of the task ran at Full access.",
    );
    expect(copy).toContain('class="danger-fill"');
    expect(copy).toContain(">Give Full access<");

    const project = dialog("ask", "full", inPlace);
    expect(project).toContain(
      "This task works directly in /home/me/texttools, so your real files can change.",
    );
  });

  it("the header menu lists the levels, marks the current one and says when it applies", () => {
    const html = renderToStaticMarkup(
      createElement(LivePermissions, {
        taskId: "task",
        level: "ask",
        place: worktree,
        variant: "menu",
        onChanged: () => {},
      }),
    );
    expect(html).toContain("Permissions: Ask before changes ▾");
    expect(html).toContain("<strong>✓ Ask before changes</strong>");
    expect(html).toContain("Asks before running commands or editing files");
    expect(html).toContain("Auto-approve in the task&#x27;s folder");
    expect(html).toContain("Edits and runs commands in its worktree without asking");
    expect(html).toContain("No sandbox, no questions");
    expect(html).toContain(
      "Applies to the agents&#x27; next action. A running agent restarts briefly to pick it up; work so far is kept.",
    );
  });

  it("the menu says project folder for a task working in place", () => {
    const html = renderToStaticMarkup(
      createElement(LivePermissions, {
        taskId: "task",
        level: "ask",
        place: inPlace,
        variant: "menu",
        onChanged: () => {},
      }),
    );
    expect(html).toContain("Edits and runs commands in its project folder without asking");
    expect(html).not.toContain("in its worktree without asking");
  });

  it("the Describe permissions control stays editable while running", () => {
    const html = renderToStaticMarkup(
      createElement(LivePermissions, {
        taskId: "task",
        level: "workspace",
        place: worktree,
        variant: "field",
        onChanged: () => {},
      }),
    );
    expect(html).toContain("can change while running");
    expect(html).toMatch(
      /aria-pressed="true" class="active"[^>]*>Auto-approve in the task&#x27;s folder/,
    );
    expect(html).not.toContain("disabled");
  });

  it("the timeline records the change and tags turns that ran under another level", () => {
    const lead = {
      run: {
        taskId: "task",
        policy: EnginePolicySchema.parse({ leadAgentId: "lead", permissionLevel: "ask" }),
        phase: "working",
        revision: 1,
        generation: 1,
      },
      decisions: [],
      assignments: [],
      permissionChanges: [
        { id: 1, from: "full", to: "ask", at: "2026-11-17T09:44:00Z", allowed: 2 },
      ],
      workflow: {
        plan: [
          { id: "one", title: "Add a reverse-words command", dependsOn: [], status: "completed" },
          { id: "two", title: "Add a unit test", dependsOn: [], status: "running" },
        ],
        verification: { status: "not_run", runIds: [] },
        criteria: [],
      },
      turnLevels: [{ attemptId: "lead-1", workerId: null, level: "ask" }],
      active: true,
    } as unknown as LeadContext;
    const entries = projectedEntries({ lead, agents: [], runs: [], messages: [] });
    const change = entries.find((entry) => entry.key.startsWith("permission:"))!;
    expect(change.title).toBe("You changed permissions: Full access → Ask before changes");
    expect(change.short).toBe(
      "Applies to the agents' next action · a running agent restarts briefly to pick it up; work so far is kept · 2 waiting questions were allowed by the new permission",
    );
    const step = entries.find((entry) => entry.key === "lead-step:two")!;
    expect(renderToStaticMarkup(createElement("div", null, step.title))).toContain(
      '<span class="tl-tag tl-level">Ask before changes</span>',
    );
    // A turn under the starting level carries no tag.
    lead.turnLevels = [{ attemptId: "lead-1", workerId: null, level: "full" }];
    const plain = projectedEntries({ lead, agents: [], runs: [], messages: [] });
    expect(plain.find((entry) => entry.key === "lead-step:two")!.title).toBe(
      "Step 2 · lead working",
    );
  });

  it("each attempt of a retried step shows the level it ran under", () => {
    const attempt = (id: string, attemptId: string) => ({
      input: {
        id,
        objective: "Build",
        agentId: "w",
        scope: [],
        stepIds: ["one"],
        successCriteria: [],
      },
      dispatchState: "completed",
      reviewState: "accepted",
      integrationState: "verified",
      attemptId,
      attemptedAgentIds: [],
      attemptFailures: [],
      report: null,
      startedAt: "2026-11-17T09:40:00Z",
      finishedAt: "2026-11-17T09:41:00Z",
    });
    const lead = {
      run: {
        taskId: "task",
        policy: EnginePolicySchema.parse({ leadAgentId: "lead", permissionLevel: "workspace" }),
        phase: "working",
        revision: 1,
        generation: 1,
      },
      decisions: [],
      assignments: [attempt("a1", "att-1"), attempt("a2", "att-2")],
      permissionChanges: [{ from: "ask", to: "workspace", at: "2026-11-17T09:40:30Z" }],
      turnLevels: [
        { attemptId: "att-1", workerId: "a1", level: "ask" },
        { attemptId: "att-2", workerId: "a2", level: "workspace" },
      ],
      workflow: {
        plan: [{ id: "one", title: "Build", dependsOn: [], status: "completed" }],
        verification: { status: "passed", runIds: [] },
        criteria: [],
      },
      active: true,
    } as unknown as LeadContext;
    const entries = projectedEntries({ lead, agents: [], runs: [], messages: [] });
    const html = (key: string) =>
      renderToStaticMarkup(
        createElement("div", null, entries.find((entry) => entry.key === key)!.title),
      );
    expect(html("assignment:a1")).not.toContain("tl-level");
    expect(html("assignment:a2")).toContain(
      '<span class="tl-tag tl-level">Auto-approve in the task&#x27;s folder</span>',
    );
  });

  it("Chat says a waiting question was answered by the permission change", () => {
    expect(
      resolvedLabel({ reply: { response: "once", automatic: "full", permissionChange: 4 } }),
    ).toBe("resolved · allowed by the new permission");
    expect(resolvedLabel({ reply: { response: "once" } })).toBe("resolved");
  });

  it("badges read in sentence case, not capitalised word by word", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const badge = css.match(/\n\.badge \{([^}]*)\}/)![1]!;
    expect(badge).not.toContain("text-transform");
    expect(css).toMatch(/\.badge::first-letter \{\s*text-transform: uppercase;\s*\}/);
  });

  it("a duplicate starts at the task's current level", () => {
    const policy = EnginePolicySchema.parse({ leadAgentId: "lead", permissionLevel: "full" });
    const draft = draftFromTask(
      { projectId: "p", title: "T", prompt: "P", acceptanceCriteria: null } as Task,
      policy,
      { permissionLevel: "ask" } as Project,
    );
    expect(draft.permissionLevel).toBe("full");
  });
});
