/**
 * Blocked steps stop and ask instead of retrying: the kinds a worker reports, the sites the
 * sandbox denied, and a retry that changed nothing. Agents are scripted; Git is real.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentProcess,
  RuntimeAdapterContext,
  SandboxBinding,
  SessionStartInput,
  TurnInput,
} from "@kith/adapter-contract";
import { HarnessError } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import {
  BLOCKER_KINDS_TEXT,
  neverOpenedNote,
  stepStop,
} from "../apps/server/src/orchestration/step-blockers.js";
import {
  networkAsk,
  type prepareSessionSandbox,
} from "../apps/server/src/sandbox/session-preparation.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";
import { commitOwnWork } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

type SandboxOptions = Parameters<typeof prepareSessionSandbox>[0];
/** One implementation turn: may change files and returns the report it submits. */
type Turn = (
  cwd: string,
  context: RuntimeAdapterContext,
  prompt: string,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/** A lead that plans one step "do" and implements it with the scripted turns, in order. */
class ScriptedLead extends FakeAdapter {
  input!: SessionStartInput;
  static turns: Turn[] = [];
  static implementations = 0;
  static replies: unknown[] = [];
  /** The running session's sandbox options (its onDenied reports a denied site). */
  static sandbox: SandboxOptions | null = null;
  /** The lead's own answer for a stage, instead of the default (null: the default). */
  static leadAnswer: ((stage: string | undefined) => Record<string, unknown> | null) | null = null;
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
      ScriptedLead.implementations++;
      const turn = ScriptedLead.turns.shift() ?? finish;
      const report = await turn(this.input.cwd, context, text);
      if ((report as { outcome?: string }).outcome === "done")
        commitOwnWork(this.input.cwd, this.input.developerInstructions);
      const reply = await submitWorkflowCommand(text, report);
      ScriptedLead.replies.push(reply);
      return done(reply.ok ? "Reported." : JSON.stringify(reply.error));
    }
    const stage = text.match(/CURRENT STAGE: (.+)\./)?.[1];
    const id = `d-${Math.random().toString(36).slice(2)}`;
    const plan = [{ id: "do", title: "Do it", dependsOn: [], status: "pending", outcome: null }];
    const decision =
      ScriptedLead.leadAnswer?.(stage) ??
      (stage === "planning"
        ? { id, action: "propose_work", reason: "One step.", plan }
        : text.includes("MESSAGES FROM THE USER")
          ? {
              id,
              action: "update_plan",
              reason: "Following your instructions.",
              message: "I’ll continue.",
              plan,
            }
          : stage === "checking a finished step"
            ? { id, action: "assess_step", reason: "Good.", verdict: "accept" }
            : stage === "repairing a failed assignment"
              ? { id, action: "repair", reason: "Try again." }
              : stage === "reviewing a worker result"
                ? {
                    id,
                    action: "review_result",
                    reason: "Good.",
                    verdict: "accept",
                    assignmentId: "do-work",
                  }
                : {
                    id,
                    action: "propose_complete",
                    reason: "Done.",
                    criteria: [
                      { criterion: "objective", outcome: "met", evidence: [], reason: "Written." },
                    ],
                  });
    const reply = await submitWorkflowCommand(text, decision);
    done(reply.ok ? "Answered." : JSON.stringify(reply.error));
  }
}

const finish = (cwd: string) => {
  writeFileSync(join(cwd, "done.txt"), "done\n");
  return { outcome: "done", summary: "Wrote done.txt" };
};
const deny = (host: string) =>
  ScriptedLead.sandbox!.onDenied!({ host, port: 443, reason: "not allowed", runtime: "opencode" });

const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  ScriptedLead.turns = [];
  ScriptedLead.implementations = 0;
  ScriptedLead.replies = [];
  ScriptedLead.sandbox = null;
  ScriptedLead.leadAnswer = null;
});

async function setup(options: { sessionError?: Error; delegate?: boolean; manual?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kith-blockers-"));
  dirs.push(dir);
  mkdirSync(join(dir, "projects"));
  /** Commands run through the check sandbox's spawn path. */
  const spawned: string[][] = [];
  const room: SandboxBinding = {
    providerRoot: dir,
    spawn: (command, args, spawnOptions) => {
      spawned.push([command, ...args]);
      return spawn(command, args, {
        ...spawnOptions,
        stdio: ["pipe", "pipe", "pipe"],
      }) as unknown as AgentProcess;
    },
  };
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
      prepareSandbox: async (sandboxOptions) => {
        if (options.sessionError) throw options.sessionError;
        ScriptedLead.sandbox = sandboxOptions;
        return undefined;
      },
      prepareCheckSandbox: async () => room,
      adapterFactory: () => new ScriptedLead(),
    },
  );
  apps.push(app);
  await app.startup;
  app.settings.updateProviders({ enabled: ["opencode"] });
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
      name: "Blocks",
      parentDir: join(dir, "projects"),
      slug: "blocks",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    })
  ).body.project;
  const lead = (await call("GET", `/api/projects/${project.id}/agents`)).body[0];
  const task = (
    await call("POST", "/api/lead/tasks", {
      task: { projectId: project.id, title: "alpha", prompt: "alpha" },
      policy: {
        leadAgentId: lead.id,
        continueAutomatically: !options.manual,
        ...(options.delegate
          ? { allowMultipleAgents: true, workerAgentIds: [lead.id], allowInternalCommits: true }
          : {}),
      },
    })
  ).body as { id: string };
  const until = async (check: () => boolean, label: string) => {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > 15000) throw new Error(`Timed out: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const settled = (phase: string) =>
    until(
      () =>
        app.coordinator.core.get(task.id)?.phase === phase && !app.coordinator.isActive(task.id),
      phase,
    );
  const state = () => app.coordinator.context(task.id)!;
  const start = () => call("POST", `/api/lead/tasks/${task.id}/start`, {});
  const answer = (value: string) =>
    call("POST", `/api/lead/tasks/${task.id}/blocker-answer`, { answer: value });
  return {
    app,
    dir,
    task,
    projectId: project.id as string,
    call,
    until,
    settled,
    state,
    start,
    answer,
    spawned,
  };
}

describe("blocked steps", () => {
  it("names the step as the plan numbers it and never doubles the agent's period", () => {
    const stop = stepStop(
      "s1",
      null,
      [
        {
          kind: "permission",
          detail: "The proxy refused example.com.",
          access: [{ kind: "site", value: "example.com" }],
        },
      ],
      [],
      null,
      [],
      false,
      "step 1",
    )!;
    expect(stop.message).toBe(
      "Needs your help: step 1 needs access to site example.com: The proxy refused example.com. Allow it, or send a message, then resume.",
    );
  });

  it("names each kind plainly and leaves code problems to retries", () => {
    expect(stepStop("packaging", null, [{ kind: "code", detail: "a test fails" }], [])).toBeNull();
    expect(
      stepStop("packaging", null, [{ kind: "missing_tool", detail: "docker" }], [])!.message,
    ).toBe(
      'Needs your help: step "packaging" is blocked by a missing tool (docker). After the tool is available, choose Check again.',
    );
    expect(
      stepStop("packaging", "w1", [{ kind: "input", detail: "which region" }], [])!.message,
    ).toContain('step "packaging" is waiting for input it can\'t get: which region.');
    const denied = stepStop(
      "packaging",
      "w1",
      [{ kind: "code", detail: "x" }],
      [
        { kind: "site", value: "pypi.org" },
        { kind: "folder", value: "/data/cache" },
      ],
    )!;
    expect(denied.message).toContain(
      'Needs your help: step "packaging" was denied access to site pypi.org, folder /data/cache.',
    );
    expect(denied.action).toEqual({
      kind: "permission",
      stepId: "packaging",
      workerId: "w1",
      access: [
        { kind: "site", value: "pypi.org" },
        { kind: "folder", value: "/data/cache" },
      ],
    });
  });

  it("tells agents a sandbox write refusal is a folder permission, never resources", () => {
    expect(BLOCKER_KINDS_TEXT).toContain("Read-only file system");
    expect(BLOCKER_KINDS_TEXT).toContain(
      "is a refusal, never resources: name that folder in access",
    );
    expect(BLOCKER_KINDS_TEXT).toMatch(
      /resources \(the machine ran out: disk, memory or a quota\)/,
    );
  });

  it("a worker's folder permission blocker stops with the folder to allow, shown with ~", () => {
    const uv = `${homedir()}/.cache/uv`;
    const stop = stepStop(
      "tests",
      "w1",
      [
        {
          kind: "permission",
          detail: "uv could not write its cache",
          access: [{ kind: "folder", value: uv }],
        },
      ],
      [],
    )!;
    expect(stop.message).toBe(
      'Needs your help: The sandbox blocked writing to ~/.cache/uv (step "tests"): uv could not write its cache. Allow it for this task or always for this project, or send a message, then resume.',
    );
    expect(stop.action).toEqual({
      kind: "permission",
      stepId: "tests",
      workerId: "w1",
      access: [{ kind: "folder", value: uv }],
    });
  });

  it("a refusal only of places Kith never opens goes back to the agent, not the user", () => {
    const task = "/work/task";
    const git = {
      kind: "permission" as const,
      detail: "git commit could not write .git/worktrees/w1/index.lock",
      access: [{ kind: "folder" as const, value: "/repo/.git/worktrees/w1" }],
    };
    expect(stepStop("do", "w1", [git], [], task)).toBeNull();
    expect(neverOpenedNote([git], [], task, false)).toBe(
      "Kith note: /repo/.git/worktrees/w1 is never opened to agents (Git's internal folders and protected folders stay read-only, and no approval opens them). Do the step another way that does not write there.",
    );
    const claude = { ...git, access: [{ kind: "folder" as const, value: `${homedir()}/.claude` }] };
    expect(neverOpenedNote([claude], [], task, false)).toMatch(/^Kith note: ~\/\.claude is never/);
    // The user denied something in the attempt: theirs to decide, so the step still stops.
    expect(neverOpenedNote([git], [], task, true)).toBeNull();
    expect(stepStop("do", "w1", [git], [], task, [], true)!.message).toMatch(
      /^Step "do" stopped: it needs to write \/repo\/\.git\/worktrees\/w1, which Kith never opens/,
    );
    // Something the user could allow was refused too: it stops and asks.
    const withSite = [{ kind: "site" as const, value: "pypi.org" }];
    expect(neverOpenedNote([git], withSite, task, false)).toBeNull();
    const mixed = { ...git, access: [...git.access, { kind: "folder" as const, value: "/data" }] };
    expect(neverOpenedNote([mixed], [], task, false)).toBeNull();
    expect(stepStop("do", "w1", [mixed], [], task)!.action.kind).toBe("permission");
    // Nothing named, or a folder inside the task: not a never-opened refusal.
    expect(neverOpenedNote([{ ...git, access: [] }], [], task, false)).toBeNull();
    const inside = { ...git, access: [{ kind: "folder" as const, value: "src" }] };
    expect(neverOpenedNote([inside], [], task, false)).toBeNull();
  });

  it("a step refused only Git's internal folders is reviewed with Kith's note and tried again", async () => {
    const ctx = await setup();
    ScriptedLead.turns = [
      (cwd) => ({
        outcome: "blocked",
        summary: "Could not commit.",
        blockers: [
          {
            kind: "permission",
            detail: "git commit could not write the Git folder",
            access: [{ kind: "folder", value: join(cwd, ".git") }],
          },
        ],
      }),
    ];
    await ctx.start();
    await ctx.settled("awaiting_review");
    expect(ScriptedLead.implementations).toBe(2);
    expect(ctx.state().blocker).toBeNull();
    const returned = ctx.app.coordinator.core.database.raw
      .prepare(
        "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'refusal_returned'",
      )
      .all(ctx.task.id) as Array<{ payload_json: string }>;
    expect(returned).toHaveLength(1);
    expect(JSON.parse(returned[0]!.payload_json).note).toMatch(/is never opened to agents/);
  });

  it("a step sent back for Git's internal folders that is refused them again stops naming them", async () => {
    const ctx = await setup();
    const refused = (cwd: string) => ({
      outcome: "blocked",
      summary: "Could not write the exclude file.",
      blockers: [
        {
          kind: "permission",
          detail: "the exclude file is read-only",
          access: [{ kind: "folder", value: join(cwd, ".git", "info") }],
        },
      ],
    });
    ScriptedLead.turns = [refused, refused, refused];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ScriptedLead.implementations).toBe(2);
    expect(ctx.state().blocker).toMatch(
      /^Step 1 stopped: it needs to write .*\/\.git\/info, which Kith never opens to agents/,
    );
  });

  it("stops on a non-code blocker without using a retry", async () => {
    const ctx = await setup();
    ScriptedLead.turns = [
      () => ({
        outcome: "blocked",
        summary: "Need a decision.",
        blockers: [{ kind: "input", detail: "which database to use" }],
      }),
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blocker).toBe(
      "Needs your help: step 1 is waiting for input it can't get: which database to use. Answer in Chat, then resume.",
    );
    expect(ctx.state().blockerAction).toEqual({ kind: "input", stepId: "do", workerId: null });
    expect(ctx.state().repairs).toBe(0);
    expect(ScriptedLead.implementations).toBe(1);
  });

  it("makes a site the user denied a permission stop even when the agent says code, and allows it", async () => {
    const ctx = await setup();
    ScriptedLead.turns = [
      () => {
        deny("pypi.org");
        return {
          outcome: "failed",
          summary: "pip install failed.",
          blockers: [{ kind: "code", detail: "dependency install failed" }],
        };
      },
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blocker).toContain(
      "Needs your help: step 1 was denied access to site pypi.org.",
    );
    expect(ctx.state().blockerAction).toEqual({
      kind: "permission",
      stepId: "do",
      workerId: null,
      access: [{ kind: "site", value: "pypi.org" }],
    });
    expect(ctx.state().repairs).toBe(0);
    const allowed = await ctx.answer("allow_task");
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    await ctx.settled("awaiting_review");
    // Exactly that site, for this task only: no project rule.
    expect(ctx.state().sandboxGrants).toEqual(["pypi.org"]);
    expect(ctx.app.repos.getPermissionRules(ctx.projectId)).toEqual([]);
    // The resumed session starts with it allowed.
    expect(ScriptedLead.sandbox!.taskGrants).toEqual(["pypi.org"]);
    expect(ctx.state().repairs).toBe(0);
    expect(ctx.state().blockerAction).toBeNull();
    expect(ScriptedLead.implementations).toBe(2);
  });

  it.each(["task", "deny"] as const)(
    "shows the setup command on the site request and follows a %s answer",
    async (response) => {
      const ctx = await setup();
      const command = "node qa.cjs setup-local";
      ScriptedLead.turns = [
        async (cwd, context) => {
          const sandbox = ScriptedLead.sandbox!;
          const answer = networkAsk({ ...sandbox, runtime: "opencode" })({
            id: "q1",
            kind: "network",
            host: "pypi.org",
            port: 443,
          });
          context.emit({
            type: "tool.started",
            tool: "command",
            callId: "setup",
            payload: { command },
          });
          const pending = () =>
            ctx.app.repos
              .listInteractions({ taskId: ctx.task.id, status: "pending" })
              .find((item) => item.operation === "network");
          await ctx.until(() => pending() !== undefined, "site question");
          expect(pending()!.details.permissionCommand).toEqual({ command, workspace: cwd });
          ctx.app.coordinator.respond(pending()!.id, { response });
          const result = await answer;
          if (result.allow) {
            writeFileSync(join(cwd, "setup-complete.txt"), "ready");
            const check = spawnSync(
              process.execPath,
              ["-e", 'require("node:fs").accessSync("setup-complete.txt")'],
              { cwd },
            );
            expect(check.status).toBe(0);
            return {
              ...finish(cwd),
              checks: [{ command: "fixture check", result: "passed" }],
            };
          }
          expect(result).toEqual({ allow: false, reason: "The user denied pypi.org this time." });
          sandbox.onDenied({
            host: "pypi.org",
            port: 443,
            reason: result.reason ?? "The user denied pypi.org this time.",
            runtime: "opencode",
          });
          return { outcome: "failed", summary: "Setup needs registry access.", blockers: [] };
        },
      ];
      await ctx.start();
      if (response === "task") {
        await ctx.settled("awaiting_review");
        // "For this task" is the internet for the whole task, not only the site.
        expect(ctx.state().sandboxGrants).toEqual(["*"]);
        expect(ctx.state().plan[0]!.outcome).toContain("passed: fixture check");
      } else {
        await ctx.settled("needs_attention");
        const workspace = ctx.state().workspace!.path;
        expect(ctx.state().blockerAction).toMatchObject({
          kind: "permission",
          access: [{ kind: "site", value: "pypi.org" }],
          permissionCommand: { command, workspace },
        });
        expect(ctx.state().sandboxGrants ?? []).toEqual([]);
        expect(existsSync(join(workspace, "setup-complete.txt"))).toBe(false);
        expect(ScriptedLead.implementations).toBe(1);
        expect((await ctx.answer("check_again")).status).toBe(200);
        await ctx.settled("awaiting_review");
        return;
      }
      expect(ctx.state().repairs).toBe(0);
      expect(ScriptedLead.implementations).toBe(1);
    },
  );

  it("sends 'continue without it' to the lead as guidance", async () => {
    const ctx = await setup();
    ScriptedLead.turns = [
      () => {
        deny("pypi.org");
        throw new Error("crashed");
      },
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blockerAction?.access).toEqual([{ kind: "site", value: "pypi.org" }]);
    expect((await ctx.answer("continue_without")).status).toBe(200);
    await ctx.settled("awaiting_review");
    const body = (await ctx.call("GET", `/api/tasks/${ctx.task.id}/messages`)).body as
      | { messages?: Array<{ role: string; text: string }> }
      | Array<{ role: string; text: string }>;
    const messages = (Array.isArray(body) ? body : (body.messages ?? []))
      .filter((message) => message.role === "user")
      .map((message) => message.text);
    expect(messages).toContain(
      'Continue without access to site pypi.org: accept step "do" without what needs it.',
    );
  });

  it("stops an assignment on a non-code blocker and resumes the same assignment", async () => {
    const ctx = await setup({ delegate: true });
    ScriptedLead.turns = [
      () => {
        deny("registry.npmjs.org");
        return { outcome: "partial", summary: "npm install failed.", blockers: [] };
      },
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    const action = ctx.state().blockerAction!;
    expect(action.kind).toBe("permission");
    expect(action.workerId).toBe("do-work");
    expect(ctx.state().repairs).toBe(0);
    expect((await ctx.answer("check_again")).status).toBe(200);
    await ctx.settled("awaiting_review");
    // The same assignment ran again: no replacement, no retry counted.
    expect(ctx.state().workers.map((worker) => worker.input.id)).toEqual(["do-work"]);
    expect(ctx.state().workers[0]!.retries).toBe(0);
    expect(ctx.state().repairs).toBe(0);
  });

  it("still retries a code blocker", async () => {
    const ctx = await setup();
    ScriptedLead.turns = [
      (cwd) => {
        writeFileSync(join(cwd, "try.txt"), "first\n");
        return {
          outcome: "failed",
          summary: "A test fails.",
          blockers: [{ kind: "code", detail: "test_x fails" }],
        };
      },
    ];
    await ctx.start();
    await ctx.settled("awaiting_review");
    expect(ScriptedLead.implementations).toBe(2);
    expect(ctx.state().repairs).toBe(1);
  });

  it("stops when a retry changed no file and ended the same way", async () => {
    const ctx = await setup();
    const fail = () => ({ outcome: "failed", summary: "Still failing.", blockers: [] });
    ScriptedLead.turns = [fail, fail, fail];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ScriptedLead.implementations).toBe(2);
    expect(ctx.state().blocker).toBe(
      "Needs your help: step 1 made no new progress: it ended the same way again (failed) with the same result, so Kith stopped instead of retrying. Send a message, then resume.",
    );
    expect(ctx.state().blockerAction).toEqual({
      kind: "no_progress",
      stepId: "do",
      workerId: null,
    });
  });

  it("resumes a missing-tool stop with Check again, without a retry", async () => {
    const ctx = await setup();
    const marker = join(ctx.dir, "installed");
    ScriptedLead.turns = [
      () => ({
        outcome: "blocked",
        summary: "faketool is missing.",
        blockers: [
          {
            kind: "missing_tool",
            detail: "faketool",
            install: { command: `touch '${marker}'`, needsAdmin: false },
          },
        ],
      }),
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blocker).toContain("is blocked by a missing tool (faketool)");
    expect((await ctx.answer("check_again")).status).toBe(200);
    await ctx.settled("awaiting_review");
    expect(existsSync(marker)).toBe(false);
    expect(ctx.state().repairs).toBe(0);
  });

  it("rejects a stale install answer and preserves saved advice and output", async () => {
    const ctx = await setup();
    const marker = join(ctx.dir, "would-run");
    const command = `touch '${marker}'`;
    ScriptedLead.turns = [
      () => ({
        outcome: "blocked",
        summary: "faketool is missing",
        blockers: [
          { kind: "missing_tool", detail: "faketool", install: { command, needsAdmin: false } },
        ],
      }),
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    const run = ctx.app.coordinator.core.get(ctx.task.id)!;
    ctx.app.coordinator.workflows.mutate(ctx.task.id, run.generation, (state) => {
      state.blocker = "Saved missing tool stop";
      state.blockerAction!.output = "python: No module named pip";
    });
    expect((await ctx.answer("install")).status).toBe(400);
    expect(ctx.app.coordinator.isActive(ctx.task.id)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(ctx.state().blockerAction).toMatchObject({
      install: { command, needsAdmin: false },
      output: "python: No module named pip",
    });
    expect((await ctx.answer("check_again")).status).toBe(200);
    await ctx.settled("awaiting_review");
  });

  it("shows the actual setup error and waits when no recovery is available", async () => {
    const ctx = await setup();
    const detail = "mypy unavailable. Project setup failed: python: No module named pip.";
    const blocked = () => ({
      outcome: "blocked",
      summary: "The check could not start.",
      blockers: [{ kind: "missing_tool", detail }],
    });
    ScriptedLead.turns = [blocked, blocked];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blocker).toContain(detail.replace(/\.$/, ""));
    expect(ctx.state().blockerAction?.install).toBeUndefined();
    expect(ScriptedLead.implementations).toBe(1);
    expect((await ctx.answer("check_again")).status).toBe(200);
    await ctx.settled("needs_attention");
    expect(ctx.state().blocker).toContain(detail.replace(/\.$/, ""));
    expect(ScriptedLead.implementations).toBe(2);
    expect(ctx.state().repairs).toBe(0);
  });

  it.each([false, true])(
    "continues after project-local setup in one writing turn (delegated: %s)",
    async (delegate) => {
      const ctx = await setup({ delegate });
      ScriptedLead.turns = [
        (cwd, _context, prompt) => {
          expect(prompt).toContain(
            "If a tool is missing, set it up the way the project expects (its documented or local setup)",
          );
          expect(prompt).toContain("then rerun what needed it");
          // Mimic an agent making a needed tool available in its own worktree, without installing
          // packages or touching the host. The original check invokes the same tool before and after.
          const check = () =>
            spawnSync(process.execPath, ["-e", 'require("./check-tool.cjs")()'], { cwd });
          expect(check().status).toBe(1);
          writeFileSync(
            join(cwd, "check-tool.cjs"),
            'module.exports = () => console.log("check passed");\n',
          );
          const result = check();
          expect(result.status).toBe(0);
          expect(result.stdout.toString().trim()).toBe("check passed");
          return {
            ...finish(cwd),
            checks: [{ command: "project check", result: "passed" }],
          };
        },
      ];
      await ctx.start();
      await ctx.settled("awaiting_review");
      expect(ScriptedLead.implementations).toBe(1);
      expect(ctx.state().repairs).toBe(0);
      expect(ctx.state().blockerAction).toBeNull();
      expect(ctx.app.repos.listInteractions({ taskId: ctx.task.id, status: "pending" })).toEqual(
        [],
      );
    },
  );

  it("asks the agent to name a kind when it reports blocked with no blockers", async () => {
    const ctx = await setup();
    ScriptedLead.turns = [() => ({ outcome: "blocked", summary: "Stuck.", blockers: [] })];
    await ctx.start();
    await ctx.settled("awaiting_review");
    expect(JSON.stringify(ScriptedLead.replies[0])).toContain(
      "A blocked report must list at least one blocker with its kind",
    );
    expect(ctx.state().repairs).toBe(0);
  });

  it("does not offer a site the user denied", async () => {
    const ctx = await setup();
    ScriptedLead.turns = [
      () => {
        ctx.app.repos.addPermissionRule(ctx.app.repos.getTask(ctx.task.id)!.projectId, {
          kind: "site",
          value: "evil.example",
          action: "deny",
        });
        deny("evil.example");
        return { outcome: "failed", summary: "x", blockers: [{ kind: "code", detail: "x" }] };
      },
    ];
    await ctx.start();
    await ctx.settled("awaiting_review");
    expect(ctx.state().repairs).toBe(1);
  });

  it("stops a repeat assignment whose result is the same as the try before", async () => {
    const ctx = await setup({ delegate: true });
    const same = (cwd: string) => {
      writeFileSync(join(cwd, "same.txt"), "same\n");
      return {
        outcome: "failed",
        summary: "Tests fail.",
        blockers: [{ kind: "code", detail: "t" }],
      };
    };
    ScriptedLead.turns = [same, same, same];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ScriptedLead.implementations).toBe(2);
    expect(ctx.state().blockerAction?.kind).toBe("no_progress");
  });

  it("clears the stop extras when a plan is approved", async () => {
    const ctx = await setup({ manual: true });
    await ctx.start();
    await ctx.settled("awaiting_approval");
    const run = ctx.app.coordinator.core.get(ctx.task.id)!;
    const saved = ctx.app.coordinator.workflows.get(ctx.task.id)!;
    saved.blockerAction = { kind: "input", stepId: "do", workerId: null };
    ctx.app.coordinator.workflows.save(ctx.task.id, saved);
    const decision = ctx.app.coordinator.core
      .decisions(ctx.task.id)
      .find((entry: { approval: string }) => entry.approval === "pending")!;
    await ctx.app.coordinator.approve(
      ctx.task.id,
      run.generation,
      run.revision,
      decision.decision.id,
    );
    expect(ctx.state().blockerAction).toBeNull();
  });

  it("shows an admin install to copy, refuses to run it, and Check again resumes", async () => {
    const ctx = await setup();
    const command = "sudo apt install faketool";
    ScriptedLead.turns = [
      () => ({
        outcome: "failed",
        summary: "faketool is missing.",
        blockers: [
          { kind: "missing_tool", detail: "faketool", install: { command, needsAdmin: true } },
        ],
      }),
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blocker).toContain("The suggested install needs admin rights");
    expect((await ctx.answer("install")).status).toBe(400);
    expect(ctx.spawned).toEqual([]);
    expect((await ctx.answer("check_again")).status).toBe(200);
    await ctx.settled("awaiting_review");
    expect(ctx.state().repairs).toBe(0);
  });

  it("stops on a setup error and clears the extras on resume", async () => {
    const ctx = await setup({
      sessionError: new HarnessError("PROFILE_NOT_AUTHENTICATED", "Not signed in.", false),
    });
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blocker).toContain("Not signed in.");
    ctx.app.coordinator.workflows.mutate(
      ctx.task.id,
      ctx.app.coordinator.core.get(ctx.task.id)!.generation,
      (value) => {
        value.blockerAction = { kind: "input", stepId: "do", workerId: null };
      },
    );
    await ctx.call("POST", `/api/lead/tasks/${ctx.task.id}/start`, { text: "Signed in now." });
    expect(ctx.state().blockerAction).toBeNull();
  });
});

describe("deny scope and the stop panel's allow buttons", () => {
  /** Ask a folder question from inside the turn, as an adapter would for an outside write. */
  const askFolder = (context: RuntimeAdapterContext, folder: string, id: string) =>
    context.requestInteraction({
      nativeRequestId: id,
      nativeSessionId: null,
      kind: "permission",
      operation: "file_change",
      resource: folder,
      displaySummary: `Write to ${folder}`,
      details: { path: folder },
      allowedResponses: ["once", "reject"],
    });
  const folderQuestions = (ctx: Awaited<ReturnType<typeof setup>>) =>
    ctx.app.repos
      .listInteractions({ taskId: ctx.task.id })
      .filter((item) => item.details.sandboxQuestion === "folder");

  it("a folder Deny is not asked again in the session, stops the step naming the folder, and Always for this project opens it", async () => {
    const ctx = await setup();
    const folder = join(ctx.dir, "outside-cache");
    mkdirSync(folder);
    const replies: string[] = [];
    ScriptedLead.turns = [
      async (_cwd, context) => {
        const first = askFolder(context, folder, "f1");
        await ctx.until(
          () => folderQuestions(ctx).some((item) => item.status === "pending"),
          "folder question",
        );
        const pending = folderQuestions(ctx).find((item) => item.status === "pending")!;
        ctx.app.coordinator.respond(pending.id, { response: "deny" });
        replies.push((await first).message ?? "");
        // Asked again in the same session: refused without a new question.
        replies.push((await askFolder(context, folder, "f2")).message ?? "");
        return {
          outcome: "blocked",
          summary: "Could not write the cache.",
          blockers: [{ kind: "code", detail: "write failed" }],
        };
      },
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(replies).toEqual([
      `The user denied ${folder} this time.`,
      `The user denied ${folder} this time.`,
    ]);
    expect(folderQuestions(ctx)).toHaveLength(1);
    expect(ctx.state().blockerAction).toEqual({
      kind: "permission",
      stepId: "do",
      workerId: null,
      access: [{ kind: "folder", value: folder }],
    });
    expect(ctx.state().blocker).toContain(`was denied access to folder ${folder}`);
    expect((await ctx.answer("allow_always")).status).toBe(200);
    await ctx.settled("awaiting_review");
    // A project rule for exactly that folder, not a task grant; the next session has it.
    expect(ctx.app.repos.getPermissionRules(ctx.projectId)).toEqual([
      expect.objectContaining({ kind: "folder", value: folder, action: "allow" }),
    ]);
    expect(ctx.state().folderGrants ?? []).toEqual([]);
    // The stop's answer stays in the task's record.
    expect(ctx.state().accessAnswers).toEqual([
      expect.objectContaining({
        access: [{ kind: "folder", value: folder }],
        answer: "allow_always",
      }),
    ]);
    expect(ScriptedLead.sandbox!.rules).toEqual([
      expect.objectContaining({ kind: "folder", value: folder, action: "allow" }),
    ]);
  });

  it("a folder denied in one session is asked again after a resume", async () => {
    const ctx = await setup();
    const folder = join(ctx.dir, "outside-again");
    mkdirSync(folder);
    const answerNext = async (response: "deny" | "task") => {
      await ctx.until(
        () => folderQuestions(ctx).some((item) => item.status === "pending"),
        "folder question",
      );
      const pending = folderQuestions(ctx).find((item) => item.status === "pending")!;
      ctx.app.coordinator.respond(pending.id, { response });
    };
    ScriptedLead.turns = [
      async (_cwd, context) => {
        const reply = askFolder(context, folder, "f1");
        await answerNext("deny");
        await reply;
        return {
          outcome: "blocked",
          summary: "Need the folder.",
          blockers: [{ kind: "code", detail: "write failed" }],
        };
      },
      async (_cwd, context) => {
        const reply = askFolder(context, folder, "f2");
        await answerNext("deny");
        await reply;
        writeFileSync(join(_cwd, "done.txt"), "done\n");
        return { outcome: "done", summary: "Did it without the folder." };
      },
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect((await ctx.answer("check_again")).status).toBe(200);
    await ctx.settled("awaiting_review");
    // The resumed session asked again.
    expect(folderQuestions(ctx)).toHaveLength(2);
  });

  it("a command allowed for this task is not asked again after the session restarts", async () => {
    const ctx = await setup();
    const askCommand = (context: RuntimeAdapterContext, id: string) =>
      context.requestInteraction({
        nativeRequestId: id,
        nativeSessionId: null,
        kind: "permission",
        operation: "command",
        resource: "uv pip install tqdm",
        displaySummary: "Run command: uv pip install tqdm",
        details: { tool: "Bash", input: { command: "uv pip install tqdm" } },
        allowedResponses: ["once", "always", "reject"],
      });
    const commandQuestions = () =>
      ctx.app.repos
        .listInteractions({ taskId: ctx.task.id })
        .filter((item) => item.operation === "command");
    const replies: string[] = [];
    ScriptedLead.turns = [
      async (_cwd, context) => {
        const reply = askCommand(context, "c1");
        await ctx.until(
          () => commandQuestions().some((item) => item.status === "pending"),
          "command question",
        );
        const pending = commandQuestions().find((item) => item.status === "pending")!;
        ctx.app.coordinator.respond(pending.id, { response: "always" });
        replies.push((await reply).response);
        return {
          outcome: "blocked",
          summary: "Needs the user.",
          blockers: [{ kind: "input", detail: "which version?" }],
        };
      },
      async (_cwd, context) => {
        replies.push((await askCommand(context, "c2")).response);
        writeFileSync(join(_cwd, "done.txt"), "done\n");
        return { outcome: "done", summary: "Installed." };
      },
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect((await ctx.answer("check_again")).status).toBe(200);
    await ctx.settled("awaiting_review");
    expect(replies).toEqual(["always", "once"]);
    // The second time Kith answered for the user, and says so.
    const [first, second] = commandQuestions();
    expect(first!.reply).toEqual({ response: "always" });
    expect(second!.reply).toEqual({ response: "once", automatic: "task" });
  });

  it("Always for this project saves a site rule and resumes; Always deny is never asked", async () => {
    const ctx = await setup();
    ScriptedLead.turns = [
      () => {
        deny("pypi.org");
        return { outcome: "failed", summary: "pip failed.", blockers: [] };
      },
    ];
    await ctx.start();
    await ctx.settled("needs_attention");
    expect((await ctx.answer("allow_always")).status).toBe(200);
    await ctx.settled("awaiting_review");
    expect(ctx.app.repos.getPermissionRules(ctx.projectId)).toEqual([
      expect.objectContaining({ kind: "site", value: "pypi.org", action: "allow" }),
    ]);
    expect(ctx.state().sandboxGrants ?? []).toEqual([]);
    expect(ScriptedLead.sandbox!.rules).toEqual([
      expect.objectContaining({ kind: "site", value: "pypi.org", action: "allow" }),
    ]);
  });

  it("Always deny saves a project rule (never asked again)", async () => {
    const ctx = await setup();
    let answer: unknown;
    ScriptedLead.turns = [
      async (cwd) => {
        const sandbox = ScriptedLead.sandbox!;
        const reply = networkAsk({ ...sandbox, runtime: "opencode" })({
          id: "q1",
          kind: "network",
          host: "tracker.example",
          port: 443,
        });
        const pending = () =>
          ctx.app.repos
            .listInteractions({ taskId: ctx.task.id, status: "pending" })
            .find((item) => item.operation === "network");
        await ctx.until(() => pending() !== undefined, "site question");
        ctx.app.coordinator.respond(pending()!.id, { response: "always_deny" });
        answer = await reply;
        return finish(cwd);
      },
    ];
    await ctx.start();
    await ctx.settled("awaiting_review");
    expect(answer).toEqual({
      allow: false,
      reason: "The user denied tracker.example for this project.",
    });
    expect(ctx.app.repos.getPermissionRules(ctx.projectId)).toEqual([
      expect.objectContaining({ kind: "site", value: "tracker.example", action: "deny" }),
    ]);
  });
});

describe("the lead's own stops", () => {
  /** The lead answers `decision` once while planning, then plans as usual. */
  const stopOnceWhilePlanning = (decision: Record<string, unknown>) => {
    let stopped = false;
    return (stage: string | undefined) => {
      if (stage !== "planning" || stopped) return null;
      stopped = true;
      return decision;
    };
  };
  it("a lead that stops for a missing tool gets a missing_tool blocker with the install command", async () => {
    const ctx = await setup();
    const marker = join(ctx.dir, "cowsay-installed");
    const command = `touch '${marker}'`;
    ScriptedLead.leadAnswer = stopOnceWhilePlanning({
      id: "stop-1",
      action: "request_human",
      reason: "`cowsay` is not installed. Install it with `uv tool install cowsay`.",
      blocker: {
        kind: "missing_tool",
        detail: "cowsay",
        install: { command, needsAdmin: false },
      },
    });
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blocker).toBe(
      "`cowsay` is not installed. Install it with `uv tool install cowsay`.",
    );
    expect(ctx.state().blockerAction).toEqual({
      kind: "missing_tool",
      stepId: null,
      workerId: null,
      install: { command, needsAdmin: false },
    });
    expect((await ctx.answer("check_again")).status).toBe(200);
    await ctx.settled("awaiting_review");
    expect(existsSync(marker)).toBe(false);
  });

  it("a lead permission stop offers exactly what it needs and Allow for this task resumes the lead", async () => {
    const ctx = await setup();
    ScriptedLead.leadAnswer = stopOnceWhilePlanning({
      id: "stop-2",
      action: "request_human",
      reason: "I need to read the package index to plan.",
      blocker: {
        kind: "permission",
        detail: "the package index",
        access: [{ kind: "site", value: "pypi.org" }],
      },
    });
    await ctx.start();
    await ctx.settled("needs_attention");
    expect(ctx.state().blockerAction).toEqual({
      kind: "permission",
      stepId: null,
      workerId: null,
      access: [{ kind: "site", value: "pypi.org" }],
    });
    expect((await ctx.answer("allow_task")).status).toBe(200);
    await ctx.settled("awaiting_review");
    expect(ctx.state().sandboxGrants).toEqual(["pypi.org"]);
    expect(ScriptedLead.sandbox!.taskGrants).toEqual(["pypi.org"]);
  });

  it("a lead stop without a blocker is rejected and asked again", async () => {
    const ctx = await setup();
    let asked = 0;
    ScriptedLead.leadAnswer = (stage) =>
      stage === "planning" && asked++ === 0
        ? { id: "stop-3", action: "request_human", reason: "Help." }
        : null;
    await ctx.start();
    await ctx.settled("awaiting_review");
    expect(asked).toBeGreaterThan(1);
  });
});
