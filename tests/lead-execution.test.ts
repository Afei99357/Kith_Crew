import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeAdapterContext, SessionStartInput, TurnInput } from "@kith/adapter-contract";
import { CreateTaskInputSchema, ProjectAgentSchema, TaskSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";

class LeadAdapter extends FakeAdapter {
  input: SessionStartInput | null = null;
  contexts: RuntimeAdapterContext[] = [];
  constructor(
    readonly behavior: {
      hang?: boolean;
      permission?: boolean;
      fail?: boolean;
      openingDelayMs?: number;
      dirtyPlanning?: boolean;
      planningProse?: boolean;
      workerAssignments?: Array<{ id: string; agentId: string }>;
      hangWorker?: boolean;
      assignmentCalls?: number;
      workerFailure?: string;
      workerFailureOnce?: string;
      workerFailureSent?: boolean;
    } = {},
  ) {
    super();
  }
  override async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    if (this.behavior.openingDelayMs)
      await new Promise((resolve) => setTimeout(resolve, this.behavior.openingDelayMs));
    this.input = input;
    this.contexts.push(context);
    return super.createSession(input, context);
  }
  override async startTurn(input: TurnInput, context: RuntimeAdapterContext) {
    if (this.behavior.permission)
      await context.requestInteraction({
        nativeRequestId: "ask",
        nativeSessionId: "native",
        kind: "permission",
        operation: "write",
        resource: "result.txt",
        displaySummary: "Write result",
        details: {},
        allowedResponses: ["once", "reject"],
      });
    if (this.behavior.hang || (this.behavior.hangWorker && !this.input!.readOnly)) return;
    if (this.behavior.fail) {
      context.emit({ type: "turn.failed", message: "Fake failure" });
      return;
    }
    if (this.behavior.workerFailure && !this.input!.readOnly) {
      context.emit({
        type: "error",
        message: "Codex error",
        payload: { error: { message: this.behavior.workerFailure } },
      });
      return;
    }
    if (
      this.behavior.workerFailureOnce &&
      !this.input!.readOnly &&
      !this.behavior.workerFailureSent
    ) {
      this.behavior.workerFailureSent = true;
      context.emit({
        type: "error",
        message: "Codex error",
        payload: { error: { message: this.behavior.workerFailureOnce } },
      });
      return;
    }
    const generation = this.input!.readOnly
      ? Number(input.text.match(/"generation":(\d+)/)![1])
      : 0;
    const expectedRevision = this.input!.readOnly
      ? Number(input.text.match(/"expectedRevision":(\d+)/)![1])
      : 0;
    let text: string;
    if (this.input!.readOnly && this.behavior.workerAssignments) {
      this.behavior.assignmentCalls = (this.behavior.assignmentCalls ?? 0) + 1;
      const first = this.behavior.assignmentCalls === 1;
      text = JSON.stringify({
        protocolVersion: 1,
        id: `assignments-${this.input!.attemptId}`,
        generation,
        expectedRevision,
        action: first ? "request_assignments" : "propose_work",
        reason: first
          ? "Dispatch two independent worker assignments."
          : "Worker reports reviewed; no additional assignments.",
        assignments: first
          ? this.behavior.workerAssignments.map((assignment) => ({
              id: assignment.id,
              objective: `Implement ${assignment.id}`,
              agentId: assignment.agentId,
              scope: [`${assignment.id}.txt`],
              successCriteria: [`${assignment.id} is complete`],
            }))
          : [],
      });
    } else if (this.input!.readOnly) {
      text = JSON.stringify({
        protocolVersion: 1,
        id: `proposal-${this.input!.attemptId}`,
        generation,
        expectedRevision,
        action: "propose_work",
        reason: "Implement result.txt and verify it",
        assignments: [],
      });
    } else {
      const workerScope = input.text
        .match(/^Files you are expected to change: (.+)$/m)?.[1]
        ?.split(",")[0]
        ?.trim();
      text = `Implemented ${workerScope ?? "result.txt"}; needs final verification.`;
      if (workerScope) writeFileSync(join(this.input!.cwd, workerScope), "result\n");
    }
    if (
      (!this.input!.readOnly && !input.text.match(/^Files you are expected to change: /m)) ||
      this.behavior.dirtyPlanning
    )
      writeFileSync(join(this.input!.cwd, "result.txt"), "result\n");
    context.emit({
      type: "message.delta",
      text:
        this.input!.readOnly && this.behavior.planningProse
          ? `I inspected the repository. Implementation awaits approval.\n\n${text}`
          : text,
      itemId: "reply",
    });
    context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
  }
}
const applications: Awaited<ReturnType<typeof createApp>>[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const app of applications.splice(0)) await app.shutdown();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function setup(options: { behavior?: LeadAdapter["behavior"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kith-lead-session-"));
  directories.push(dir);
  const adapters: LeadAdapter[] = [];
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
        const adapter = new LeadAdapter(options.behavior);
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
  return { app, call, taskId, agentId, adapters, project, behavior: options.behavior };
}
async function settled(app: Awaited<ReturnType<typeof createApp>>, taskId: string) {
  for (let i = 0; i < 200; i++) {
    if (!app.coordinator.isActive(taskId)) return app.coordinator.core.get(taskId)!;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Lead did not settle");
}

describe("experimental lead execution", () => {
  it("pauses, fences late events, resumes explicitly and cancels without deleting workspaces", async () => {
    const { app, taskId, agentId, adapters } = await setup({ behavior: { hang: true } });
    await app.coordinator.initialize(taskId, { leadAgentId: agentId, continueAutomatically: true });
    await app.coordinator.start(taskId);
    for (let i = 0; i < 100 && !adapters[0]?.contexts.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const stale = adapters[0]!.contexts[0]!;
    await app.coordinator.stop(taskId);
    expect(app.coordinator.core.get(taskId)?.phase).toBe("paused");
    stale.emit({ type: "message.delta", text: "stale output", itemId: null });
    await settled(app, taskId);
    expect(app.repos.listAttempts(taskId)[0]?.state).toBe("interrupted");
    await app.coordinator.start(taskId, "Resume safely");
    await app.coordinator.stop(taskId, true);
    expect(app.coordinator.core.get(taskId)?.phase).toBe("cancelled");
    expect(existsSync(app.repos.getWorktreeByTask(taskId)!.path)).toBe(true);
  });
  it("blocks deleting a project while its archived lead is running", async () => {
    const { app, taskId, agentId, project } = await setup({ behavior: { hang: true } });
    await app.coordinator.initialize(taskId, { leadAgentId: agentId, continueAutomatically: true });
    await app.coordinator.start(taskId);
    app.repos.setTaskArchivedAt(taskId, new Date().toISOString());
    expect(() => app.projects.removeProject(project.id)).toThrow(/active|running/i);
    await app.coordinator.stop(taskId, true);
  });
  it("returns actionable validation errors for invalid execution policies", async () => {
    const { call, project } = await setup();
    const reply = await call("/api/lead/tasks", {
      task: { projectId: project.id, title: "Bad setup", prompt: "P", acceptanceCriteria: "" },
      policy: { leadAgentId: "" },
    });
    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.body)).toContain("VALIDATION_ERROR");
  });
  it("creates a lead-owned task for the UI and returns workflow context", async () => {
    const { app, call, project, agentId } = await setup();
    const created = await call("/api/lead/tasks", {
      task: { projectId: project.id, title: "UI lead task", prompt: "Implement a tiny change" },
      policy: { leadAgentId: agentId },
    });
    expect(created.status).toBe(201);
    const task = TaskSchema.parse(created.body);
    expect(task.engineVersion).toBe("lead-v1");
    const context = (await (
      await fetch(`http://127.0.0.1:${app.config.port}/api/tasks/${task.id}/context`)
    ).json()) as { lead: { active: boolean; run: { phase: string } } };
    expect(context.lead).toMatchObject({ active: false, run: { phase: "queued" } });
    const before = app.repos.listTasks(project.id, true).length;
    const invalid = await call("/api/lead/tasks", {
      task: { projectId: project.id, title: "Invalid lead", prompt: "Should not remain" },
      policy: { leadAgentId: "missing-agent" },
    });
    expect(invalid.status).toBe(404);
    expect(app.repos.listTasks(project.id, true)).toHaveLength(before);
  });
  it("rejects a model override from another runtime", async () => {
    const { app, taskId, agentId } = await setup();
    await expect(
      app.coordinator.initialize(taskId, {
        leadAgentId: agentId,
        leadSelection: { runtime: "opencode", model: "other-model" },
      }),
    ).rejects.toThrow(/runtime/);
    expect(app.coordinator.core.get(taskId)).toBeNull();
  });
  it("repairs an older partially cancelled reviewed task without deleting its history", async () => {
    const { app, taskId, agentId } = await setup();
    await app.coordinator.initialize(taskId, { leadAgentId: agentId });
    app.db.raw
      .prepare("UPDATE orchestration_runs SET phase = 'cancelled' WHERE task_id = ?")
      .run(taskId);
    app.repos.transitionTask(taskId, ["draft"], "awaiting_review");
    await app.coordinator.stop(taskId, true);
    expect(app.repos.getTask(taskId)?.status).toBe("cancelled");
    expect(
      app.coordinator.core.history(taskId).some((entry) => entry.kind === "user_cancelled"),
    ).toBe(true);
  });
  it("never cancels a completed task", async () => {
    const { app, taskId, agentId } = await setup();
    await app.coordinator.initialize(taskId, { leadAgentId: agentId });
    app.repos.completeTask(taskId, ["draft"], { kind: "merged", head: "abc", branch: "main" });
    await expect(app.coordinator.stop(taskId, true)).rejects.toThrow(/already closed/);
    expect(app.repos.getTask(taskId)?.status).toBe("done");
    expect(app.coordinator.core.get(taskId)?.phase).toBe("done");
  });
});
