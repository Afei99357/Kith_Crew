import type { Page, PageVersion, TaskMadePage, TaskPagesList } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type PageDetail, type PageListItem, type PageOptions } from "./api.js";
import { pagesTabBadge, stepLabel, TaskPagesListView } from "./components/TaskPagesTab.js";
import { PagesList } from "./pages/Pages.js";
import { PageScreen, type PageScreenActions } from "./pages/PageView.js";
import { storedTab } from "./pages/TaskWorkspace.js";

afterEach(() => vi.unstubAllGlobals());

const page = (over: Partial<Page> = {}): Page => ({
  id: "pg1",
  title: "Trial results",
  projectId: null,
  runtime: "claude",
  model: "",
  reasoning: null,
  status: "idle",
  needsBiggerModel: false,
  taskId: "tsk1",
  taskTitle: "Fine-tune email classifier",
  taskDeleted: false,
  websitesMode: "ask",
  createdAt: "2026-11-25T10:00:00Z",
  updatedAt: "2026-11-25T10:00:00Z",
  ...over,
});

const made = (over: Partial<TaskMadePage> = {}): TaskMadePage => ({
  ...page(),
  stepId: null,
  latestVersion: 1,
  ...over,
});

const version = (n: number): PageVersion => ({
  pageId: "pg1",
  n,
  whatChanged: n === 1 ? "First draft" : `Change ${n}`,
  sha256: "x",
  summary: { title: "Trial results", summary: "s", sections: ["loss"] },
  scriptError: "x is undefined",
  createdAt: "2026-11-25T10:00:00Z",
  changes: null,
});

const options: PageOptions = {
  pagesOrigin: "http://127.0.0.1:8788",
  agents: [
    { runtime: "codex", label: "Codex", models: [{ id: "gpt-6-luna", label: "gpt-6-luna" }] },
    { runtime: "claude", label: "Claude Code", models: [{ id: "haiku", label: "haiku" }] },
  ],
};

const actions: PageScreenActions = {
  back: () => {},
  pickVersion: () => {},
  stop: () => {},
  print: () => {},
  askFix: () => {},
  send: () => {},
  setDraft: () => {},
  secret: () => {},
  switchAgent: () => {},
  loadOlder: () => undefined,
  askKith: () => {},
  openPending: () => "inline" as const,
  revealPending: () => {},
  setComment: () => {},
  sendComment: () => {},
  addComment: () => {},
  cancelComment: () => {},
  editPending: () => {},
  removePending: () => {},
  setNote: () => {},
  sendPending: () => {},
  openTask: () => {},
  openInPages: () => {},
  openLibrary: () => {},
  libraryNotNow: () => {},
};

const screen = (over: Partial<Page> = {}, props: Record<string, unknown> = {}) => {
  const detail: PageDetail = {
    page: page(over),
    versions: [version(1), version(2)],
    folders: [],
    pendingSecret: null,
  };
  return renderToStaticMarkup(
    createElement(PageScreen, {
      detail,
      messages: [],
      options,
      picked: null,
      frameError: null,
      draft: "",
      busy: false,
      comment: null,
      pending: [
        {
          id: "c1",
          part: { section: "loss", label: null, text: "A", version: 2 },
          comment: "Why?",
        },
      ],
      note: "",
      actions,
      ...props,
    }),
  );
};

describe("a task's page opened from Pages", () => {
  it("has no page Chat or composer: a line names the task, with Open task ↗", () => {
    const html = screen();
    expect(html).not.toContain('aria-label="Chat"');
    expect(html).not.toContain("Ask Kith to change the page");
    expect(html).toContain(
      "Made in task Fine-tune email classifier — comments go to that task’s Chat",
    );
    expect(html).toContain("Open task ↗");
    // The page agent's controls belong to a page session: none here.
    expect(html).not.toContain("Ask Kith to fix");
    expect(html).not.toContain("Switch agent");
    // A task's page has no provider of its own: no agent line under a Chat box.
    expect(html).not.toContain("page-agent-line");
    expect(html).not.toContain('aria-label="Agent, model and thinking level"');
    // The frame, the version picker and the pending comments stay.
    expect(html).toContain('class="page-frame"');
    expect(html).toContain('aria-label="Version"');
    expect(html).toContain("Send 1 comment");
  });

  it("from a deleted task: says so, with no link", () => {
    const html = screen({ taskTitle: null, taskDeleted: true });
    expect(html).toContain("from a deleted task");
    expect(html).not.toContain("Open task ↗");
  });

  it("shows no provider label anywhere", () => {
    const html = screen({}, { pending: [] });
    expect(html).not.toMatch(/Claude Code|claude|Codex/);
  });

  it("embedded in the task's tab: no crumb back to Pages, Open in Pages instead", () => {
    const html = screen({}, { embedded: true });
    expect(html).not.toContain("← Pages");
    expect(html).not.toContain("Made in task");
    expect(html).toContain("Open in Pages ↗");
    expect(html).toContain('class="page-frame"');
    expect(html).toContain('aria-label="Version"');
    // No agent line or Stop; the pending comments still go out (to the task's Chat).
    expect(html).not.toContain("page-agent-line");
    expect(html).not.toContain(">Stop<");
    expect(html).toContain("Send 1 comment");
  });

  it("a working task page shows no Stop (it has no page session)", () => {
    const html = screen({ status: "working" });
    expect(html).not.toContain(">Stop<");
  });

  it("an ordinary page (no task) keeps its agent line", () => {
    const html = screen({ taskId: null, taskTitle: null, taskDeleted: false });
    expect(html).toContain("page-agent-line");
  });
});

describe("the Pages list's task pages", () => {
  const item = (over: Partial<PageListItem>): PageListItem => ({
    ...page(),
    latestVersion: 1,
    ...over,
  });
  it("says which task made a card's page, or that the task was deleted; no provider", () => {
    const html = renderToStaticMarkup(
      createElement(PagesList, {
        pages: [
          item({ id: "a" }),
          item({ id: "b", title: "Old", taskTitle: null, taskDeleted: true }),
          item({ id: "c", title: "Plain", taskId: null, taskTitle: null }),
        ],
        projects: [],
        onOpen: () => {},
        onDelete: () => {},
      }),
    );
    expect(html.match(/from task Fine-tune email classifier/g)).toHaveLength(1);
    expect(html.match(/from a deleted task/g)).toHaveLength(1);
    expect(html).not.toMatch(/Claude Code|claude|Codex/);
  });
});

describe("the task's Pages tab", () => {
  const list: TaskPagesList = {
    startedFrom: { pageId: "src", title: "Fine-tuning plan", version: 3, sections: "all" },
    made: [
      made({ id: "m2", title: "Trial results", stepId: "s3", latestVersion: 2 }),
      made({ id: "m1", title: "Notes" }),
    ],
  };
  const plan = [
    { id: "s1", title: "Prepare data" },
    { id: "s2", title: "Train" },
    { id: "s3", title: "Evaluate the saved model" },
  ];

  it("counts the page it started from and the pages it made", () => {
    expect(pagesTabBadge(list)).toBe(3);
    expect(pagesTabBadge({ startedFrom: null, made: [] })).toBeNull();
    expect(pagesTabBadge(null)).toBeNull();
  });

  it("is a tab the workspace remembers", () => {
    expect(storedTab("pages")).toBe("pages");
    expect(storedTab("nonsense")).toBe("chat");
    expect(storedTab("changes")).toBe("review");
  });

  it("names the step that made a page", () => {
    expect(stepLabel(plan, "s3")).toBe("Made in step 3 · Evaluate the saved model");
    expect(stepLabel(plan, null)).toBeNull();
    expect(stepLabel(plan, "gone")).toBeNull();
  });

  it("lists the page it started from, then the pages it made: title, version, step", () => {
    const html = renderToStaticMarkup(
      createElement(TaskPagesListView, {
        list,
        plan,
        selected: "m2",
        onSelect: () => {},
        onOpenPage: () => {},
      }),
    );
    expect(html).toContain("Started from");
    expect(html).toContain("Fine-tuning plan · v3");
    expect(html).toContain("Open page ↗");
    expect(html.indexOf("Fine-tuning plan")).toBeLessThan(html.indexOf("Trial results"));
    expect(html).toContain("Trial results · v2");
    expect(html).not.toContain("badge-info");
    expect(html).toContain("Made in step 3 · Evaluate the saved model");
    expect(html).toContain("Notes · v1");
    expect(html).toMatch(/aria-pressed="true"[^>]*><strong>Trial results/);
    expect(html).toContain("Comments here go to");
    expect(html).not.toMatch(/Claude Code|claude|Codex/);
    // Each page it made shows its newest version's preview picture, as a Pages card does.
    expect(html).toContain('src="/api/pages/m2/versions/2/preview"');
  });

  it("says when the page it started from was deleted, with no link", () => {
    const html = renderToStaticMarkup(
      createElement(TaskPagesListView, {
        list: {
          startedFrom: { pageId: "src", title: null, version: 3, sections: "all", deleted: true },
          made: [],
        },
        plan: [],
        selected: null,
        onSelect: () => {},
        onOpenPage: () => {},
      }),
    );
    expect(html).toContain("deleted since");
    expect(html).not.toContain("Open page ↗");
  });
});

describe("the task's page calls", () => {
  it("reads the task's pages and sends comments on a page it made to the task", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ startedFrom: null, made: [] }), { status: 200 });
      }),
    );
    await api.taskPages("tsk1");
    const parts = [
      { part: { section: "loss", label: null, text: "A", version: 2 }, comment: "Why?" },
    ];
    await api.sendTaskPageComments("tsk1", { pageId: "pg1", version: 2, text: "note", parts });
    expect(calls[0]!.url).toBe("/api/tasks/tsk1/pages");
    expect(calls[1]!.url).toBe("/api/tasks/tsk1/page-comments");
    expect(calls[1]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      pageId: "pg1",
      version: 2,
      text: "note",
      parts,
    });
  });
});
