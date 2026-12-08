import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-patch-"));
  dirs.push(dir);
  const app = await createApp(
    { dataDir: join(dir, "data"), port: 0, projectsRoot: dir },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [
          fakeInstallation("codex"),
          fakeInstallation("opencode"),
          fakeInstallation("claude"),
        ],
        refreshedAt: new Date().toISOString(),
      },
    },
  );
  apps.push(app);
  await app.startup;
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
  const repo = join(dir, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  await new GitService().initializeRepository(repo, true);
  return { app, call, repo };
}

describe("partial updates keep fields that were not sent", () => {
  it("enabling a provider keeps global default models; project agents inherit them", async () => {
    const { app, call, repo } = await setup();
    await call("PATCH", "/api/settings/providers", { enabled: ["codex"] });
    const project = (
      await call("POST", "/api/projects", {
        mode: "import",
        path: repo,
        initializeGit: false,
        createInitialCommit: false,
      })
    ).body.project;
    const defaults = [
      { runtime: "opencode", provider: "fake", model: "fake-model", reasoningEffort: "high" },
    ];
    await call("PATCH", "/api/settings/providers", { defaultModels: defaults });

    const enabled = await call("PATCH", "/api/settings/providers", {
      enabled: ["codex", "opencode"],
    });
    expect(enabled.body.defaultModels).toEqual(defaults);

    const agents = (await call("GET", `/api/projects/${project.id}/agents`)).body;
    const agent = agents.find((entry: { runtime: string }) => entry.runtime === "opencode");
    // The agent stores no model of its own; it inherits the global default when it runs.
    expect(agent).toMatchObject({ model: null, reasoningEffort: null });
    expect(app.agents.selectionOf(agent)).toMatchObject({
      provider: "fake",
      model: "fake-model",
      reasoningEffort: "high",
    });

    // Changing the global default is picked up immediately, without touching the agent.
    await call("PATCH", "/api/settings/providers", {
      defaultModels: [{ ...defaults[0], model: "other-model", reasoningEffort: "low" }],
    });
    expect(app.agents.selectionOf(agent)).toMatchObject({
      model: "other-model",
      reasoningEffort: "low",
    });

    // A project-level reasoning choice overrides only the reasoning.
    const reasoningOnly = (
      await call("PATCH", `/api/projects/${project.id}/agents/${agent.id}`, {
        reasoningEffort: "max",
      })
    ).body;
    expect(app.agents.selectionOf(reasoningOnly)).toMatchObject({
      model: "other-model",
      reasoningEffort: "max",
    });

    // A project-level model is a full override.
    const custom = (
      await call("PATCH", `/api/projects/${project.id}/agents/${agent.id}`, {
        provider: "fake",
        model: "custom-model",
        reasoningEffort: null,
      })
    ).body;
    expect(app.agents.selectionOf(custom)).toMatchObject({
      model: "custom-model",
      reasoningEffort: null,
    });
  });

  it("a new lead task records the inherited global model", async () => {
    const { call, repo } = await setup();
    await call("PATCH", "/api/settings/providers", {
      enabled: ["codex"],
      defaultModels: [
        { runtime: "codex", provider: "fake", model: "fake-model", reasoningEffort: "high" },
      ],
    });
    const project = (
      await call("POST", "/api/projects", {
        mode: "import",
        path: repo,
        initializeGit: false,
        createInitialCommit: false,
      })
    ).body.project;
    const agent = (await call("GET", `/api/projects/${project.id}/agents`)).body[0];
    expect(agent.model).toBeNull();
    const created = await call("POST", "/api/lead/tasks", {
      task: { projectId: project.id, title: "Inherit", prompt: "Check the model" },
      policy: {
        leadAgentId: agent.id,
        leadSelection: {
          runtime: "codex",
          profileId: null,
          provider: null,
          model: null,
          reasoningEffort: null,
        },
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.selection).toMatchObject({
      provider: "fake",
      model: "fake-model",
      reasoningEffort: "high",
    });
  });

  it("changing an agent's account keeps its model and reasoning level", async () => {
    const { call, repo } = await setup();
    await call("PATCH", "/api/settings/providers", { enabled: ["codex"] });
    const project = (
      await call("POST", "/api/projects", {
        mode: "import",
        path: repo,
        initializeGit: false,
        createInitialCommit: false,
      })
    ).body.project;
    const agent = (await call("GET", `/api/projects/${project.id}/agents`)).body[0];
    await call("PATCH", `/api/projects/${project.id}/agents/${agent.id}`, {
      provider: "fake",
      model: "fake-model",
      reasoningEffort: "low",
    });
    const updated = await call("PATCH", `/api/projects/${project.id}/agents/${agent.id}`, {
      profileId: null,
    });
    expect(updated.body).toMatchObject({
      provider: "fake",
      model: "fake-model",
      reasoningEffort: "low",
      isDefault: agent.isDefault,
      enabled: agent.enabled,
    });
  });

  it("renaming an account keeps its config folder", async () => {
    const { call } = await setup();
    const created = await call("POST", "/api/runtime-profiles", {
      runtime: "codex",
      label: "Work",
      nativeConfigRoot: "/tmp/codex-work",
      configProfile: "work",
    });
    const renamed = await call("PATCH", `/api/runtime-profiles/${created.body.id}`, {
      label: "Work account",
    });
    expect(renamed.body).toMatchObject({
      label: "Work account",
      nativeConfigRoot: "/tmp/codex-work",
      configProfile: "work",
    });
  });
});
