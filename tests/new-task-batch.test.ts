import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task, TaskWorkflowItem } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";
import { fakeLinear, LINEAR_KEY } from "./fixtures/fake-linear.js";

const dirs: string[] = [];
const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-batch-"));
  dirs.push(dir);
  mkdirSync(join(dir, "projects"));
  const fake = fakeLinear();
  const app = await createApp(
    { dataDir: join(dir, "data"), projectsRoot: join(dir, "projects"), port: 0 },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [fakeInstallation("opencode")],
        refreshedAt: new Date().toISOString(),
      },
      linearFetch: fake.fetch,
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
  ).project as { id: string };
  await send("PUT", `/api/projects/${project.id}/linear`, { apiKey: LINEAR_KEY });
  const lead = (await get(`/api/projects/${project.id}/agents`))[0] as { id: string };
  const policy = { leadAgentId: lead.id };
  const t = (key: string, extra: Record<string, unknown> = {}) => ({
    linearIssueId: key,
    task: { projectId: project.id, title: `${key}: work`, prompt: `Do ${key}.`, ...extra },
  });
  const empty = async () => {
    expect(await get("/api/tasks")).toHaveLength(0);
    expect(await get("/api/workflows")).toHaveLength(0);
    expect(app.db.raw.prepare("SELECT COUNT(*) n FROM task_issue_links").get()).toEqual({ n: 0 });
  };
  return { app, fake, post, get, policy, t, empty, project };
}

describe("POST /api/lead/tasks/batch", () => {
  it("creates one linked task per issue and a workflow from the order", async () => {
    const { post, get, t, policy } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27"), t("KIT-28")],
      policy,
      workflow: { name: "texttools packaging", after: [[], [0], [0]] },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.tasks.map((x: Task) => x.status)).toEqual(["draft", "draft", "draft"]);
    expect(body.workflow.name).toBe("texttools packaging");
    expect(body.workflow.items.map((i: TaskWorkflowItem) => i.taskId)).toEqual(
      body.tasks.map((x: Task) => x.id),
    );
    expect(body.workflow.items.map((i: TaskWorkflowItem) => i.after)).toEqual([
      [],
      [body.tasks[0].id],
      [body.tasks[0].id],
    ]);
    for (const [i, key] of ["KIT-26", "KIT-27", "KIT-28"].entries())
      expect((await get(`/api/tasks/${body.tasks[i].id}/issue`)).link.identifier).toBe(key);
    for (const task of body.tasks)
      expect((await get(`/api/lead/tasks/${task.id}`)).run).toBeTruthy();
  });

  it("creates separate tasks without a workflow", async () => {
    const { post, get, t, policy } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), { task: t("KIT-27").task }],
      policy,
      workflow: null,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.workflow).toBeNull();
    expect(body.tasks).toHaveLength(2);
    expect(await get(`/api/tasks/${body.tasks[1].id}/issue`)).toBeNull();
    expect(await get("/api/workflows")).toHaveLength(0);
  });

  it("preserves a missing project's error code and the failing row", async () => {
    const { post, t, policy, empty } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: ["KIT-26", "KIT-27"].map((key) => ({
        task: t(key, { projectId: "missing-project" }).task,
      })),
      policy,
      workflow: null,
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringContaining('Couldn\'t create "KIT-26: work"'),
    });
    await empty();
  });

  it("rolls back every task when a Linear issue fails to load", async () => {
    const { fake, post, t, policy, empty } = await setup();
    fake.failIssue = "KIT-27";
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27"), t("KIT-28")],
      policy,
      workflow: { name: "x", after: [[], [0], [0]] },
    });
    expect(res.status).toBe(400);
    const message = (await res.json()).error.message as string;
    expect(message).toContain('Couldn\'t create "KIT-27: work"');
    expect(message).toContain("Issue unavailable");
    expect(message).toContain("No tasks were kept.");
    await empty();
  });

  it("rolls back when the workflow order has a loop", async () => {
    const { post, t, policy, empty } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27"), t("KIT-28")],
      policy,
      workflow: { name: "x", after: [[1], [0], []] },
    });
    expect(res.status).toBe(400);
    const message = (await res.json()).error.message as string;
    expect(message).toMatch(/^Couldn't create "KIT-2[67]: work": .*loop/);
    await empty();
  });

  it("rolls back a task whose base ref does not resolve", async () => {
    const { post, t, policy, empty } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27", { baseRef: "nope" }), t("KIT-28")],
      policy,
      workflow: null,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain('Couldn\'t create "KIT-27: work"');
    await empty();
  });

  it("removes tasks already created when a later one fails", async () => {
    const { post, t, policy, empty } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27", { selectedSkills: ["no-such-skill"] }), t("KIT-28")],
      policy,
      workflow: { name: "x", after: [[], [0], [0]] },
    });
    expect(res.status).toBe(400);
    const message = (await res.json()).error.message as string;
    expect(message).toContain('Couldn\'t create "KIT-27: work"');
    expect(message).toContain("No tasks were kept.");
    await empty();
  });

  it("rejects a workflow order that does not list every task", async () => {
    const { post, t, policy, empty } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27")],
      policy,
      workflow: { name: "x", after: [[]] },
    });
    expect(res.status).toBe(400);
    await empty();
  });

  it("rejects the same Linear issue twice", async () => {
    const { post, t, policy, empty } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27"), t("KIT-26")],
      policy,
      workflow: null,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe(
      "Linear issue KIT-26 appears more than once. Each issue can become one task.",
    );
    await empty();
  });

  it("tells subscribers about every task it rolls back", async () => {
    const { app, post, t, policy } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27", { selectedSkills: ["no-such-skill"] })],
      policy,
      workflow: null,
    });
    expect(res.status).toBe(400);
    const types = (type: string) =>
      app.db.raw.prepare("SELECT COUNT(*) n FROM events WHERE type = ?").get(type);
    expect(types("task.removed")).toEqual(types("task.created"));
    expect(types("task.removed")).toEqual({ n: 1 });
  });

  it("rejects tasks from different projects", async () => {
    const { post, t, policy, empty } = await setup();
    const res = await post("/api/lead/tasks/batch", {
      tasks: [t("KIT-26"), t("KIT-27", { projectId: "prj_other" })],
      policy,
      workflow: null,
    });
    expect(res.status).toBe(400);
    await empty();
  });
});
