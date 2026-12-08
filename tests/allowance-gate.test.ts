import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageIdentity } from "@kith/adapter-contract";
import { CreateTaskInputSchema, ProjectAgentSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";
import { until } from "./fixtures/wait.js";

/** A Codex session that reports its billing before the first turn, like the real adapter. */
class BilledAdapter extends FakeAdapter {
  static identity: UsageIdentity = { billing: "api-key", model: "gpt-6-luna" };
  usageIdentity() {
    return this.sessions.length ? BilledAdapter.identity : null;
  }
}
const applications: Awaited<ReturnType<typeof createApp>>[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const app of applications.splice(0)) await app.shutdown();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-lead-session-"));
  directories.push(dir);
  const adapters: BilledAdapter[] = [];
  const app = await createApp(
    {
      dataDir: join(dir, "data"),
      port: 0,
      projectsRoot: join(dir, "projects"),
    },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
        refreshedAt: new Date().toISOString(),
      },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => {
        const adapter = new BilledAdapter({ hang: true });
        adapters.push(adapter);
        return adapter;
      },
    },
  );
  app.settings.updateProviders({ enabled: ["codex", "opencode"] });
  applications.push(app);
  mkdirSync(join(dir, "projects"));
  const project = (
    await app.projects.createProject({
      name: "Lead project",
      parentDir: join(dir, "projects"),
      slug: "lead-project",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    })
  ).project;
  const base = `http://127.0.0.1:${app.config.port}`;
  const call = async (path: string, body: unknown = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const agentResponse = await fetch(`${base}/api/projects/${project.id}/agents`);
  const agents = ProjectAgentSchema.array().parse(await agentResponse.json());
  const agentId = agents[0]!.id;
  const taskId = app.tasks.createTask(
    CreateTaskInputSchema.parse({
      projectId: project.id,
      title: "Lead",
      prompt: "Implement result.txt",
    }),
  ).id;
  return { app, call, taskId, agentId, adapters, project };
}

describe("dollar limits in the turn gate", () => {
  it("holds a new session's first turn once its billing is known, without failing the task", async () => {
    const { app, taskId, agentId, adapters, project } = await setup();
    const usage = app.coordinator.usage;
    usage.changeAllowance("codex", project.id, { action: "set", metric: "cost", limit: 1 });
    // Earlier API-key work in this project spent the whole cent (100k gpt-6-luna input).
    usage.record(
      { taskId: "earlier", attemptId: "a", projectId: project.id, agentId, role: "worker" },
      {
        runtime: "codex",
        kind: "cumulative",
        nativeSessionId: "earlier",
        model: "gpt-6-luna",
        billing: "api-key",
        tokens: { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        last: null,
        resumed: false,
        replay: false,
      },
    );
    await app.coordinator.initialize(taskId, { leadAgentId: agentId, continueAutomatically: true });
    await app.coordinator.start(taskId);
    await until(
      () => /project dollar limit/.test(app.coordinator.waitingReason(taskId) ?? ""),
      3000,
    );
    expect(adapters.reduce((sum, adapter) => sum + adapter.turns, 0)).toBe(0);
    expect(app.coordinator.core.get(taskId)?.phase).not.toBe("needs_attention");

    // A subscription login is not limited by dollars; the same task runs.
    BilledAdapter.identity = { billing: "subscription", model: "gpt-6-luna" };
    usage.changeAllowance("codex", project.id, { action: "refill", metric: "cost" });
    await until(() => adapters.some((adapter) => adapter.turns > 0), 3000);
    await app.coordinator.stop(taskId, true);
    BilledAdapter.identity = { billing: "api-key", model: "gpt-6-luna" };
  });

  it("explains a hold when billing cannot be verified", async () => {
    const { app, taskId, agentId, adapters } = await setup();
    app.coordinator.usage.changeAllowance("codex", "", {
      action: "set",
      metric: "cost",
      limit: 500,
    });
    BilledAdapter.identity = { billing: "unknown", model: "gpt-6-luna" };
    await app.coordinator.initialize(taskId, { leadAgentId: agentId, continueAutomatically: true });
    await app.coordinator.start(taskId);
    await until(
      () =>
        /could not verify whether this agent is billed/.test(
          app.coordinator.waitingReason(taskId) ?? "",
        ),
      3000,
    );
    expect(adapters.reduce((sum, adapter) => sum + adapter.turns, 0)).toBe(0);
    await app.coordinator.stop(taskId, true);
    BilledAdapter.identity = { billing: "api-key", model: "gpt-6-luna" };
  });
});
