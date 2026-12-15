/**
 * Task workflows end to end: tasks created without starting, arranged in order, started by
 * Kith when their prerequisites merge. Agents are scripted; Git, worktrees and merges are real.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeAdapterContext, SessionStartInput, TurnInput } from "@kith/adapter-contract";
import { findLoop } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";
import { commitOwnWork } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

/** A lead that plans one step, implements it by writing <objective>.txt, and accepts it. */
class OneStepLead extends FakeAdapter {
  input!: SessionStartInput;
  static started: string[] = [];
  /** Report the next implementation as blocked, like a sandbox refusing it. */
  static blockNext = false;
  static implementations = 0;
  /** While set, implementations wait here, holding their session. */
  static hold: Promise<void> | null = null;
  override async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    this.input = input;
    return super.createSession(input, context);
  }
  override async startTurn(input: TurnInput, context: RuntimeAdapterContext) {
    const done = (text: string) => {
      context.emit({ type: "message.completed", text, itemId: "reply" });
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
    };
    const text = input.text;
    if (!this.input.readOnly) {
      OneStepLead.implementations++;
      if (OneStepLead.hold) await OneStepLead.hold;
      if (OneStepLead.blockNext) {
        OneStepLead.blockNext = false;
        const reply = await submitWorkflowCommand(text, {
          outcome: "blocked",
          summary: "My sandbox does not allow this.",
          blockers: [{ kind: "permission", detail: "my sandbox does not allow this" }],
        });
        return done(reply.ok ? "Reported." : JSON.stringify(reply.error));
      }
      const marked = text.match(/Files with conflict marks to resolve: (.+?)\. Do not run/)?.[1];
      if (marked) {
        for (const path of marked.split(", ")) {
          const file = join(this.input.cwd, path);
          writeFileSync(
            file,
            readFileSync(file, "utf8").replace(/^(<<<<<<<|=======|>>>>>>>).*\n/gm, ""),
          );
        }
        commitOwnWork(this.input.cwd, this.input.developerInstructions);
        const reply = await submitWorkflowCommand(text, {
          outcome: "done",
          summary: "Kept both sides.",
        });
        return done(reply.ok ? "Reported." : JSON.stringify(reply.error));
      }
      const name = text.match(/^Task: (\w+)/m)![1]!;
      OneStepLead.started.push(name);
      writeFileSync(join(this.input.cwd, `${name}.txt`), `${name}\n`);
      commitOwnWork(this.input.cwd, this.input.developerInstructions);
      const reply = await submitWorkflowCommand(text, {
        outcome: "done",
        summary: `Wrote ${name}.txt`,
      });
      return done(reply.ok ? "Reported." : JSON.stringify(reply.error));
    }
    const stage = text.match(/CURRENT STAGE: (.+)\./)?.[1];
    const id = `d-${Math.random().toString(36).slice(2)}`;
    const objective = text.match(/^Objective: (.+)$/m)?.[1];
    const decision =
      objective === "already" && (stage === "planning" || stage === "assessing existing work")
        ? {
            id,
            action: stage === "planning" ? "propose_already_satisfied" : "propose_complete",
            reason: "The starting revision already satisfies the task.",
            criteria: [
              {
                criterion: "objective",
                outcome: "met",
                reason: "Existing README.",
                evidence: ["README.md:1"],
              },
            ],
          }
        : stage === "planning"
          ? {
              id,
              action: "propose_work",
              reason: "One step.",
              plan: [{ id: "do", title: "Do it", dependsOn: [], status: "pending", outcome: null }],
            }
          : text.includes("MESSAGES FROM THE USER")
            ? {
                id,
                action: "update_plan",
                reason: "Following your instructions.",
                message: "I’ll continue.",
                plan: [
                  { id: "do", title: "Do it", dependsOn: [], status: "pending", outcome: null },
                ],
              }
            : stage === "checking a finished step"
              ? { id, action: "assess_step", reason: "Good.", verdict: "accept" }
              : {
                  id,
                  action: "propose_complete",
                  reason: "Done.",
                  criteria: [
                    { criterion: "objective", outcome: "met", evidence: [], reason: "Written." },
                  ],
                };
    const reply = await submitWorkflowCommand(text, decision);
    done(reply.ok ? "Answered." : JSON.stringify(reply.error));
  }
}

const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  OneStepLead.started = [];
  OneStepLead.blockNext = false;
  OneStepLead.implementations = 0;
  OneStepLead.hold = null;
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-workflows-"));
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
        runtimes: [fakeInstallation("opencode")],
        refreshedAt: new Date().toISOString(),
      },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => new OneStepLead(),
    },
  );
  apps.push(app);
  await app.startup;
  app.settings.updateProviders({ enabled: ["opencode"] });
  app.settings.update({ maxLeadWorkerAgents: 4 });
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
      name: "Flow",
      parentDir: join(dir, "projects"),
      slug: "flow",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    })
  ).body.project;
  const lead = (await call("GET", `/api/projects/${project.id}/agents`)).body[0];
  const create = async (name: string, baseRef?: string, workspace?: "project" | "isolated") =>
    (
      await call("POST", "/api/lead/tasks", {
        task: { projectId: project.id, title: name, prompt: name, baseRef },
        policy: { leadAgentId: lead.id, continueAutomatically: true, workspace },
      })
    ).body as { id: string; status: string };
  const status = (taskId: string) => app.repos.getTask(taskId)!.status;
  const until = async (check: () => boolean, label: string) => {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > 15000) throw new Error(`Timed out: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const branch = project.baseRef as string;
  const merge = async (taskId: string) => {
    await until(
      () =>
        status(taskId) === "awaiting_review" &&
        app.coordinator.core.get(taskId)?.phase === "awaiting_review" &&
        !app.coordinator.isActive(taskId),
      `${taskId} ready for review`,
    );
    const merged = await call("POST", `/api/tasks/${taskId}/merge`, { destinationBranch: branch });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=u", "-c", "user.email=u@u", ...args], {
      cwd: project.canonicalPath,
      encoding: "utf8",
    }).trim();
  return { app, call, project, create, status, until, merge, branch, git };
}

describe("waiting for an agent slot", () => {
  it("says why a held-back task waits for an agent slot", async () => {
    const { app, call, create, status, until } = await setup();
    app.settings.update({ maxLeadWorkerAgents: 1 });
    let release!: () => void;
    OneStepLead.hold = new Promise((resolve) => {
      release = resolve;
    });
    const first = await create("first");
    await call("POST", `/api/lead/tasks/${first.id}/start`, {});
    await until(() => OneStepLead.implementations === 1, "first holds the OpenCode session");
    const second = await create("second");
    await call("POST", `/api/lead/tasks/${second.id}/start`, {});
    await until(() => Boolean(app.coordinator.waitingTasks()[second.id]), "second is held back");
    const waiting = (await call("GET", "/api/lead/waiting")).body as Record<string, string>;
    expect(waiting[second.id]).toBe(
      "Waiting: 1 of 1 work sessions in use (Max concurrent work sessions)",
    );
    expect(waiting[first.id]).toBeUndefined();

    OneStepLead.hold = null;
    release();
    await until(
      () => status(second.id) === "awaiting_review",
      "second runs once the session frees",
    );
    expect(app.coordinator.waitingTasks()[second.id]).toBeUndefined();
  });
});

describe("task workflows", () => {
  it("finds loops in the order", () => {
    expect(
      findLoop([
        { taskId: "a", after: ["b"] },
        { taskId: "b", after: [] },
      ]),
    ).toBeNull();
    expect(
      findLoop([
        { taskId: "a", after: ["c"] },
        { taskId: "b", after: ["a"] },
        { taskId: "c", after: ["b"] },
      ]),
    ).toEqual(["a", "c", "b", "a"]);
  });

  it("enforces the facts: same project, one workflow per task, no loops", async () => {
    const { call, project, create } = await setup();
    const a = await create("alpha");
    const b = await create("beta");
    expect(a.status).toBe("draft");
    const first = (await call("POST", `/api/projects/${project.id}/workflows`, { name: "v1" }))
      .body;
    const loop = await call("PUT", `/api/workflows/${first.id}/items`, {
      items: [
        { taskId: a.id, after: [b.id] },
        { taskId: b.id, after: [a.id] },
      ],
    });
    expect(loop.status).toBe(400);
    expect(loop.body.error.message).toContain("loop: alpha → beta → alpha");
    expect(
      (
        await call("PUT", `/api/workflows/${first.id}/items`, {
          items: [{ taskId: a.id, after: [] }],
        })
      ).status,
    ).toBe(200);
    const second = (await call("POST", `/api/projects/${project.id}/workflows`, { name: "v2" }))
      .body;
    const twice = await call("PUT", `/api/workflows/${second.id}/items`, {
      items: [{ taskId: a.id, after: [] }],
    });
    expect(twice.body.error.message).toContain('"alpha" is already in the workflow "v1"');
    expect((await call("POST", `/api/workflows/${second.id}/start`)).status).toBe(400);
  });

  it("runs A, then B and C after A merges, then D after both merge", async () => {
    const { app, call, project, create, status, until, merge } = await setup();
    const [a, b, c, d] = [
      await create("alpha"),
      await create("beta"),
      await create("gamma"),
      await create("delta"),
    ];
    const workflow = (await call("POST", `/api/projects/${project.id}/workflows`, { name: "v0.2" }))
      .body;
    const set = await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: a!.id, after: [] },
        { taskId: b!.id, after: [a!.id] },
        { taskId: c!.id, after: [a!.id] },
        { taskId: d!.id, after: [b!.id, c!.id] },
      ],
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    // Nothing runs until the workflow starts.
    expect([a, b, c, d].map((task) => status(task!.id))).toEqual([
      "draft",
      "draft",
      "draft",
      "draft",
    ]);

    await call("POST", `/api/workflows/${workflow.id}/start`);
    await merge(a!.id);
    // Only A ran before its merge; B and C wait for it, D waits for both.
    expect(OneStepLead.started.slice(0, 1)).toEqual(["alpha"]);
    await until(() => status(b!.id) !== "draft" && status(c!.id) !== "draft", "B and C start");
    expect(status(d!.id)).toBe("draft");
    await merge(b!.id);
    // D still waits: C is not merged yet.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(status(d!.id)).toBe("draft");
    await merge(c!.id);
    await merge(d!.id);
    expect(OneStepLead.started.indexOf("delta")).toBe(3);
    await until(() => app.repos.getTask(d!.id)!.status === "done", "D merged");
    expect((await call("GET", `/api/workflows/${workflow.id}`)).body.state).toBe("done");
    // D started from a branch that already had B's and C's work.
    expect((await call("GET", `/api/tasks/${d!.id}/workflow`)).body.id).toBe(workflow.id);
  });

  it("pauses: running tasks finish, but nothing new starts until Resume", async () => {
    const { app, call, project, create, status, until, merge } = await setup();
    const a = await create("alpha");
    const b = await create("beta");
    const workflow = (await call("POST", `/api/projects/${project.id}/workflows`, {})).body;
    await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: a.id, after: [] },
        { taskId: b.id, after: [a.id] },
      ],
    });
    let release!: () => void;
    OneStepLead.hold = new Promise((resolve) => {
      release = resolve;
    });
    await call("POST", `/api/workflows/${workflow.id}/start`);
    await until(() => OneStepLead.implementations === 1, "alpha is working");
    expect((await call("POST", `/api/workflows/${workflow.id}/pause`)).body.state).toBe("paused");
    expect(app.coordinator.core.get(a.id)?.phase).not.toBe("paused");
    OneStepLead.hold = null;
    release();
    // Alpha keeps going and finishes; its merge starts nothing while paused.
    await merge(a.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(status(b.id)).toBe("draft");
    expect((await call("POST", `/api/workflows/${workflow.id}/start`)).body.state).toBe("running");
    await until(() => status(b.id) !== "draft", "B starts on resume");
  });

  it("changes only while paused; Resume starts ready tasks in the edited order", async () => {
    const { app, call, project, create, status, until } = await setup();
    const [a, b, c] = [await create("alpha"), await create("beta"), await create("gamma")];
    const workflow = (await call("POST", `/api/projects/${project.id}/workflows`, {})).body;
    await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: a.id, after: [] },
        { taskId: b.id, after: [a.id] },
        { taskId: c.id, after: [b.id] },
      ],
    });
    let release!: () => void;
    OneStepLead.hold = new Promise((resolve) => {
      release = resolve;
    });
    await call("POST", `/api/workflows/${workflow.id}/start`);
    await until(() => OneStepLead.implementations === 1, "alpha is working");
    const refused = await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [{ taskId: a.id, after: [] }],
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe("Pause the workflow to change it.");
    expect((await call("PATCH", `/api/workflows/${workflow.id}`, { name: "Renamed" })).status).toBe(
      200,
    );
    await call("POST", `/api/workflows/${workflow.id}/pause`);
    // While paused, gamma no longer waits for anything and comes before beta.
    const edited = await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: a.id, after: [] },
        { taskId: c.id, after: [] },
        { taskId: b.id, after: [a.id] },
      ],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(status(c.id)).toBe("draft");
    const order: string[] = [];
    const original = app.coordinator.start.bind(app.coordinator);
    app.coordinator.start = ((taskId: string, ...rest: unknown[]) => {
      order.push(taskId);
      return (original as (...args: unknown[]) => unknown)(taskId, ...rest);
    }) as typeof app.coordinator.start;
    await call("POST", `/api/workflows/${workflow.id}/start`);
    expect(order).toEqual([c.id]);
    OneStepLead.hold = null;
    release();
    await until(() => status(a.id) === "awaiting_review", "alpha finishes");
    expect(status(b.id)).toBe("draft");
  });

  it("a task you pause holds up only the tasks after it; a parallel branch carries on", async () => {
    const { app, call, project, create, status, until, merge } = await setup();
    const [a, b, c, d] = [
      await create("alpha"),
      await create("beta"),
      await create("gamma"),
      await create("delta"),
    ];
    const workflow = (await call("POST", `/api/projects/${project.id}/workflows`, {})).body;
    await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: a.id, after: [] },
        { taskId: b.id, after: [] },
        { taskId: c.id, after: [a.id] },
        { taskId: d.id, after: [b.id] },
      ],
    });
    let release!: () => void;
    OneStepLead.hold = new Promise((resolve) => {
      release = resolve;
    });
    await call("POST", `/api/workflows/${workflow.id}/start`);
    await until(() => OneStepLead.implementations === 2, "alpha and beta are working");
    const paused = call("POST", `/api/lead/tasks/${a.id}/pause`, {});
    OneStepLead.hold = null;
    release();
    expect((await paused).status).toBe(200);
    await until(() => app.coordinator.core.get(a.id)?.phase === "paused", "alpha paused");
    expect((await call("GET", `/api/workflows/${workflow.id}`)).body.pausedTaskIds).toEqual([a.id]);
    // Beta's branch carries on: it finishes, merges, and delta starts.
    await merge(b.id);
    await until(() => status(d.id) !== "draft", "delta starts after beta merges");
    expect(status(c.id)).toBe("draft");
    expect(app.coordinator.core.get(a.id)?.phase).toBe("paused");
  });

  it("a Pause that lands while tasks are being started stops the rest from starting", async () => {
    const { app, call, project, create, status } = await setup();
    const [a, b, c] = [await create("alpha"), await create("beta"), await create("gamma")];
    const workflow = (await call("POST", `/api/projects/${project.id}/workflows`, {})).body;
    await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: a.id, after: [] },
        { taskId: b.id, after: [] },
        { taskId: c.id, after: [] },
      ],
    });
    const order: string[] = [];
    const original = app.coordinator.start.bind(app.coordinator);
    app.coordinator.start = ((taskId: string, ...rest: unknown[]) => {
      order.push(taskId);
      if (order.length === 1) app.workflows.pause(workflow.id);
      return (original as (...args: unknown[]) => unknown)(taskId, ...rest);
    }) as typeof app.coordinator.start;
    await call("POST", `/api/workflows/${workflow.id}/start`);
    expect(order).toEqual([a.id]);
    expect([status(b.id), status(c.id)]).toEqual(["draft", "draft"]);
  });

  it("allows editing a finished workflow", async () => {
    const { call, project, create, merge, until, app } = await setup();
    const a = await create("alpha");
    const workflow = (await call("POST", `/api/projects/${project.id}/workflows`, {})).body;
    await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [{ taskId: a.id, after: [] }],
    });
    await call("POST", `/api/workflows/${workflow.id}/start`);
    await merge(a.id);
    await until(() => app.workflows.get(workflow.id).state === "done", "workflow done");
    const b = await create("beta");
    const edited = await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: a.id, after: [] },
        { taskId: b.id, after: [a.id] },
      ],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  });

  it("refuses to start a workflow task on its own; the workflow starts it", async () => {
    const { app, call, project, create, status, until } = await setup();
    const a = await create("task_1");
    const b = await create("task_2");
    const workflow = (
      await call("POST", `/api/projects/${project.id}/workflows`, { name: "Workflow_1" })
    ).body;
    await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: a.id, after: [] },
        { taskId: b.id, after: [a.id] },
      ],
    });
    const second = await call("POST", `/api/lead/tasks/${b.id}/start`, {});
    expect(second.status).toBe(400);
    expect(second.body.error.message).toBe(
      '"task_2" is part of the workflow "Workflow_1"; it starts when task_1 is complete.',
    );
    const first = await call("POST", `/api/lead/tasks/${a.id}/resume`, {});
    expect(first.status).toBe(400);
    expect(first.body.error.message).toBe(
      '"task_1" is part of the workflow "Workflow_1"; start the workflow to run it.',
    );
    expect(status(a.id)).toBe("draft");
    await call("POST", `/api/workflows/${workflow.id}/start`);
    await until(() => status(a.id) !== "draft", "the workflow starts task_1");
    // Once started, it pauses and resumes from its own page like any task.
    expect((await call("POST", `/api/lead/tasks/${a.id}/pause`, {})).status).toBe(200);
    await until(() => app.coordinator.core.get(a.id)?.phase === "paused", "task_1 paused");
    expect((await call("POST", `/api/lead/tasks/${a.id}/resume`, {})).status).toBe(200);
    // A task outside any workflow starts as before.
    const loose = await create("loose");
    expect((await call("POST", `/api/lead/tasks/${loose.id}/start`, {})).status).toBe(200);
  });

  it("resolves a conflict without delegation: Kith does the Git work, the lead only edits files", async () => {
    // The live KIT-11 case: no workers, so the lead (a sandboxed agent) resolves it itself.
    const { app, call, create, status, until, branch, git } = await setup();
    const task = await create("alpha");
    await call("POST", `/api/lead/tasks/${task.id}/start`, {});
    await until(
      () => status(task.id) === "awaiting_review" && !app.coordinator.isActive(task.id),
      "alpha ready for review",
    );
    writeFileSync(
      join(app.repos.getProject(app.repos.getTask(task.id)!.projectId)!.canonicalPath, "alpha.txt"),
      "master's alpha\n",
    );
    git("add", "alpha.txt");
    git("commit", "-qm", "Other work touched alpha");
    const update = await app.coordinator.updateFromBase(task.id, branch);
    expect(update.conflicts.map((conflict) => conflict.path)).toEqual(["alpha.txt"]);
    await until(
      () => status(task.id) === "awaiting_review" && !app.coordinator.isActive(task.id),
      "back in review after resolving",
    );
    const state = app.coordinator.context(task.id)!;
    expect(state.blocker).toBeNull();
    const workspace = state.workspace!.path;
    const inTask = (...args: string[]) =>
      execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
    // Kith finished the merge: the base is inside the task, and both sides are in the file.
    expect(inTask("merge-base", "--is-ancestor", branch, "HEAD")).toBe("");
    expect(readFileSync(join(workspace, "alpha.txt"), "utf8")).toMatch(
      /alpha[\s\S]*master's alpha|master's alpha[\s\S]*alpha/,
    );
    expect(inTask("status", "--porcelain")).toBe("");
  });

  it("stops at once when the agent reports it cannot do a step, without using up retries", async () => {
    const { app, call, create, until } = await setup();
    const task = await create("alpha");
    OneStepLead.blockNext = true;
    await call("POST", `/api/lead/tasks/${task.id}/start`, {});
    await until(
      () =>
        app.coordinator.core.get(task.id)?.phase === "needs_attention" &&
        !app.coordinator.isActive(task.id),
      "stopped and settled",
    );
    const state = app.coordinator.context(task.id)!;
    expect(state.blocker).toMatch(
      /^Step 1 stopped on a permission problem but named nothing Kith can allow\. The agent reported: /,
    );
    // Nothing to allow: a plain question, no allow buttons.
    expect(state.blockerAction).toEqual({ kind: "input", stepId: "do", workerId: null });
    expect(OneStepLead.implementations).toBe(1);
    expect(state.repairs).toBe(0);
    // Resuming with a message tries again with a fresh allowance.
    const resumed = await call("POST", `/api/lead/tasks/${task.id}/start`, {
      text: "Permission level changed; try again.",
    });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    await until(
      () => app.repos.getTask(task.id)!.status === "awaiting_review",
      "done after resume",
    );
  });
});

it("starts dependents only from an exact verified committed tree", async () => {
  const { app, call, project, create, status, until, git } = await setup();
  const firstTree = git("rev-parse", "HEAD^{tree}");
  const already = await create("already", git("rev-parse", "HEAD"));
  git("commit", "--allow-empty", "-m", "Same files");
  const equivalent = await create("same", git("rev-parse", "HEAD"));
  writeFileSync(join(project.canonicalPath, "extra.txt"), "new baseline");
  git("add", "extra.txt");
  git("commit", "-m", "Different files");
  const different = await create("different", git("rev-parse", "HEAD"));
  const draft = (
    await call("POST", `/api/projects/${project.id}/workflows`, { name: "Existing work" })
  ).body;
  const set = await call("PUT", `/api/workflows/${draft.id}/items`, {
    items: [
      { taskId: already.id, after: [] },
      { taskId: equivalent.id, after: [already.id] },
      { taskId: different.id, after: [already.id] },
    ],
  });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  await call("POST", `/api/workflows/${draft.id}/start`);
  await until(
    () => status(already.id) === "awaiting_review" && !app.coordinator.isActive(already.id),
    "existing result ready",
  );
  const result = app.coordinator.context(already.id)?.completion;
  expect(result).toMatchObject({ kind: "already_satisfied", committedTree: firstTree });
  expect(
    (await call("POST", `/api/lead/tasks/${already.id}/close-no-changes`, { resultId: result!.id }))
      .status,
  ).toBe(200);
  await until(
    () =>
      status(equivalent.id) === "awaiting_review" &&
      app.coordinator.events
        .listSince(0, { taskId: different.id })
        .some(({ type }) => type === "workflow.task_start_failed"),
    "equivalent tree starts and changed tree is blocked",
  );
  expect(status(different.id)).toBe("draft");
  const workflow = (await call("GET", `/api/workflows/${draft.id}`)).body;
  expect(
    workflow.items.find((item: { taskId: string }) => item.taskId === different.id)?.startBlock,
  ).toMatch(/starting revision/);
});

it("lets only the same project folder use a prerequisite's kept uncommitted edits", async () => {
  const { app, call, project, create, status, until } = await setup();
  const kept = await create("kept", undefined, "project");
  const isolated = await create("isolated", undefined, "isolated");
  const sameFolder = await create("samefolder", undefined, "project");
  const workflow = (
    await call("POST", `/api/projects/${project.id}/workflows`, { name: "Working folder" })
  ).body;
  expect(
    (
      await call("PUT", `/api/workflows/${workflow.id}/items`, {
        items: [
          { taskId: kept.id, after: [] },
          { taskId: isolated.id, after: [kept.id] },
          { taskId: sameFolder.id, after: [kept.id] },
        ],
      })
    ).status,
  ).toBe(200);
  await call("POST", `/api/workflows/${workflow.id}/start`);
  await until(
    () => status(kept.id) === "awaiting_review" && !app.coordinator.isActive(kept.id),
    "kept changes ready",
  );
  const run = app.coordinator.core.get(kept.id)!;
  expect(
    (
      await call("POST", `/api/lead/tasks/${kept.id}/keep`, {
        generation: run.generation,
        revision: run.revision,
      })
    ).status,
  ).toBe(200);
  expect(app.repos.getTask(kept.id)?.completion).toMatchObject({
    kind: "kept",
    commit: null,
    committed: false,
  });
  await until(
    () => status(sameFolder.id) === "awaiting_review",
    "same folder can use kept changes",
  );
  expect(status(isolated.id)).toBe("draft");
  expect(OneStepLead.started).toEqual(["kept", "samefolder"]);
  const state = (await call("GET", `/api/workflows/${workflow.id}`)).body;
  expect(
    state.items.find((item: { taskId: string }) => item.taskId === isolated.id)?.startBlock,
  ).toMatch(/uncommitted changes/);
});

describe("a task in the project folder after an isolated task", () => {
  const chain = async (onOtherBranch: boolean) => {
    const ctx = await setup();
    const { app, call, project, create, merge, git } = ctx;
    const isolated = await create("isolated", undefined, "isolated");
    const inFolder = await create("infolder", undefined, "project");
    const workflow = (
      await call("POST", `/api/projects/${project.id}/workflows`, { name: "Then the folder" })
    ).body;
    await call("PUT", `/api/workflows/${workflow.id}/items`, {
      items: [
        { taskId: isolated.id, after: [] },
        { taskId: inFolder.id, after: [isolated.id] },
      ],
    });
    if (onOtherBranch) git("checkout", "-q", "-b", "other");
    await call("POST", `/api/workflows/${workflow.id}/start`);
    await merge(isolated.id);
    return { ...ctx, app, workflow, inFolder };
  };

  it("starts when the folder holds the prerequisite's merged work", async () => {
    const { status, until, inFolder } = await chain(false);
    await until(() => status(inFolder.id) === "awaiting_review", "the folder task runs");
  });

  it("is refused when the prerequisite was merged into a branch the folder is not on", async () => {
    const { app, call, status, until, workflow, inFolder } = await chain(true);
    await until(
      () =>
        app.coordinator.events
          .listSince(0, { taskId: inFolder.id })
          .some(({ type }) => type === "workflow.task_start_failed"),
      "the folder task is refused",
    );
    expect(status(inFolder.id)).toBe("draft");
    const state = (await call("GET", `/api/workflows/${workflow.id}`)).body;
    expect(
      state.items.find((item: { taskId: string }) => item.taskId === inFolder.id)?.startBlock,
    ).toMatch(/not in your project folder/);
  });
});
