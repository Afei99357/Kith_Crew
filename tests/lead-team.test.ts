/**
 * The lead as team lead: it plans, assigns ready steps (to itself or workers, several at
 * once), supervises, and repairs merge conflicts. Its own steps run as isolated workers.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RuntimeAdapterContext, SessionStartInput, TurnInput } from "@kith/adapter-contract";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import type { WorkflowState } from "../apps/server/src/orchestration/workflow-store.js";
import { FakeAdapter, fakeInstallation } from "./fixtures/fake-adapter.js";
import { commitOwnWork, gitSubcommand } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

interface Script {
  /** After finishing, the user asks for one more thing (like a .gitignore). */
  followUp?: boolean;
  /** The lead rejects the first finished work once, asking for a change. */
  rejectFirst?: boolean;
  /** The rejection also says the work went the wrong way. */
  startOver?: boolean;
  /** The lead's summary says a criterion is not met. */
  unmet?: boolean;
  rejected?: boolean;
  /** Plan step ids; steps are independent of each other. */
  steps: string[];
  /** Assign the first ready step to the lead, the rest to the worker. */
  prompts: string[];
  workerPrompts: string[];
  sessions: SessionStartInput[];
  /** The skills in each session's folder as it starts. */
  skillDirs: Array<{ cwd: string; readOnly: boolean | undefined; names: string[] }>;
  active: number;
  peak: number;
}

/**
 * The skill folders in the folder of copies a prompt lists (`- name (<folder>/<name>/SKILL.md)`),
 * sorted; [] when it lists none. Kith's copies are in its data folder, never the session's.
 */
const skillsIn = (prompt: string) => {
  const listed = /\n- [a-z0-9-]+ \((\/[^)\s]+)\/SKILL\.md\)/.exec(prompt)?.[1];
  return listed && existsSync(dirname(listed)) ? readdirSync(dirname(listed)).sort() : [];
};

class TeamLead extends FakeAdapter {
  input!: SessionStartInput;
  constructor(readonly script: Script) {
    super();
  }
  override async createSession(input: SessionStartInput, context: RuntimeAdapterContext) {
    this.input = input;
    this.script.sessions.push(input);
    this.recorded = false;
    return super.createSession(input, context);
  }
  private recorded = false;
  override async startTurn(input: TurnInput, context: RuntimeAdapterContext) {
    const { text } = input;
    if (!this.recorded) {
      this.recorded = true;
      this.script.skillDirs.push({
        cwd: this.input.cwd,
        readOnly: this.input.readOnly,
        names: skillsIn(text),
      });
    }
    const done = (message: string) => {
      context.emit({
        type: "message.completed",
        text: message,
        itemId: "reply",
      });
      context.emit({
        type: "turn.completed",
        nativeTurnId: "turn",
        status: "completed",
      });
    };
    if (!this.input.readOnly) {
      // A worker turn (the lead's own assignments included): write its scoped file.
      this.script.workerPrompts.push(text);
      this.script.active++;
      this.script.peak = Math.max(this.script.peak, this.script.active);
      await new Promise((resolve) => setTimeout(resolve, 150));
      // Sandboxed like Codex: it may only write inside its own folder, so any Git write
      // (which touches the repository's Git metadata) is impossible and it says so.
      if (/Run: git |finish the merge with: git/.test(text)) {
        this.script.active--;
        const reply = await submitWorkflowCommand(text, {
          outcome: "blocked",
          summary: "Git metadata is read-only in my sandbox, so I cannot run the merge.",
        });
        return done(reply.ok ? "Reported." : JSON.stringify(reply.error));
      }
      const marked = text.match(/Files with conflict marks to resolve: (.+?)\. Do not run/)?.[1];
      if (marked) {
        // Resolve by editing files only: keep both sides, drop the marks.
        for (const path of marked.split(", ")) {
          const text = readFileSync(join(this.input.cwd, path), "utf8");
          writeFileSync(
            join(this.input.cwd, path),
            text.replace(/^(<<<<<<<|=======|>>>>>>>).*\n/gm, ""),
          );
        }
        this.script.active--;
        commitOwnWork(this.input.cwd, this.input.developerInstructions);
        const reply = await submitWorkflowCommand(text, {
          outcome: "done",
          summary: "Kept both sides in each conflicting place.",
        });
        return done(reply.ok ? "Reported." : JSON.stringify(reply.error));
      }
      const file = text.match(/Files you are expected to change: (.+)/)?.[1] ?? "result.txt";
      writeFileSync(join(this.input.cwd, file), `${file}\n`);
      this.script.active--;
      commitOwnWork(this.input.cwd, this.input.developerInstructions);
      const reply = await submitWorkflowCommand(text, {
        outcome: "done",
        summary: `Wrote ${file}`,
        checks: [],
        blockers: [],
      });
      return done(reply.ok ? "Reported." : JSON.stringify(reply.error));
    }
    this.script.prompts.push(text);
    const decision = this.decide(text);
    if (text.includes("MESSAGES FROM THE USER")) decision.message = "I’ll keep both changes.";
    const reply = await submitWorkflowCommand(text, decision);
    done(reply.ok ? "Answered." : JSON.stringify(reply.error));
  }
  private decide(text: string): Record<string, unknown> {
    const id = `d-${this.script.prompts.length}`;
    const stage = text.match(/CURRENT STAGE: (.+)\./)?.[1];
    const state = JSON.parse(
      text.match(/Persisted workflow: (.+)\nAvailable/)![1]!,
    ) as WorkflowState;
    const agents = JSON.parse(text.match(/Agent availability: (.+)\n/)?.[1] ?? "[]") as Array<{
      agentId: string;
      role: string;
    }>;
    const lead = agents.find((agent) => agent.role.startsWith("lead"))!;
    const worker = agents.find((agent) => agent.role === "worker") ?? lead;
    const assignment = (stepId: string, agentId: string, supersedes?: string) => ({
      id: supersedes ? `${stepId}-repair-${this.script.prompts.length}` : `${stepId}-work`,
      objective: `Build ${stepId}`,
      agentId,
      scope: [`${stepId}.txt`],
      stepIds: [stepId],
      ...(supersedes ? { supersedesAssignmentId: supersedes } : {}),
      successCriteria: ["File exists"],
    });
    if (stage === "planning")
      return {
        id,
        action: "propose_work",
        reason: "Independent parts.",
        plan: this.script.steps.map((step, index) => ({
          id: step,
          title: `Build ${step}`,
          // Each step's own file, so independent steps run in parallel; the lead suggests
          // itself for the first step and a worker for the rest.
          scope: [`${step}.txt`],
          agent: index === 0 ? lead.agentId : worker.agentId,
          // "docs" comes after the rest, as in a real run where workers already wrote it.
          dependsOn: step === "docs" ? this.script.steps.filter((other) => other !== "docs") : [],
          status: "pending",
          outcome: null,
        })),
      };
    if (stage === "reviewing a worker result" && this.script.rejectFirst && !this.script.rejected) {
      this.script.rejected = true;
      // No ids: Kith knows which work is being reviewed.
      return {
        id,
        action: "review_result",
        reason: "Add a header line.",
        verdict: "reject",
        ...(this.script.startOver ? { startOver: true } : {}),
      };
    }
    if (stage === "reviewing a worker result") {
      if (state.plan.some((step) => step.id === "docs" && step.status === "pending"))
        // Earlier work already wrote the docs: drop the unstarted step with a reason.
        return {
          id,
          action: "update_plan",
          reason:
            "README already documents usage (written by the workers); dropping the docs step.",
          plan: state.plan.filter((step) => step.id !== "docs"),
        };
      const done = state.workers.find(
        (entry) => entry.dispatchState === "completed" && !entry.reviewed,
      )!;
      return {
        id,
        action: "review_result",
        reason: "Good.",
        assignmentId: done.input.id,
        verdict: "accept",
      };
    }
    if (
      text.includes("MESSAGES FROM THE USER") &&
      !["planning", "repairing a failed assignment"].includes(stage ?? "")
    )
      return { id, action: "reply", reason: "I read your message." };
    if (stage === "checking a finished step") {
      const reported = state.plan.find((step) => step.status === "reported")!;
      return {
        id,
        action: "assess_step",
        reason: "Good.",
        stepId: reported.id,
        verdict: "accept",
      };
    }
    if (stage === "repairing a failed assignment") {
      const broken = state.workers.find(
        (entry) => entry.integrationState === "conflicted" && entry.reviewState !== "superseded",
      )!;
      return {
        id,
        action: "request_assignments",
        reason: "Reapply on top of the current code, keeping both, as the user asked.",
        assignments: [assignment(broken.input.stepIds![0]!, lead.agentId, broken.input.id)],
      };
    }
    if (
      stage === "assessing completion" &&
      this.script.followUp &&
      !state.plan.some((s) => s.id === "extra")
    )
      return {
        id,
        action: "update_plan",
        reason: "The user asked for one more file.",
        plan: [
          ...state.plan,
          {
            id: "extra",
            title: "Build extra",
            dependsOn: [],
            status: "pending",
            outcome: null,
            scope: ["extra.txt"],
          },
        ],
      };
    if (stage === "assessing completion")
      return {
        id,
        action: "propose_complete",
        reason: "Done.",
        criteria: [
          {
            criterion: "Files exist",
            outcome: this.script.unmet ? "unmet" : "met",
            evidence: [],
            reason: "Written.",
          },
        ],
      };
    throw new Error(`Unexpected stage: ${stage}`);
  }
}

const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function team(
  steps: string[],
  options: {
    conflict?: boolean;
    conflicts?: number;
    followUp?: boolean;
    maxRepairs?: number;
    rejectFirst?: boolean;
    startOver?: boolean;
    unmet?: boolean;
    skill?: boolean;
  } = {},
) {
  const script: Script = {
    steps,
    followUp: options.followUp,
    rejectFirst: options.rejectFirst,
    startOver: options.startOver,
    unmet: options.unmet,
    prompts: [],
    workerPrompts: [],
    sessions: [],
    skillDirs: [],
    active: 0,
    peak: 0,
  };
  const dir = mkdtempSync(join(tmpdir(), "kith-team-"));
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
        runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
        refreshedAt: new Date().toISOString(),
      },
      prepareSandbox: async () => undefined,
      prepareCheckSandbox: async () => undefined,
      adapterFactory: () => new TeamLead(script),
    },
  );
  apps.push(app);
  app.settings.updateProviders({ enabled: ["codex", "opencode"] });
  const project = (
    await app.projects.createProject({
      name: "Team",
      parentDir: join(dir, "projects"),
      slug: "team",
      initializeGit: true,
      createReadme: true,
      createInitialCommit: true,
    })
  ).project;
  const origin = `http://127.0.0.1:${app.config.port}`;
  const lead = app.agents.enabled(project.id)[0]!;
  const worker = (await (
    await fetch(`${origin}/api/projects/${project.id}/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Worker",
        runtime: "opencode",
        provider: "fake",
        model: "fake-model",
        enabled: true,
        isDefault: false,
      }),
    })
  ).json()) as { id: string };
  if (options.conflict) {
    // Force a real conflict on the first merge, as if other work had touched the same file.
    const git = app.coordinator.workspace.git;
    const run = git.run.bind(git);
    let injected = 0;
    git.run = async (...args: Parameters<typeof git.run>) => {
      if (
        injected < (options.conflicts ?? 1) &&
        gitSubcommand(args[1]) === "merge" &&
        args[1].includes("--no-ff") &&
        // Only Kith's merges into the task, not the merge it starts in a resolving worker's copy.
        !args[1].includes("--no-commit")
      ) {
        injected++;
        writeFileSync(join(args[0], `${steps[0]}.txt`), `someone else's edit ${injected}\n`);
        await run(args[0], ["add", "-A"]);
        await run(args[0], ["commit", "-m", "Conflicting change"]);
      }
      return run(...args);
    };
  }
  const skill = options.skill
    ? ((await (
        await fetch(`${origin}/api/skills`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "careful-checks",
            description: "Use before reporting work as done",
            body: "Run the tests and quote their output.",
          }),
        })
      ).json()) as { id: string })
    : null;
  const response = await fetch(`${origin}/api/lead/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      task: {
        projectId: project.id,
        title: "Team",
        prompt: "Build files",
        acceptanceCriteria: "Files exist",
        ...(skill ? { selectedSkillIds: [skill.id] } : {}),
      },
      policy: {
        leadAgentId: lead.id,
        continueAutomatically: true,
        allowMultipleAgents: true,
        workerAgentIds: [worker.id],
        allowInternalCommits: true,
        ...(options.maxRepairs !== undefined ? { maxRepairs: options.maxRepairs } : {}),
      },
    }),
  });
  const task = (await response.json()) as { id: string };
  expect(task.id, JSON.stringify(task)).toBeTruthy();
  // Guidance given with Start is stored as the user's Chat message, as from the task page.
  await app.coordinator.start(
    task.id,
    options.conflict ? "If merging conflicts, keep both changes." : "",
  );
  const start = Date.now();
  while (
    !["awaiting_review", "needs_attention"].includes(app.coordinator.core.get(task.id)!.phase) ||
    app.coordinator.isActive(task.id)
  ) {
    if (Date.now() - start > 20000)
      throw new Error(`Task did not settle: ${app.coordinator.core.get(task.id)!.phase}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return {
    app,
    script,
    lead,
    worker,
    state: app.coordinator.context(task.id)!,
    taskId: task.id,
  };
}

describe("lead as team lead", () => {
  it("runs a small task as one step the lead assigns to itself, as an isolated worker", async () => {
    const { script, lead, state } = await team(["only"]);
    expect(state.reviewReady).toBe(true);
    expect(state.workers).toHaveLength(1);
    expect(state.workers[0]!.input.agentId).toBe(lead.id);
    expect(state.workers[0]!.integrationState).toBe("verified");
    // The lead's own work ran in a writable worker session, separate from the read-only supervisor.
    expect(script.sessions.some((input) => input.readOnly)).toBe(true);
    expect(script.sessions.some((input) => !input.readOnly && input.cwd.includes("-workers"))).toBe(
      true,
    );
    expect(script.prompts[0]).toContain("Agent availability");
    expect(script.prompts[0]).toContain("Steps end at results");
  });

  it("gives the lead its planning skills and each worker its working skills", async () => {
    const { script } = await team(["only"]);
    // The role's own skills are for every task: read before starting, not only when they match.
    expect(script.prompts[0]).toContain(
      "Read before you plan (for every task you lead):\n- kith-planning (",
    );
    expect(script.prompts[0]).toContain("- kith-reviewing (");
    expect(script.prompts[0]).toContain("- kith-prove-it (");
    expect(script.prompts[0]).not.toMatch(/kith-test-first|kith-root-cause|kith-research/);
    expect(script.workerPrompts.length).toBeGreaterThan(0);
    for (const prompt of script.workerPrompts) {
      expect(prompt).toContain("- kith-test-first (");
      expect(prompt).not.toMatch(/kith-planning|kith-reviewing|kith-research/);
    }
    const lead = script.skillDirs.filter((s) => s.readOnly);
    const workers = script.skillDirs.filter((s) => !s.readOnly);
    expect(lead.length).toBeGreaterThan(0);
    expect(workers.length).toBeGreaterThan(0);
    for (const s of lead)
      expect(s.names).toEqual(["kith-planning", "kith-prove-it", "kith-reviewing"]);
    for (const s of workers)
      expect(s.names).toEqual(["kith-prove-it", "kith-root-cause", "kith-test-first"]);
  });

  it("tells the lead and every worker which skills the task has and when to use them", async () => {
    const { script, state } = await team(["only"], { skill: true });
    expect(state.reviewReady).toBe(true);
    // Its path is Kith's copy for the task, in the data folder.
    const line =
      /- careful-checks \(\/\S+\/task-skills\/tsk_\w+\/(lead|worker)-\w+\/careful-checks\/SKILL\.md\): Use before reporting work as done/;
    expect(script.prompts[0]).toMatch(line);
    expect(script.workerPrompts.length).toBeGreaterThan(0);
    for (const prompt of script.workerPrompts) expect(prompt).toMatch(line);
    // The lead plans with a skill: the steps and what each must produce, checked in review.
    expect(script.prompts[0]).toContain("read its SKILL.md before you plan");
    expect(script.prompts[0]).toContain("Write those requirements into the steps");
    // Kith's fixed rules always apply; its defaults give way to the user's skill.
    expect(script.prompts[0]).toContain("Fixed rules always apply");
    expect(script.prompts[0]).toContain("the project's required checks");
    expect(script.prompts[0]).toContain("apply unless a skill says otherwise");
    expect(script.prompts[0]).not.toContain("Stay within your step");
    // An agent doing a step works with it, within its step.
    for (const prompt of script.workerPrompts) {
      expect(prompt).toContain("for how to do your step well");
      expect(prompt).toContain("Stay within your step");
      expect(prompt).not.toContain("before you plan");
    }
    // Kith's fixed rules win, said out loud, in both.
    for (const prompt of [script.prompts[0]!, ...script.workerPrompts])
      expect(prompt).toContain(
        "If a skill asks for something they don't allow, follow Kith and say so",
      );
  });

  it("assigns independent ready steps in one answer and runs them in parallel", async () => {
    const { script, lead, worker, state } = await team(["alpha", "beta"]);
    expect(state.reviewReady).toBe(true);
    expect(state.workers.map((entry) => entry.input.agentId).sort()).toEqual(
      [lead.id, worker.id].sort(),
    );
    expect(script.peak).toBe(2);
    expect(state.plan.every((step) => step.status === "completed")).toBe(true);
    // Kith scheduled the ready steps itself, on the agents the plan suggested.
    expect(script.prompts.some((prompt) => prompt.includes("choosing how to do"))).toBe(false);
    expect(
      state.workers.find((entry) => entry.input.stepIds?.includes("beta"))?.input.agentId,
    ).toBe(worker.id);
  });

  it("drops an unstarted step that earlier work already did, then finishes", async () => {
    const { state } = await team(["alpha", "docs"]);
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    expect(state.plan.map((step) => step.id)).toEqual(["alpha"]);
    const revision = state.planRevisions.at(-1)!;
    expect(revision.dropped).toEqual([{ id: "docs", title: "Build docs" }]);
    expect(revision.reason).toContain("README already documents usage");
    expect(state.repairs).toBe(0);
  });

  it("assigns new work the user asks for even when no retries are left", async () => {
    const { state } = await team(["alpha"], { followUp: true, maxRepairs: 0 });
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    expect(state.workers.map((entry) => entry.input.id)).toEqual(["alpha-work", "extra-work"]);
    expect(state.repairs).toBe(0);
  });

  it("counts replacements as retries, and a user message gives a fresh allowance", async () => {
    // Two conflicts: the first repair is allowed, the second exceeds Max retries (1).
    const { app, state, taskId } = await team(["alpha"], {
      conflict: true,
      conflicts: 2,
      maxRepairs: 1,
    });
    expect(state.reviewReady).toBe(false);
    expect(state.blocker).toContain("Max retries reached (1)");
    await app.coordinator.start(taskId, "Retry the merge repair, keep both changes.");
    const start = Date.now();
    while (
      !["awaiting_review", "needs_attention"].includes(app.coordinator.core.get(taskId)!.phase) ||
      app.coordinator.isActive(taskId)
    ) {
      if (Date.now() - start > 20000) throw new Error("did not settle");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const after = app.coordinator.context(taskId)!;
    expect(after.reviewReady, after.blocker ?? "").toBe(true);
    expect(
      after.workers.filter((entry) => entry.input.id.startsWith("alpha-repair")).at(-1)
        ?.integrationState,
    ).toBe("verified");
  });

  it("resolves a merge conflict itself: the replacement starts with the result merged in", async () => {
    const { app, script, state, taskId } = await team(["alpha"], {
      conflict: true,
    });
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    const original = state.workers.find((entry) => entry.input.id === "alpha-work")!;
    expect(original.integration?.state).toBe("conflicted");
    expect(original.reviewState).toBe("superseded");
    const repair = state.workers.find((entry) => entry.input.id.startsWith("alpha-repair"))!;
    expect(repair.input.supersedesAssignmentId).toBe("alpha-work");
    // The agent that made the change resolves it.
    expect(repair.input.agentId).toBe(original.input.agentId);
    expect(repair.integrationState).toBe("verified");
    const repairPrompt = script.workerPrompts.at(-1)!;
    expect(repairPrompt).toContain('This replaces assignment "alpha-work"');
    expect(repairPrompt).toContain("conflicted in alpha.txt");
    expect(repairPrompt).toContain("Kith has started merging that result into your copy");
    expect(repairPrompt).toContain("Files with conflict marks to resolve: alpha.txt");
    expect(repairPrompt).not.toContain("Its changes were:");
    // No repair turn for the lead; its review of the resolution says what it is.
    expect(script.prompts.some((prompt) => prompt.includes("repairing a failed"))).toBe(false);
    expect(
      script.prompts.some((prompt) =>
        prompt.includes('It merges the result of assignment "alpha-work", which conflicted'),
      ),
    ).toBe(true);
    // Both sides kept, and the task is clean.
    const merged = await app.coordinator.workspace.git.runOrThrow(state.workspace!.path, [
      "show",
      "HEAD:alpha.txt",
    ]);
    expect(merged).toContain("someone else's edit 1");
    expect(merged).toContain("alpha.txt");
    await expect(
      app.coordinator.workspace.git.runOrThrow(state.workspace!.path, ["status", "--porcelain=v1"]),
    ).resolves.toBe("");
    expect(taskId).toBeTruthy();
  });

  it("redoes rejected work with the lead's notes, and lets an unmet verdict reach review", async () => {
    const { script, state } = await team(["alpha"], {
      rejectFirst: true,
      unmet: true,
    });
    // The rejection sent the step back to Kith, which redid it with the notes (one retry).
    expect(state.workers.map((entry) => entry.input.id)).toEqual(["alpha-work", "alpha-repair-2"]);
    expect(state.repairs).toBe(1);
    expect(script.workerPrompts.at(-1)).toContain("Rework requested: Add a header line.");
    expect(script.workerPrompts.at(-1)).toContain('Your folder already holds attempt "alpha-work"');
    expect(state.workers[0]!.startOver).toBeUndefined();
    // The lead's own "unmet" is a judgement: recorded with a warning, not a stop.
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    expect(state.criteria).toEqual([
      expect.objectContaining({
        criterion: "Files exist",
        outcome: "unmet",
        warning: "The lead says this criterion is not met.",
      }),
    ]);
  });

  it("a reject with startOver marks the rejected work", async () => {
    const { state } = await team(["alpha"], {
      rejectFirst: true,
      startOver: true,
    });
    expect(state.workers[0]!.startOver).toBe(true);
  });

  it("updates a task from its base branch, with and without conflicts, and returns to review", async () => {
    const { app, script, taskId } = await team(["alpha"]);
    const project = app.repos.getProject(app.repos.getTask(taskId)!.projectId)!;
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=u", "-c", "user.email=u@u", ...args], {
        cwd: project.canonicalPath,
        encoding: "utf8",
      }).trim();
    const base = git("rev-parse", "--abbrev-ref", "HEAD");
    const settle = async () => {
      const start = Date.now();
      while (
        !["awaiting_review", "needs_attention"].includes(app.coordinator.core.get(taskId)!.phase) ||
        app.coordinator.isActive(taskId)
      ) {
        if (Date.now() - start > 20000) throw new Error("did not settle");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return app.coordinator.context(taskId)!;
    };

    // Another task merged a change to a different file: Kith merges it in itself.
    writeFileSync(join(project.canonicalPath, "other.txt"), "other\n");
    git("add", "other.txt");
    git("commit", "-qm", "Another task");
    expect((await app.coordinator.updateFromBase(taskId, base)).conflicts).toEqual([]);
    let state = await settle();
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    expect(state.baseUpdate?.resolvedBy).toBe("git");

    // Then one that changed the task's own file: an agent resolves it, keeping both sides.
    writeFileSync(join(project.canonicalPath, "alpha.txt"), "master's alpha\n");
    git("add", "alpha.txt");
    git("commit", "-qm", "KIT-5 touched alpha");
    const update = await app.coordinator.updateFromBase(taskId, base);
    expect(update.conflicts.map((conflict) => conflict.path)).toEqual(["alpha.txt"]);
    expect(update.conflicts[0]!.regions[0]).toMatchObject({
      incoming: "master's alpha",
      task: "alpha.txt",
    });
    state = await settle();
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    expect(state.baseUpdate).toMatchObject({
      resolvedBy: "agent",
      destination: base,
    });
    const step = state.plan.find((entry) => entry.id.startsWith("update-from-"))!;
    expect(step.status).toBe("completed");
    const prompt = script.workerPrompts.at(-1)!;
    expect(prompt).toContain("KIT-5 touched alpha");
    // Kith started the merge; the (sandboxed) agent only edited files, never ran Git.
    expect(prompt).toContain("Files with conflict marks to resolve: alpha.txt");
    expect(prompt).toContain("Do not run Git commands");
    expect(prompt).not.toMatch(/Run: git|git commit/);
    // The task now contains everything on the base branch, so merging it cannot conflict.
    const branch = git("worktree", "list", "--porcelain")
      .split("\n")
      .find((line) => line.startsWith("branch ") && line.includes("harness/"))!
      .replace("branch refs/heads/", "");
    expect(git("merge-base", "--is-ancestor", base, branch)).toBe("");
    // Both sides kept.
    const merged = git("show", `${branch}:alpha.txt`);
    expect(merged).toContain("master's alpha");
    expect(merged).toContain("alpha.txt");
  });
});
