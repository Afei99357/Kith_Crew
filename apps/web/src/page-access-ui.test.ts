import type { PageAccess, PageMessage, PageQuestion } from "@kith/contracts";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { api } from "./api.js";
import { RuleList, type RuleSource } from "./components/PermissionRules.js";
import {
  AccessList,
  ANY_SITE_WARNING,
  NEXT_TURN_NOTE,
  PageAccessLine,
  PageFoldersList,
  PageFoldersSection,
  PageWebsitesSection,
  pageAccessSummary,
} from "./pages/PageAccess.js";
import { PageScreen, type PageScreenActions } from "./pages/PageView.js";
import { responseChoices } from "./permissions.js";

const access = (over: Partial<PageAccess> = {}): PageAccess => ({
  websitesMode: "ask",
  anySiteOff: null,
  sitesAllowed: ["pypi.org"],
  sitesDenied: ["bad.example"],
  foldersDenied: [],
  ...over,
});

const noop = { setMode: () => {}, remove: () => {}, openRules: () => {} };
const folderNoop = { add: () => {}, remove: () => {}, removeDenied: () => {} };

/** Every element in a tree a component returned (child components are not rendered). */
function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const props = node.props as { children?: ReactNode };
  return [node, ...elements(props.children)];
}

describe("the page's websites control", () => {
  it("shows the mode in the header button and the three modes, both lists and the rules link", () => {
    const html = renderToStaticMarkup(
      createElement(PageWebsitesSection, {
        access: access(),
        hasProject: true,
        running: false,
        actions: noop,
      }),
    );
    expect(html).toContain('checked="" value="ask"');
    for (const label of ["Ask each new site", "No websites", "Allow any site"])
      expect(html).toContain(label);
    expect(html).toContain("Allowed for this page");
    expect(html).toContain("Denied for this page");
    expect(html).toContain("<code>pypi.org</code>");
    expect(html).toContain("<code>bad.example</code>");
    expect(html).toContain('aria-label="Remove pypi.org from allowed for this page"');
    expect(html).toContain("Project settings →");
    expect(html).not.toContain(ANY_SITE_WARNING.slice(0, 30));
    expect(html).not.toContain(NEXT_TURN_NOTE);
  });

  it("warns under Allow any site, says when a change applies, and links Settings → Pages with no project", () => {
    const html = renderToStaticMarkup(
      createElement(PageWebsitesSection, {
        access: access({ websitesMode: "any", sitesAllowed: [], sitesDenied: [] }),
        hasProject: false,
        running: true,
        actions: noop,
      }),
    );
    expect(html).toContain(
      "Any website the agent opens could tell it to send your files somewhere. Kith won&#x27;t ask first.",
    );
    expect(html).toContain("Applies from the agent&#x27;s next turn.");
    expect(html).toContain("Settings → Pages →");
    expect(html).toContain("None yet.");
  });

  it("under a proxy, Allow any site is off, says why, and a page set to it shows Ask", () => {
    const off =
      "Allow any site is off while Kith uses a proxy (HTTP_PROXY is set): Kith can't check where the proxy connects.";
    const html = renderToStaticMarkup(
      createElement(PageWebsitesSection, {
        access: access({ websitesMode: "any", anySiteOff: off }),
        hasProject: true,
        running: false,
        actions: noop,
      }),
    );
    expect(html).toContain("Allow any site is off while Kith uses a proxy (HTTP_PROXY is set)");
    expect(html).toContain('checked="" value="ask"');
    expect(html).toMatch(/disabled=""[^>]*value="any"/);
    expect(html).not.toContain(ANY_SITE_WARNING.slice(0, 30));
  });

  it("✕ removes the entry from its own list; a mode is chosen with its radio", () => {
    const remove = vi.fn();
    const setMode = vi.fn();
    const tree = elements(
      PageWebsitesSection({
        access: access(),
        hasProject: true,
        running: false,
        actions: { ...noop, remove, setMode },
      }),
    );
    const lists = tree.filter((element) => element.type === AccessList);
    const byTitle = (title: string) =>
      lists.find((element) => (element.props as { title: string }).title === title)!
        .props as Parameters<typeof AccessList>[0];
    byTitle("Allowed for this page").onRemove("pypi.org");
    byTitle("Denied for this page").onRemove("bad.example");
    expect(remove.mock.calls).toEqual([
      [{ kind: "site", value: "pypi.org", action: "allow" }],
      [{ kind: "site", value: "bad.example", action: "deny" }],
    ]);
    const none = tree.find(
      (element) =>
        element.type === "input" && (element.props as { value?: string }).value === "none",
    )!;
    (none.props as { onChange: () => void }).onChange();
    expect(setMode).toHaveBeenCalledWith("none");
  });

  it("sends the mode, a removal and an answer to the page's routes", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    try {
      await api.setPageWebsites("pg1", "any");
      await api.removePageAccess("pg1", { kind: "site", value: "pypi.org", action: "allow" });
      await api.answerPageQuestion("pg1", "q1", "always");
      await api.removePageRule({ kind: "site", value: "docs.example" });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(
      calls.map((call) => [call.init.method, call.url, JSON.parse(String(call.init.body))]),
    ).toEqual([
      ["PATCH", "/api/pages/pg1/access", { websitesMode: "any" }],
      ["DELETE", "/api/pages/pg1/access", { kind: "site", value: "pypi.org", action: "allow" }],
      ["POST", "/api/pages/pg1/question", { id: "q1", response: "always" }],
      ["DELETE", "/api/pages/rules", { kind: "site", value: "docs.example" }],
    ]);
  });
});

describe("a page's website question", () => {
  it("offers the page's four answers", () => {
    expect(responseChoices(["task", "always", "deny", "always_deny"], false, true)).toEqual([
      { response: "task", label: "Allow for this page" },
      { response: "always", label: "Allow always" },
      { response: "deny", label: "Deny" },
      { response: "always_deny", label: "Deny always" },
    ]);
  });

  const question: PageQuestion = {
    id: "q1",
    kind: "permission",
    operation: "network",
    resource: "docs.example.com",
    displaySummary: "The agent wants to reach docs.example.com",
    details: { sandboxQuestion: "site", host: "docs.example.com", port: 443, page: true },
    allowedResponses: ["task", "always", "deny", "always_deny"],
    createdAt: "2026-11-26T10:00:00Z",
  };
  const page = {
    id: "pg1",
    title: "Plan",
    kind: null,
    projectId: "p1",
    runtime: "codex" as const,
    model: "m",
    reasoning: null,
    status: "working" as const,
    needsBiggerModel: false,
    taskId: null,
    taskTitle: null,
    taskDeleted: false,
    websitesMode: "ask" as const,
    createdAt: "2026-11-26T10:00:00Z",
    updatedAt: "2026-11-26T10:00:00Z",
  };
  const actions = new Proxy({} as PageScreenActions, {
    get: (_target, key) => (key === "loadOlder" ? () => undefined : () => {}),
  });
  const render = (over: { messages?: PageMessage[]; taskId?: string | null } = {}) =>
    renderToStaticMarkup(
      createElement(PageScreen, {
        detail: {
          page: { ...page, taskId: over.taskId ?? null },
          versions: [],
          folders: [],
          pendingSecret: null,
          access: access(),
          question,
        },
        messages: over.messages ?? [],
        options: null,
        picked: null,
        frameError: null,
        draft: "",
        busy: false,
        comment: null,
        pending: [],
        note: "",
        actions,
      }),
    );

  it("shows the question in the Chat with the tasks' wording, and the header control", () => {
    const html = render();
    expect(html).toContain("The agent wants to reach <strong>docs.example.com</strong>");
    expect(html).toContain(">Allow for this page</button>");
    expect(html).toContain(">Deny always</button>");
    // A question waits: the Page settings button carries a dot.
    expect(html).toContain("⚙ Page settings");
    expect(html).toContain("page-access-dot");
    expect(html).toContain("a question waits for you");
  });

  it("links an Always answer to where it was saved", () => {
    const line = (projectId: string | null): PageMessage => ({
      id: `m-${projectId}`,
      pageId: "pg1",
      role: "system",
      text: "Allowed docs.example.com always.",
      status: "done",
      parts: [],
      versionN: null,
      attachments: [],
      savedRule: { projectId, projectName: projectId ? "Research" : null },
      createdAt: "2026-11-26T10:00:00Z",
    });
    const html = render({ messages: [line("p1"), line(null)] });
    expect(html).toContain("Open Research settings →");
    expect(html).toContain("Open Settings → Pages →");
  });

  it("a task's page shows no question", () => {
    const html = render({ taskId: "t1" });
    expect(html).not.toContain("Allow for this page");
    expect(html).not.toContain("page-access-dot");
  });
});

describe("Settings → Pages websites", () => {
  it("lists the rules with Remove, and adds a website", () => {
    const source: RuleSource = {
      load: async () => [],
      add: async () => [],
      remove: async () => [],
    };
    const html = renderToStaticMarkup(
      createElement(RuleList, {
        source,
        title: "Websites for pages with no project",
        intro: "Saved when you answer.",
        kinds: ["site"],
      }),
    );
    expect(html).toContain("Websites for pages with no project");
    expect(html).toContain("Loading…");
    expect(html).toContain(">Add rule</button>");
    // One kind: no kind picker.
    expect(html).not.toContain('aria-label="Rule type"');
  });
});

describe("the page's folders", () => {
  it("shows the project folder fixed, each added folder with ✕, Add folder…, what goes between, then the denied list", () => {
    const html = renderToStaticMarkup(
      createElement(
        PageFoldersSection,
        {
          projectFolder: "/work/project",
          folders: ["/data/trials"],
          denied: ["/data/private"],
          running: true,
          actions: folderNoop,
        },
        createElement("p", null, "BETWEEN"),
      ),
    );
    // A long path breaks after a slash, not inside a name; the tag sits under the path.
    expect(html).toContain("<code>/<wbr/>work/<wbr/>project</code>");
    expect(html).toContain('project</code><span class="muted small">Project folder</span>');
    expect(html.indexOf("Add folder…")).toBeLessThan(html.indexOf("BETWEEN"));
    expect(html.indexOf("BETWEEN")).toBeLessThan(html.indexOf("Denied for this page"));
    expect(html).not.toContain('aria-label="Remove /work/project');
    expect(html).toContain('aria-label="Remove /data/trials from the folders the agent reads"');
    expect(html).toContain(">Add folder…</button>");
    expect(html).toContain("<code>/data/private</code>");
    expect(html).toContain("never writes them");
    expect(html).toContain("Applies from the agent&#x27;s next turn.");
  });

  it("✕ removes an added folder or a denial; the routes are called", async () => {
    const remove = vi.fn();
    const removeDenied = vi.fn();
    const add = vi.fn();
    const tree = elements(
      PageFoldersList({
        projectFolder: null,
        folders: ["/data/trials"],
        denied: ["/data/private"],
        running: false,
        actions: { add: () => {}, remove, removeDenied },
        onAddFolder: add,
      }),
    );
    const addButton = tree.find(
      (element) =>
        element.type === "button" &&
        (element.props as { children?: unknown }).children === "Add folder…",
    )!;
    (addButton.props as { onClick: () => void }).onClick();
    expect(add).toHaveBeenCalled();
    const button = tree.find(
      (element) =>
        element.type === "button" &&
        String((element.props as { "aria-label"?: string })["aria-label"]).startsWith(
          "Remove /data/trials",
        ),
    )!;
    (button.props as { onClick: () => void }).onClick();
    expect(remove).toHaveBeenCalledWith("/data/trials");
    const denied = tree.find((element) => element.type === AccessList)!;
    (denied.props as Parameters<typeof AccessList>[0]).onRemove("/data/private");
    expect(removeDenied).toHaveBeenCalledWith("/data/private");

    const calls: Array<[string | undefined, string, unknown]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push([init.method, url, JSON.parse(String(init.body))]);
        return new Response("[]", { status: 200 });
      }),
    );
    try {
      await api.addPageFolder("pg1", "/data/new");
      await api.removePageFolder("pg1", "/data/new");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toEqual([
      ["POST", "/api/pages/pg1/folders", { path: "/data/new" }],
      ["DELETE", "/api/pages/pg1/folders", { path: "/data/new" }],
    ]);
  });

  it("asks about a folder in the Chat with the page's answers", () => {
    expect(
      responseChoices(["task", "always", "deny", "always_deny"], false, true).map((c) => c.label),
    ).toEqual(["Allow for this page", "Allow always", "Deny", "Deny always"]);
  });
});

describe("the permissions line under the agent line", () => {
  const website = { details: { sandboxQuestion: "network" } };
  const folder = { details: { sandboxQuestion: "folder" } };
  const summary = (
    over: Partial<PageAccess> = {},
    rest: Partial<Omit<Parameters<typeof pageAccessSummary>[0], "access">> = {},
  ) =>
    pageAccessSummary({
      access: access({ sitesAllowed: [], ...over }),
      folders: [],
      projectFolder: "/work/research",
      question: null,
      ...rest,
    });
  const line = (s: ReturnType<typeof pageAccessSummary>, onOpen = () => {}) =>
    renderToStaticMarkup(createElement(PageAccessLine, { summary: s, onOpen }));
  const text = (html: string) =>
    html
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  it("ask, with the sites allowed for the page as a chip (none: no chip)", () => {
    const html = line(summary({ sitesAllowed: ["news.example.org"] }));
    expect(text(html)).toBe("Websites: Ask each new site 1 allowed · Folders: project only");
    expect(html).toContain('<span class="page-access-chip">1 allowed</span>');
    expect(html).toContain(
      'aria-label="Page permissions: Websites ask each new site, 1 allowed; Folders project only. Open Page settings."',
    );
    const none = line(summary());
    expect(text(none)).toBe("Websites: Ask each new site · Folders: project only");
    expect(none).not.toContain("page-access-chip");
    expect(summary({ sitesAllowed: ["a.example", "b.example"] }).allowed).toBe(2);
  });

  it("no websites, any site, and any site turned off (shown as ask)", () => {
    expect(text(line(summary({ websitesMode: "none" })))).toBe(
      "Websites: none · Folders: project only",
    );
    const any = summary({ websitesMode: "any" });
    expect(text(line(any))).toBe("Websites: any site ⚠ · Folders: project only");
    expect(any.label).toContain("Websites any site;");
    expect(text(line(summary({ websitesMode: "any", anySiteOff: "Kith uses a proxy." })))).toBe(
      "Websites: Ask each new site · Folders: project only",
    );
  });

  it("folders: project only, project + N, N with no project, none", () => {
    expect(summary({}, { folders: ["/a", "/b"] }).folders).toBe("project + 2");
    expect(summary({}, { projectFolder: null, folders: ["/a"] }).folders).toBe("1 folder");
    expect(summary({}, { projectFolder: null, folders: ["/a", "/b"] }).folders).toBe("2 folders");
    const none = summary({ websitesMode: "none" }, { projectFolder: null });
    expect(text(line(none))).toBe("Websites: none · Folders: none");
    expect(none.label).toBe("Page permissions: Websites none; Folders none. Open Page settings.");
  });

  it("a question waiting: said in the accent colour; the click opens Websites or Folders", () => {
    const waiting = summary({}, { question: website });
    const html = line(waiting);
    expect(text(html)).toBe(
      "Websites: Ask each new site · Folders: project only · 1 waiting for you",
    );
    expect(html).toContain('<span class="page-access-waiting">1 waiting for you</span>');
    expect(waiting.label).toContain("; 1 waiting for you. Open Page settings.");
    const onOpen = vi.fn();
    const click = (s: ReturnType<typeof pageAccessSummary>) =>
      (PageAccessLine({ summary: s, onOpen }).props as { onClick: () => void }).onClick();
    click(summary());
    click(waiting);
    click(summary({}, { question: folder }));
    expect(onOpen.mock.calls).toEqual([["websites"], ["websites"], ["folders"]]);
    expect(PageAccessLine({ summary: waiting, onOpen }).type).toBe("button");
  });

  it("shows under the agent line on the page's screen, from its data; not on a task's page", () => {
    const actions = new Proxy({} as PageScreenActions, {
      get: (_target, key) => (key === "loadOlder" ? () => undefined : () => {}),
    });
    const page = {
      id: "pg1",
      title: "Plan",
      projectId: "p1",
      runtime: "codex" as const,
      model: "gpt-6-luna",
      reasoning: null,
      status: "idle" as const,
      needsBiggerModel: false,
      taskId: null as string | null,
      taskTitle: null,
      taskDeleted: false,
      websitesMode: "ask" as const,
      createdAt: "2026-11-26T10:00:00Z",
      updatedAt: "2026-11-26T10:00:00Z",
    };
    const render = (taskId: string | null, over: { question?: PageQuestion | null } = {}) =>
      renderToStaticMarkup(
        createElement(PageScreen, {
          detail: {
            page: { ...page, taskId },
            versions: [],
            folders: ["/data/trials"],
            projectFolder: "/work/research",
            pendingSecret: null,
            access: access(),
            question: over.question ?? null,
          },
          messages: [],
          options: null,
          picked: null,
          frameError: null,
          draft: "",
          busy: false,
          comment: null,
          pending: [],
          note: "",
          actions,
        }),
      );
    const html = render(null);
    expect(html).toContain("page-access-line");
    expect(html.indexOf("page-access-line")).toBeGreaterThan(html.indexOf("page-agent-line"));
    expect(html).toContain(
      'aria-label="Page permissions: Websites ask each new site, 1 allowed; Folders project + 1. Open Page settings."',
    );
    expect(render("t1")).not.toContain("page-access-line");
  });
});
