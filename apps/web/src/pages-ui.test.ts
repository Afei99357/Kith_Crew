import type { Project, Skill } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PageListItem, PageOptions } from "./api.js";
import { Sidebar } from "./components/Sidebar.js";
import {
  addPath,
  MAX_PATH_LENGTH,
  MAX_REQUEST_LENGTH,
  PageNewForm,
  readableLine,
  requestReady,
  skillsRow,
} from "./pages/PageNew.js";
import { listReloads, PagesList, visiblePages } from "./pages/Pages.js";
import { ProjectActions, ProjectSkillList } from "./pages/Projects.js";
import { offeredChoice } from "./pages/pageAgent.js";
import { BlockedBuiltInsNotice, pageDefaultIds, SkillsTable } from "./pages/Skills.js";
import type { View } from "./types.js";

const project = {
  id: "p1",
  name: "email-classifier",
  canonicalPath: "/home/me/code/email-classifier",
} as unknown as Project;

const page = (over: Partial<PageListItem> = {}): PageListItem => ({
  id: "pg1",
  title: "Fine-tuning plan",
  projectId: null,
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
  latestVersion: 3,
  ...over,
});

const options: PageOptions = {
  pagesOrigin: "http://127.0.0.1:8788",
  agents: [
    {
      runtime: "codex",
      label: "Codex",
      models: [{ id: "gpt-6-luna", label: "gpt-6-luna", reasoning: ["low", "medium", "high"] }],
    },
    { runtime: "claude", label: "Claude Code", models: [{ id: "haiku", label: "haiku" }] },
  ],
};

const sidebar = (view: View) =>
  renderToStaticMarkup(
    createElement(Sidebar, {
      view,
      navigate: () => {},
      projects: [],
      onResumeDraft: () => {},
      connected: true,
      collapsed: false,
      mobileOpen: false,
      onToggleCollapsed: () => {},
      onCloseMobile: () => {},
    }),
  );

describe("Pages in the sidebar", () => {
  it("comes right after Tasks, before Workflows", () => {
    const html = sidebar({ name: "dashboard" });
    const labels = [...html.matchAll(/<span class="sidebar-label">([^<]+)<\/span>/g)].map(
      (match) => match[1],
    );
    expect(labels.slice(0, 5)).toEqual(["Kith Crew", "Dashboard", "Projects", "Tasks", "Pages"]);
    expect(labels[5]).toBe("Workflows");
  });

  it("is marked active on the list, the create screen and an open page", () => {
    for (const view of [
      { name: "pages" },
      { name: "page-new" },
      { name: "page", id: "pg1" },
    ] as View[]) {
      const html = sidebar(view);
      expect(html).toMatch(/class="active" title="Pages" aria-current="page"/);
      expect(html).not.toMatch(/class="active" title="Tasks"/);
    }
  });
});

describe("the Pages list", () => {
  it("shows a card per page with version, project and Needs you", () => {
    const html = renderToStaticMarkup(
      createElement(PagesList, {
        pages: [
          page(),
          page({
            id: "pg2",
            title: "Trial results",
            projectId: "p1",
            status: "needs_you",
            latestVersion: 1,
          }),
        ],
        projects: [project],
        onOpen: () => {},
        onDelete: () => {},
      }),
    );
    expect(html).toContain("Fine-tuning plan");
    expect(html).not.toContain("badge-info");
    expect(html).toContain("v3");
    expect(html).toContain("No project");
    expect(html).toContain("Trial results");
    expect(html).toContain("email-classifier");
    expect(html).toContain("Needs you");
    expect(html.match(/Needs you/g)).toHaveLength(1);
  });

  it("shows the newest version's preview picture on a card, the page icon before any version", () => {
    const html = renderToStaticMarkup(
      createElement(PagesList, {
        pages: [page(), page({ id: "pg2", title: "Fresh", latestVersion: null })],
        projects: [],
        onOpen: () => {},
        onDelete: () => {},
      }),
    );
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain('src="/api/pages/pg1/versions/3/preview"');
    expect(html).toContain('alt=""');
    // The card with no version has the page icon.
    expect(html.match(/pages-card-icon/g)).toHaveLength(1);
  });

  it("the list has a project filter and no type chips", () => {
    const html = renderToStaticMarkup(
      createElement(PagesList, {
        pages: [page(), page({ id: "pg2" })],
        projects: [project],
        onOpen: () => {},
        onDelete: () => {},
      }),
    );
    expect(html).toContain('aria-label="Project"');
    for (const chip of ["Plans", "Reports", "Comparisons"]) expect(html).not.toContain(chip);
  });

  it("says so when there are no pages", () => {
    const html = renderToStaticMarkup(
      createElement(PagesList, { pages: [], projects: [], onOpen: () => {}, onDelete: () => {} }),
    );
    expect(html).toContain("No pages yet.");
  });
});

const skill = (over: Partial<Skill>): Skill => ({
  id: "s",
  projectId: null,
  scope: "global",
  name: "s",
  description: "A skill",
  directory: "/data/skills/global/s",
  contentHash: "h",
  builtIn: false,
  createdAt: "2026-11-25T10:00:00Z",
  updatedAt: "2026-11-25T10:00:00Z",
  ...over,
});
const guide = skill({ id: "s-guide", name: "kith-pages", builtIn: true });
const mine = skill({ id: "s-mine", name: "team-report-style" });

/** Whether the create screen's checkbox for the skill named `name` is ticked. */
function skillTicked(html: string, name: string): boolean {
  const match = new RegExp(
    `<label class="pages-skill"[^>]*><input ([^>]*)/><code>${name}</code>`,
  ).exec(html);
  if (!match) throw new Error(`no skill ${name}`);
  return match[1]!.includes('checked=""');
}

describe("the create screen", () => {
  const form = (props: Partial<Parameters<typeof PageNewForm>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(PageNewForm, {
        projects: [project],
        options,
        onCreate: async () => {},
        onBack: () => {},
        ...props,
      }),
    );

  it("New page has no Page type field", () => {
    const html = form();
    expect(html).not.toContain("Page type");
    expect(html).not.toContain("Let Kith decide");
  });

  it("the examples are plain requests", () => {
    const html = form();
    expect(html).toContain("Plan a migration from SQLite to Postgres with rollback steps");
    expect(html).not.toContain("pages-example-kind");
  });

  it("with no project reads nothing on this machine", () => {
    const html = form();
    expect(html).toContain("Kith can read: nothing on this machine");
    expect(html).toContain("Secret files (<code>.env</code>, keys) stay hidden.");
    expect(html).toMatch(/<option value="" selected="">No project<\/option>/);
  });

  it("with a project and a folder lists both", () => {
    const html = form({ projectId: "p1", initialFolders: ["/data/inbox"] });
    expect(html).toContain("Kith can read: /home/me/code/email-classifier, /data/inbox");
    expect(html).toMatch(/<option value="p1" selected="">email-classifier<\/option>/);
    expect(readableLine(null, [])).toBe("Kith can read: nothing on this machine");
    expect(readableLine(project, ["/a", "/b"])).toBe(
      "Kith can read: /home/me/code/email-classifier, /a, /b",
    );
  });

  it("offers Codex, Claude Code, OpenCode and pi, not an agent that cannot make pages", () => {
    const html = form({
      options: {
        ...options,
        agents: [
          ...options.agents,
          { runtime: "opencode", label: "OpenCode", models: [] },
          { runtime: "pi", label: "pi", models: [] },
          { runtime: "copilot", label: "GitHub Copilot CLI", models: [] },
        ] as unknown as PageOptions["agents"],
      },
    });
    expect(html).toContain(">Codex</option>");
    expect(html).toContain(">Claude Code</option>");
    expect(html).toContain(">OpenCode</option>");
    expect(html).toContain(">pi</option>");
    expect(html).not.toContain("Copilot");
  });

  it("hints under the model picker when its context is small, and not otherwise", () => {
    const withModels = (models: PageOptions["agents"][number]["models"]): PageOptions => ({
      ...options,
      agents: [{ runtime: "pi", label: "pi", defaultModel: models[0]!.id, models }],
    });
    const small = form({
      options: withModels([{ id: "intuition/qwen", label: "Qwen", contextWindow: 32768 }]),
    });
    expect(small).toContain("Small context (32.8K): page work may not fit.");
    const big = form({
      options: withModels([{ id: "opencode-go/flash", label: "Flash", contextWindow: 200000 }]),
    });
    expect(big).not.toContain("Small context");
    const unknown = form({ options: withModels([{ id: "x/y", label: "Y" }]) });
    expect(unknown).not.toContain("Small context");
    // At the threshold it is big enough.
    expect(
      form({ options: withModels([{ id: "x/y", label: "Y", contextWindow: 48000 }]) }),
    ).not.toContain("Small context");
  });

  it("names every agent that can make pages when none is set up", () => {
    const html = form({ options: { ...options, agents: [] } });
    expect(html).toContain(
      "No agent can make pages yet. Set up Codex, Claude Code, OpenCode or pi in Settings → Providers.",
    );
  });

  it("preselects the provider's default model and the level a new task gets", () => {
    const html = form({
      options: {
        ...options,
        agents: [
          {
            runtime: "codex",
            label: "Codex",
            defaultModel: "gpt-6-terra",
            models: [
              { id: "gpt-6-luna", label: "gpt-6-luna" },
              { id: "gpt-6-terra", label: "gpt-6-terra", reasoning: ["low", "medium", "high"] },
            ],
          },
        ],
      },
    });
    expect(html).toMatch(/<option value="gpt-6-terra" selected="">gpt-6-terra<\/option>/);
    // Low when the model offers it (as in the New task dialog), not "Model default".
    expect(html).toMatch(/<option value="low" selected="">Low<\/option>/);
  });

  it("keeps the agent to what the chosen project offers, else the provider's default", () => {
    const codex = {
      runtime: "codex" as const,
      label: "Codex",
      defaultModel: "gpt-6-terra",
      models: [
        { id: "gpt-6-luna", label: "gpt-6-luna", reasoning: ["medium", "high"] },
        { id: "gpt-6-terra", label: "gpt-6-terra", reasoning: ["low", "high"] },
      ],
    };
    const claude = {
      runtime: "claude" as const,
      label: "Claude Code",
      defaultModel: "haiku",
      models: [{ id: "haiku", label: "haiku" }],
    };
    const picked = { runtime: "codex" as const, model: "gpt-6-luna", reasoning: "medium" };
    // Offered: the pick stays.
    expect(offeredChoice([codex, claude], picked)).toEqual(picked);
    // The new project allows only gpt-6-terra: the provider's default, with its default level.
    const terraOnly = { ...codex, models: [codex.models[1]!] };
    expect(offeredChoice([terraOnly, claude], picked)).toEqual({
      runtime: "codex",
      model: "gpt-6-terra",
      reasoning: "low",
    });
    // A level the model doesn't offer: the model's default level.
    expect(offeredChoice([codex], { ...picked, reasoning: "low" })).toEqual({
      ...picked,
      reasoning: null,
    });
    // Codex is off for the new project: the first provider offered, at its defaults.
    expect(offeredChoice([claude], picked)).toEqual({
      runtime: "claude",
      model: "haiku",
      reasoning: null,
    });
    expect(offeredChoice([], picked)).toBeNull();
  });

  it("keeps Create page disabled until there is a request", () => {
    expect(form()).toMatch(
      /<button type="button" class="primary"[^>]*disabled=""[^>]*>Create page →/,
    );
    expect(form({ request: "Plan a migration" })).not.toMatch(
      /<button type="button" class="primary"[^>]*disabled=""[^>]*>Create page →/,
    );
  });

  it("has a Skills row in Page setup, and no Start from", () => {
    const html = form({ skills: [guide, mine] });
    const setup = html.slice(html.indexOf("Page setup"));
    expect(setup).toContain('<div class="pages-box-title">Skills</div>');
    expect(html).not.toContain("Start from");
  });

  it("ticks the built-in skill by default for a page with no project", () => {
    const html = form({ skills: [guide, mine] });
    expect(skillTicked(html, "kith-pages")).toBe(true);
    expect(skillTicked(html, "team-report-style")).toBe(false);
    expect(html).toMatch(/<code>kith-pages<\/code><span class="pages-hint">built-in<\/span>/);
  });

  it("ticks the project's page skills when the project set them", () => {
    const withDefault = { ...project, pageSkillIds: ["s-mine"] } as Project;
    const html = form({ projects: [withDefault], projectId: "p1", skills: [guide, mine] });
    expect(skillTicked(html, "kith-pages")).toBe(false);
    expect(skillTicked(html, "team-report-style")).toBe(true);
    // A project that never set them: the built-in one.
    const plain = form({ projectId: "p1", skills: [guide, mine] });
    expect(skillTicked(plain, "kith-pages")).toBe(true);
    expect(skillTicked(plain, "team-report-style")).toBe(false);
  });

  it("has the attachments area inside the request card: drop, paste or browse", () => {
    const html = form();
    const card = html.slice(html.indexOf('class="pages-composer"'), html.indexOf("Page type"));
    expect(card).toContain("＋ Attach files · drop or paste here");
    expect(card).toMatch(/<button type="button" class="link"[^>]*>browse<\/button>/);
    expect(card).toContain("Copied into Kith and kept with this page");
    expect(card).toContain('type="file"');
  });
});

describe("fix round 1", () => {
  it("adds a path once, up to 20, each at most 4096 characters", () => {
    expect(addPath([], "  data/a.csv ")).toEqual({ list: ["data/a.csv"], problem: null });
    expect(addPath(["a"], "a")).toEqual({ list: ["a"], problem: null });
    expect(addPath([], "   ")).toEqual({ list: [], problem: null });
    const full = Array.from({ length: 20 }, (_, index) => `p${index}`);
    expect(addPath(full, "more")).toEqual({ list: full, problem: "At most 20 paths." });
    const long = "x".repeat(MAX_PATH_LENGTH + 1);
    expect(addPath([], long)).toEqual({
      list: [],
      problem: "A path can be at most 4096 characters.",
    });
    expect(addPath([], "x".repeat(MAX_PATH_LENGTH)).list).toHaveLength(1);
  });

  it("needs a request of at most 20000 characters", () => {
    expect(requestReady("")).toBe(false);
    expect(requestReady("   ")).toBe(false);
    expect(requestReady("Plan it")).toBe(true);
    expect(requestReady("x".repeat(MAX_REQUEST_LENGTH))).toBe(true);
    expect(requestReady("x".repeat(MAX_REQUEST_LENGTH + 1))).toBe(false);
  });

  const form = (props: Partial<Parameters<typeof PageNewForm>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(PageNewForm, {
        projects: [project],
        options,
        onCreate: async () => {},
        onBack: () => {},
        ...props,
      }),
    );

  it("limits the request box, offers + for Point it at and a crumb back to Pages", () => {
    const html = form();
    expect(html).toContain('maxLength="20000"');
    expect(html).toContain('maxLength="4096"');
    expect(html).toContain('aria-label="Add path"');
    expect(html).toMatch(/class="link crumb-link"[^>]*>← Pages<\/button>/);
  });

  it("says when the chosen agent has no models", () => {
    const html = form({
      request: "Plan it",
      options: { ...options, agents: [{ runtime: "claude", label: "Claude Code", models: [] }] },
    });
    expect(html).toContain("No models available for Claude Code.");
  });

  it("falls back to No project when the stored project is gone", () => {
    const html = form({ projectId: "gone" });
    expect(html).toMatch(/<option value="" selected="">No project<\/option>/);
    expect(html).toContain("Kith can read: nothing on this machine");
  });

  it("filters by project only", () => {
    const pages = [page({ id: "a", projectId: "p1" }), page({ id: "b", projectId: null })];
    expect(visiblePages(pages, "")).toEqual(pages);
    expect(visiblePages(pages, "p1")).toEqual([pages[0]]);
    expect(visiblePages(pages, "none")).toEqual([pages[1]]);
  });

  it("offers New page on a project, next to New task", () => {
    const html = renderToStaticMarkup(
      createElement(ProjectActions, { project, onNewTask: () => {}, navigate: () => {} }),
    );
    expect(html).toMatch(/New task<\/button><button[^>]*>.*New page<\/button>/);
    // Opened from that project, the create screen preselects it.
    expect(form({ projectId: "p1" })).toMatch(/<option value="p1" selected="">email-classifier/);
  });
});

describe("the Pages list reloads", () => {
  it("on a page's change or new version, not on each Chat message flush", () => {
    expect(listReloads("page.updated")).toBe(true);
    expect(listReloads("page.version")).toBe(true);
    expect(listReloads("page.message")).toBe(false);
    expect(listReloads("task.updated")).toBe(false);
  });
});

describe("built-in skills", () => {
  it("the Skills page marks them and offers Duplicate to edit instead of Edit", () => {
    const html = renderToStaticMarkup(
      createElement(SkillsTable, {
        skills: [guide, mine],
        busy: false,
        onEdit: () => {},
        onDuplicate: () => {},
        onDelete: () => {},
      }),
    );
    const rows = html.split("<tr>").slice(2);
    expect(rows[0]).toContain("Built-in · Pages: on by default");
    expect(rows[0]).toContain(">Duplicate to edit</button>");
    expect(rows[0]).not.toContain(">Edit</button>");
    expect(rows[1]).not.toContain("Built-in");
    expect(rows[1]).toContain(">Edit</button>");
  });

  it("Project → Skills has a column to preselect for new pages, the built-in ones ticked until set", () => {
    const list = (pageDefaults: string[] | null) =>
      renderToStaticMarkup(
        createElement(ProjectSkillList, {
          skills: [guide, mine],
          taskDefaults: ["s-mine"],
          pageDefaults: pageDefaultIds(pageDefaults, [guide, mine]),
          busy: false,
          onToggle: () => {},
          onEdit: () => {},
          onDelete: () => {},
        }),
      );
    const ticked = (html: string, name: string, which: "tasks" | "pages") =>
      new RegExp(
        `<input type="checkbox" aria-label="Preselect ${name} for new ${which}"[^>]*checked=""`,
      ).test(html);
    const html = list(null);
    expect(html).toContain(">New pages</span>");
    expect(ticked(html, "kith-pages", "pages")).toBe(true);
    expect(ticked(html, "kith-pages", "tasks")).toBe(false);
    expect(ticked(html, "team-report-style", "tasks")).toBe(true);
    expect(ticked(html, "team-report-style", "pages")).toBe(false);
    const set = list(["s-mine"]);
    expect(ticked(set, "kith-pages", "pages")).toBe(false);
    expect(ticked(set, "team-report-style", "pages")).toBe(true);
    expect(html).toContain(">Duplicate to edit</button>");
  });
});

describe("built-in skills, fix round 1", () => {
  const list = (skills: Skill[], pageDefaults: string[]) =>
    renderToStaticMarkup(
      createElement(ProjectSkillList, {
        skills,
        taskDefaults: [],
        pageDefaults,
        busy: false,
        onToggle: () => {},
        onEdit: () => {},
        onDelete: () => {},
      }),
    );

  it("Project → Skills says whether a built-in skill is on for this project's new pages", () => {
    const on = list([guide], pageDefaultIds(null, [guide]));
    expect(on.match(/Built-in · Pages: on by default/g)).toHaveLength(1);
    const off = list([guide], []);
    expect(off).toContain("Built-in · Pages: off in this project");
    expect(off).not.toContain("Built-in · Pages: on by default");
  });

  it("the built-in defaults come from every skill, not only the ones a search shows", () => {
    // A search shows only the user's skill; the built-in ids still count.
    expect(pageDefaultIds(null, [guide, mine])).toEqual(["s-guide"]);
  });

  it("the built-in task skills are never ticked for new pages", () => {
    const planning = skill({ id: "s-planning", name: "kith-planning", builtIn: true });
    expect(pageDefaultIds(null, [planning, guide, mine])).toEqual(["s-guide"]);
  });

  it("the Skills page names a built-in skill kept out by the user's own of the same name", () => {
    const html = renderToStaticMarkup(
      createElement(BlockedBuiltInsNotice, { names: ["kith-pages"] }),
    );
    expect(html).toContain("kith-pages");
    expect(html).toMatch(/your own skill/);
    expect(renderToStaticMarkup(createElement(BlockedBuiltInsNotice, { names: [] }))).toBe("");
  });
});

describe("the create screen's Skills row", () => {
  it("says loading, failed or none, else lists the skills with the defaults ticked", () => {
    expect(skillsRow(null, false, null, null)).toEqual({ message: "Loading skills…" });
    expect(skillsRow(null, true, null, null)).toEqual({
      message: "Skills could not be loaded: the page gets its default skills.",
    });
    expect(skillsRow([], false, null, null)).toEqual({
      message: "No skills. Add them on the Skills page.",
    });
    // Untouched: the built-in ones (no project list); then the project's own list.
    expect(skillsRow([guide, mine], false, null, null)).toEqual({
      skills: [guide, mine],
      ticked: ["s-guide"],
    });
    expect(skillsRow([guide, mine], false, ["s-mine", "s-gone"], null)).toEqual({
      skills: [guide, mine],
      ticked: ["s-mine"],
    });
    // Once the user ticks, theirs.
    expect(skillsRow([guide, mine], false, null, [])).toEqual({
      skills: [guide, mine],
      ticked: [],
    });
  });
});
