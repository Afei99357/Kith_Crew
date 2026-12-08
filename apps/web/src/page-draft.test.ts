import type { CreatePageInput, Project } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnfinishedDraftModal } from "./components/DraftNotice.js";
import { Sidebar } from "./components/Sidebar.js";
import {
  asksAboutPageDraft,
  BLANK_PAGE_DRAFT,
  createPageDraftSession,
  hasPageDraftContent,
  type PageDraft,
  PageDraftSchema,
  pageDraftRevision,
  pageDraftSummary,
  pageDraftTitle,
  readPageDraft,
  savePageDraft,
  subscribePageDrafts,
} from "./pageDraft.js";
import { PageNewForm, submitNewPage } from "./pages/PageNew.js";
import { PagesPage } from "./pages/Pages.js";
import type { AppData, View } from "./types.js";

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

beforeEach(() => {
  vi.stubGlobal("sessionStorage", new MemoryStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const draft = (over: Partial<PageDraft> = {}): PageDraft => ({
  ...BLANK_PAGE_DRAFT,
  request: "Plan a migration from SQLite to Postgres",
  ...over,
});

const project = {
  id: "p1",
  name: "email-classifier",
  canonicalPath: "/home/me/code/email-classifier",
} as unknown as Project;

describe("the page draft store", () => {
  it("keeps one draft, reads it back and clears it", () => {
    expect(readPageDraft()).toBeNull();
    savePageDraft(draft({ folders: ["/data"] }));
    expect(readPageDraft()).toMatchObject({
      request: "Plan a migration from SQLite to Postgres",
      folders: ["/data"],
    });
    savePageDraft(null);
    expect(readPageDraft()).toBeNull();
  });

  it("a draft kept by an older Kith, with a kind, still loads", () => {
    const parsed = PageDraftSchema.safeParse({ ...BLANK_PAGE_DRAFT, request: "x", kind: "plan" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect("kind" in parsed.data).toBe(false);
    sessionStorage.setItem(
      "kith.new-page-draft.v1",
      JSON.stringify({ ...BLANK_PAGE_DRAFT, request: "x", kind: "plan" }),
    );
    const read = readPageDraft();
    expect(read?.request).toBe("x");
    expect(read && "kind" in read).toBe(false);
  });

  it("ignores a stored value it cannot read", () => {
    sessionStorage.setItem("kith.new-page-draft.v1", "{not json");
    expect(readPageDraft()).toBeNull();
  });

  it("tells listeners when the draft changes", () => {
    const listener = vi.fn();
    const stop = subscribePageDrafts(listener);
    const before = pageDraftRevision();
    savePageDraft(draft());
    savePageDraft(null);
    stop();
    savePageDraft(draft());
    expect(listener).toHaveBeenCalledTimes(2);
    expect(pageDraftRevision()).toBe(before + 3);
  });

  it("counts typed or attached things as a draft, not an untouched blank form", () => {
    expect(hasPageDraftContent(BLANK_PAGE_DRAFT)).toBe(false);
    // A project preset by the Projects page is not something typed.
    expect(hasPageDraftContent({ ...BLANK_PAGE_DRAFT, projectId: "p1" })).toBe(false);
    expect(hasPageDraftContent({ ...BLANK_PAGE_DRAFT, request: "  " })).toBe(false);
    expect(hasPageDraftContent(draft())).toBe(true);
    expect(hasPageDraftContent({ ...BLANK_PAGE_DRAFT, folders: ["/x"] })).toBe(true);
    expect(hasPageDraftContent({ ...BLANK_PAGE_DRAFT, pointAt: ["a.csv"] })).toBe(true);
    expect(hasPageDraftContent({ ...BLANK_PAGE_DRAFT, pointInput: "b.csv" })).toBe(true);
    expect(
      hasPageDraftContent({
        ...BLANK_PAGE_DRAFT,
        attachments: [
          {
            id: "6f9619ff-8b86-4d11-b42d-00c04fc964ff",
            name: "a.png",
            mediaType: "image/png",
            bytes: 10,
          },
        ],
      }),
    ).toBe(true);
    expect(hasPageDraftContent({ ...BLANK_PAGE_DRAFT, model: "haiku" })).toBe(true);
  });

  it("names the draft by its request's first line", () => {
    expect(pageDraftTitle(draft({ request: "  Chart the loss\nper trial" }))).toBe(
      "Chart the loss",
    );
    expect(pageDraftTitle(BLANK_PAGE_DRAFT)).toBe("Untitled draft");
    expect(pageDraftTitle(draft({ request: "x".repeat(200) })).length).toBeLessThanOrEqual(81);
  });

  it("summarises the draft with its project, or No project", () => {
    expect(pageDraftSummary(draft({ projectId: "p1" }), [project])).toEqual({
      title: "Plan a migration from SQLite to Postgres",
      where: "email-classifier",
    });
    expect(pageDraftSummary(draft(), [project]).where).toBe("No project");
  });
});

describe("the New page screen's draft session", () => {
  it("does not save an untouched blank form", () => {
    const session = createPageDraftSession(false);
    session.sync(BLANK_PAGE_DRAFT);
    session.sync({ ...BLANK_PAGE_DRAFT, projectId: "p1" });
    expect(readPageDraft()).toBeNull();
    expect(session.owns()).toBe(false);
  });

  it("saves as soon as something is typed, and keeps saving once it holds the draft", () => {
    const session = createPageDraftSession(false);
    session.sync(draft());
    expect(readPageDraft()?.request).toBe("Plan a migration from SQLite to Postgres");
    expect(readPageDraft()?.savedAt).toEqual(expect.any(Number));
    // Clearing the text keeps the draft, as a task draft does.
    session.sync(BLANK_PAGE_DRAFT);
    expect(readPageDraft()).toMatchObject({ request: "" });
    expect(session.owns()).toBe(true);
  });

  it("a resumed draft is held from the start", () => {
    savePageDraft(draft());
    const session = createPageDraftSession(true);
    session.sync(BLANK_PAGE_DRAFT);
    expect(readPageDraft()).toMatchObject({ request: "" });
  });

  it("clear removes the draft and stops saving", () => {
    const session = createPageDraftSession(false);
    session.sync(draft());
    session.clear();
    expect(readPageDraft()).toBeNull();
    session.sync(draft({ request: "again" }));
    expect(readPageDraft()).toBeNull();
  });
});

describe("creating the page", () => {
  const input = {
    request: "Plan",
    projectId: null,
    folders: [],
    pointAt: [],
    runtime: "codex",
    model: "gpt-6-luna",
    reasoning: null,
  } as CreatePageInput;

  it("clears the draft once the page is made", async () => {
    const session = createPageDraftSession(false);
    session.sync(draft());
    const onCreate = vi.fn(async () => {});
    await submitNewPage(onCreate, input, session);
    expect(onCreate).toHaveBeenCalledWith(input);
    expect(readPageDraft()).toBeNull();
  });

  it("keeps the draft when the page could not be made", async () => {
    const session = createPageDraftSession(false);
    session.sync(draft());
    await expect(
      submitNewPage(
        async () => {
          throw new Error("no agent");
        },
        input,
        session,
      ),
    ).rejects.toThrow("no agent");
    expect(readPageDraft()?.request).toBe("Plan a migration from SQLite to Postgres");
  });
});

describe("New page with an unfinished draft", () => {
  it("asks first, unless resuming", () => {
    const fresh: View = { name: "page-new" };
    expect(asksAboutPageDraft(fresh, true)).toBe(true);
    expect(asksAboutPageDraft({ name: "page-new", projectId: "p1" }, true)).toBe(true);
    expect(asksAboutPageDraft(fresh, false)).toBe(false);
    expect(asksAboutPageDraft({ name: "page-new", resume: true }, true)).toBe(false);
    expect(asksAboutPageDraft({ name: "pages" }, true)).toBe(false);
  });

  it("offers Cancel, Resume and Discard and start over", () => {
    const html = renderToStaticMarkup(
      createElement(UnfinishedDraftModal, {
        noun: "page",
        draft: { title: "Chart the loss", where: "No project" },
        startOver: true,
        onCancel: () => {},
        onResume: () => {},
        onDiscard: () => {},
      }),
    );
    expect(html).toContain("Unfinished page draft");
    expect(html).toContain("Chart the loss");
    expect(html).toContain("No project");
    expect(html).toContain("start a blank page");
    const buttons = [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1]);
    expect(buttons).toEqual(["✕", "Cancel", "Resume", "Discard and start over"]);
  });

  it("the task modal keeps its wording", () => {
    const html = renderToStaticMarkup(
      createElement(UnfinishedDraftModal, {
        noun: "task",
        draft: { title: "Add stats", where: "kith" },
        startOver: true,
        onCancel: () => {},
        onResume: () => {},
        onDiscard: () => {},
      }),
    );
    expect(html).toContain("Unfinished task draft");
    expect(html).toContain("start a blank task");
    const discard = renderToStaticMarkup(
      createElement(UnfinishedDraftModal, {
        noun: "page",
        draft: { title: "Chart", where: "No project" },
        startOver: false,
        onCancel: () => {},
        onResume: () => {},
        onDiscard: () => {},
      }),
    );
    expect(discard).toContain("Discard this draft?");
    expect(discard).not.toContain(">Resume<");
    expect(discard).toContain("Discard draft");
  });
});

describe("the page draft in the sidebar and on the Pages list", () => {
  const sidebar = (pageDraft?: { title: string; where: string }) =>
    renderToStaticMarkup(
      createElement(Sidebar, {
        view: { name: "settings" },
        navigate: () => {},
        projects: [],
        onResumeDraft: () => {},
        pageDraft,
        onResumePageDraft: () => {},
        connected: true,
        collapsed: false,
        mobileOpen: false,
        onToggleCollapsed: () => {},
        onCloseMobile: () => {},
      }),
    );

  it("marks Pages as editing while a page draft exists", () => {
    const html = sidebar({ title: "Chart the loss", where: "No project" });
    expect(html).toContain('aria-label="Unfinished page draft"');
    expect(html).toContain("Chart the loss");
    expect(html).not.toContain('aria-label="Unfinished task draft"');
    expect(sidebar()).not.toContain("Unfinished page draft");
  });

  it("shows an Unfinished page draft row with Resume", () => {
    const data = { projects: [] } as unknown as AppData;
    const html = renderToStaticMarkup(
      createElement(PagesPage, {
        data,
        navigate: () => {},
        draft: { title: "Chart the loss", where: "No project" },
        onResumeDraft: () => {},
        onDiscardDraft: () => {},
      }),
    );
    expect(html).toContain('aria-label="Unfinished page draft: Chart the loss"');
    expect(html).toContain("Unfinished page draft");
    expect(html).toMatch(/>Resume</);
    expect(html).toContain('aria-label="Discard draft"');
    const none = renderToStaticMarkup(createElement(PagesPage, { data, navigate: () => {} }));
    expect(none).not.toContain("Unfinished page draft");
  });
});

describe("the New page form restores a draft", () => {
  it("fills the fields from the draft and offers Discard draft", () => {
    const html = renderToStaticMarkup(
      createElement(PageNewForm, {
        projects: [project],
        options: null,
        onCreate: async () => {},
        onBack: () => {},
        draft: draft({ folders: ["/data/runs"], projectId: "p1" }),
        onDiscardDraft: () => {},
      }),
    );
    expect(html).toContain("Plan a migration from SQLite to Postgres");
    expect(html).toContain("/data/runs");
    expect(html).toMatch(/<option value="p1" selected="">email-classifier/);
    expect(html).toContain("Discard draft");
  });

  it("a blank form offers no Discard draft", () => {
    const html = renderToStaticMarkup(
      createElement(PageNewForm, {
        projects: [project],
        options: null,
        onCreate: async () => {},
        onBack: () => {},
        onDiscardDraft: () => {},
      }),
    );
    expect(html).not.toContain("Discard draft");
  });
});
