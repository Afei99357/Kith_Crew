import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateLeadTaskInputSchema, ProjectAgentSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function setup(initializeGit: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "kith-lead-git-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "projects"));
  const app = await createApp(
    { dataDir: join(dir, "data"), port: 0, projectsRoot: join(dir, "projects") },
    {
      skipDiscovery: true,
      inventory: { runtimes: [fakeInstallation("codex")], refreshedAt: new Date().toISOString() },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => new FakeAdapter({ hang: true }),
    },
  );
  cleanup.push(() => app.shutdown());
  app.settings.updateProviders({ enabled: ["codex"] });
  const { project } = await app.projects.createProject({
    name: "Plain folder",
    parentDir: join(dir, "projects"),
    slug: "plain",
    initializeGit,
    createReadme: true,
    createInitialCommit: false,
  });
  const agents = ProjectAgentSchema.array().parse(
    await (
      await fetch(`http://127.0.0.1:${app.config.port}/api/projects/${project.id}/agents`)
    ).json(),
  );
  const input = (workspace: "isolated" | "project") =>
    CreateLeadTaskInputSchema.parse({
      task: { projectId: project.id, title: "Edit", prompt: "Edit a file" },
      policy: { leadAgentId: agents[0]!.id, workspace },
    });
  const create = async (workspace: "isolated" | "project") => {
    const response = await fetch(`http://127.0.0.1:${app.config.port}/api/lead/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input(workspace)),
    });
    const body = (await response.json()) as { error?: { code: string; message: string } };
    return { status: response.status, error: body.error ?? null };
  };
  return { app, project, create };
}

describe("lead tasks and Git", () => {
  it("creates a no-Git task for the project folder, and refuses an isolated one", async () => {
    const { app, project, create } = await setup(false);
    // A folder that is not a Git repository runs tasks without Git: in place, untracked.
    expect(await create("project")).toMatchObject({ status: 201, error: null });
    expect((await create("isolated")).error).toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("An isolated workspace needs Git"),
    });
    expect(app.repos.listTasks(project.id, true)).toHaveLength(1);
  });

  it("explains a repository without commits, and accepts the task once it has one", async () => {
    const { project, create } = await setup(true);
    // A task in the folder runs no Git, so it is accepted; an isolated one needs a commit.
    expect(await create("project")).toMatchObject({ status: 201, error: null });
    expect((await create("isolated")).error).toMatchObject({
      code: "GIT_NOT_INITIALIZED",
      message: expect.stringContaining("has none yet"),
    });
    execFileSync("git", ["-C", project.canonicalPath, "add", "-A"]);
    execFileSync("git", [
      "-C",
      project.canonicalPath,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-m",
      "first",
    ]);
    expect(await create("isolated")).toMatchObject({ status: 201, error: null });
  });
});

describe("initializing Git for a project", () => {
  it("makes a first commit even in an empty folder", async () => {
    const { GitService } = await import("../apps/server/src/services/git-service.js");
    const dir = mkdtempSync(join(tmpdir(), "kith-empty-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const git = new GitService();
    await git.initializeRepository(dir, true);
    expect((await git.inspect(dir)).headSha).toBeTruthy();
  });
});
