import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("M2 API", () => {
  it("starts a new project on the first provider turned on, not always Codex", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-default-lead-"));
    dirs.push(dir);
    const app = await createApp(
      { dataDir: join(dir, "data"), port: 0, projectsRoot: join(dir, "projects") },
      {
        skipDiscovery: true,
        inventory: {
          runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
          refreshedAt: new Date().toISOString(),
        },
        prepareSandbox: async () => undefined,
        prepareCheckSandbox: async () => undefined,
        adapterFactory: () => new FakeAdapter({ writeFile: "artifact.txt" }),
      },
    );
    app.settings.updateProviders({ enabled: ["opencode"] });
    await app.startup;
    mkdirSync(join(dir, "projects"), { recursive: true });
    const { project } = await app.projects.createProject({
      name: "No Codex",
      parentDir: join(dir, "projects"),
      slug: "no-codex",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    expect(project.defaultSelection.runtime).toBe("opencode");
    await app.shutdown();
  });

  it("manages project agents and webhooks through the API", async () => {
    FakeAdapter.reset();
    const dir = mkdtempSync(join(tmpdir(), "kith-agents-api-"));
    dirs.push(dir);
    const app = await createApp(
      { dataDir: join(dir, "data"), port: 0, projectsRoot: join(dir, "projects") },
      {
        skipDiscovery: true,
        inventory: {
          runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
          refreshedAt: new Date().toISOString(),
        },
        prepareSandbox: async () => undefined,
        prepareCheckSandbox: async () => undefined,
        adapterFactory: () => new FakeAdapter({ writeFile: "artifact.txt" }),
      },
    );
    app.settings.updateProviders({ enabled: ["codex", "opencode"] });
    await app.startup;
    const base = `http://127.0.0.1:${app.config.port}`;
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
    mkdirSync(join(dir, "projects"), { recursive: true });
    const projectResponse = await call("POST", "/api/projects", {
      mode: "create",
      name: "Agents API",
      parentDir: join(dir, "projects"),
      slug: "agents-api",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    const project = projectResponse.body.project;
    const initialAgents = await call("GET", `/api/projects/${project.id}/agents`);
    expect(initialAgents.body).toHaveLength(2);
    expect(
      initialAgents.body.filter((agent: { isDefault: boolean }) => agent.isDefault),
    ).toHaveLength(1);
    const second = await call("POST", `/api/projects/${project.id}/agents`, {
      name: "OpenCode worker",
      runtime: "opencode",
      provider: "fake",
      model: "custom-model",
      enabled: true,
      isDefault: false,
    });
    expect(second.status).toBe(201);
    const task = await call("POST", "/api/lead/tasks", {
      task: {
        projectId: project.id,
        title: "Agent task",
        prompt: "Use the selected agent.",
        agentId: second.body.id,
      },
      policy: { leadAgentId: second.body.id },
    });
    expect(task.status).toBe(201);
    expect(task.body.agentId).toBe(second.body.id);
    expect(task.body.selection.model).toBe("custom-model");
    const context = await call("GET", `/api/tasks/${task.body.id}/context`);
    expect(context.body.agents).toHaveLength(3);
    const originalStatus = task.body.status;
    const archived = await call("POST", `/api/tasks/${task.body.id}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.archivedAt).toBeTruthy();
    expect(archived.body.status).toBe(originalStatus);
    const defaultTaskList = await call("GET", "/api/tasks");
    expect(defaultTaskList.body.some((entry: { id: string }) => entry.id === task.body.id)).toBe(
      false,
    );
    const archivedTaskList = await call("GET", "/api/tasks?includeArchived=1");
    expect(archivedTaskList.body.some((entry: { id: string }) => entry.id === task.body.id)).toBe(
      true,
    );
    const archivedDetail = await call("GET", `/api/tasks/${task.body.id}`);
    expect(archivedDetail.body.archivedAt).toBe(archived.body.archivedAt);
    expect(archivedDetail.body.status).toBe(originalStatus);
    const unarchived = await call("POST", `/api/tasks/${task.body.id}/unarchive`);
    expect(unarchived.body.archivedAt).toBeNull();
    const visibleAgain = await call("GET", "/api/tasks");
    expect(visibleAgain.body.some((entry: { id: string }) => entry.id === task.body.id)).toBe(true);
    const configList = await call("GET", `/api/projects/${project.id}/agent-config`);
    expect(configList.body.files).toHaveLength(25);
    const configFile = configList.body.files.find(
      (file: { id: string }) => file.id === "codex.project.config",
    );
    const savedConfig = await call(
      "PUT",
      `/api/projects/${project.id}/agent-config/codex.project.config`,
      { content: 'model = "gpt-5-codex"\n', version: configFile.version },
    );
    expect(savedConfig.status).toBe(200);
    expect(savedConfig.body.content).toContain("gpt-5-codex");
    const staleConfig = await call(
      "PUT",
      `/api/projects/${project.id}/agent-config/codex.project.config`,
      { content: "x = 1\n", version: configFile.version },
    );
    expect(staleConfig.status).toBe(409);
    const webhook = await call("POST", `/api/projects/${project.id}/webhooks`, {
      name: "Slack",
      kind: "slack.v1",
      url: "https://hooks.slack.com/services/TEST/TEST/TEST",
      secret: "shh",
      events: ["task.awaiting_review"],
      enabled: true,
    });
    expect(webhook.status).toBe(201);
    expect(webhook.body.urlHost).toBe("hooks.slack.com");
    expect(webhook.body.hasSecret).toBe(true);
    expect(JSON.stringify(webhook.body)).not.toContain("hooks.slack.com/services");
    const paused = await call("PATCH", `/api/projects/${project.id}/webhooks/${webhook.body.id}`, {
      paused: true,
    });
    expect(paused.body.paused).toBe(true);
    const events = await call("GET", `/api/projects/${project.id}/webhook-events`);
    expect(events.body).toContain("task.awaiting_review");
    const removed = await call("DELETE", `/api/projects/${project.id}/agents/${second.body.id}`);
    expect(removed.status).toBe(204);
    const remaining = await call("GET", `/api/projects/${project.id}/agents`);
    expect(remaining.body).toHaveLength(2);

    // Enabling a provider globally must restore it for existing projects.
    const narrowed = await call("PATCH", `/api/projects/${project.id}`, {
      enabledRuntimes: ["opencode"],
    });
    expect(narrowed.body.enabledRuntimes).toEqual(["opencode"]);
    const onlyOpenCode = await call("PATCH", "/api/settings/providers", {
      enabled: ["opencode"],
    });
    expect(onlyOpenCode.body.enabled).toEqual(["opencode"]);
    const codexAgain = await call("PATCH", "/api/settings/providers", {
      enabled: ["codex", "opencode"],
    });
    expect(codexAgain.body.enabled).toContain("codex");
    const projectsAfter = await call("GET", "/api/projects");
    const refreshedProject = projectsAfter.body.find(
      (entry: { id: string }) => entry.id === project.id,
    );
    expect(refreshedProject.enabledRuntimes).toContain("codex");
    await app.shutdown();
  });
});
