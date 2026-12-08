/**
 * Phase 4 hardening: scripted leads with different "personalities" run real tasks through
 * Kith. Whatever the lead does, a task must end in Review or in a clear stop that says why
 * and what to do. It must never sit in an unexplained "needs attention".
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeAdapterContext, SessionStartInput, TurnInput } from "@kith/adapter-contract";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import type { WorkflowState } from "../apps/server/src/orchestration/workflow-store.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";
import { commitOwnWork } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand, withRequest } from "./fixtures/workflow-command.js";

type Personality = "good" | "invalid" | "silent" | "asks-human";
interface Script {
  personality: Personality;
  /** Answer as a schema-checked final message (like Codex) instead of the command channel. */
  schema: boolean;
  /** The lead plans its own "run tests" step, as on the temperature-converter task. */
  verifyStep: boolean;
  prompts: string[];
  schemas: unknown[];
  rejectFirst?: boolean;
  onDecisionOutput?: (raw: string) => void;
}

class ScriptedLead extends FakeAdapter {
  input!: SessionStartInput;
  readonly supportsOutputSchema: boolean;
  constructor(readonly script: Script) {
    super();
    this.supportsOutputSchema = script.schema;
  }
  override async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    this.input = input;
    return super.createSession(input, context);
  }
  override async startTurn(input: TurnInput, context: RuntimeAdapterContext) {
    const { text } = input;
    const done = (message: string) => {
      context.emit({ type: "message.completed", text: message, itemId: "reply" });
      context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
    };
    if (!this.input.readOnly) {
      // Implementation turn: do the step and report.
      writeFileSync(join(this.input.cwd, "result.txt"), "result\n");
      commitOwnWork(this.input.cwd, this.input.developerInstructions);
      const reply = await submitWorkflowCommand(text, {
        outcome: "done",
        summary: "Wrote result.txt",
        checks: [{ command: "cat result.txt", result: "passed" }],
        blockers: [],
      });
      done(reply.ok ? "Reported." : JSON.stringify(reply.error));
      return;
    }
    this.script.prompts.push(text);
    this.script.schemas.push(input.outputSchema ?? null);
    const decision =
      this.script.rejectFirst && this.script.prompts.length === 1
        ? { id: "rejected-first", action: "request_verification", reason: "Please run the checks." }
        : this.decide(text);
    if (!decision) return done("I will think about it.");
    if (this.script.schema) {
      // Like live Codex: unrelated fields filled in (criteria on every answer).
      const noisy = {
        plan: null,
        assignments: null,
        stepId: null,
        assignmentId: null,
        verdict: null,
        criteria: [{ criterion: "Result exists", outcome: "met", evidence: [], reason: "noise" }],
      };
      const raw = JSON.stringify(withRequest(text, { ...noisy, ...decision }));
      if (this.script.rejectFirst) {
        context.emit({ type: "tool.started", tool: "read", callId: "read-docs" });
        context.emit({ type: "tool.completed", tool: "read", callId: "read-docs" });
        context.emit({ type: "message.delta", text: raw.slice(0, 20), itemId: "reply" });
        this.script.onDecisionOutput?.(raw.slice(0, 20));
        context.emit({ type: "message.delta", text: raw.slice(20), itemId: "reply" });
      }
      done(raw);
      this.script.onDecisionOutput?.(raw);
      return;
    }
    const reply = await submitWorkflowCommand(text, decision);
    done(reply.ok ? "Answered." : JSON.stringify(reply.error));
  }
  private decide(text: string): Record<string, unknown> | null {
    const id = `d-${this.script.prompts.length}`;
    const stage = text.match(/CURRENT STAGE: (.+)\./)?.[1];
    const state = JSON.parse(
      text.match(/Persisted workflow: (.+)\nAvailable/)![1]!,
    ) as WorkflowState;
    switch (this.script.personality) {
      case "silent":
        return null;
      case "invalid":
        return { id, action: "request_verification", reason: "Please run the checks." };
      case "asks-human":
        return {
          id,
          action: "request_human",
          reason: "Which file name should the result use?",
          ...(this.script.rejectFirst ? { message: "Which file name should the result use?" } : {}),
          blocker: { kind: "input", detail: "the result's file name" },
        };
      case "good":
        break;
    }
    if (stage === "planning")
      return {
        id,
        action: "propose_work",
        reason: "Small plan.",
        plan: [
          { id: "build", title: "Build result", dependsOn: [], status: "pending", outcome: null },
          ...(this.script.verifyStep
            ? [
                {
                  id: "verify",
                  title: "Run tests and assess",
                  dependsOn: ["build"],
                  status: "pending",
                  outcome: null,
                },
              ]
            : []),
        ],
      };
    if (stage === "choosing how to do the next step") {
      const ready = state.plan.find((step) => step.status === "pending")!;
      return { id, action: "implement_step", reason: "I will do it.", stepId: ready.id };
    }
    if (stage === "checking a finished step") {
      const reported = state.plan.find((step) => step.status === "reported")!;
      return {
        id,
        action: "assess_step",
        reason: "Looks right.",
        stepId: reported.id,
        verdict: "accept",
      };
    }
    if (stage === "assessing completion")
      return {
        id,
        action: "propose_complete",
        reason: "Done.",
        criteria: [
          {
            criterion: "Result exists",
            outcome: "met",
            evidence: ["result.txt"],
            reason: "Written.",
          },
        ],
      };
    throw new Error(`Unexpected stage for a good lead: ${stage}`);
  }
}

const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function run(
  personality: Personality,
  options: {
    schema?: boolean;
    verifyStep?: boolean;
    testCommand?: boolean;
    rejectFirst?: boolean;
  } = {},
) {
  const script: Script = {
    personality,
    schema: !!options.schema,
    verifyStep: !!options.verifyStep,
    prompts: [],
    schemas: [],
    rejectFirst: options.rejectFirst,
  };
  const dir = mkdtempSync(join(tmpdir(), "kith-guided-"));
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
      inventory: { runtimes: [fakeInstallation("codex")], refreshedAt: new Date().toISOString() },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => new ScriptedLead(script),
    },
  );
  apps.push(app);
  app.settings.updateProviders({ enabled: ["codex"] });
  const project = (
    await app.projects.createProject({
      name: "Guided",
      parentDir: join(dir, "projects"),
      slug: "guided",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    })
  ).project;
  if (options.testCommand)
    app.repos.updateProject(project.id, {
      verificationCommands: [
        {
          name: "check",
          kind: "test",
          argv: [process.execPath, "-e", "require('fs').accessSync('result.txt')"],
          cwd: null,
          timeoutMs: 5000,
          required: true,
          enabled: true,
        },
      ],
    });
  const leadId = app.agents.enabled(project.id)[0]!.id;
  const response = await fetch(`http://127.0.0.1:${app.config.port}/api/lead/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      task: {
        projectId: project.id,
        title: "Guided",
        prompt: "Build result",
        acceptanceCriteria: "Result exists",
      },
      policy: { leadAgentId: leadId, continueAutomatically: true },
    }),
  });
  const task = (await response.json()) as { id: string };
  expect(task.id, JSON.stringify(task)).toBeTruthy();
  const streamedDecisions: string[] = [];
  const savedMessages = () => app.coordinator.transcript.list(task.id);
  script.onDecisionOutput = (raw) => {
    if (savedMessages().some(({ text }) => text.includes(raw))) streamedDecisions.push(raw);
  };
  await app.coordinator.start(task.id);
  const start = Date.now();
  while (
    !["awaiting_review", "needs_attention"].includes(app.coordinator.core.get(task.id)!.phase) ||
    app.coordinator.isActive(task.id)
  ) {
    if (Date.now() - start > 15000)
      throw new Error(`Task did not settle: ${app.coordinator.core.get(task.id)!.phase}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return {
    script,
    phase: app.coordinator.core.get(task.id)!.phase,
    state: app.coordinator.context(task.id)!,
    summary: app.repos.getTask(task.id)!.lastResultSummary,
    messages: savedMessages().filter(({ role }) => role === "assistant"),
    streamedDecisions,
    history: app.coordinator.core.history(task.id, 0, 500),
  };
}

describe("guided workflow with scripted leads", () => {
  it("a good lead reaches review without a test command and is never asked to run checks", async () => {
    const result = await run("good");
    expect(result.phase).toBe("awaiting_review");
    expect(result.summary).toBe("Ready for review. Unverified — no test command set.");
    expect(result.state.verification.status).toBe("skipped");
    expect(result.state.criteria[0]?.outcome).toBe("unverified");
    for (const prompt of result.script.prompts)
      expect(prompt).not.toContain("request_verification");
  });

  it("a good lead that plans its own test step still finishes (the temperature-converter case)", async () => {
    const result = await run("good", { verifyStep: true });
    expect(result.phase).toBe("awaiting_review");
    expect(result.state.plan.map((step) => step.status)).toEqual(["completed", "completed"]);
  });

  it("with a test command Kith runs the checks itself and reports them", async () => {
    const result = await run("good", { testCommand: true });
    expect(result.phase).toBe("awaiting_review");
    expect(result.state.verification.status).toBe("passed");
    expect(result.summary).toBe("Ready for review. Independent checks passed.");
  });

  it("answers through a schema offering only the stage's valid actions", async () => {
    const result = await run("good", { schema: true });
    expect(result.phase).toBe("awaiting_review");
    const actions = result.script.schemas.map(
      (schema) => (schema as { properties: { action: { enum: string[] } } }).properties.action.enum,
    );
    expect(actions[0]).toEqual(["propose_work", "propose_already_satisfied", "request_human"]);
    expect(actions).toContainEqual(["propose_complete", "update_plan", "request_human"]);
  });

  it("keeps decision chunks and a rejected answer out of Chat, then saves the retry once", async () => {
    const result = await run("asks-human", { schema: true, rejectFirst: true });
    const failed = result.messages.filter(({ status }) => status === "failed");
    expect(result.streamedDecisions).toEqual([]);
    expect(failed).toEqual([]);
    expect(result.history.filter(({ kind }) => kind === "answer_rejected")).toHaveLength(1);
    expect(
      result.messages.filter(({ text }) => text === "Which file name should the result use?"),
    ).toHaveLength(1);
    expect(result.messages[0]?.payload.activity).toEqual(expect.any(Array));
    expect(result.phase).toBe("needs_attention");
    expect(result.state.blocker).toBe("Which file name should the result use?");
  });

  for (const schema of [false, true])
    it(`an invalid lead stops after five invalid answers with a clear reason${schema ? " (schema)" : ""}`, async () => {
      const result = await run("invalid", { schema });
      expect(result.phase).toBe("needs_attention");
      expect(result.state.blocker).toContain(
        "could not give a valid answer 5 times in a row while planning",
      );
      expect(result.state.blocker).toContain("Send a message in Chat");
      expect(result.script.prompts).toHaveLength(5);
      if (schema) {
        expect(result.streamedDecisions).toEqual([]);
        expect(result.messages).toEqual([]);
      }
    });

  it("a silent lead stops after five turns with a clear reason", async () => {
    const result = await run("silent");
    expect(result.phase).toBe("needs_attention");
    expect(result.state.blocker).toContain("could not give a valid answer 5 times in a row");
    expect(result.script.prompts).toHaveLength(5);
  });

  it("a lead asking for help stops with its own question shown to the user", async () => {
    const result = await run("asks-human");
    expect(result.phase).toBe("needs_attention");
    expect(result.state.blocker).toBe("Which file name should the result use?");
    expect(result.state.blockerAction).toEqual({ kind: "input", stepId: null, workerId: null });
  });
});
