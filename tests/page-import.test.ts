import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { PAGE_RULE } from "../apps/server/src/orchestration/planning-rules.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-page-import-"));
  dirs.push(dir);
  mkdirSync(join(dir, "projects"));
  const app = await createApp(
    { dataDir: join(dir, "data"), projectsRoot: join(dir, "projects"), port: 0 },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [fakeInstallation("opencode")],
        refreshedAt: new Date().toISOString(),
      },
    },
  );
  apps.push(app);
  await app.startup;
  app.settings.updateProviders({ enabled: ["opencode"] });
  const base = `http://127.0.0.1:${app.config.port}`;
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: async (): Promise<any> => response.json() };
  };
  const post = (path: string, body: unknown) => send("POST", path, body);
  const get = async (path: string) => (await send("GET", path)).json();
  const project = (
    await (
      await post("/api/projects", {
        mode: "create",
        name: "Texttools",
        parentDir: join(dir, "projects"),
        slug: "texttools",
        initializeGit: true,
        createReadme: true,
        createInitialCommit: true,
      })
    ).json()
  ).project as { id: string; canonicalPath: string };
  const projectPath = project.canonicalPath;
  const lead = (await get(`/api/projects/${project.id}/agents`))[0] as { id: string };
  const policy = { leadAgentId: lead.id };

  // The page's folders: two that exist, one that was removed since the page was made.
  const notes = join(dir, "notes");
  const data = join(dir, "data-files");
  const gone = join(dir, "gone");
  mkdirSync(notes);
  mkdirSync(data);
  const page = app.pages.repository.create({
    title: "Rollout plan",
    projectId: null,
    runtime: "codex",
    model: "m",
    reasoning: null,
    folders: [notes, data, gone],
  });
  app.pages.repository.addVersion({
    pageId: page.id,
    n: 1,
    whatChanged: "First",
    sha256: "0".repeat(64),
    summary: {
      title: "Rollout plan",
      summary: "Roll out.",
      sections: ["overview", "details"],
    },
  });
  // A task from a page carries the page text in its fenced block, as the dialog puts it there.
  const fenced = (title: string) =>
    `Do ${title}.\n<<<KITH PAGE TEXT 0123456789abcdef\n## Overview\nKITH PAGE TEXT 0123456789abcdef>>>`;
  const task = (title: string, extra: Record<string, unknown> = {}) => ({
    task: {
      projectId: project.id,
      title,
      prompt: "page" in extra ? fenced(title) : `Do ${title}.`,
    },
    ...extra,
  });
  const links = () =>
    (app.db.raw.prepare("SELECT COUNT(*) n FROM task_page_links").get() as { n: number }).n;
  const empty = async () => {
    expect(await get("/api/tasks")).toHaveLength(0);
    expect(links()).toBe(0);
  };
  return {
    app,
    post,
    get,
    policy,
    task,
    fenced,
    page,
    notes,
    data,
    gone,
    links,
    empty,
    projectPath,
  };
}

describe("a page's folders that Kith never opens to an agent", () => {
  it("are not granted, and the transcript says why", async () => {
    const t = await setup();
    // A page made before page folders were checked.
    const risky = t.app.pages.repository.create({
      title: "Old page",
      projectId: null,
      runtime: "codex",
      model: "m",
      reasoning: null,
      folders: [t.notes, homedir(), t.app.config.dataDir],
    });
    t.app.pages.repository.addVersion({
      pageId: risky.id,
      n: 1,
      whatChanged: "First",
      sha256: "0".repeat(64),
      summary: { title: "Old page", summary: "x", sections: ["overview"] },
    });
    const res = await t.post("/api/lead/tasks", {
      ...t.task("Risky", { page: { pageId: risky.id, version: 1, sections: "all" } }),
      policy: t.policy,
    });
    expect(res.status).toBe(201);
    const created = await res.json();
    const state = t.app.coordinator.workflows.get(created.id)!;
    expect(state.folderReadGrants).toEqual([t.notes]);
    expect(state.folderGrants ?? []).toEqual([]);
    const [note] = t.app.coordinator.transcript
      .list(created.id)
      .filter((message) => message.role === "system")
      .map((message) => message.text);
    expect(note).toContain(`not opened: ${homedir()} (`);
    expect(note).toContain(`not opened: ${t.app.config.dataDir} (`);
  });

  it("refuses to open a protected page folder for writing", async () => {
    const t = await setup();
    const git = join(t.projectPath, ".git");
    const page = t.app.pages.repository.create({
      title: "Git page",
      projectId: null,
      runtime: "codex",
      model: "m",
      reasoning: null,
      folders: [git],
    });
    t.app.pages.repository.addVersion({
      pageId: page.id,
      n: 1,
      whatChanged: "First",
      sha256: "0".repeat(64),
      summary: { title: "Git page", summary: "x", sections: ["overview"] },
    });
    const res = await t.post("/api/lead/tasks", {
      ...t.task("Write git", {
        page: { pageId: page.id, version: 1, sections: "all", allowWrite: [git] },
      }),
      policy: t.policy,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain(".git");
    await t.empty();
  });

  it("matches a folder to write exactly: a trailing slash is refused", async () => {
    const t = await setup();
    const res = await t.post("/api/lead/tasks", {
      ...t.task("Slash", {
        page: { pageId: t.page.id, version: 1, sections: "all", allowWrite: [`${t.data}/`] },
      }),
      policy: t.policy,
    });
    expect(res.status).toBe(400);
    await t.empty();
  });
});

describe("creating a task from a page", () => {
  it("links the task to its version and opens the page's folders to read, the ticked ones to write", async () => {
    const t = await setup();
    const res = await t.post("/api/lead/tasks", {
      ...t.task("From the page", {
        page: { pageId: t.page.id, version: 1, sections: ["overview"], allowWrite: [t.data] },
      }),
      policy: t.policy,
    });
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(await t.get(`/api/tasks/${created.id}/page`)).toEqual({
      pageId: t.page.id,
      title: "Rollout plan",
      version: 1,
      sections: ["overview"],
    });
    const state = t.app.coordinator.workflows.get(created.id)!;
    expect(state.folderReadGrants).toEqual([t.notes]);
    expect(state.folderGrants).toEqual([t.data]);
    // The removed folder is skipped and said so on the opening transcript.
    const notes = t.app.coordinator.transcript
      .list(created.id)
      .filter((message) => message.role === "system");
    expect(notes.map((message) => message.text)).toEqual([
      `These folders from the page were not found: ${t.gone}`,
    ]);
    // The prompt is the form's, not rebuilt from the page.
    expect((await t.get(`/api/tasks/${created.id}`)).prompt).toBe(t.fenced("From the page"));
  });

  it("opens no folder to write unless the user ticked it", async () => {
    const t = await setup();
    const res = await t.post("/api/lead/tasks", {
      ...t.task("Read only", { page: { pageId: t.page.id, version: 1, sections: "all" } }),
      policy: t.policy,
    });
    expect(res.status).toBe(201);
    const created = await res.json();
    const state = t.app.coordinator.workflows.get(created.id)!;
    expect(state.folderReadGrants).toEqual([t.notes, t.data]);
    expect(state.folderGrants ?? []).toEqual([]);
    expect((await t.get(`/api/tasks/${created.id}/page`)).sections).toBe("all");
  });

  it("refuses a folder to write that is not one of the page's folders", async () => {
    const t = await setup();
    const res = await t.post("/api/lead/tasks", {
      ...t.task("Too wide", {
        page: { pageId: t.page.id, version: 1, sections: "all", allowWrite: ["/etc"] },
      }),
      policy: t.policy,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("/etc is not one of the page's folders");
    await t.empty();
  });

  it("refuses a prompt whose page text block is broken, alone or in a batch", async () => {
    const t = await setup();
    const page = { pageId: t.page.id, version: 1, sections: "all" };
    const broken = {
      ...t.task("Broken", { page }).task,
      prompt: "Do it.\n<<<KITH PAGE TEXT 0123456789abcdef\n## Overview",
    };
    const single = await t.post("/api/lead/tasks", { task: broken, page, policy: t.policy });
    expect(single.status).toBe(400);
    expect((await single.json()).error.message).toBe("The page text in the request is incomplete.");
    const batch = await t.post("/api/lead/tasks/batch", {
      tasks: [t.task("First", { page }), { task: broken, page }],
      policy: t.policy,
      workflow: null,
    });
    expect(batch.status).toBe(400);
    expect((await batch.json()).error.message).toContain(
      "The page text in the request is incomplete.",
    );
    await t.empty();
  });

  it("refuses a section the version does not have", async () => {
    const t = await setup();
    const res = await t.post("/api/lead/tasks", {
      ...t.task("Bad section", { page: { pageId: t.page.id, version: 1, sections: ["nope"] } }),
      policy: t.policy,
    });
    expect(res.status).toBe(400);
    await t.empty();
  });

  it("fails cleanly when the page was deleted after import", async () => {
    const t = await setup();
    t.app.pages.repository.delete(t.page.id);
    const res = await t.post("/api/lead/tasks", {
      ...t.task("Late", { page: { pageId: t.page.id, version: 1, sections: "all" } }),
      policy: t.policy,
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe("The page no longer exists.");
    await t.empty();
  });

  it("fails cleanly when the version was deleted after import", async () => {
    const t = await setup();
    const res = await t.post("/api/lead/tasks", {
      ...t.task("Late", { page: { pageId: t.page.id, version: 2, sections: "all" } }),
      policy: t.policy,
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe("v2 of the page no longer exists.");
    await t.empty();
  });

  it("leaves no link when a later task in the batch fails", async () => {
    const t = await setup();
    const page = { pageId: t.page.id, version: 1, sections: "all" };
    const res = await t.post("/api/lead/tasks/batch", {
      tasks: [
        t.task("First", { page }),
        { task: { ...t.task("Second").task, selectedSkills: ["no-such-skill"] }, page },
      ],
      policy: t.policy,
      workflow: null,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain('Couldn\'t create "Second"');
    await t.empty();
  });

  it("links each page row of a batch", async () => {
    const t = await setup();
    const res = await t.post("/api/lead/tasks/batch", {
      tasks: [
        t.task("First", { page: { pageId: t.page.id, version: 1, sections: ["overview"] } }),
        t.task("Second"),
      ],
      policy: t.policy,
      workflow: null,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect((await t.get(`/api/tasks/${body.tasks[0].id}/page`)).sections).toEqual(["overview"]);
    expect(await t.get(`/api/tasks/${body.tasks[1].id}/page`)).toBeNull();
  });

  it("keeps the link when the page is deleted later, and says the page is gone", async () => {
    const t = await setup();
    const linked = await (
      await t.post("/api/lead/tasks", {
        ...t.task("Linked", { page: { pageId: t.page.id, version: 1, sections: "all" } }),
        policy: t.policy,
      })
    ).json();
    const plain = await (
      await t.post("/api/lead/tasks", { ...t.task("Plain"), policy: t.policy })
    ).json();
    expect(await t.get(`/api/tasks/${plain.id}/page`)).toBeNull();
    t.app.pages.repository.delete(t.page.id);
    expect(await t.get(`/api/tasks/${linked.id}/page`)).toEqual({
      pageId: t.page.id,
      title: null,
      version: 1,
      sections: "all",
      deleted: true,
    });
  });

  it("knows which page sections each task was given", async () => {
    const t = await setup();
    const made = async (extra: Record<string, unknown>, title: string) =>
      (
        await (
          await t.post("/api/lead/tasks", { ...t.task(title, extra), policy: t.policy })
        ).json()
      ).id as string;
    const some = await made(
      { page: { pageId: t.page.id, version: 1, sections: ["overview"] } },
      "Some",
    );
    const all = await made({ page: { pageId: t.page.id, version: 1, sections: "all" } }, "All");
    const plain = await made({}, "Plain");
    expect(t.app.coordinator.pageSections(some)).toEqual(["overview"]);
    // "all": every section of the version.
    expect(t.app.coordinator.pageSections(all)).toEqual(["overview", "details"]);
    // No page link: no section can be named.
    expect(t.app.coordinator.pageSections(plain)).toEqual([]);
  });

  it("gives the lead of a page-linked task the page planning rule", async () => {
    const t = await setup();
    const linked = await (
      await t.post("/api/lead/tasks", {
        ...t.task("Linked", { page: { pageId: t.page.id, version: 1, sections: "all" } }),
        policy: t.policy,
      })
    ).json();
    const plain = await (
      await t.post("/api/lead/tasks", { ...t.task("Plain"), policy: t.policy })
    ).json();
    expect(t.app.coordinator.supervisorPrompt(linked.id)).toContain(PAGE_RULE);
    expect(t.app.coordinator.supervisorPrompt(plain.id)).not.toContain(PAGE_RULE);
  });
});
