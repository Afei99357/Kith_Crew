/** Editing a task before it starts: text, skills and execution settings; fixed once started. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";

const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-settings-"));
  dirs.push(dir);
  mkdirSync(join(dir, "projects"));
  const app = await createApp(
    {
      dataDir: join(dir, "data"),
      projectsRoot: join(dir, "projects"),
      port: 0,
      defaultMemoryReserveMb: 0,
    },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [fakeInstallation("opencode"), fakeInstallation("codex")],
        refreshedAt: new Date().toISOString(),
      },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => new FakeAdapter({ hang: true }),
    },
  );
  apps.push(app);
  await app.startup;
  app.settings.updateProviders({ enabled: ["opencode", "codex"] });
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
  const project = (
    await call("POST", "/api/projects", {
      mode: "create",
      name: "Settings",
      parentDir: join(dir, "projects"),
      slug: "settings",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    })
  ).body.project;
  const agents = (await call("GET", `/api/projects/${project.id}/agents`)).body as { id: string }[];
  const task = (
    await call("POST", "/api/lead/tasks", {
      task: {
        projectId: project.id,
        title: "Imported",
        prompt: "Same as the others",
      },
      policy: {
        leadAgentId: agents[0]!.id,
        continueAutomatically: false,
        maxRepairs: 2,
      },
    })
  ).body as { id: string; status: string };
  return { app, call, agents, task, project };
}

describe("task settings before start", () => {
  it("edits text and execution settings of a not-started task, with the creation checks", async () => {
    const { app, call, agents, task } = await setup();
    expect(task.status).toBe("draft");
    const lead = agents[0]!.id;
    const worker = agents[1]!.id;
    const saved = await call("PATCH", `/api/lead/tasks/${task.id}`, {
      task: {
        title: "KIT-30: Tuned",
        prompt: "Now different",
        acceptanceCriteria: "- It works",
      },
      policy: {
        leadAgentId: lead,
        continueAutomatically: true,
        permissionLevel: "workspace",
        maxRepairs: 4,
        allowMultipleAgents: true,
        workerAgentIds: [worker],
        // Delegation lets Kith commit workers' results inside the task (the form sends this too).
        allowInternalCommits: true,
      },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({
      title: "KIT-30: Tuned",
      prompt: "Now different",
      acceptanceCriteria: "- It works",
      status: "draft",
    });
    expect(app.coordinator.core.get(task.id)!.policy).toMatchObject({
      continueAutomatically: true,
      permissionLevel: "workspace",
      maxRepairs: 4,
      allowMultipleAgents: true,
      workerAgentIds: [worker],
    });

    // The same checks as creation: an unknown worker is refused and nothing changes.
    const bad = await call("PATCH", `/api/lead/tasks/${task.id}`, {
      policy: {
        leadAgentId: lead,
        allowMultipleAgents: true,
        workerAgentIds: ["nobody"],
        allowInternalCommits: true,
      },
    });
    expect(bad.status).toBe(400);
    expect(app.coordinator.core.get(task.id)!.policy.workerAgentIds).toEqual([worker]);
  });

  it("fixes the settings once the task starts", async () => {
    const { app, call, agents, task } = await setup();
    await call("POST", `/api/lead/tasks/${task.id}/start`, {});
    const refused = await call("PATCH", `/api/lead/tasks/${task.id}`, {
      task: { title: "Too late" },
      policy: { leadAgentId: agents[0]!.id, maxRepairs: 5 },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe("Settings are fixed once a task starts.");
    expect(app.repos.getTask(task.id)!.title).toBe("Imported");
    expect(app.coordinator.core.get(task.id)!.policy.maxRepairs).toBe(2);
  });

  it('says why a batch creation failed instead of "Task … not found"', async () => {
    const { app, call, agents, project } = await setup();
    // The test's agents carry only ids: look their runtimes up.
    const runtimeOf = (id: string) => app.agents.get(id)!.runtime;
    const other = agents.find((agent) => runtimeOf(agent.id) !== runtimeOf(agents[0]!.id))!;
    // The lead's provider is turned off, as when Codex is off but a project still leads with it.
    app.settings.updateProviders({ enabled: [runtimeOf(agents[0]!.id)] });
    const made = await call("POST", "/api/lead/tasks/batch", {
      tasks: [{ task: { projectId: project.id, title: "Off lead", prompt: "Do it" } }],
      policy: { leadAgentId: other.id },
      workflow: null,
    });
    expect(made.status).toBe(400);
    expect(made.body.error.message).toContain("Lead and workers must be enabled project agents.");
    expect(made.body.error.message).not.toContain("not found");
  });

  it("creates a task with helper rows and checks them", async () => {
    const { app, call, agents, project } = await setup();
    const row = (runtime: string) => ({
      runtime,
      profileId: null,
      provider: null,
      model: null,
      reasoningEffort: null,
    });
    const create = (policy: Record<string, unknown>) =>
      call("POST", "/api/lead/tasks", {
        task: {
          projectId: project.id,
          title: "Helper",
          prompt: "Look it up",
        },
        policy: { leadAgentId: agents[0]!.id, ...policy },
      });
    const made = await create({
      helperAgents: [row("codex")],
      maxHelperAgents: 6,
      maxHelperSteps: 40,
      helperHangMinutes: 15,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(app.coordinator.core.get(made.body.id)!.policy).toMatchObject({
      helperAgents: [row("codex")],
      maxHelperAgents: 6,
      maxHelperSteps: 40,
      helperHangMinutes: 15,
    });

    // A row on a provider that is off gives way to the rows that are on…
    const off = await create({ helperAgents: [row("codex"), row("claude")] });
    expect(off.status, JSON.stringify(off.body)).toBe(201);
    expect(app.coordinator.core.get(off.body.id)!.policy.helperAgents).toEqual([row("codex")]);
    // …and with none left on, to the next provider that is on, on its defaults.
    const allOff = await create({ helperAgents: [row("claude")] });
    expect(allOff.status, JSON.stringify(allOff.body)).toBe(201);
    expect(app.coordinator.core.get(allOff.body.id)!.policy.helperAgents).toEqual([
      { runtime: "codex", profileId: null, provider: null, model: null, reasoningEffort: null },
    ]);

    // A row on a model the project no longer allows gives way the same way (a task copied
    // after its project's model list was narrowed).
    const allowed = await call("PATCH", `/api/model-access/codex?projectId=${project.id}`, {
      models: [JSON.stringify(["fake", "fake-model"])],
    });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    const narrowed = await create({
      helperAgents: [
        { ...row("codex"), model: "gone-model" },
        { ...row("codex"), model: "fake-model" },
      ],
    });
    expect(narrowed.status, JSON.stringify(narrowed.body)).toBe(201);
    expect(app.coordinator.core.get(narrowed.body.id)!.policy.helperAgents).toEqual([
      { ...row("codex"), provider: "fake", model: "fake-model" },
    ]);
    const noneLeft = await create({ helperAgents: [{ ...row("codex"), model: "gone-model" }] });
    expect(noneLeft.status).toBe(400);
    expect(noneLeft.body.error.message).toContain("No helper agent is usable");
    // "Runtime default" under an allowed list runs the provider's default model when it is allowed.
    const defaults = await call("PATCH", "/api/settings/providers", {
      defaultModels: [
        { runtime: "codex", provider: "fake", model: "fake-model", reasoningEffort: null },
      ],
    });
    expect(defaults.status, JSON.stringify(defaults.body)).toBe(200);
    const onDefault = await create({ helperAgents: [row("codex")] });
    expect(onDefault.status, JSON.stringify(onDefault.body)).toBe(201);
    expect(app.coordinator.core.get(onDefault.body.id)!.policy.helperAgents).toEqual([
      row("codex"),
    ]);
    await call("PATCH", "/api/settings/providers", { defaultModels: [] });
    await call("PATCH", `/api/model-access/codex?projectId=${project.id}`, { models: null });

    const empty = await create({ helpersEnabled: true, helperAgents: [] });
    expect(empty.status).toBe(400);
    expect(empty.body.error.message).toContain("Add a helper agent or turn helpers off.");
    // Off keeps rows unchecked: a turned-off provider in a saved row does not block creation.
    const offRows = await create({
      helpersEnabled: false,
      helperAgents: [row("codex"), row("claude")],
    });
    expect(offRows.status).toBe(201);
    expect(app.coordinator.core.get(offRows.body.id)!.policy.helpersEnabled).toBe(false);

    expect((await create({ maxHelperAgents: 17 })).status).toBe(400);

    // The retired Total assignments limit is no longer a setting.
    expect((await create({ maxSubtasks: 5 })).status).toBe(400);
  });
});
