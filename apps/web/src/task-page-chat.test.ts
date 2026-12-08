import { EnginePolicySchema, type TaskMadePage, type TaskPageCard } from "@kith/contracts";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { LeadContext } from "./api.js";
import {
  pageCardOf,
  pageCommentsOf,
  TaskPageCardView,
  TaskPageCommentsBody,
} from "./components/TaskPageChat.js";
import { pagesByStep } from "./components/TaskPagesTab.js";
import { WorkflowProgress } from "./components/WorkflowProgress.js";

const HOSTILE = `<img src=x onerror="alert(1)"> Trial results`;

const card = (over: Partial<TaskPageCard> = {}): TaskPageCard => ({
  pageId: "pg1",
  version: 2,
  title: HOSTILE,
  whatChanged: "<b>Loss chart</b> and the trial table",
  stepId: "eval",
  ...over,
});

/** Every element in a rendered tree (function components with no hooks are called). */
function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (typeof element.type === "function")
    return elements((element.type as (props: unknown) => ReactNode)(element.props));
  return [element, ...elements(element.props.children)];
}

describe("a page the task made, as a card in its Chat", () => {
  it("shows the title, version and what changed as text, with Open in Pages tab", () => {
    const html = renderToStaticMarkup(
      createElement(TaskPageCardView, { id: "m1", card: card(), time: "11:52", onOpen: () => {} }),
    );
    expect(html).toContain("❏ &lt;img src=x onerror=&quot;alert(1)&quot;&gt; Trial results");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("Page · v2 · &lt;b&gt;Loss chart&lt;/b&gt; and the trial table");
    expect(html).toContain("Open in Pages tab ›");
  });

  it("Open shows that page and version in the task's Pages tab", () => {
    const opened: Array<[string, number]> = [];
    const tree = TaskPageCardView({
      id: "m1",
      card: card(),
      time: "11:52",
      onOpen: (pageId, version) => opened.push([pageId, version]),
    });
    const button = elements(tree).find((element) => element.type === "button") as ReactElement<{
      onClick(): void;
    }>;
    button.props.onClick();
    expect(opened).toEqual([["pg1", 2]]);
  });

  it("reads only a well-formed card", () => {
    expect(pageCardOf(card())).toEqual(card());
    expect(pageCardOf({ pageId: "pg1" })).toBeNull();
  });
});

describe("comments from the task's Pages tab, in its Chat", () => {
  const comments = {
    pageId: "pg1",
    version: 2,
    title: "Trial results",
    parts: [
      {
        part: { section: "confusion", label: "Row hire", text: HOSTILE, version: 1 },
        comment: "Why is hiring confused with personal?",
      },
      {
        part: { section: null, label: null, text: "Trials", version: 2 },
        comment: "Sort by F1",
      },
    ],
    note: "Also add a legend.",
  };

  it("shows each quote (the page's text, as text) with its comment, then the note", () => {
    expect(pageCommentsOf({ pageComments: comments })).toEqual(comments);
    expect(pageCommentsOf({})).toBeNull();
    const html = renderToStaticMarkup(createElement(TaskPageCommentsBody, { comments }));
    expect(html).not.toContain("<img");
    expect(html).toContain("On v1 · confusion · Row hire: “&lt;img");
    expect(html).toContain("Why is hiring confused with personal?");
    expect(html).toContain("On v2: “Trials”");
    expect(html).toContain("Sort by F1");
    expect(html).toContain("Also add a legend.");
  });

  it("one comment sent alone shows its words once; the stored summary never shows", () => {
    const one = { ...comments, parts: [comments.parts[1]!], note: "" };
    const html = renderToStaticMarkup(createElement(TaskPageCommentsBody, { comments: one }));
    expect(html.match(/Sort by F1/g)).toHaveLength(1);
    // An older message without a note reads as no note.
    const { note: _note, ...older } = comments;
    expect(pageCommentsOf({ pageComments: older })?.note).toBe("");
  });
});

describe("a step that made a page, in Plan & progress", () => {
  const made = (id: string, title: string, stepId: string | null) =>
    ({ id, title, stepId, latestVersion: 1 }) as TaskMadePage;
  const list = {
    startedFrom: null,
    made: [
      made("pg2", HOSTILE, "eval"),
      made("pg1", "Plan notes", null),
      made("pg3", "Data", "prep"),
    ],
  };
  const lead = (): LeadContext =>
    ({
      run: {
        taskId: "task",
        policy: EnginePolicySchema.parse({ leadAgentId: "lead" }),
        phase: "waiting_workers",
        revision: 1,
        generation: 1,
      },
      decisions: [],
      assignments: [],
      permissionChanges: [],
      turnLevels: [],
      active: true,
      moving: true,
      workflow: {
        plan: [
          {
            id: "prep",
            title: "Prepare the data",
            dependsOn: [],
            status: "completed",
            outcome: null,
          },
          {
            id: "eval",
            title: "Evaluate the model",
            dependsOn: [],
            status: "completed",
            outcome: null,
          },
        ],
        planRevisions: [],
        criteria: [],
        verification: { status: "not_run" },
        stepId: null,
      },
    }) as unknown as LeadContext;

  it("groups the pages by the step that made them; the lead's own pages are on no step", () => {
    expect([...pagesByStep(list)]).toEqual([
      ["eval", [{ pageId: "pg2", title: HOSTILE }]],
      ["prep", [{ pageId: "pg3", title: "Data" }]],
    ]);
    expect(pagesByStep(null).size).toBe(0);
  });

  it("shows ❏ <page title> on the step, a button that opens it", () => {
    const html = renderToStaticMarkup(
      createElement(WorkflowProgress, {
        lead: lead(),
        stepPages: pagesByStep(list),
        onOpenTaskPage: () => {},
      }),
    );
    expect(html).toContain("❏ &lt;img src=x onerror=&quot;alert(1)&quot;&gt; Trial results");
    expect(html).not.toContain("<img");
    expect(html).toMatch(/<button[^>]*class="plan-step-section plan-step-page"[^>]*>❏ Data/);
    expect(html).not.toContain("Plan notes");
  });
});

describe("sending comments to the task again after a lost answer", () => {
  it("keeps one request id per batch until it is sent, a new one for other comments", async () => {
    const { batchRequest } = await import("./pages/PageView.js");
    let n = 0;
    const make = () => `id${++n}`;
    const first = batchRequest(null, "batch A", make);
    expect(first).toEqual({ content: "batch A", id: "id1" });
    expect(batchRequest(first, "batch A", make)).toBe(first);
    expect(batchRequest(first, "batch B", make)).toEqual({ content: "batch B", id: "id2" });
  });
});
