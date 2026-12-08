import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";

const dirs: string[] = [];

async function _waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 8000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (predicate(value)) return value;
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function setup(options: ConstructorParameters<typeof FakeAdapter>[0] = {}) {
  FakeAdapter.reset();
  const dir = mkdtempSync(join(tmpdir(), "kith-api-"));
  dirs.push(dir);
  mkdirSync(join(dir, "projects"), { recursive: true });
  const app = await createApp(
    {
      dataDir: join(dir, "data"),
      port: 0,
      projectsRoot: join(dir, "projects"),
      maxPayloadBytes: 64 * 1024,
    },
    {
      skipDiscovery: true,
      inventory: {
        runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
        refreshedAt: new Date().toISOString(),
      },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => new FakeAdapter(options),
    },
  );
  app.settings.updateProviders({ enabled: ["codex", "opencode"] });
  await app.startup;
  const base = `http://127.0.0.1:${app.config.port}`;
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      text,
    };
  };
  return { dir, app, base, call };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => FakeAdapter.reset());

describe("http api", () => {
  it("supports the project -> lead task -> review endpoints flow", async () => {
    const { app, call, dir } = await setup({ writeFile: "agent-output.txt" });
    const created = await call("POST", "/api/projects", {
      mode: "create",
      name: "API Demo",
      parentDir: join(dir, "projects"),
      slug: "api-demo",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    expect(created.status).toBe(201);
    const project = created.body.project;

    const agents = await call("GET", `/api/projects/${project.id}/agents`);
    const leadAgentId = agents.body[0].id;
    const lead = agents.body[0];
    expect((await call("GET", `/api/projects/${project.id}`)).body.helperAgents).toEqual([
      {
        runtime: lead.runtime,
        profileId: lead.profileId,
        provider: lead.provider,
        model: lead.model,
        reasoningEffort: lead.reasoningEffort,
      },
    ]);
    const disabled = await call("PATCH", `/api/projects/${project.id}`, {
      helperAgents: [
        {
          runtime: "pi",
          profileId: null,
          provider: null,
          model: null,
          reasoningEffort: null,
        },
      ],
    });
    expect(disabled.status).toBe(400);
    const empty = await call("PATCH", `/api/projects/${project.id}`, {
      helperAgents: [],
    });
    expect(empty.status).toBe(400);
    expect(empty.body.error.message).toBe("Add a helper agent or turn helpers off.");
    const off = await call("PATCH", `/api/projects/${project.id}`, {
      helpersEnabled: false,
    });
    expect(off.body.helpersEnabled).toBe(false);
    expect(off.body.helperAgents).toHaveLength(1);
    expect(
      (
        await call("PATCH", `/api/projects/${project.id}`, {
          helpersEnabled: true,
        })
      ).body.helpersEnabled,
    ).toBe(true);
    const taskResponse = await call("POST", "/api/lead/tasks", {
      task: {
        projectId: project.id,
        title: "API task",
        prompt: "Create the output file",
        acceptanceCriteria: "agent-output.txt exists",
      },
      policy: { leadAgentId },
    });
    expect(taskResponse.status).toBe(201);
    // Created, not started: it stays a draft until Start (or a workflow) starts it.
    expect(taskResponse.body.status).toBe("draft");
    const task = taskResponse.body;
    expect(task.engineVersion).toBe("lead-v1");

    const context = await call("GET", `/api/tasks/${task.id}/context`);
    expect(context.status).toBe(200);
    // The task page reads Right now, Needs you and Helpers from the context, in every phase.
    const leadView = (await call("GET", `/api/lead/tasks/${task.id}`)).body;
    // Open helper questions come with the workflow; the whole list is read in pages.
    expect(context.body.lead.workflow?.helpers ?? []).toEqual(
      leadView.helpers.filter((question: { endedAt: string | null }) => !question.endedAt),
    );
    expect(context.body.lead).toHaveProperty("rightNow", leadView.rightNow);
    expect(context.body.lead).toHaveProperty("needs", leadView.needs);
    expect((await call("GET", `/api/tasks/${task.id}/diff`)).status).toBe(200);
    expect((await call("POST", "/api/tasks", { projectId: project.id })).status).toBe(404);

    const resources = await call("GET", "/api/resources");
    expect(resources.status).toBe(200);
    expect(resources.body.cpuCount).toBeGreaterThan(0);
    expect(Array.isArray(resources.body.gpus)).toBe(true);
    const diagnostics = await call("GET", "/api/diagnostics");
    expect(diagnostics.body.eventStream).toMatch(
      /^[\d,]+ kept, up to [\d,]+ \(agent output [\d,]+ · questions & answers [\d,]+ · task updates [\d,]+ · other [\d,]+\)$/,
    );

    const settings = await call("PATCH", "/api/settings/execution", {
      maxLeadWorkerAgents: 3,
    });
    expect(settings.body.maxLeadWorkerAgents).toBe(3);
    expect(settings.body).not.toHaveProperty("maxParallelTasks");
    expect(settings.body).not.toHaveProperty("gracePeriodMs");
    const reserve = await call("PATCH", "/api/settings/execution", {
      memoryReserveMb: 1024,
    });
    expect(reserve.body).toMatchObject({
      memoryReserveMb: 1024,
      maxLeadWorkerAgents: 3,
    });
    await app.shutdown();
  });

  it("rejects out-of-range settings and profile caps with a validation error", async () => {
    const { app, call } = await setup();
    for (const value of [0, 17, 1.5, "3"]) {
      const bad = await call("PATCH", "/api/settings/execution", {
        maxLeadWorkerAgents: value,
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect((await call("GET", "/api/settings/execution")).body.maxLeadWorkerAgents).toBe(2);
    const profiles = await call("GET", "/api/runtime-profiles");
    const id = profiles.body[0].id as string;
    expect((await call("PATCH", `/api/runtime-profiles/${id}`, { maxSessions: 17 })).status).toBe(
      400,
    );
    const capped = await call("PATCH", `/api/runtime-profiles/${id}`, {
      maxSessions: 2,
    });
    expect(capped.body.maxSessions).toBe(2);
    const cleared = await call("PATCH", `/api/runtime-profiles/${id}`, {
      maxSessions: null,
    });
    expect(cleared.body.maxSessions).toBeNull();
    const gone = await call("DELETE", `/api/login-holds/${encodeURIComponent("codex:default")}`);
    expect(gone.status).toBe(204);
    await app.shutdown();
  });

  it("lists branches and validates a task base ref at creation", async () => {
    const { app, call, dir } = await setup();
    mkdirSync(join(dir, "projects"), { recursive: true });
    const created = await call("POST", "/api/projects", {
      mode: "create",
      name: "Branch Demo",
      parentDir: join(dir, "projects"),
      slug: "branch-demo",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    const project = created.body.project;
    const branches = await call("GET", `/api/projects/${project.id}/branches`);
    expect(branches.status).toBe(200);
    expect(branches.body.current).toBeTruthy();
    expect(
      branches.body.branches.some(
        (branch: { name: string }) => branch.name === branches.body.current,
      ),
    ).toBe(true);

    const leadAgentId = (await call("GET", `/api/projects/${project.id}/agents`)).body[0].id;
    const invalid = await call("POST", "/api/lead/tasks", {
      task: {
        projectId: project.id,
        title: "Invalid ref",
        prompt: "test",
        baseRef: "does-not-exist",
      },
      policy: { leadAgentId },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("GIT_NO_BASE_COMMIT");

    const valid = await call("POST", "/api/lead/tasks", {
      task: {
        projectId: project.id,
        title: "Valid ref",
        prompt: "test",
        baseRef: branches.body.current,
      },
      policy: { leadAgentId },
    });
    expect(valid.status).toBe(201);
    expect(valid.body.baseRef).toBe(branches.body.current);
    await app.shutdown();
  });

  it("lists host directories for the picker without exposing files", async () => {
    const { app, call, dir } = await setup();
    const browseRoot = join(dir, "browse");
    mkdirSync(join(browseRoot, "zeta"), { recursive: true });
    mkdirSync(join(browseRoot, "alpha"), { recursive: true });
    mkdirSync(join(browseRoot, ".git"), { recursive: true });
    writeFileSync(join(browseRoot, "notes.txt"), "not a directory\n");

    const listing = await call("GET", `/api/filesystem?path=${encodeURIComponent(browseRoot)}`);
    expect(listing.status).toBe(200);
    // The picker shows real paths (on macOS the temp folder /var/… is /private/var/…).
    expect(listing.body.path).toBe(realpathSync(browseRoot));
    expect(listing.body.parent).toBe(realpathSync(dir));
    expect(listing.body.entries.map((entry: { name: string }) => entry.name)).toEqual([
      "alpha",
      "zeta",
    ]);
    expect(typeof listing.body.home).toBe("string");

    const relative = await call("GET", "/api/filesystem?path=relative/path");
    expect(relative.status).toBe(400);
    expect(relative.body.error.code).toBe("INVALID_PROJECT_PATH");

    const missing = await call(
      "GET",
      `/api/filesystem?path=${encodeURIComponent(join(browseRoot, "missing"))}`,
    );
    expect(missing.status).toBe(400);

    const file = await call(
      "GET",
      `/api/filesystem?path=${encodeURIComponent(join(browseRoot, "notes.txt"))}`,
    );
    expect(file.status).toBe(400);
    await app.shutdown();
  });

  it("replays persisted events over SSE", async () => {
    const { app, base, call, dir } = await setup();
    await call("POST", "/api/projects", {
      mode: "create",
      name: "SSE Demo",
      parentDir: join(dir, "projects"),
      slug: "sse-demo",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    const controller = new AbortController();
    const response = await fetch(`${base}/api/events?since=0`, {
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 5000;
    while (!text.includes("project.created") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain("project.created");
    controller.abort();
    await app.shutdown();
  });

  it("answers invalid worktree and chat requests with a validation error", async () => {
    const { call, dir } = await setup();
    const project = (
      await call("POST", "/api/projects", {
        mode: "create",
        name: "Worktree Checks",
        parentDir: join(dir, "projects"),
        slug: "worktree-checks",
        initializeGit: true,
        createReadme: true,
        createInitialCommit: true,
      })
    ).body.project;
    const reclaim = await call("POST", `/api/projects/${project.id}/worktrees/reclaim`, {
      keep: -1,
    });
    expect(reclaim.status).toBe(400);
    expect(reclaim.body.error.code).toBe("VALIDATION_ERROR");
    const remove = await call("POST", `/api/projects/${project.id}/worktrees/missing/delete`, {
      force: "yes",
    });
    expect(remove.status).toBe(400);
    expect(remove.body.error.code).toBe("VALIDATION_ERROR");
    const chat = await call("GET", "/api/chat/carrier-pigeon");
    expect(chat.status).toBe(400);
    expect(chat.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("reports which project field failed validation", async () => {
    const { app, call } = await setup();
    const response = await call("POST", "/api/projects", {
      mode: "create",
      name: "Bad slug",
      parentDir: "/tmp",
      slug: "Bad Slug",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: false,
    });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
    expect(response.body.error.message).toContain("slug");
    expect(Array.isArray(response.body.error.details.issues)).toBe(true);
    await app.shutdown();
  });

  it("accepts loopback hosts on any port (SSH tunnels) and rejects other hosts", async () => {
    const { app } = await setup();
    const status = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          {
            host: "127.0.0.1",
            port: app.config.port,
            path: "/api/health",
            headers: { Host: host },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        request.on("error", reject);
        request.end();
      });
    expect(await status("localhost:9000")).toBe(200);
    expect(await status("127.0.0.1:9000")).toBe(200);
    expect(await status("[::1]:9000")).toBe(200);
    expect(await status("evil.example")).toBe(403);
    expect(await status("evil.example:8787")).toBe(403);
    expect(await status("localhost.evil.example:9000")).toBe(403);
    await app.shutdown();
  });

  it("rejects disallowed origins and oversized payloads", async () => {
    const { app, call } = await setup();
    const evil = await call("GET", "/api/health", undefined, {
      Origin: "http://evil.example",
    });
    expect(evil.status).toBe(403);
    expect(evil.body.error.code).toBe("UNAUTHORIZED_ORIGIN");
    const large = await call("POST", "/api/projects", {
      mode: "create",
      name: "x".repeat(100_000),
      parentDir: "/tmp",
      slug: "x",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    });
    expect(large.status).toBe(413);
    await app.shutdown();
  });
});
