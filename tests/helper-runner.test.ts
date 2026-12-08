import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeAdapterContext, SessionStartInput } from "@kith/adapter-contract";
import {
  formatHoldTime,
  type HelperAnswer,
  type HelperQuestion,
  RuntimeSelectionSchema,
} from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { helperPrompt, helperStoppedText } from "../apps/server/src/orchestration/helpers.js";
import type { SessionSandboxRequest } from "../apps/server/src/sandbox/session-preparation.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);

type Turn = { input: SessionStartInput; text: string; context: RuntimeAdapterContext };
const ANSWER: HelperAnswer = {
  status: "answered",
  answer: "The README explains it.",
  sources: ["README.md"],
  confidence: "high",
};
const selection = RuntimeSelectionSchema.parse({ runtime: "codex" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Answers the question through Kith's command channel, then ends the turn. */
async function answer(turn: Turn, value: HelperAnswer = ANSWER) {
  const reply = await submitWorkflowCommand(turn.text, value);
  turn.context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
  return reply;
}

function question(id: string, number: number, extra: Partial<HelperQuestion> = {}) {
  return {
    id,
    number,
    question: `Question ${number}?`,
    agentIndex: 0,
    selection,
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
    ...extra,
  } satisfies HelperQuestion;
}

/** A task whose lead is idle (waiting for plan approval), with helper questions added. */
async function setup(
  helper: (turn: Turn) => Promise<unknown>,
  policy: Record<string, unknown> = {},
) {
  const ctx = await fixture({ helpers: helper }, { continueAutomatically: false, ...policy });
  await ctx.app.coordinator.start(ctx.taskId);
  await finished(ctx.app, ctx.taskId);
  const coordinator = ctx.app.coordinator;
  const sandboxRequests: SessionSandboxRequest[] = [];
  coordinator.prepareSandbox = async (request) => {
    sandboxRequests.push(request);
    return undefined;
  };
  const generation = () => coordinator.core.get(ctx.taskId)!.generation;
  const ask = (...questions: HelperQuestion[]) =>
    coordinator.workflows.mutate(ctx.taskId, generation(), (state) => {
      state.helpers.push(...questions);
    });
  const state = () => coordinator.context(ctx.taskId)!;
  const byId = (id: string) => state().helpers.find((entry) => entry.id === id)!;
  const settled = (id: string) =>
    until(() => !["waiting", "running"].includes(byId(id).status), 8000);
  const helperInputs = () => (ctx.behavior.sessionInputs ?? []).slice(-1)[0]!;
  return { ...ctx, coordinator, sandboxRequests, ask, state, byId, settled, helperInputs };
}

describe("helper sessions", () => {
  it("helper session opens read-only with delegation off", async () => {
    let prompt = "";
    const ctx = await setup(async (turn) => {
      prompt = turn.text;
      await answer(turn);
    });
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    expect(ctx.helperInputs()).toMatchObject({
      readOnly: true,
      managedDelegation: true,
      permissionLevel: "ask",
    });
    expect(ctx.sandboxRequests.at(-1)!.readOnly).toBe(true);
    expect(prompt.split("\n")[0]).toBe("You are a helper agent for Kith. Answer one question.");
    expect(prompt).toContain("You can only read: you cannot and must not change any files.");
    expect(prompt).not.toContain("Changing files is forbidden");
    const kinds = ctx.coordinator.core.history(ctx.taskId, 0, 500).map((event) => event.kind);
    expect(kinds).toEqual(expect.arrayContaining(["helper_started", "helper_finished"]));
  });

  it("a helper gets its skills as text and adds nothing to the asker's folder", async () => {
    let prompt = "";
    const ctx = await setup(async (turn) => {
      prompt = turn.text;
      await answer(turn);
    });
    const skills = ctx.coordinator.skills;
    const id = (name: string) =>
      skills.listGlobal().skills.find((skill) => skill.name === name)!.id;
    skills.snapshotTask(ctx.taskId, ctx.project.id, [
      id("kith-research"),
      id("kith-planning"),
      id("kith-test-first"),
    ]);
    // A worker's folder, its skills already in place.
    const workerDir = mkdtempSync(join(tmpdir(), "kith-helper-worker-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: workerDir });
      await skills.provisionTask(ctx.taskId, workerDir, "worker");
      const names = () =>
        existsSync(join(workerDir, ".agents", "skills"))
          ? readdirSync(join(workerDir, ".agents", "skills")).sort()
          : [];
      const before = names();
      expect(before).toEqual(["kith-test-first"]);
      ctx.ask(
        question("q1", 1, {
          cwd: workerDir,
          askedBy: { role: "worker", workerId: "w1", stepIds: [] },
        }),
      );
      await ctx.coordinator.startHelper(ctx.taskId);
      await ctx.settled("q1");
      expect(prompt).toContain(
        "Skills for this question (how-to guides the user chose). Kith's rules come first",
      );
      expect(prompt).toContain("### kith-research");
      expect(prompt).not.toMatch(/kith-planning|kith-test-first/);
      // Never by path: the asker's copies may be gone when a helper reads them.
      expect(prompt).not.toContain(".agents/skills");
      // The skills come after the question.
      expect(prompt.indexOf("### kith-research")).toBeGreaterThan(prompt.indexOf("Question: "));
      expect(names()).toEqual(before);
    } finally {
      rmSync(workerDir, { recursive: true, force: true });
    }
  });

  it("Watch shows a helper's activity from the task's journal after the live events are trimmed", async () => {
    const ctx = await setup(async (turn) => {
      turn.context.emit({ type: "message.delta", text: "Reading the README.", itemId: "said" });
      await answer(turn);
    });
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    const attemptId = ctx.byId("q1").attemptId!;
    // An entry too large to keep whole is stored truncated: it must not break the view.
    ctx.coordinator.core.recordEvent(
      ctx.taskId,
      ctx.coordinator.core.get(ctx.taskId)!.generation,
      "runtime_event",
      {
        attemptId,
        role: "helper",
        helperId: "q1",
        event: { type: "message.delta", text: "x".repeat(300 * 1024) },
      },
    );
    // The live stream carries each journal entry's id and the same fields.
    const streamed = ctx.app.events
      .listSince(0, { taskId: ctx.taskId }, 5000)
      .filter((entry) => entry.attemptId === attemptId && entry.payload.journalId);
    expect(streamed.length).toBeGreaterThan(0);
    const journalled = await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/helpers/q1/events`)
    ).json();
    for (const entry of streamed) {
      const { agentName: _name, journalId, ...fields } = entry.payload;
      expect(journalled).toContainEqual(
        expect.objectContaining({ id: journalId, payload: fields }),
      );
    }
    ctx.app.events.trim(0);
    expect(ctx.app.events.count()).toBe(0);
    const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/helpers/q1/events`);
    expect(response.status).toBe(200);
    const list = (await response.json()) as Array<{
      attemptId: string;
      payload: { event: { type: string; text?: string } };
    }>;
    expect(list.every((entry) => entry.attemptId === attemptId)).toBe(true);
    expect(list.map((entry) => entry.payload.event.text)).toContain("Reading the README.");
  });

  it("helper session at full keeps edit tools off", async () => {
    let prompt = "";
    const ctx = await setup(
      async (turn) => {
        prompt = turn.text;
        await answer(turn);
      },
      { permissionLevel: "full" },
    );
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    expect(ctx.helperInputs()).toMatchObject({ readOnly: true, managedDelegation: true });
    expect(ctx.helperInputs().sandbox).toBeUndefined();
    expect(prompt).toContain("Changing files is forbidden even if a tool allows it.");
  });

  for (const level of ["ask", "workspace", "full"] as const)
    it(`a helper at ${level} gets the task's wall and stays read-only`, async () => {
      const ctx = await setup(answer, { permissionLevel: level });
      ctx.ask(question("q1", 1));
      await ctx.coordinator.startHelper(ctx.taskId);
      await ctx.settled("q1");
      expect(ctx.sandboxRequests.at(-1)).toMatchObject({ level, readOnly: true });
      expect(ctx.helperInputs()).toMatchObject({ readOnly: true, permissionLevel: level });
    });

  it("a helper at Full is refused every command outside a sandbox", async () => {
    const replies: string[] = [];
    const ctx = await setup(
      async (turn) => {
        const reply = await turn.context.requestInteraction({
          kind: "permission",
          operation: "command",
          resource: "echo x > ~/.bashrc",
          nativeRequestId: "h-cmd",
          nativeSessionId: "native",
          displaySummary: "echo x > ~/.bashrc",
          details: { command: "echo x > ~/.bashrc", sandboxed: false },
          allowedResponses: ["once", "reject"],
        });
        replies.push(reply.response);
        await answer(turn);
      },
      { permissionLevel: "full" },
    );
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    expect(replies).toEqual(["reject"]);
  });

  it("a helper agent in the project workspace is read-only", async () => {
    const ctx = await setup(answer, { workspace: "project" });
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    expect(ctx.state().workspace!.kind).toBe("project");
    expect(ctx.helperInputs().cwd).toBe(ctx.project.canonicalPath);
    expect(ctx.sandboxRequests.at(-1)).toMatchObject({
      worktree: ctx.project.canonicalPath,
      readOnly: true,
    });
    expect(ctx.byId("q1").status).toBe("answered");
  });

  it("answer is recorded", async () => {
    const ctx = await setup(answer);
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    expect(ctx.state().helpers[0]).toMatchObject({
      status: "answered",
      answer: { confidence: "high", sources: ["README.md"] },
    });
    expect(ctx.byId("q1").attemptId).toBeTruthy();
    expect(ctx.byId("q1").endedAt).toBeTruthy();
  });

  it("starts waiting questions oldest first", async () => {
    const order: string[] = [];
    const ctx = await setup(
      async (turn) => {
        order.push(turn.text.match(/Question: (.+)/)![1]!);
        await answer(turn);
      },
      { maxHelperAgents: 1 },
    );
    ctx.ask(question("q2", 2), question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    await ctx.settled("q2");
    expect(order).toEqual(["Question 1?", "Question 2?"]);
  });

  it("step limit asks for a partial answer", async () => {
    let resumedWith = "";
    const ctx = await setup(async (turn) => {
      if (turn.text.startsWith("Stop looking things up")) {
        resumedWith = turn.text;
        await answer(turn, { ...ANSWER, status: "answered" });
        return;
      }
      for (let index = 0; index < 30; index++)
        turn.context.emit({
          type: "tool.started",
          tool: "command",
          callId: `call-${index}`,
          payload: { command: "rg foo" },
        });
    });
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    expect(resumedWith).toContain(
      "Stop looking things up. Answer now with what you have found, and mark it partial.",
    );
    expect(ctx.state().helpers[0]).toMatchObject({ status: "partial" });
    expect(
      ctx.state().helpers[0]!.answer!.answer.startsWith("Partial (stopped after 30 steps): "),
    ).toBe(true);
  });

  it("helper question hits the hang limit and frees its slot", async () => {
    const ctx = await setup(async () => {});
    ctx.coordinator.helperHangMs = () => 300;
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    expect(ctx.state().helpers[0]).toMatchObject({
      status: "failed",
      answer: {
        status: "failed",
        answer: "Helper agent stopped after 1 second without finishing.",
      },
    });
    await until(() => ctx.coordinator.workflows.runningSessions().length === 0);
  });

  it("hang clock does not run while the question waits", async () => {
    const ctx = await setup(async (turn) => {
      await sleep(50);
      await answer(turn);
    });
    ctx.coordinator.helperHangMs = () => 250;
    const limits = ctx.coordinator.slotLimits;
    let full = true;
    ctx.coordinator.slotLimits = () => ({
      ...limits(),
      loginCap: (key) => (full ? 0 : limits().loginCap(key)),
    });
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await sleep(600);
    expect(ctx.byId("q1")).toMatchObject({ status: "waiting" });
    expect(ctx.byId("q1").waitingReason).toContain("account full");
    full = false;
    await ctx.settled("q1");
    expect(ctx.byId("q1")).toMatchObject({ status: "answered", waitingReason: null });
  });

  it("helper working time counts toward the task Timeout", async () => {
    const ctx = await setup(async (turn) => {
      await sleep(400);
      await answer(turn);
    });
    const before = ctx.state().consumedMs;
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    await until(() => !ctx.coordinator.isActive(ctx.taskId));
    expect(ctx.state().consumedMs - before).toBeGreaterThanOrEqual(350);
  });

  it("recover fails running helper and keeps queued", async () => {
    const ctx = await setup(answer);
    ctx.ask(question("q1", 1, { status: "running" }), question("q2", 2));
    ctx.coordinator.recover();
    expect(ctx.byId("q1").answer?.answer).toBe("Kith restarted while this question was running.");
    expect(ctx.byId("q1").status).toBe("failed");
    expect(ctx.byId("q2").status).toBe("waiting");
  });

  it("helper denial is recorded on the question", async () => {
    const ctx = await setup(answer);
    ctx.coordinator.prepareSandbox = async (request) => {
      request.onDenied({ host: "example.com", port: 443, reason: "denied", runtime: "codex" });
      return undefined;
    };
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    const denial = ctx.coordinator.core
      .history(ctx.taskId, 0, 500)
      .find((event) => event.kind === "sandbox_denied");
    expect(denial?.payload).toMatchObject({
      role: "helper",
      helperId: "q1",
      host: "example.com",
    });
  });

  for (const [from, to] of [
    ["full", "ask"],
    ["ask", "full"],
  ] as const)
    it(`a running helper follows a level change from ${from} to ${to}: it starts again under it`, async () => {
      let first = true;
      let ctx!: Awaited<ReturnType<typeof setup>>;
      ctx = await setup(
        async (turn) => {
          if (first) {
            first = false;
            ctx.coordinator.changePermission(ctx.taskId, to);
            return new Promise(() => {});
          }
          await answer(turn);
        },
        { permissionLevel: from },
      );
      ctx.coordinator.permissionRestartMs = 100;
      let pumpedDuringCleanup = false;
      const unsubscribe = ctx.app.events.subscribe((event) => {
        if (event.type !== "process.output" || event.payload.kind !== "helper_finished") return;
        queueMicrotask(() => {
          if (ctx.byId("q1").status !== "waiting") return;
          pumpedDuringCleanup = true;
          void ctx.coordinator.startHelper(ctx.taskId);
        });
      });
      ctx.ask(question("q1", 1));
      try {
        await ctx.coordinator.startHelper(ctx.taskId);
        await until(() => ctx.byId("q1").status === "answered", 8000);
        expect(pumpedDuringCleanup).toBe(true);
      } finally {
        unsubscribe();
      }
      const levels = (ctx.behavior.sessionInputs ?? [])
        .filter((input) => input.readOnly)
        .slice(-2)
        .map((input) => input.permissionLevel);
      expect(levels).toEqual([from, to]);
      const kinds = ctx.coordinator.core.history(ctx.taskId, 0, 500).map((event) => event.kind);
      expect(kinds).toContain("session_restart");
    });
});

describe("helper alongside the task", () => {
  for (const level of ["ask", "full"] as const)
    it(`a concurrent write by the worker that asked does not fail a helper answer, at ${level}`, async () => {
      const ctx = await setup(
        async (turn) => {
          // Another session (the lead, a worker, the user) writes while helper reads.
          writeFileSync(join(turn.input.cwd, "notes.txt"), "written by someone else\n");
          await answer(turn);
        },
        { permissionLevel: level },
      );
      ctx.ask(question("q1", 1));
      await ctx.coordinator.startHelper(ctx.taskId);
      await ctx.settled("q1");
      expect(ctx.byId("q1")).toMatchObject({ status: "answered" });
      const kinds = ctx.coordinator.core.history(ctx.taskId, 0, 500).map((event) => event.kind);
      expect(kinds).not.toContain("workflow_blocked");
    });

  it("helper leaves the run revision alone", async () => {
    const ctx = await setup(answer);
    ctx.ask(question("q1", 1));
    const revision = ctx.coordinator.core.get(ctx.taskId)!.revision;
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q1");
    await until(() => !ctx.coordinator.isActive(ctx.taskId));
    expect(ctx.byId("q1").status).toBe("answered");
    expect(ctx.coordinator.core.get(ctx.taskId)!.revision).toBe(revision);
  });

  it("a question waiting on a full account starts when the other session finishes", async () => {
    const ctx = await setup(answer);
    const limits = ctx.coordinator.slotLimits;
    ctx.coordinator.slotLimits = () => ({ ...limits(), loginCap: () => 1 });
    const store = ctx.coordinator.workflows;
    expect(
      store.claimSlot(
        ctx.taskId,
        "other",
        { accountKey: "codex:default", kind: "agent" },
        { ...limits(), maxLeadWorkerAgents: 5 },
      ).ok,
    ).toBe(true);
    ctx.ask(question("q1", 1));
    await ctx.coordinator.startHelper(ctx.taskId);
    await sleep(300);
    expect(ctx.byId("q1").status).toBe("waiting");
    store.release("other");
    await ctx.settled("q1");
    expect(ctx.byId("q1").status).toBe("answered");
  });

  it("a question that cannot start fails with the reason while the others still start", async () => {
    const ctx = await setup(answer);
    const store = ctx.coordinator.workflows;
    const claim = store.claimSlot.bind(store);
    let thrown = false;
    store.claimSlot = (...args) => {
      if (!thrown) {
        thrown = true;
        throw new Error("disk is full");
      }
      return claim(...args);
    };
    ctx.ask(question("q1", 1), question("q2", 2));
    await ctx.coordinator.startHelper(ctx.taskId);
    await ctx.settled("q2");
    expect(ctx.byId("q1")).toMatchObject({
      status: "failed",
      answer: { answer: "Helper could not start: disk is full" },
    });
    expect(ctx.byId("q2").status).toBe("answered");
    const failure = ctx.coordinator.core
      .history(ctx.taskId, 0, 500)
      .find((event) => event.kind === "helper_start_failed");
    expect(failure?.payload).toMatchObject({ helperId: "q1", message: "disk is full" });
  });

  it("a failure outside the per-question start does not break the pump; the next tick retries", async () => {
    const ctx = await setup(answer);
    const store = ctx.coordinator.workflows;
    const get = store.get.bind(store);
    let armed = false;
    store.get = (taskId) => {
      if (armed) {
        armed = false;
        throw new Error("database busy");
      }
      return get(taskId);
    };
    ctx.ask(question("q1", 1));
    ctx.coordinator.queueHelper(ctx.taskId);
    armed = true;
    const pump = (ctx.coordinator as unknown as { pump(): Promise<void> }).pump.bind(
      ctx.coordinator,
    );
    await until(() => !armed);
    await expect(pump()).resolves.toBeUndefined();
    await ctx.settled("q1");
    expect(ctx.byId("q1").status).toBe("answered");
    const failure = ctx.coordinator.core
      .history(ctx.taskId, 0, 500)
      .find((event) => event.kind === "helper_start_failed");
    expect(failure?.payload).toMatchObject({ helperId: null, message: "database busy" });
  });

  it("waiting questions start after recovery", async () => {
    const ctx = await setup(answer);
    ctx.ask(question("q1", 1));
    ctx.coordinator.recover();
    await ctx.settled("q1");
    expect(ctx.byId("q1").status).toBe("answered");
  });
});

describe("helper slots", () => {
  it("claims a helper slot, reads its kind back and knows it holds it", async () => {
    const ctx = await setup(answer);
    const store = ctx.coordinator.workflows;
    const limits = ctx.coordinator.slotLimits();
    expect(store.holdsSlot("helper-1")).toBe(false);
    const slot = store.claimSlot(
      ctx.taskId,
      "helper-1",
      { accountKey: "codex:default", kind: "helper" },
      limits,
    );
    expect(slot.ok).toBe(true);
    expect(store.holdsSlot("helper-1")).toBe(true);
    expect(store.runningSessions()).toContainEqual({
      taskId: ctx.taskId,
      executionId: "helper-1",
      accountKey: "codex:default",
      kind: "helper",
    });
    store.release("helper-1");
    expect(store.holdsSlot("helper-1")).toBe(false);
  });

  it("says why helper waits", async () => {
    const ctx = await setup(answer);
    const coordinator = ctx.coordinator;
    expect(
      coordinator.waitingText(
        "codex:default",
        { ok: false, reason: "task-helper", running: 4, limit: 4, holders: [] },
        "helper",
      ),
    ).toBe("Waiting: 4 of 4 helper agents of this task are running (Max helper agents)");
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect(
      coordinator.waitingText(
        "codex:default",
        { ok: false, reason: "usage-hold", until },
        "helper",
      ),
    ).toBe(`Waiting: usage limit until ${formatHoldTime(until)}`);
    expect(
      coordinator.waitingText(
        "codex:default",
        { ok: false, reason: "usage-hold", until: null },
        "helper",
      ),
    ).toBe("Waiting: usage limit until you click Resume now");
  });
});

describe("hang message", () => {
  it("names the effective limit: minutes, or seconds under a minute", () => {
    expect(helperStoppedText(20 * 60_000)).toBe(
      "Helper agent stopped after 20 minutes without finishing.",
    );
    expect(helperStoppedText(60_000)).toBe(
      "Helper agent stopped after 1 minute without finishing.",
    );
    expect(helperStoppedText(20_000)).toBe(
      "Helper agent stopped after 20 seconds without finishing.",
    );
  });
});

describe("helper prompt tools", () => {
  const task = { prompt: "Objective" } as Parameters<typeof helperPrompt>[0];
  const q = { question: "Which?" } as Parameters<typeof helperPrompt>[1];
  it("offers read-only commands only to a session with a shell", () => {
    expect(helperPrompt(task, q, "")).toContain("run read-only commands");
    const noShell = helperPrompt(task, q, "", false);
    expect(noShell).not.toContain("run read-only commands");
    expect(noShell).toContain("you have no shell, so do not try to run commands");
  });
});
