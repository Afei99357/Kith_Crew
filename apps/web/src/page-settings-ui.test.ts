import type { Page, PageSettings, Skill } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { api, type PageDetail } from "./api.js";
import {
  chosenSkillIds,
  closeOnEscape,
  type PageSettingsActions,
  PageSettingsButton,
  PageSettingsDrawer,
  PageSettingsView,
  SAVED_NOTE,
  settingsSectionId,
} from "./pages/PageSettings.js";
import { PageScreen, type PageScreenActions } from "./pages/PageView.js";

const page = (over: Partial<Page> = {}): Page => ({
  id: "pg1",
  title: "Plan",
  projectId: "p1",
  runtime: "codex",
  model: "gpt-6-luna",
  reasoning: null,
  status: "idle",
  needsBiggerModel: false,
  taskId: null,
  taskTitle: null,
  taskDeleted: false,
  websitesMode: "ask",
  createdAt: "2026-11-25T10:00:00Z",
  updatedAt: "2026-11-25T10:00:00Z",
  ...over,
});

const settings = (over: Partial<PageSettings> = {}): PageSettings => ({
  projectName: "Research",
  projectMissing: false,
  pointAt: ["notes.md"],
  skillIds: ["s-guide"],
  skillNames: ["kith-pages"],
  attachments: [{ id: "a1", name: "labels.csv", mediaType: "text/csv", bytes: 2048 }],
  ...over,
});

const detail = (over: Partial<PageDetail> = {}): PageDetail => ({
  page: page(),
  versions: [],
  folders: ["/data/trials"],
  pendingSecret: null,
  projectFolder: "/work/research",
  access: {
    websitesMode: "ask",
    anySiteOff: null,
    sitesAllowed: ["pypi.org"],
    sitesDenied: [],
    foldersDenied: ["/data/private"],
  },
  question: null,
  settings: settings(),
  ...over,
});

const skill = (id: string, name: string): Skill =>
  ({ id, name, description: name, builtIn: true, projectId: null }) as unknown as Skill;
const SKILLS = [
  skill("s-guide", "kith-pages"),
  { ...skill("s-mine", "team-report-style"), builtIn: false },
];

const yes = async () => true;
const actions: PageSettingsActions = {
  setWebsites: yes,
  removeAccess: yes,
  addFolder: yes,
  removeFolder: yes,
  setSkills: yes,
  setPointAt: yes,
  openRules: () => {},
  openProject: () => {},
};

const view = (
  over: Partial<PageDetail> = {},
  props: Partial<Parameters<typeof PageSettingsView>[0]> = {},
) =>
  renderToStaticMarkup(
    createElement(PageSettingsView, {
      detail: detail(over),
      options: null,
      skills: SKILLS,
      saved: false,
      actions,
      ...props,
    }),
  );

describe("Page settings", () => {
  it("shows each section from the page's data, in order", () => {
    const html = view();
    const order = ["About", "Agent", "Skills", "Folders", "Websites", "Files attached"].map(
      (title) => html.indexOf(title),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // About: project (linked), created, made by; no Kind row.
    expect(html).not.toContain("<dt>Kind</dt>");
    expect(html).toMatch(/<button[^>]*class="link"[^>]*>Research<\/button>/);
    expect(html).toContain('dateTime="2026-11-25T10:00:00Z"');
    expect(html).toContain("This page&#x27;s Chat");
    // Agent: as the agent line shows it, changed below the Chat box.
    expect(html).toContain("Codex · gpt-6-luna");
    expect(html).toContain("Change below the Chat box.");
    // Skills: the shared picker, the page's skill ticked.
    expect(html).toMatch(/checked=""[^>]*\/><code>kith-pages<\/code>/);
    expect(html).not.toMatch(/checked=""[^>]*\/><code>team-report-style<\/code>/);
    // Folders: the project folder, an added one, Look here first, then the denied list.
    expect(html).toContain("<code>/<wbr/>work/<wbr/>research</code>");
    expect(html).toContain("<code>/<wbr/>data/<wbr/>trials</code>");
    expect(html).toContain("<code>/data/private</code>");
    expect(html).toContain("Look here first");
    expect(html).toContain("notes.md");
    expect(html.indexOf("Look here first")).toBeLessThan(html.indexOf("Denied for this page"));
    // Websites, and the files attached (opening as attachments do).
    expect(html).toContain("Ask each new site");
    expect(html).toContain("<code>pypi.org</code>");
    expect(html).toContain("labels.csv");
    expect(html).toContain("/api/pages/pg1/attachments/a1");
    expect(html).not.toContain(SAVED_NOTE);
  });

  it("the permissions line opens it at Websites or Folders; each radio sits in its row", () => {
    const html = view();
    expect(html).toMatch(/<section id="page-settings-websites"[^>]*tabindex="-1"/);
    expect(html).toMatch(/<section id="page-settings-folders"[^>]*tabindex="-1"/);
    expect(settingsSectionId("websites")).toBe("page-settings-websites");
    // One row per choice: radio, then its name and line; the chosen one marked.
    expect(html).toMatch(
      /<label class="page-websites-mode is-chosen"><input type="radio"[^>]*value="ask"\/><span class="page-websites-mode-text"><span class="page-websites-mode-label">Ask each new site<\/span>/,
    );
    expect(html).toMatch(/<label class="page-websites-mode"><input type="radio"[^>]*value="none"/);
  });

  it("says a change is saved and applies from the next turn", () => {
    expect(view({}, { saved: true })).toContain("Saved · applies from the agent&#x27;s next turn");
  });

  it("no project, a deleted project, a page made before skill ids were kept", () => {
    expect(view({ page: page({ projectId: null }) })).toContain("No project");
    expect(view({ settings: settings({ projectMissing: true }) })).toContain(
      "From a deleted project",
    );
    expect(
      chosenSkillIds(settings({ skillIds: null, skillNames: ["kith-pages"] }), SKILLS),
    ).toEqual(["s-guide"]);
  });

  it("a task's page shows only About and Files attached", () => {
    const html = view({
      page: page({ taskId: "t1", taskTitle: "Trials" }),
      access: undefined,
    });
    expect(html).toContain("About");
    expect(html).toContain("Task Trials");
    expect(html).toContain("Files attached");
    for (const absent of ["Change below the Chat box", "Skills", "Look here first", "Websites"])
      expect(html).not.toContain(absent);
  });

  it("the header button opens it; the drawer has a close button and a labelled region", () => {
    const button = renderToStaticMarkup(
      createElement(PageSettingsButton, { open: false, waiting: false, onToggle: () => {} }),
    );
    expect(button).toContain("⚙ Page settings");
    expect(button).toContain('aria-expanded="false"');
    expect(button).toContain('aria-controls="page-settings-panel"');
    const drawer = renderToStaticMarkup(
      createElement(PageSettingsDrawer, { onClose: () => {} }, "content"),
    );
    expect(drawer).toContain('id="page-settings-panel"');
    expect(drawer).toContain('aria-labelledby="page-settings-title"');
    expect(drawer).toContain('aria-label="Close page settings"');
    const screenActions = new Proxy({} as PageScreenActions, {
      get: (_target, key) => (key === "loadOlder" ? () => undefined : () => {}),
    });
    const open = renderToStaticMarkup(
      createElement(PageScreen, {
        detail: detail(),
        messages: [],
        options: null,
        picked: null,
        frameError: null,
        draft: "",
        busy: false,
        comment: null,
        pending: [],
        note: "",
        actions: screenActions,
        settingsOpen: true,
      }),
    );
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain("page-settings-drawer");
  });

  it("keyboard: the button (Enter or Space) toggles it; Esc closes it", () => {
    const onToggle = vi.fn();
    const button = PageSettingsButton({ open: false, waiting: false, onToggle });
    (button.props as { onClick: () => void }).onClick();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(button.type).toBe("button");
    const onClose = vi.fn();
    const onKey = closeOnEscape(onClose);
    const inDrawer = { closest: () => null };
    onKey({ key: "Enter", target: inDrawer });
    expect(onClose).not.toHaveBeenCalled();
    onKey({ key: "Escape", target: inDrawer });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Esc in the folder picker it opened closes the picker only; one already handled is left.
    onKey({
      key: "Escape",
      target: { closest: (selector: string) => (selector === ".modal-backdrop" ? {} : null) },
    });
    onKey({ key: "Escape", target: inDrawer, defaultPrevented: true });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Not modal: the drawer listens on itself, not the window (typing Esc in the Chat leaves it).
    const drawer = renderToStaticMarkup(
      createElement(PageSettingsDrawer, { onClose: () => {} }, "content"),
    );
    expect(drawer).not.toContain('aria-modal="true"');
  });

  it("saves the skills and Look here first through the page's routes", async () => {
    const calls: Array<[string | undefined, string, unknown]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push([init.method, url, JSON.parse(String(init.body))]);
        return new Response("{}", { status: 200 });
      }),
    );
    try {
      await api.setPageSkills("pg1", ["s-guide"]);
      await api.setPagePointAt("pg1", ["src/"]);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toEqual([
      ["PATCH", "/api/pages/pg1/skills", { skillIds: ["s-guide"] }],
      ["PATCH", "/api/pages/pg1/point-at", { pointAt: ["src/"] }],
    ]);
  });
});
