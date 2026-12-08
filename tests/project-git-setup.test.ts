import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-git-setup-"));
  dirs.push(dir);
  const app = await createApp(
    { dataDir: join(dir, "data"), port: 0, projectsRoot: dir },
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
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { dir, call };
}

describe("project Git setup", () => {
  it("reports a plain folder and imports it with git init and an initial commit", async () => {
    const { dir, call } = await setup();
    const folder = join(dir, "plain");
    mkdirSync(folder);
    writeFileSync(join(folder, "a.txt"), "hello\n");

    const before = await call("GET", `/api/filesystem/git?path=${encodeURIComponent(folder)}`);
    expect(before.status).toBe(200);
    expect(before.body.isGitRepo).toBe(false);

    const imported = await call("POST", "/api/projects", {
      mode: "import",
      path: folder,
      initializeGit: true,
      createInitialCommit: true,
    });
    expect(imported.status).toBe(201);
    const after = await call("GET", `/api/filesystem/git?path=${encodeURIComponent(folder)}`);
    expect(after.body.isGitRepo).toBe(true);
    expect(after.body.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("creates new projects with an initial commit by default", async () => {
    const { dir, call } = await setup();
    const created = await call("POST", "/api/projects", {
      mode: "create",
      name: "Fresh",
      parentDir: dir,
      slug: "fresh",
    });
    expect(created.status).toBe(201);
    const status = await call(
      "GET",
      `/api/filesystem/git?path=${encodeURIComponent(join(dir, "fresh"))}`,
    );
    expect(status.body.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("marks a deleted project folder, refuses new tasks, and removes the project", async () => {
    const { dir, call } = await setup();
    const created = await call("POST", "/api/projects", {
      mode: "create",
      name: "Gone",
      parentDir: dir,
      slug: "gone",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    const project = created.body.project;
    expect(project.folderMissing).toBe(false);
    const agents = await call("GET", `/api/projects/${project.id}/agents`);
    const leadAgentId = agents.body[0].id;
    const worktrees = join(dir, "data", "worktrees", project.id);
    mkdirSync(worktrees, { recursive: true });

    rmSync(project.canonicalPath, { recursive: true, force: true });

    const listed = await call("GET", "/api/projects");
    expect(listed.body.find((entry: { id: string }) => entry.id === project.id).folderMissing).toBe(
      true,
    );
    const task = await call("POST", "/api/lead/tasks", {
      task: { projectId: project.id, title: "t", prompt: "p" },
      policy: { leadAgentId },
    });
    expect(task.status).toBe(400);
    expect(JSON.stringify(task.body)).toContain("no longer exists");

    expect((await call("DELETE", `/api/projects/${project.id}`)).status).toBe(204);
    expect((await call("GET", `/api/projects/${project.id}`)).status).toBe(404);
    expect(existsSync(worktrees)).toBe(false);
  });
});

describe("providers start off", () => {
  it("a new project gets no providers or agents until one is switched on in Settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-providers-off-"));
    dirs.push(dir);
    const app = await createApp(
      { dataDir: join(dir, "data"), port: 0, projectsRoot: dir },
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
    const base = `http://127.0.0.1:${app.config.port}`;
    const get = async (path: string) => (await (await fetch(base + path)).json()) as any;
    expect((await get("/api/settings/providers")).enabled).toEqual([]);
    const created = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "create",
        name: "Off",
        parentDir: dir,
        slug: "off",
        initializeGit: true,
        createReadme: true,
        createInitialCommit: true,
      }),
    });
    const id = ((await created.json()) as any).project.id;
    const project = (await get("/api/projects")).find((entry: { id: string }) => entry.id === id);
    expect(project.enabledRuntimes).not.toContain("opencode");
    expect(await get(`/api/projects/${id}/agents`)).toEqual([]);
  });
});
