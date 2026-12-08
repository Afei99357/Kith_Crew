import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RuntimeAdapterContext } from "@kith/adapter-contract";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../apps/server/src/adapters/claude/claude-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import {
  hiddenTaskSecrets,
  sandboxFolders,
  taskFileRules,
} from "../apps/server/src/orchestration/permission-gate.js";
import { refusedAction } from "../apps/server/src/orchestration/protected-files.js";
import {
  limitsNote,
  readOnlyGate,
  sessionLimits,
} from "../apps/server/src/orchestration/session-limits.js";
import {
  grantableAccess,
  leadStopAction,
  stepStop,
} from "../apps/server/src/orchestration/step-blockers.js";
import type { SessionSandboxRequest } from "../apps/server/src/sandbox/session-preparation.js";
import {
  cleanup,
  finished,
  fixture,
  until,
  withoutSkillsSection,
} from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

const NOTE =
  'Kith note: the user changed this task\'s permissions from "Ask before changes" to "Full access". It applies from now on.';

type Ctx = Awaited<ReturnType<typeof fixture>>;
const change = (ctx: Ctx, permissionLevel: string) =>
  ctx.call(`/api/lead/tasks/${ctx.taskId}/permission`, { permissionLevel });
const leadContext = async (ctx: Ctx) =>
  (await (await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}`)).json()) as {
    run: { policy: { permissionLevel: string } };
    permissionChanges: Array<{ id: number; from: string; to: string; at: string; allowed: number }>;
    turnLevels: Array<{ attemptId: string; workerId: string | null; level: string }>;
  };

describe("changing a task's permissions while it runs", () => {
  it("a running step restarts once under the new level and resumes its conversation", async () => {
    let ctx!: Ctx;
    let changed = false;
    const leadPrompts: string[] = [];
    ctx = await fixture({
      multiStep: true,
      onLeadTurn: async (text) => {
        leadPrompts.push(text);
      },
      onImplementationTurn: async () => {
        if (changed) return;
        changed = true;
        const reply = await change(ctx, "full");
        expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      },
    });
    const sandboxLevels: string[] = [];
    ctx.app.coordinator.prepareSandbox = async (request: SessionSandboxRequest) => {
      if (!request.readOnly) sandboxLevels.push(request.level);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);

    const writers = (ctx.behavior.sessionInputs ?? []).filter((input) => !input.readOnly);
    // Step 1 started at Ask, restarted once at Full in the same provider conversation.
    expect(writers[0]!.permissionLevel).toBe("ask");
    expect(sandboxLevels[0]).toBe("ask");
    expect(writers[1]!.permissionLevel).toBe("full");
    expect(writers[1]!.resumeSession?.nativeSessionId).toBeTruthy();
    expect(writers[1]!.resumeSession?.cwd).toBe(writers[0]!.cwd);
    expect(writers.slice(1).every((input) => input.permissionLevel === "full")).toBe(true);
    expect(sandboxLevels.slice(1).every((level) => level === "full")).toBe(true);
    const history = ctx.app.coordinator.core.history(ctx.taskId, 0, 500);
    expect(history.filter((event) => event.kind === "session_restart")).toHaveLength(1);
    // A restart is not a retry and not a turn without progress.
    const state = ctx.app.coordinator.context(ctx.taskId)!;
    expect(state.repairs).toBe(0);
    expect(state.reviewReady).toBe(true);

    // The agent hears about it once, in the resumed turn; planning turns are not told.
    const prompts = ctx.behavior.writerPrompts ?? [];
    expect(prompts[0]).not.toContain("Kith note: the user changed");
    expect(prompts[1]!.startsWith(NOTE)).toBe(true);
    expect(prompts.slice(2).some((text) => text.includes(NOTE))).toBe(false);
    expect(leadPrompts.some((text) => text.includes(NOTE))).toBe(false);

    const lead = await leadContext(ctx);
    expect(lead.run.policy.permissionLevel).toBe("full");
    expect(lead.permissionChanges).toEqual([
      { id: expect.any(Number), from: "ask", to: "full", at: expect.any(String), allowed: 0 },
    ]);
    expect(lead.turnLevels.filter((turn) => turn.workerId === null).map((t) => t.level)).toEqual(
      writers.map((input) => input.permissionLevel),
    );
    // A session that ran partly below Full counts as below Full for Kith's git writes.
    expect(ctx.app.repos.gitWriteLevel(ctx.taskId)).toBe("ask");
    // The task page reads the same lead context.
    const page = (await (await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/context`)).json()) as {
      lead: typeof lead;
    };
    expect(page.lead.permissionChanges).toEqual(lead.permissionChanges);
  });

  it("waiting questions the new level allows are answered; the workers restart under it", async () => {
    const ctx = await fixture({ delegate: true, permission: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const waiting = () =>
      ctx.app.repos
        .listInteractions({ taskId: ctx.taskId, status: "pending" })
        .filter((entry) => entry.operation === "write");
    await until(() => waiting().length === 2, 8000);
    const asked = waiting().map((entry) => entry.id);
    expect((await change(ctx, "full")).status).toBe(200);
    for (const id of asked)
      expect(ctx.app.repos.getInteraction(id)).toMatchObject({
        status: "resolved",
        reply: { response: "once", automatic: "full", permissionChange: expect.any(Number) },
      });
    await finished(ctx.app, ctx.taskId);
    const lead = await leadContext(ctx);
    expect(lead.permissionChanges.map((entry) => entry.allowed)).toEqual([2]);
    // Each worker restarted once; their next questions were decided by Full without asking.
    const workers = (ctx.behavior.sessionInputs ?? []).filter((input) => !input.readOnly);
    expect(workers.filter((input) => input.permissionLevel === "ask")).toHaveLength(2);
    expect(
      ctx.app.coordinator.core
        .history(ctx.taskId, 0, 500)
        .filter((e) => e.kind === "session_restart"),
    ).toHaveLength(2);
    expect(ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" })).toEqual([]);
    const state = ctx.app.coordinator.context(ctx.taskId)!;
    expect(state.workers.every((worker) => worker.retries === 0)).toBe(true);
    expect(state.workers.every((worker) => worker.attemptedAgentIds.length === 1)).toBe(true);
  });

  for (const from of ["full", "workspace"] as const)
    it(`tightening from ${from} to Ask keeps waiting questions and restarts the writer at Ask`, async () => {
      let ctx!: Ctx;
      let lowered = false;
      ctx = await fixture(
        {
          onImplementationTurn: async () => {
            expect(ctx.app.repos.gitWriteLevel(ctx.taskId)).toBe(lowered ? "ask" : from);
            if (lowered) return;
            lowered = true;
            expect((await change(ctx, "ask")).status).toBe(200);
            expect(ctx.app.repos.gitWriteLevel(ctx.taskId)).toBe("ask");
          },
        },
        { permissionLevel: from },
      );
      await ctx.app.coordinator.start(ctx.taskId);
      await finished(ctx.app, ctx.taskId);
      const writers = (ctx.behavior.sessionInputs ?? []).filter((input) => !input.readOnly);
      expect(writers.map((input) => input.permissionLevel)).toEqual([from, "ask"]);
      expect(writers[1]!.resumeSession?.nativeSessionId).toBeTruthy();
      expect(ctx.app.repos.gitWriteLevel(ctx.taskId)).toBe("ask");
      expect(ctx.app.repos.turnLevels(ctx.taskId).map((turn) => turn.level)).toEqual([from, "ask"]);
    });

  it("a command question waiting at Ask is answered once when the task moves to Auto-approve", async () => {
    let ctx!: Ctx;
    let first = true;
    const replies: Array<{ response: string }> = [];
    ctx = await fixture({
      onImplementationTurn: async (_text, context) => {
        if (!first) return;
        first = false;
        replies.push(
          (await context.requestInteraction({
            kind: "permission",
            operation: "command",
            resource: "python -m pytest -q",
            nativeRequestId: "pytest",
            nativeSessionId: "native",
            displaySummary: "python -m pytest -q",
            details: { command: "python -m pytest -q", sandboxed: true },
            allowedResponses: ["once", "reject"],
          })) as { response: string },
        );
      },
    });
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    await ctx.app.coordinator.start(ctx.taskId);
    const pending = () => ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
    await until(() => pending().length === 1, 8000);
    const asked = pending()[0]!;
    expect(asked.operation).toBe("command");
    expect((await change(ctx, "workspace")).status).toBe(200);
    expect(ctx.app.repos.getInteraction(asked.id)).toMatchObject({
      status: "resolved",
      reply: { response: "once", automatic: "workspace", permissionChange: expect.any(Number) },
    });
    await finished(ctx.app, ctx.taskId);
    expect(replies.map((reply) => reply.response)).toEqual(["once"]);
    expect((await leadContext(ctx)).permissionChanges.map((entry) => entry.allowed)).toEqual([1]);
  });

  it("a question the new level still asks stays waiting, and the restart waits for it", async () => {
    const outside = join(tmpdir(), "kith-live-permissions-outside", "out.txt");
    const ctx = await fixture({ folderRequest: outside }, { permissionLevel: "workspace" });
    await ctx.app.coordinator.start(ctx.taskId);
    const waiting = () => ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
    await until(() => waiting().length === 1, 8000);
    const asked = waiting()[0]!;
    expect((await change(ctx, "ask")).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(waiting().map((entry) => entry.id)).toEqual([asked.id]);
    expect(
      ctx.app.coordinator.core
        .history(ctx.taskId, 0, 500)
        .filter((e) => e.kind === "session_restart"),
    ).toHaveLength(0);
    expect((await change(ctx, "workspace")).status).toBe(200);
    expect(waiting().map((entry) => entry.id)).toEqual([asked.id]);
  });

  for (const level of ["ask", "workspace", "full"] as const)
    it(`the lead's planning turns get the task's wall and only read, at ${level}`, async () => {
      const replies: Array<{ response: string }> = [];
      const ctx = await fixture(
        {
          onLeadTurn: async (_text, context) => {
            if (replies.length) return;
            replies.push(
              await context.requestInteraction({
                kind: "permission",
                operation: "file_change",
                resource: "README.md",
                nativeRequestId: "lead-edit",
                nativeSessionId: "native",
                displaySummary: "Edit README.md",
                details: {},
                allowedResponses: ["once", "reject"],
              }),
            );
            // Commands: in Kith's sandbox they run; unsandboxed only at Full, where nothing is
            // walled; a refused one never.
            const run = (command: string, sandboxed: boolean) =>
              context.requestInteraction({
                kind: "permission",
                operation: "command",
                resource: command,
                nativeRequestId: `lead-${command}`,
                nativeSessionId: "native",
                displaySummary: command,
                details: { command, sandboxed },
                allowedResponses: ["once", "reject"],
              });
            replies.push(await run("python -c 'print(1)'", true));
            replies.push(await run("python -c 'print(1)'", false));
            replies.push(await run("ls src", false));
            replies.push(await run("rm -rf ~", true));
          },
        },
        { permissionLevel: level },
      );
      const sandboxes: SessionSandboxRequest[] = [];
      ctx.app.coordinator.prepareSandbox = async (request) => {
        sandboxes.push(request);
        return undefined;
      };
      await ctx.app.coordinator.start(ctx.taskId);
      await finished(ctx.app, ctx.taskId);
      const lead = sandboxes.filter((request) => request.readOnly);
      expect(lead.length).toBeGreaterThan(0);
      // The wall is the task's, for the lead as for the writers.
      expect(sandboxes.every((request) => request.level === level)).toBe(true);
      expect(replies.map((reply) => reply.response)).toEqual([
        "reject",
        "once",
        "reject",
        "reject",
        "reject",
      ]);
      // The role: planning sessions are read-only, at the task's level.
      const inputs = ctx.behavior.sessionInputs ?? [];
      const planning = inputs.filter((input) => input.readOnly);
      expect(planning.length).toBeGreaterThan(0);
      expect(planning.every((input) => input.permissionLevel === level)).toBe(true);
    });

  it("no session restarts when none is running", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const sessions = ctx.behavior.sessionInputs?.length ?? 0;
    expect((await change(ctx, "full")).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ctx.behavior.sessionInputs?.length ?? 0).toBe(sessions);
    expect(
      ctx.app.coordinator.core
        .history(ctx.taskId, 0, 500)
        .filter((e) => e.kind === "session_restart"),
    ).toHaveLength(0);
  });

  it("treats an unreadable stored session level as Ask", async () => {
    const ctx = await fixture({}, { permissionLevel: "full" });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.repos.gitWriteLevel(ctx.taskId)).toBe("full");
    ctx.app.db.raw
      .prepare(
        "UPDATE attempts SET permission_level = 'bogus' WHERE task_id = ? AND permission_level IS NOT NULL",
      )
      .run(ctx.taskId);
    expect(ctx.app.repos.turnLevels(ctx.taskId).map((turn) => turn.level)).toEqual(["ask"]);
    expect(ctx.app.repos.gitWriteLevel(ctx.taskId)).toBe("ask");
    expect(
      ctx.app.repos.listAttempts(ctx.taskId).find((attempt) => attempt.permissionLevel)!
        .permissionLevel,
    ).toBe("ask");
  });

  it("is refused before the task starts and once it finished", async () => {
    const ctx = await fixture({});
    const early = await change(ctx, "full");
    expect(early.status).toBe(400);
    expect(JSON.stringify(early.body)).toContain("change its permissions in its settings");

    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    await until(() => ctx.app.repos.getTask(ctx.taskId)!.status === "awaiting_review");
    const late = await change(ctx, "full");
    expect(late.status).toBe(400);
    expect(JSON.stringify(late.body)).toContain("This task has finished");
    expect((await leadContext(ctx)).run.policy.permissionLevel).toBe("ask");
  });

  it("changes nothing else, records nothing when the level is the same, and a copy takes it", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const before = (await leadContext(ctx)).run.policy;
    expect((await change(ctx, "ask")).status).toBe(200);
    expect((await leadContext(ctx)).permissionChanges).toEqual([]);
    expect((await change(ctx, "workspace")).status).toBe(200);
    const after = await leadContext(ctx);
    // Duplicate copies the run's current policy, so the copy starts at the new level.
    expect(after.run.policy).toEqual({ ...before, permissionLevel: "workspace" });
    expect(after.permissionChanges.map(({ from, to }) => [from, to])).toEqual([
      ["ask", "workspace"],
    ]);
    // Everything else stays fixed once a task starts.
    const patch = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ policy: { ...after.run.policy, maxRepairs: 0 } }),
    });
    expect(patch.status).toBe(400);
  });

  it("keeps helper agents read-only at any level", async () => {
    const helperInputs: Array<{ readOnly?: boolean; permissionLevel?: string }> = [];
    const ctx = await fixture(
      {
        helpers: async (turn) => {
          helperInputs.push(turn.input);
          await submitWorkflowCommand(turn.text, {
            status: "answered",
            answer: "The README explains it.",
            sources: ["README.md"],
            confidence: "high",
          });
          turn.context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
        },
      },
      { continueAutomatically: false },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect((await change(ctx, "full")).status).toBe(200);
    const sandboxes: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      sandboxes.push(request);
      return undefined;
    };
    const coordinator = ctx.app.coordinator;
    coordinator.workflows.mutate(ctx.taskId, coordinator.core.get(ctx.taskId)!.generation, (s) => {
      s.helpers.push({
        id: "q1",
        number: 1,
        question: "Question 1?",
        agentIndex: 0,
        selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
        status: "waiting",
        waitingReason: null,
        askedAt: new Date().toISOString(),
        startedAt: null,
        endedAt: null,
        answer: null,
        askedInDecisionRound: 1,
        usedInStepIds: [],
        attemptId: null,
        askedBy: { role: "lead" },
      });
    });
    await coordinator.startHelper(ctx.taskId);
    await until(
      () =>
        coordinator.context(ctx.taskId)!.helpers.find((h) => h.id === "q1")!.status === "answered",
      8000,
    );
    expect(helperInputs.at(-1)!.readOnly).toBe(true);
    expect(sandboxes.at(-1)!.readOnly).toBe(true);
  });
});

describe("when a running session takes up a change", () => {
  const restarts = (ctx: Ctx) =>
    ctx.app.coordinator.core
      .history(ctx.taskId, 0, 500)
      .filter((e) => e.kind === "session_restart");
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const tool = (
    context: RuntimeAdapterContext,
    type: "tool.started" | "tool.completed",
    id: string,
  ) => context.emit({ type, tool: "command", callId: id });
  /** A step whose first turn runs `during` (with the session's context) at the given level. */
  async function step(
    level: string,
    during: (ctx: Ctx, context: RuntimeAdapterContext) => Promise<void>,
    restartMs = 300,
  ) {
    let ctx!: Ctx;
    let first = true;
    ctx = await fixture(
      {
        onImplementationTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          await during(ctx, context);
        },
      },
      { permissionLevel: level },
    );
    ctx.app.coordinator.permissionRestartMs = restartMs;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const writers = (ctx.behavior.sessionInputs ?? []).filter((input) => !input.readOnly);
    return { ctx, levels: writers.map((input) => input.permissionLevel) };
  }

  it("a running planning turn follows a tightening too: it restarts under the new level", async () => {
    let ctx!: Ctx;
    let first = true;
    ctx = await fixture(
      {
        onLeadTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          tool(context, "tool.started", "forever");
          expect((await change(ctx, "ask")).status).toBe(200);
          await until(() => restarts(ctx).length === 1, 5000);
        },
      },
      { permissionLevel: "full", continueAutomatically: false },
    );
    ctx.app.coordinator.permissionRestartMs = 100;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const planning = (ctx.behavior.sessionInputs ?? []).filter((input) => input.readOnly);
    expect(planning.map((input) => input.permissionLevel).slice(0, 2)).toEqual(["full", "ask"]);
    expect(restarts(ctx)).toHaveLength(1);
  });

  it("tightening restarts after the deadline even with a command that never ends", async () => {
    let waited = 0;
    const { ctx, levels } = await step("full", async (ctx, context) => {
      tool(context, "tool.started", "forever");
      const at = Date.now();
      expect((await change(ctx, "ask")).status).toBe(200);
      await until(() => restarts(ctx).length === 1, 5000);
      waited = Date.now() - at;
    });
    expect(waited).toBeGreaterThanOrEqual(250);
    expect(levels).toEqual(["full", "ask"]);
    expect(restarts(ctx)).toHaveLength(1);
  });

  it("repeated tightenings keep the first deadline", async () => {
    let waited = 0;
    const { levels } = await step(
      "full",
      async (ctx, context) => {
        tool(context, "tool.started", "forever");
        const at = Date.now();
        expect((await change(ctx, "workspace")).status).toBe(200);
        await pause(400);
        expect((await change(ctx, "ask")).status).toBe(200);
        await until(() => restarts(ctx).length === 1, 5000);
        waited = Date.now() - at;
      },
      500,
    );
    // From the first tightening (≈500 ms), not the second (≈900 ms).
    expect(waited).toBeLessThan(800);
    expect(levels).toEqual(["full", "ask"]);
  });

  it("a deadline that passes while the session opens restarts it once open", async () => {
    let ctx!: Ctx;
    let first = true;
    ctx = await fixture(
      {
        onImplementationTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          tool(context, "tool.started", "forever");
          await until(() => restarts(ctx).length === 1, 5000);
        },
      },
      { permissionLevel: "full" },
    );
    ctx.app.coordinator.permissionRestartMs = 100;
    let opened = false;
    ctx.app.coordinator.prepareSandbox = async (request) => {
      if (!request.readOnly && !opened) {
        opened = true;
        // Tightened while the session opens; the deadline passes before it is open.
        expect((await change(ctx, "ask")).status).toBe(200);
        await pause(400);
      }
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(restarts(ctx)).toHaveLength(1);
    const writers = (ctx.behavior.sessionInputs ?? []).filter((input) => !input.readOnly);
    expect(writers.map((input) => input.permissionLevel)).toEqual(["full", "ask"]);
  });

  it("past the deadline a session that already reported is closed, keeping its report", async () => {
    let ctx!: Ctx;
    let first = true;
    let closedWhileRunning = false;
    ctx = await fixture(
      {
        afterReport: async (context) => {
          if (!first) return;
          first = false;
          const runner = ctx.app.coordinator.runner;
          const close = runner.close.bind(runner);
          runner.close = async (handle) => {
            closedWhileRunning = true;
            return close(handle);
          };
          tool(context, "tool.started", "after-report");
          expect((await change(ctx, "ask")).status).toBe(200);
          await until(() => closedWhileRunning, 5000);
          runner.close = close;
        },
      },
      { permissionLevel: "full" },
    );
    ctx.app.coordinator.permissionRestartMs = 200;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(closedWhileRunning).toBe(true);
    expect(restarts(ctx)).toHaveLength(0);
    const state = ctx.app.coordinator.context(ctx.taskId)!;
    expect(state.plan.every((entry) => entry.status === "completed")).toBe(true);
    expect(state.reviewReady).toBe(true);
  });

  it("loosening waits for the running command, however long", async () => {
    const { ctx, levels } = await step(
      "ask",
      async (ctx, context) => {
        tool(context, "tool.started", "long");
        expect((await change(ctx, "full")).status).toBe(200);
        await pause(400);
        expect(restarts(ctx)).toHaveLength(0);
        tool(context, "tool.completed", "long");
        await until(() => restarts(ctx).length === 1, 5000);
      },
      100,
    );
    expect(levels).toEqual(["ask", "full"]);
    expect(restarts(ctx)).toHaveLength(1);
  });

  it("waits for every overlapping command; a repeated start counts once", async () => {
    const { levels } = await step("ask", async (ctx, context) => {
      tool(context, "tool.started", "a");
      tool(context, "tool.started", "b");
      tool(context, "tool.started", "b");
      expect((await change(ctx, "full")).status).toBe(200);
      tool(context, "tool.completed", "a");
      await pause(200);
      expect(restarts(ctx)).toHaveLength(0);
      tool(context, "tool.completed", "b");
      await until(() => restarts(ctx).length === 1, 5000);
    });
    expect(levels).toEqual(["ask", "full"]);
  });

  it("changed and changed back while a restart waits: no restart", async () => {
    const { ctx, levels } = await step("ask", async (ctx, context) => {
      tool(context, "tool.started", "long");
      expect((await change(ctx, "full")).status).toBe(200);
      expect((await change(ctx, "ask")).status).toBe(200);
      tool(context, "tool.completed", "long");
      await pause(500);
    });
    expect(restarts(ctx)).toHaveLength(0);
    expect(levels).toEqual(["ask"]);
  });

  it("a turn that already reported is not restarted", async () => {
    let ctx!: Ctx;
    let first = true;
    ctx = await fixture({
      afterReport: async () => {
        if (!first) return;
        first = false;
        expect((await change(ctx, "full")).status).toBe(200);
        await pause(200);
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(restarts(ctx)).toHaveLength(0);
    expect(ctx.app.coordinator.context(ctx.taskId)!.reviewReady).toBe(true);
  });

  it("a waiting folder question allowed by the new level: the agent is told allowed, one restart", async () => {
    // Its own folder: a missing one would be asked as its parent (/tmp, which holds Kith's data).
    const outside = mkdtempSync(join(tmpdir(), "kith-live-permissions-folder-"));
    const ctx = await fixture({ folderRequest: outside }, { permissionLevel: "workspace" });
    await ctx.app.coordinator.start(ctx.taskId);
    const waiting = () => ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
    await until(() => waiting().length === 1, 8000);
    const asked = waiting()[0]!;
    expect((await change(ctx, "full")).status).toBe(200);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.behavior.folderReplies?.[0]?.message).toMatch(/^Allowed\./);
    expect(ctx.app.repos.getInteraction(asked.id)).toMatchObject({
      status: "resolved",
      reply: { response: "once", permissionChange: expect.any(Number) },
    });
    expect((await leadContext(ctx)).permissionChanges.map((entry) => entry.allowed)).toEqual([1]);
    // One restart, for the folder and the new level together; nothing granted beyond the level.
    expect(restarts(ctx).map((event) => (event.payload as { folders: string[] }).folders)).toEqual([
      [outside],
    ]);
    expect(ctx.app.coordinator.context(ctx.taskId)!.folderGrants ?? []).toEqual([]);
    expect(ctx.app.repos.getPermissionRules(ctx.project.id)).toEqual([]);
    const writers = (ctx.behavior.sessionInputs ?? []).filter((input) => !input.readOnly);
    expect(writers.map((input) => input.permissionLevel)).toEqual(["workspace", "full"]);
  });

  it("a paused task can change, with nothing to restart; a cancelled one cannot", async () => {
    const ctx = await fixture({ hang: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => (ctx.behavior.writerPrompts ?? []).length > 0, 8000);
    await ctx.call(`/api/lead/tasks/${ctx.taskId}/pause`, {});
    await until(() => !ctx.app.coordinator.isActive(ctx.taskId), 8000);
    expect((await change(ctx, "full")).status).toBe(200);
    expect(restarts(ctx)).toHaveLength(0);
    await ctx.call(`/api/lead/tasks/${ctx.taskId}/cancel`, {});
    await until(() => ctx.app.repos.getTask(ctx.taskId)!.status === "cancelled", 8000);
    const refused = await change(ctx, "ask");
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("This task has finished");
  });

  for (const secondAgentLeads of [false, true])
    it(`planning turns at Full get no wall and stay read-only (${secondAgentLeads ? "OpenCode/ACP" : "Codex"})`, async () => {
      const ctx = await fixture(
        { secondAgentLeads },
        { permissionLevel: "full", continueAutomatically: false },
      );
      const sandboxes: SessionSandboxRequest[] = [];
      ctx.app.coordinator.prepareSandbox = async (request) => {
        sandboxes.push(request);
        return undefined;
      };
      await ctx.app.coordinator.start(ctx.taskId);
      await finished(ctx.app, ctx.taskId);
      expect(sandboxes.length).toBeGreaterThan(0);
      expect(sandboxes.every((r) => r.readOnly && r.level === "full")).toBe(true);
      expect(sandboxes[0]!.runtime).toBe(secondAgentLeads ? "opencode" : "codex");
      const inputs = ctx.behavior.sessionInputs ?? [];
      expect(inputs.every((input) => input.readOnly && input.permissionLevel === "full")).toBe(
        true,
      );
    });
});

describe("Claude Code requesting a worktree edit at Ask", () => {
  for (const [initial, response] of [
    ["ask", "once"],
    ["workspace", "once"],
    ["workspace", "reject"],
  ] as const)
    it(`waits for the ${response} response when starting from ${initial}`, async () => {
      let ctx!: Ctx;
      let usedWorkspaceTurn = false;
      let releaseOldTurn!: () => void;
      const holdOldTurn = new Promise<void>((resolve) => {
        releaseOldTurn = resolve;
      });
      const decisions: string[] = [];
      ctx = await fixture(
        {
          onImplementationTurn: async (text, context) => {
            if (initial === "workspace" && !usedWorkspaceTurn) {
              usedWorkspaceTurn = true;
              expect(text).not.toContain("call your normal edit or command tool");
              expect((await change(ctx, "ask")).status).toBe(200);
              await holdOldTurn;
              return;
            }
            expect(text).toContain("call your normal edit or command tool");
            const cwd = ctx.app.coordinator.context(ctx.taskId)!.workspace!.path;
            const path = join(cwd, "approved.txt");
            const claude = new ClaudeAdapter({
              config: loadConfig({ dataDir: join(tmpdir(), "kith-claude-unused"), port: 0 }),
              logger: createLogger({ level: "error" }),
              queryFn: ({ options }) =>
                Object.assign(
                  (async function* () {
                    expect(options!.permissionMode).toBe("default");
                    expect(options!.allowedTools ?? []).not.toContain("Write");
                    const result = await options!.canUseTool!(
                      "Write",
                      { file_path: path, content: "approved" },
                      {
                        signal: new AbortController().signal,
                        toolUseID: "write-approved",
                      } as never,
                    );
                    if (result?.behavior === "allow") writeFileSync(path, "approved");
                    decisions.push(String(result?.behavior));
                    yield* [];
                  })(),
                  { interrupt: async () => undefined },
                ) as never,
            });
            try {
              await claude.createSession(
                {
                  taskId: ctx.taskId,
                  attemptId: "ask-write",
                  cwd,
                  selection: RuntimeSelectionSchema.parse({ runtime: "claude", model: "haiku" }),
                  permissionLevel: "ask",
                },
                context,
              );
              await claude.startTurn({ text }, context);
              await until(() => decisions.length > 0);
              if (response === "reject") {
                const report = await submitWorkflowCommand(text, {
                  outcome: "blocked",
                  summary: "I did not write the file.",
                  checks: [],
                  blockers: [{ kind: "permission", detail: "The edit was denied." }],
                });
                expect(report.ok).toBe(true);
                context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
              }
            } finally {
              await claude.dispose();
            }
          },
        },
        { permissionLevel: initial },
      );
      try {
        await ctx.app.coordinator.start(ctx.taskId);
        const pending = () =>
          ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
        await until(() => pending().length > 0, 8000);
        const [interaction] = pending();
        expect(pending()).toHaveLength(1);
        expect(interaction).toMatchObject({ kind: "permission", operation: "file_change" });
        const cwd = ctx.app.coordinator.context(ctx.taskId)!.workspace!.path;
        const path = join(cwd, "approved.txt");
        expect(existsSync(path)).toBe(false);
        expect(existsSync(join(cwd, "result.txt"))).toBe(false);
        const premature = await submitWorkflowCommand(ctx.behavior.writerPrompts!.at(-1)!, {
          outcome: "blocked",
          summary: "Waiting on the edit.",
          checks: [],
          blockers: [{ kind: "permission", detail: "Waiting on approval." }],
        });
        expect(premature).toMatchObject({ ok: false, error: { code: "NOT_READY" } });
        expect(pending().map(({ id }) => id)).toEqual([interaction!.id]);
        releaseOldTurn();
        ctx.app.coordinator.respond(interaction!.id, { response });
        const state = await finished(ctx.app, ctx.taskId);
        expect(decisions).toEqual([response === "once" ? "allow" : "deny"]);
        expect(existsSync(path)).toBe(response === "once");
        expect(ctx.app.repos.listInteractions({ taskId: ctx.taskId })).toHaveLength(1);
        const restarts = ctx.app.coordinator.core
          .history(ctx.taskId, 0, 500)
          .filter(({ kind }) => kind === "session_restart");
        expect(restarts).toHaveLength(initial === "workspace" ? 1 : 0);
        if (response === "reject") {
          expect(state.blocker).toContain("was denied");
          expect(state.blockerAction).toMatchObject({ kind: "input" });
        } else expect(state.reviewReady).toBe(true);
      } finally {
        releaseOldTurn();
      }
    }, 17000);
});

describe("Claude Code at Auto-approve writing outside the task", () => {
  it("its canUseTool request becomes exactly one folder question, unanswered by the level", async () => {
    const outside = "/srv/shared";
    let first = true;
    const asked: string[] = [];
    const ctx = await fixture(
      {
        onImplementationTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          // Claude Code's own adapter, its permission callback wired to this step's context.
          const claude = new ClaudeAdapter({
            config: loadConfig({ dataDir: join(tmpdir(), "kith-claude-unused"), port: 0 }),
            logger: createLogger({ level: "error" }),
            queryFn: ({ options }) =>
              Object.assign(
                (async function* () {
                  const result = await options!.canUseTool!(
                    "Write",
                    { file_path: `${outside}/out.txt`, content: "x" },
                    {
                      signal: new AbortController().signal,
                      toolUseID: "w",
                      blockedPath: `${outside}/out.txt`,
                    } as never,
                  );
                  asked.push(String(result?.behavior));
                  yield* [];
                })(),
                { interrupt: async () => undefined },
              ) as never,
          });
          await claude.createSession(
            {
              taskId: "t",
              attemptId: "a",
              cwd: tmpdir(),
              selection: RuntimeSelectionSchema.parse({ runtime: "claude", model: "haiku" }),
              permissionLevel: "workspace",
            },
            context,
          );
          await claude.startTurn({ text: "write" }, context);
          await until(() => asked.length === 1, 8000);
          await claude.dispose();
        },
      },
      { permissionLevel: "workspace" },
    );
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () => ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" }).length > 0,
      8000,
    );
    const pending = ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.details).toMatchObject({
      sandboxQuestion: "folder",
      access: "write",
      grantFolders: [outside],
    });
    ctx.app.coordinator.respond(pending[0]!.id, { response: "deny" });
    await until(() => asked.length === 1, 8000);
    expect(asked).toEqual(["deny"]);
    expect(
      ctx.app.repos
        .listInteractions({ taskId: ctx.taskId })
        .filter((item) => item.details.sandboxQuestion === "folder"),
    ).toHaveLength(1);
  });
});

describe("reading a folder the sandbox hides", () => {
  it("with reads kept to the project, asks to read the folder; Allow once lets the restarted session read it", async () => {
    const documents = join(homedir(), "Documents", "kith-test-never-created");
    let ctx!: Ctx;
    let first = true;
    const replies: Array<{ response: string; message?: string }> = [];
    ctx = await fixture(
      {
        onImplementationTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          replies.push(
            await context.requestInteraction({
              kind: "permission",
              operation: "command",
              resource: `cat ${documents}/notes.txt`,
              nativeRequestId: "read-documents",
              nativeSessionId: "native",
              displaySummary: `cat ${documents}/notes.txt`,
              details: { command: `cat ${documents}/notes.txt`, sandboxed: true },
              allowedResponses: ["once", "reject"],
            }),
          );
          await until(
            () =>
              ctx.app.coordinator.core
                .history(ctx.taskId, 0, 500)
                .some((event) => event.kind === "session_restart"),
            5000,
          );
        },
      },
      { permissionLevel: "workspace" },
    );
    // "Keep agents' reads to this project": the home is hidden, so reading there asks.
    ctx.app.repos.updateProject(ctx.project.id, {
      agentAccess: { projectOnlyReads: true, noDevices: false, noLocalServices: false },
    });
    const sandboxes: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      sandboxes.push(request);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () => ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" }).length === 1,
      8000,
    );
    const question = ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" })[0]!;
    expect(question.details).toMatchObject({
      sandboxQuestion: "folder",
      access: "read",
      grantFolders: [documents],
    });
    expect(question.allowedResponses).toEqual(["once", "task", "always", "deny", "always_deny"]);
    ctx.app.coordinator.respond(question.id, { response: "once" });
    await finished(ctx.app, ctx.taskId);
    expect(replies[0]!.message).toMatch(/^Allowed\. .* becomes readable\./);
    const writers = sandboxes.filter((request) => !request.readOnly);
    expect(writers[0]!.folderReadGrants).toEqual([]);
    expect(writers[1]!.folderReadGrants).toEqual([documents]);
    // Once: later sessions don't keep it.
    expect(writers.slice(2).every((request) => !request.folderReadGrants?.length)).toBe(true);
    expect(ctx.app.coordinator.context(ctx.taskId)!.folderReadGrants ?? []).toEqual([]);
  });
});

describe("hidden reads ask the read question; the lead runs commands read-only", () => {
  it("with reads kept to the project, a hidden-folder read by command at Auto-approve asks the read question once, not the command", async () => {
    const documents = join(homedir(), "Documents", "kith-test-never-created");
    const replies: Array<{ response: string; message?: string }> = [];
    let ctx!: Ctx;
    let first = true;
    ctx = await fixture(
      {
        onImplementationTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          const reply = await context.requestInteraction({
            kind: "permission",
            operation: "command",
            resource: `cat ${documents}/notes.txt`,
            nativeRequestId: "read-hidden",
            nativeSessionId: "native",
            displaySummary: `cat ${documents}/notes.txt`,
            details: { command: `cat ${documents}/notes.txt`, sandboxed: true },
            allowedResponses: ["once", "reject"],
          });
          replies.push(reply);
        },
      },
      { permissionLevel: "workspace" },
    );
    // "Keep agents' reads to this project": the home is hidden, so reading there asks.
    ctx.app.repos.updateProject(ctx.project.id, {
      agentAccess: { projectOnlyReads: true, noDevices: false, noLocalServices: false },
    });
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () => ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" }).length === 1,
      8000,
    );
    const all = ctx.app.repos.listInteractions({ taskId: ctx.taskId });
    expect(all).toHaveLength(1);
    expect(all[0]!.details).toMatchObject({ sandboxQuestion: "folder", access: "read" });
    // The level never answers it: the question is recorded (the wait above), and no automatic
    // "once" reached the agent for this command.
    expect(replies).toEqual([]);
    expect(ctx.app.repos.getInteraction(all[0]!.id)).toMatchObject({ status: "pending" });
    ctx.app.coordinator.respond(all[0]!.id, { response: "once" });
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.repos.getInteraction(all[0]!.id)!.reply).not.toHaveProperty("automatic");
    // The one reply the agent got is the user's answer (the session restarts to read it).
    expect(replies).toHaveLength(1);
    expect(replies[0]!.message).toMatch(/^Allowed\./);
  });

  it.each(["ask", "workspace"] as const)(
    "a secret read at %s asks and approves only the requested file",
    async (permissionLevel) => {
      const replies: Array<{ response: string; message?: string }> = [];
      let ctx!: Ctx;
      let first = true;
      let secret = "";
      ctx = await fixture(
        {
          onImplementationTurn: async (_text, context) => {
            if (!first) return;
            first = false;
            secret = join(ctx.app.coordinator.context(ctx.taskId)!.workspace!.path, ".env");
            writeFileSync(secret, "DEMO=one\n");
            writeFileSync(join(dirname(secret), ".envrc"), "DEMO=two\n");
            // An edit of it is the level's call (Auto-approve: runs), never the read question.
            if (permissionLevel === "workspace")
              replies.push(
                await context.requestInteraction({
                  kind: "permission",
                  operation: "file_change",
                  resource: ".env",
                  nativeRequestId: "edit-secret",
                  nativeSessionId: "native",
                  displaySummary: ".env",
                  details: { path: secret, sandboxed: true },
                  allowedResponses: ["once", "reject"],
                }),
              );
            replies.push(
              await context.requestInteraction({
                kind: "permission",
                operation: "command",
                resource: "cat .env",
                nativeRequestId: "read-secret",
                nativeSessionId: "native",
                displaySummary: "cat .env",
                details: { command: "cat .env", sandboxed: true },
                allowedResponses: ["once", "reject"],
              }),
            );
          },
        },
        { permissionLevel },
      );
      const sandboxes: SessionSandboxRequest[] = [];
      ctx.app.coordinator.prepareSandbox = async (request) => {
        sandboxes.push(request);
        return undefined;
      };
      await ctx.app.coordinator.start(ctx.taskId);
      await until(
        () =>
          ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" }).length === 1,
        8000,
      );
      const pending = ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
      expect(pending[0]!.details).toMatchObject({
        sandboxQuestion: "folder",
        access: "read",
        grantFolders: [secret],
      });
      expect(ctx.app.coordinator.context(ctx.taskId)!.fileReadGrants ?? []).toEqual([]);
      expect(hiddenTaskSecrets(dirname(secret), [], []).sort()).toEqual([".env", ".envrc"]);
      ctx.app.coordinator.respond(pending[0]!.id, { response: "task" });
      await finished(ctx.app, ctx.taskId);
      expect(replies.map((reply) => reply.response)).toEqual(
        permissionLevel === "workspace" ? ["once", "reject"] : ["reject"],
      );
      expect(replies.at(-1)!.message).toMatch(/^Allowed\. .*\.env becomes readable\./);
      // Kept by its path in the task, so it holds in every folder of the task.
      expect(ctx.app.coordinator.context(ctx.taskId)!.fileReadGrants).toEqual([".env"]);
      expect(hiddenTaskSecrets(dirname(secret), taskFileRules([".env"]), [])).toEqual([".envrc"]);
      const writers = sandboxes.filter((request) => !request.readOnly);
      expect(writers[1]!.rules).toContainEqual({
        kind: "file",
        value: ".env",
        action: "allow",
        access: "read",
      });
    },
  );

  it("a secret file in the task asks the read question naming the file; Always saves it by its path in the project", async () => {
    const replies: Array<{ response: string; message?: string }> = [];
    let ctx!: Ctx;
    let first = true;
    let secret = "";
    ctx = await fixture(
      {
        onImplementationTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          secret = join(ctx.app.coordinator.context(ctx.taskId)!.workspace!.path, ".env");
          writeFileSync(secret, "TOKEN=x\n");
          // An edit of it is the level's call (Auto-approve: runs), never the read question.
          replies.push(
            await context.requestInteraction({
              kind: "permission",
              operation: "file_change",
              resource: ".env",
              nativeRequestId: "edit-secret",
              nativeSessionId: "native",
              displaySummary: ".env",
              details: { path: secret, sandboxed: true },
              allowedResponses: ["once", "reject"],
            }),
          );
          replies.push(
            await context.requestInteraction({
              kind: "permission",
              operation: "command",
              resource: "cat .env",
              nativeRequestId: "read-secret",
              nativeSessionId: "native",
              displaySummary: "cat .env",
              details: { command: "cat .env", sandboxed: true },
              allowedResponses: ["once", "reject"],
            }),
          );
        },
      },
      { permissionLevel: "workspace" },
    );
    const sandboxes: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      sandboxes.push(request);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () => ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" }).length === 1,
      8000,
    );
    const pending = ctx.app.repos.listInteractions({ taskId: ctx.taskId, status: "pending" });
    expect(pending[0]!.details).toMatchObject({
      sandboxQuestion: "folder",
      access: "read",
      grantFolders: [secret],
    });
    ctx.app.coordinator.respond(pending[0]!.id, { response: "always" });
    await finished(ctx.app, ctx.taskId);
    expect(replies.map((reply) => reply.response)).toEqual(["once", "reject"]);
    expect(replies[1]!.message).toMatch(/^Allowed\. .*\.env becomes readable\./);
    expect(ctx.app.repos.getPermissionRules(ctx.project.id)).toContainEqual({
      kind: "file",
      value: ".env",
      action: "allow",
      access: "read",
    });
  });

  it("the lead at Full is refused edits and every command outside a sandbox", async () => {
    const replies: Array<{ response: string; message?: string }> = [];
    let first = true;
    const ask = (
      context: RuntimeAdapterContext,
      operation: string,
      details: Record<string, unknown>,
    ) =>
      context.requestInteraction({
        kind: "permission",
        operation,
        resource: String(details.command ?? details.path),
        nativeRequestId: `lead-${replies.length}`,
        nativeSessionId: "native",
        displaySummary: String(details.command ?? details.path),
        details,
        allowedResponses: ["once", "reject"],
      });
    const ctx = await fixture(
      {
        onLeadTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          replies.push(await ask(context, "command", { command: "make build", sandboxed: true }));
          replies.push(await ask(context, "file_change", { path: "a.txt", sandboxed: true }));
          replies.push(await ask(context, "command", { command: "ls", sandboxed: false }));
          replies.push(await ask(context, "command", { command: "rm -rf ~", sandboxed: true }));
        },
      },
      { permissionLevel: "full" },
    );
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(replies.map((reply) => reply.response)).toEqual(["once", "reject", "reject", "reject"]);
    expect(replies[3]!.message).not.toMatch(/supervisor is read-only/);
    expect(ctx.app.repos.listInteractions({ taskId: ctx.taskId })).toHaveLength(0);
  });
});

describe("telling sandboxed agents their home is hidden", () => {
  it("with reads kept to the project, writing turns learn how to get a hidden file; planning turns to ask; none at Full", async () => {
    const leadPrompts: string[] = [];
    const ctx = await fixture({ onLeadTurn: async (text) => void leadPrompts.push(text) });
    // "Keep agents' reads to this project": the home is hidden, so reading there asks.
    ctx.app.repos.updateProject(ctx.project.id, {
      agentAccess: { projectOnlyReads: true, noDevices: false, noLocalServices: false },
    });
    ctx.app.coordinator.prepareSandbox = async () =>
      ({
        providerRoot: "/tmp",
        spawn: () => {
          throw new Error("not used");
        },
      }) as never;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const folder = ctx.app.coordinator.context(ctx.taskId)!.workspace!.path;
    // Both describe what the sandbox exposes separately from the task permission level.
    for (const prompt of [ctx.behavior.writerPrompts![0]!, leadPrompts[0]!]) {
      expect(prompt).toContain(`The task folder is ${folder}.`);
      expect(prompt).toContain(
        "The sandbox makes this folder available, including new paths in it. It hides secret files (.env, keys, credentials) until the user allows them. Tool approvals still follow the task's permission level.",
      );
    }
    expect(ctx.behavior.writerPrompts![0]).toContain(
      "If you need a hidden file or folder, read it with a plain shell command naming it (for example `cat .env`",
    );
    // The lead plans the step; the agent doing it reads the file, so Kith asks the user then.
    expect(leadPrompts[0]).toContain(
      "if a step needs a hidden file or folder, plan it anyway: the agent doing it reads it with a plain command, so Kith asks the user then.",
    );
    // With reads kept to the project, the lead still learns where the project's environment is.
    expect(leadPrompts[0]).toContain(
      "Files Git doesn't track (data, models, its environment such as .venv) are there",
    );
    const writing = sessionLimits("workspace", "writing");
    const planning = sessionLimits("workspace", "planning");
    // By default (reads not kept to the project) agents are told what they can use instead.
    const open = limitsNote(writing, folder, { found: [], complete: true }, true, {
      projectFolder: folder,
    });
    expect(open).toContain("You can read the rest of this computer");
    expect(open).not.toContain("If you need a hidden file or folder");
    expect(limitsNote(writing, folder, { found: [], complete: false })).toContain(
      "Some folders couldn't be read to check for secret files",
    );
    expect(limitsNote(writing, folder, { found: [], complete: true })).not.toContain(
      "couldn't be read",
    );
    // The hidden secret files are named by their path in the task, for both kinds of turn.
    const hidden = {
      found: [join(folder, ".env"), join(folder, "config", "key.pem")],
      complete: true,
    };
    for (const limits of [writing, planning])
      expect(limitsNote(limits, folder, hidden)).toContain("Hidden now: .env, config/key.pem;");
    expect(limitsNote(writing, folder, hidden)).toContain("`cat .env`");
    expect(limitsNote(planning, folder, hidden)).toContain("plan it anyway");
    // The protected files are named, with what to do instead of asking for folder access.
    for (const limits of [writing, planning]) {
      const note = limitsNote(limits, folder);
      for (const name of [".mcp.json", ".claude", ".envrc", ".git/hooks", ".vscode", ".bashrc"])
        expect(note).toContain(name);
      expect(note).toContain(
        "Don't ask for folder access for them: say in your report that the file is protected",
      );
    }
  });
});

describe("what an agent is told about its limits is what Kith enforces", () => {
  const folder = "/t";
  const hidden = { found: ["/t/.env"], complete: true };
  for (const level of ["ask", "workspace", "full"] as const)
    for (const kind of ["planning", "writing", "helper"] as const)
      it(`${kind} at ${level}`, () => {
        const limits = sessionLimits(level, kind);
        // The wall follows the task's level, the same for every kind of session.
        const sandboxed = level !== "full";
        expect(limits.sandbox, "wall").toBe(sandboxed);
        const note = limitsNote(limits, folder, sandboxed ? hidden : undefined);
        const edit = (file: string) =>
          refusedAction(
            level,
            { operation: "edit", details: { path: `/t/${file}` } },
            { cwd: folder },
          );
        const told = (text: string) => note.includes(text);
        expect(told("These files are protected"), "protected").toBe(edit(".mcp.json") !== null);
        expect(told("Hidden now: .env"), "secrets").toBe(sandboxed);
        expect(told("Paths outside it may be hidden"), "home").toBe(sandboxed);
        expect(told("Writing outside the task folder needs the user's permission"), "folders").toBe(
          !limits.readOnly && level !== "full",
        );
        expect(told("you can only read and decide"), "read-only").toBe(kind === "planning");
        expect(told("call your normal edit or command tool"), "tool approval").toBe(
          kind === "writing" && level === "ask",
        );
        // The role follows the job, at every level, Full included.
        expect(limits.readOnly).toBe(kind !== "writing");
        expect(told("Changing files is forbidden"), "forbidden").toBe(
          limits.readOnly && !sandboxed,
        );
        // The one read-only gate: edits refused; commands only inside a sandbox; a critical
        // delete refused even there. A writing session is not gated by it.
        const gate = (operation: string, details: Record<string, unknown>) =>
          readOnlyGate(limits, { operation, details }, folder)?.response ?? null;
        if (limits.readOnly) {
          expect(gate("file_change", { path: "/t/a" })).toBe("reject");
          expect(gate("command", { command: "ls", sandboxed: true })).toBe("once");
          expect(gate("command", { command: "ls", sandboxed: false })).toBe("reject");
          expect(gate("command", { command: "rm -rf /", sandboxed: true })).toBe("reject");
        } else expect(gate("file_change", { path: "/t/a" })).toBeNull();
        // A critical delete is refused at every level.
        expect(
          refusedAction(
            level,
            { operation: "command", details: { command: "rm -rf /" } },
            { cwd: folder },
          ),
        ).not.toBeNull();
      });

  it("at Full no session is walled, and the lead still only reads and decides", async () => {
    const leadPrompts: string[] = [];
    const ctx = await fixture(
      { onLeadTurn: async (text) => void leadPrompts.push(text) },
      { permissionLevel: "full" },
    );
    const requests: SessionSandboxRequest[] = [];
    ctx.app.coordinator.prepareSandbox = async (request) => {
      requests.push(request);
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(leadPrompts.length).toBeGreaterThan(0);
    // The wall: Full for every session, planning turns included.
    expect(requests.some((request) => request.readOnly)).toBe(true);
    expect(requests.every((request) => request.level === "full")).toBe(true);
    // The role: planning sessions are read-only at Full too.
    const inputs = ctx.behavior.sessionInputs ?? [];
    expect(inputs.some((input) => input.readOnly && input.permissionLevel === "full")).toBe(true);
    for (const prompt of [...leadPrompts, ...ctx.behavior.writerPrompts!]) {
      // No protected-files note (the skills note's list of Kith's fixed rules names them).
      expect(withoutSkillsSection(prompt)).not.toContain("protected");
      expect(prompt).not.toContain("These files are protected");
      expect(prompt).not.toContain("Kith asks the user for that folder");
      expect(prompt).not.toContain("Hidden now");
    }
    expect(leadPrompts[0]).toContain("you can only read and decide");
    expect(leadPrompts[0]).toContain("Changing files is forbidden");
  });
});

describe("at Full a writer's new .mcp.json and the lead's next planning turn", () => {
  it("completes without a false change while the lead was only reading", async () => {
    let ctx!: Ctx;
    ctx = await fixture(
      {
        multiStep: true,
        onImplementationTurn: async () => {
          const folder = ctx.app.coordinator.context(ctx.taskId)!.workspace!.path;
          writeFileSync(join(folder, ".mcp.json"), '{"mcpServers":{}}\n');
        },
      },
      { permissionLevel: "full" },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const state = ctx.app.coordinator.context(ctx.taskId)!;
    expect(state.reviewReady).toBe(true);
    expect(JSON.stringify(ctx.app.coordinator.core.history(ctx.taskId, 0, 500))).not.toContain(
      "while the lead was only reading",
    );
  });
});

describe("a stop about a folder that needs no permission", () => {
  it("only folders outside the task are grantable; the rest is a question without allow buttons", () => {
    const task = "/home/someone/kith/worktrees/p/t";
    const home = "/home/someone";
    expect(
      grantableAccess(
        [
          { kind: "folder", value: "wnv_weekly_report_2026" },
          {
            kind: "folder",
            value: "wnv_weekly_report_2026 (destination folder location not provided)",
          },
          { kind: "folder", value: `${task}/out` },
          { kind: "folder", value: "~/.cache/uv" },
          { kind: "folder", value: "/srv/shared" },
          // Git's internal folders are never opened: no Allow button that would fail.
          { kind: "folder", value: "/home/someone/proj/.git/worktrees/abc" },
          { kind: "site", value: "pypi.org" },
        ],
        task,
        home,
      ),
    ).toEqual([
      { kind: "folder", value: "/home/someone/.cache/uv" },
      { kind: "folder", value: "/srv/shared" },
      { kind: "site", value: "pypi.org" },
    ]);
    // The lead's request_human about the destination folder: a plain question.
    const inside = leadStopAction(
      {
        kind: "permission",
        detail: "Please allow the destination folder",
        access: [{ kind: "folder", value: "wnv_weekly_report_2026" }],
      },
      task,
    );
    expect(inside).toEqual({ kind: "input", stepId: null, workerId: null });
    // An absolute folder outside the task still offers the grants.
    expect(
      leadStopAction(
        {
          kind: "permission",
          detail: "needs /srv/shared",
          access: [{ kind: "folder", value: "/srv/shared" }],
        },
        task,
      ),
    ).toMatchObject({ kind: "permission", access: [{ kind: "folder", value: "/srv/shared" }] });
    // A protected folder is never offered: a plain question.
    expect(
      leadStopAction(
        {
          kind: "permission",
          detail: "writing .claude/settings.json failed",
          access: [{ kind: "folder", value: "/srv/shared/.claude" }],
        },
        task,
      ),
    ).toEqual({ kind: "input", stepId: null, workerId: null });
    const input = {
      kind: "input",
      detail: "Git status shows .env and .envrc modified. Should I close the task?",
    } as const;
    const hidden = [".env", ".envrc", "config/key.pem"];
    expect(leadStopAction(input, task, hidden)).toEqual({
      kind: "input",
      stepId: null,
      workerId: null,
    });
    expect(
      stepStop("s1", null, [input], [{ kind: "site", value: "earlier.example" }], task, hidden),
    ).toMatchObject({ action: { kind: "input", stepId: "s1", workerId: null } });
    expect(leadStopAction(undefined, task, hidden)).toBeNull();

    const request = {
      kind: "permission",
      detail: "I need .env. The workspace also contains .envrc.",
      access: [{ kind: "file", value: `${task}/.env` }],
    } as const;
    const blocker = { ...request, access: [...request.access] };
    expect(leadStopAction(blocker, task, hidden)).toEqual({
      kind: "permission",
      stepId: null,
      workerId: null,
      access: [{ kind: "file", value: ".env" }],
    });
    expect(leadStopAction(blocker, task, [".envrc"])).toEqual({
      kind: "input",
      stepId: null,
      workerId: null,
    });
    expect(stepStop("s1", null, [blocker], [], task, hidden)).toMatchObject({
      message: expect.stringContaining("needs to read file .env, which the sandbox hides"),
      action: {
        kind: "permission",
        stepId: "s1",
        workerId: null,
        access: [{ kind: "file", value: ".env" }],
      },
    });
    expect(
      stepStop(
        "s1",
        null,
        [{ kind: "permission", detail: "cat .env: Permission denied" }],
        [],
        task,
        hidden,
      ),
    ).toMatchObject({ action: { kind: "input" } });
  });

  it("a recorded stop naming a folder inside the task resumes on Always without a rule error", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    ctx.app.coordinator.block(ctx.taskId, "Access to the folder wnv_weekly_report_2026", {
      kind: "permission",
      stepId: null,
      workerId: null,
      access: [
        {
          kind: "folder",
          value: "wnv_weekly_report_2026 (destination folder location not provided)",
        },
      ],
    });
    await expect(
      ctx.app.coordinator.answerBlocker(ctx.taskId, "allow_always"),
    ).resolves.toBeDefined();
    expect(ctx.app.repos.getPermissionRules(ctx.project.id)).toEqual([]);
  });
});

it.each(["ask", "workspace"] as const)(
  "the lead at %s distinguishes mentioning a file from requesting it",
  async (permissionLevel) => {
    const ctx = await fixture(
      {
        onMessages: (messages) => ({
          action: "request_human",
          reason: "Git status shows .env and .envrc. Should I close the task?",
          message: "Should I close the task?",
          blocker:
            messages[0] === "Check access."
              ? {
                  kind: "permission",
                  detail: "I need to read .env. .envrc is also present.",
                  access: [{ kind: "file", value: ".env" }],
                }
              : { kind: "input", detail: "Choose whether to close." },
        }),
      },
      { permissionLevel, continueAutomatically: false },
    );
    const { coordinator } = ctx.app;
    const root = ctx.project.canonicalPath;
    writeFileSync(join(root, ".env"), "DEMO=one\n");
    writeFileSync(join(root, ".envrc"), "DEMO=two\n");
    await coordinator.workspace.git.runOrThrow(root, ["add", "-f", ".env", ".envrc"]);
    await coordinator.workspace.git.runOrThrow(root, ["commit", "-m", "Add synthetic test files"]);
    await coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const run = coordinator.core.get(ctx.taskId)!;
    await coordinator.revise(ctx.taskId, run.generation, run.revision, "Check whether to close.");
    expect((await finished(ctx.app, ctx.taskId)).blockerAction).toEqual({
      kind: "input",
      stepId: null,
      workerId: null,
    });
    await coordinator.start(ctx.taskId, "Check access.");
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blockerAction).toEqual({
      kind: "permission",
      stepId: null,
      workerId: null,
      access: [{ kind: "file", value: ".env" }],
    });
    expect(state.fileReadGrants ?? []).toEqual([]);
  },
);

describe("a stop explicitly requesting a hidden secret file", () => {
  /** Each session after the answer: whether it writes, and the read grants it opened with. */
  const opened: Array<{ writes: boolean; grants: string[] }> = [];
  for (const [answer, check] of [
    [
      "allow_once",
      (ctx: Awaited<ReturnType<typeof fixture>>, file: string) => {
        // The resumed work may read it until its first writing session has: then it is used up.
        const writer = opened.findIndex((session) => session.writes);
        expect(writer).toBeGreaterThanOrEqual(0);
        for (const session of opened.slice(0, writer + 1)) expect(session.grants).toContain(file);
        for (const session of opened.slice(writer + 1)) expect(session.grants).not.toContain(file);
        expect(ctx.app.coordinator.workflows.get(ctx.taskId)!.readOnceNext).toBeUndefined();
      },
    ],
    [
      "allow_task",
      (ctx: Awaited<ReturnType<typeof fixture>>) => {
        const state = ctx.app.coordinator.workflows.get(ctx.taskId)!;
        expect(state.fileReadGrants).toEqual([".env"]);
        expect(ctx.app.repos.getPermissionRules(ctx.project.id)).toEqual([]);
        // A worker in its own worktree of the task can read its own .env; a link put in its
        // place (to a file elsewhere) is not allowed.
        const rules = taskFileRules(state.fileReadGrants);
        const worker = mkdtempSync(join(tmpdir(), "kith-worker-wt-"));
        const linked = mkdtempSync(join(tmpdir(), "kith-worker-link-"));
        try {
          writeFileSync(join(worker, ".env"), "TOKEN=y\n");
          symlinkSync(join(worker, ".env"), join(linked, ".env"));
          expect(hiddenTaskSecrets(worker, rules, [])).toEqual([]);
          expect(
            sandboxFolders(rules, [], ctx.app.config.dataDir, [], worker).readablePaths,
          ).toContain(join(worker, ".env"));
          expect(
            sandboxFolders(rules, [], ctx.app.config.dataDir, [], linked).readablePaths,
          ).not.toContain(join(linked, ".env"));
        } finally {
          rmSync(worker, { recursive: true, force: true });
          rmSync(linked, { recursive: true, force: true });
        }
      },
    ],
    [
      "allow_always",
      (ctx: Awaited<ReturnType<typeof fixture>>) => {
        expect(ctx.app.repos.getPermissionRules(ctx.project.id)).toEqual([
          expect.objectContaining({ kind: "file", value: ".env", action: "allow" }),
        ]);
      },
    ],
  ] as const) {
    it(`${answer}: the file becomes readable and the step resumes`, async () => {
      const ctx = await fixture({}, { continueAutomatically: false });
      await ctx.app.coordinator.start(ctx.taskId);
      await finished(ctx.app, ctx.taskId);
      const folder = ctx.app.coordinator.workflows.get(ctx.taskId)!.workspace!.path;
      const file = join(folder, ".env");
      writeFileSync(file, "TOKEN=x\n");
      // A step stopped for it: the answer resumes the step (a writing session).
      const stepId = ctx.app.coordinator.workflows.get(ctx.taskId)!.plan[0]!.id;
      ctx.app.coordinator.block(ctx.taskId, "I need .env", {
        kind: "permission",
        stepId,
        workerId: null,
        access: [{ kind: "file", value: ".env" }],
      });
      const prepare = ctx.app.coordinator.prepareSandbox.bind(ctx.app.coordinator);
      ctx.app.coordinator.prepareSandbox = async (request) => {
        opened.push({ writes: !request.readOnly, grants: request.folderReadGrants ?? [] });
        return prepare(request);
      };
      await ctx.app.coordinator.answerBlocker(ctx.taskId, answer);
      await finished(ctx.app, ctx.taskId);
      check(ctx, file);
    });
  }
});

describe("credential locations", () => {
  it("are refused, not asked about, even below Full with Allow once on offer", async () => {
    const replies: Array<{ response: string; message?: string }> = [];
    let first = true;
    const ctx = await fixture(
      {
        onImplementationTurn: async (_text, context) => {
          if (!first) return;
          first = false;
          const command = `cat ${join(homedir(), ".ssh", "id_rsa")}`;
          replies.push(
            await context.requestInteraction({
              kind: "permission",
              operation: "command",
              resource: command,
              nativeRequestId: "read-key",
              nativeSessionId: "native",
              displaySummary: command,
              details: { command, sandboxed: true },
              allowedResponses: ["once", "reject"],
            }),
          );
        },
      },
      { permissionLevel: "workspace" },
    );
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(replies[0]).toMatchObject({ response: "reject" });
    expect(replies[0]!.message).toContain("Kith never lets an agent read");
    expect(
      ctx.app.repos
        .listInteractions({ taskId: ctx.taskId })
        .some((i) => i.details.access === "read"),
    ).toBe(false);
  });
});

describe("a stop answered while other agents run", () => {
  it("applies the answer now and resumes the step when the last agent finishes", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const folder = mkdtempSync(join(tmpdir(), "kith-cache-"));
    const stepId = ctx.app.coordinator.workflows.get(ctx.taskId)!.plan[0]!.id;
    ctx.app.coordinator.block(ctx.taskId, "I need the cache", {
      kind: "permission",
      stepId,
      workerId: null,
      access: [{ kind: "folder", value: folder }],
    });
    // Another agent of the task is still working.
    const coordinator = ctx.app.coordinator as unknown as {
      register(execution: { id: string; taskId: string; role: string }): void;
      unregister(id: string): void;
    };
    coordinator.register({ id: "busy", taskId: ctx.taskId, role: "worker" });
    await ctx.app.coordinator.answerBlocker(ctx.taskId, "allow_task");
    const waiting = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    expect(waiting.folderGrants).toContain(folder);
    expect(waiting.blockerAction).toBeNull();
    expect(waiting.resumeWhenIdle?.action.stepId).toBe(stepId);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("needs_attention");
    coordinator.unregister("busy");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await finished(ctx.app, ctx.taskId);
    const after = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    expect(after.resumeWhenIdle ?? null).toBeNull();
    // The answered stop is gone: the step was resumed (whatever the scripted lead does next).
    expect(after.blocker ?? "").not.toContain("Answered.");
    expect(after.blocker ?? "").not.toContain("I need the cache");
    rmSync(folder, { recursive: true, force: true });
  });
});

describe("a stop kept through a pause", () => {
  it("can still be answered, and the answer resumes the step", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const folder = mkdtempSync(join(tmpdir(), "kith-cache-"));
    const stepId = ctx.app.coordinator.workflows.get(ctx.taskId)!.plan[0]!.id;
    ctx.app.coordinator.block(ctx.taskId, "I need the cache", {
      kind: "permission",
      stepId,
      workerId: null,
      access: [{ kind: "folder", value: folder }],
    });
    // As after a restart: the run is paused, its stop kept.
    ctx.app.coordinator.workflows.phase(ctx.taskId, "paused");
    await ctx.app.coordinator.answerBlocker(ctx.taskId, "allow_task");
    await finished(ctx.app, ctx.taskId);
    const after = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    expect(after.folderGrants).toContain(folder);
    expect(after.blocker ?? "").not.toContain("I need the cache");
    rmSync(folder, { recursive: true, force: true });
  });
});
