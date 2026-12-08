import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TaskMessage } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";
import { fakeInstallation } from "./fixtures/fake-adapter.js";
import { scaled } from "./fixtures/time-scale.js";
import {
  apps,
  cleanup,
  finished,
  fixture,
  gitSubcommand,
  until,
  WorkflowAdapter,
} from "./fixtures/workflow-app.js";

afterEach(cleanup);
/** The time limit the tests below give a task: the agents' own work must fit well inside it. */
const LIMIT = scaled(3000);
describe("complete supervisor workflows", () => {
  it("reuses only the matching role context while keeping the first writer isolated", async () => {
    const ctx = await fixture({ multiStep: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady).toBe(true);
    const inputs = ctx.behavior.sessionInputs!;
    expect(inputs.find((input) => !input.readOnly)?.resumeSession).toBeUndefined();
    expect(
      inputs
        .filter((input) => input.readOnly)
        .slice(1)
        .every((input) => !!input.resumeSession),
    ).toBe(true);
    expect(
      inputs
        .filter((input) => !input.readOnly)
        .slice(1)
        .every((input) => !!input.resumeSession),
    ).toBe(true);
    expect(Object.keys(state.nativeContexts!)).toEqual(
      expect.arrayContaining(["supervisor", "implementation"]),
    );
    expect(state.nativeContexts!.supervisor!.identity).not.toBe(
      state.nativeContexts!.implementation!.identity,
    );
  });

  it("approves one approach then executes four dependent steps without repeated approvals", async () => {
    const ctx = await fixture({ multiStep: true }, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_approval");
    const proposal = ctx.app.coordinator.core
      .decisions(ctx.taskId)
      .find((entry) => entry.approval === "pending")!;
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    await ctx.app.coordinator.approve(
      ctx.taskId,
      run.generation,
      run.revision,
      proposal.decision.id,
    );
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady).toBe(true);
    expect(state.plan.every((step) => step.status === "completed")).toBe(true);
    expect(state.planRevisions).toHaveLength(1);
  });
  it("assesses integrated plan steps before starting a worker for their dependent step", async () => {
    const ctx = await fixture({ delegate: true, dependencies: true, splitWorkerSteps: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.reviewReady).toBe(true);
    expect(state.plan.map((step) => step.status)).toEqual(["completed", "completed"]);
    expect(state.planRevisions).toHaveLength(1);
    expect(ctx.behavior.sawPrerequisite).toBe(true);
  });

  it("replays a persisted command without reapplying effects after revisions advance", async () => {
    const ctx = await fixture();
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const prior = ctx.app.coordinator.core.decisions(ctx.taskId)[0]!.decision;
    const revision = ctx.app.coordinator.core.get(ctx.taskId)!.revision;
    let effects = 0;
    expect(
      ctx.app.coordinator.workflows.decision(
        ctx.taskId,
        { ...prior, expectedRevision: revision },
        () => {
          effects++;
        },
      ),
    ).toBe(false);
    expect(effects).toBe(0);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.revision).toBe(revision);
    expect(() =>
      ctx.app.coordinator.workflows.decision(
        ctx.taskId,
        { ...prior, reason: "Different command" },
        () => {},
      ),
    ).toThrow(/different content/);
  });

  it("finishes four dependent lead steps through command reports without rewriting the plan", async () => {
    const ctx = await fixture({
      multiStep: true,
      malformedThenCorrect: true,
      noisyDecisionText: true,
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.reviewReady).toBe(true);
    expect(state.plan.map((step) => step.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "completed",
    ]);
    expect(state.planRevisions).toHaveLength(1);
    expect(state.verification.status).toBe("passed");
  });

  it("persists a single-agent autonomous plan, assesses progress, runs independent checks, and hands off", async () => {
    const ctx = await fixture();
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.plan[0]?.status).toBe("completed");
    expect(state.planRevisions).toHaveLength(1);
    expect(state.verification.status).toBe("passed");
    expect(state.criteria[0]?.outcome).toBe("met");
    expect(state.reviewReady).toBe(true);
    expect(ctx.app.repos.getTask(ctx.taskId)?.status).toBe("awaiting_review");
  });
  it("discards a worktree task: lists its folder, branch and commits, then removes them", async () => {
    const ctx = await fixture();
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const worktree = ctx.app.repos.getWorktreeByTask(ctx.taskId)!;
    const git = ctx.app.coordinator.workspace.git;
    // The step's own commit on the task's branch (not merged anywhere) plus uncommitted work.
    writeFileSync(join(worktree.path, "scratch.txt"), "uncommitted\n");
    const preview = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/discard-preview`);
    const shown = (await preview.json()) as { path: string; branch: string; commits: number };
    expect(shown.path).toBe(worktree.path);
    expect(shown.branch).toBe(worktree.branch);
    expect(shown.commits).toBe(1);
    const discarded = await ctx.call(`/api/lead/tasks/${ctx.taskId}/discard`, {});
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    expect(existsSync(worktree.path)).toBe(false);
    const branch = await git.run(ctx.project.canonicalPath, [
      "rev-parse",
      "--verify",
      `refs/heads/${worktree.branch}`,
    ]);
    expect(branch.code).not.toBe(0);
    const task = ctx.app.repos.getTask(ctx.taskId)!;
    expect(task.status).toBe("cancelled");
    expect(task.lastResultSummary).toBe("Discarded. The task's branch and worktree were removed.");
  });
  it("requires exact proposal approval with autonomy off, then executes the approved package", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    let state = await finished(ctx.app, ctx.taskId);
    expect(state.plan).toHaveLength(1);
    expect(existsSync(join(state.workspace!.path, "result.txt"))).toBe(false);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const pending = ctx.app.coordinator.core.decisions(ctx.taskId).at(-1)!;
    await expect(
      ctx.app.coordinator.approve(
        ctx.taskId,
        run.generation,
        run.revision - 1,
        pending.decision.id,
      ),
    ).rejects.toThrow();
    await ctx.app.coordinator.approve(
      ctx.taskId,
      run.generation,
      run.revision,
      pending.decision.id,
    );
    state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady).toBe(true);
  });
  it("executes independent workers concurrently across providers, then reviews and integrates serially", async () => {
    const ctx = await fixture({ delegate: true, delay: 200 });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.behavior.peak).toBe(2);
    expect(
      state.workers.every((worker) => worker.integrationState === "verified" && worker.reviewed),
    ).toBe(true);
    expect(
      state.workers.every(
        (worker) => worker.inputSha && worker.sourceSha && worker.snapshot?.patch,
      ),
    ).toBe(true);
    expect(state.reviewReady).toBe(true);
  });
  it("creates dependent workspaces only after prerequisite integration checks", async () => {
    const ctx = await fixture({ delegate: true, dependencies: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.behavior.peak).toBe(1);
    expect(ctx.behavior.sawPrerequisite).toBe(true);
    expect(state.reviewReady).toBe(true);
  });
  it("preserves failed independent checks and does not claim completion", async () => {
    const ctx = await fixture({ failChecks: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.verification.status).toBe("failed");
    expect(state.reviewReady).toBe(false);
    expect(state.blocker).toContain("failed");
  });
  it("labels missing checks and criteria as unverified rather than passed", async () => {
    const ctx = await fixture({}, {}, false);
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.verification.status).toBe("skipped");
    expect(state.criteria[0]?.outcome).toBe("unverified");
  });
  it("records work beyond a step's planned files for the review instead of stopping", async () => {
    // As in the live KIT-6 run: the plan named files one way, the worker created others.
    const ctx = await fixture({ delegate: true, scopeEscape: true }, { maxRepairs: 0 });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.reviewReady).toBe(true);
    expect(state.workers[0]!.snapshot?.outsideScope).toEqual(["outside-result0.txt"]);
  });
  it("bounds invalid decision correction attempts", async () => {
    const ctx = await fixture({ invalid: true }, { maxRepairs: 1 });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    // Five invalid answers in a row stop: four corrections, then the fifth failure.
    expect(state.corrections).toBe(4);
    expect(state.blocker).toContain("command channel");
  });
  it("uses a project checkout explicitly without creating a worktree or automatically committing", async () => {
    const ctx = await fixture({}, { workspace: "project" });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.workspace!.path).toBe(ctx.project.canonicalPath);
    expect(ctx.app.repos.getWorktreeByTask(ctx.taskId)).toBeNull();
    expect(readFileSync(join(ctx.project.canonicalPath, "result.txt"), "utf8")).toContain("result");
    expect((await ctx.call(`/api/tasks/${ctx.taskId}/commit`, {})).status).not.toBe(200);
    const diff = (await (await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/diff`)).json()) as {
      files: Array<{ path: string }>;
    };
    expect(diff.files.some((file: { path: string }) => file.path === "result.txt")).toBe(true);
  });
  it("serves task files with their full path, PDFs inline and other types sandboxed", async () => {
    const ctx = await fixture({}, { workspace: "project" });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    writeFileSync(join(ctx.project.canonicalPath, "draft.pdf"), "%PDF-1.4 test");
    writeFileSync(join(ctx.project.canonicalPath, "logo.svg"), "<svg><script>x</script></svg>");
    const content = (await (
      await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/files/content?path=draft.pdf`)
    ).json()) as { path: string; absolutePath: string };
    expect(content.path).toBe("draft.pdf");
    expect(content.absolutePath).toBe(join(ctx.project.canonicalPath, "draft.pdf"));
    const pdf = await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/files/raw?path=draft.pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toContain("inline");
    expect(pdf.headers.get("content-security-policy")).toBeNull();
    expect(await pdf.text()).toBe("%PDF-1.4 test");
    const svg = await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/files/raw?path=logo.svg`);
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
    const outside = await fetch(
      `${ctx.origin}/api/tasks/${ctx.taskId}/files/raw?path=${encodeURIComponent("../../etc/passwd")}`,
    );
    expect(outside.status).not.toBe(200);
  });
  it("delegates to the lead's own agent when it is the only worker", async () => {
    const ctx = await fixture({ delegate: true });
    ctx.behavior.workers = [ctx.leadId];
    const created = await ctx.call("/api/lead/tasks", {
      task: {
        projectId: ctx.project.id,
        title: "Lead-only workers",
        prompt: "Build result",
        acceptanceCriteria: "Result exists",
      },
      policy: {
        leadAgentId: ctx.leadId,
        continueAutomatically: true,
        allowMultipleAgents: true,
        workerAgentIds: [ctx.leadId],
        allowInternalCommits: true,
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const taskId = (created.body as { id: string }).id;
    await ctx.app.coordinator.start(taskId);
    const state = await finished(ctx.app, taskId);
    expect(state.blocker).toBeNull();
    expect(state.workers.length).toBeGreaterThan(0);
    expect(state.workers.every((worker) => worker.input.agentId === ctx.leadId)).toBe(true);
  });
  it("enforces shared-account capacity independently of worker slots", async () => {
    const ctx = await fixture({ delegate: true });
    ctx.behavior.workers = [ctx.leadId, ctx.leadId];
    ctx.app.settings.update({ maxLeadWorkerAgents: 1 });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(ctx.behavior.peak).toBe(1);
  });
  it("stops invalid repeated plans at the no-progress limit", async () => {
    const ctx = await fixture(
      { noProgress: true, delegate: true },
      { maxNoProgress: 1, maxRepairs: 0 },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady).toBe(false);
    // A repeated plan is not a valid answer once planning is done; the second failure stops.
    expect(state.blocker).toContain("could not give a valid answer 5 times in a row");
    expect(state.blocker).toContain("Send a message in Chat");
  });
  it("bounds a hanging execution by the cumulative task deadline", async () => {
    const ctx = await fixture({ hang: true }, { maxWallClockMs: 1000 });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady).toBe(false);
    expect(ctx.app.coordinator.isActive(ctx.taskId)).toBe(false);
  });
  it("keeps the lead's thinking with its chat message", async () => {
    const ctx = await fixture();
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const response = await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/messages`);
    const body = (await response.json()) as { messages?: TaskMessage[] } | TaskMessage[];
    const messages = Array.isArray(body) ? body : (body.messages ?? []);
    const lead = messages.filter((message) => message.role === "assistant" && message.reasoning);
    expect(lead.length).toBeGreaterThan(0);
    expect(lead[0]!.reasoning).toContain("Weighing the plan.");
    expect(JSON.stringify(lead[0]!.payload.activity)).toContain("Running: rg --files");
  });
  it("starts a new attempt after the lead repairs a failed worker, instead of asking again", async () => {
    const ctx = await fixture({ delegate: true, failFirstWorker: true });
    ctx.behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker, state.blocker ?? "").toBeNull();
    // One repair answer led to one new attempt; the lead was not asked in a loop.
    expect(ctx.behavior.repairs).toBe(1);
    const attempts = state.workers.filter((worker) => worker.input.stepIds?.includes("work-0"));
    expect(attempts.length).toBe(2);
    expect(attempts[1]!.input.supersedesAssignmentId).toBe(attempts[0]!.input.id);
    expect(attempts[1]!.input.objective).toContain("Try again; write the result file.");
    expect(state.reviewReady).toBe(true);
  });
  it("takes a message while workers run and answers it while they keep going", async () => {
    const ctx = await fixture({ delegate: true, delay: 1500 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => ctx.behavior.active > 0);
    // Sending while agents run does not stop them and is not refused.
    await ctx.app.coordinator.start(ctx.taskId, "Also keep the results short.");
    await until(() =>
      ctx.app.coordinator.context(ctx.taskId)!.inbox.some(({ status }) => status === "answered"),
    );
    expect(ctx.behavior.active).toBeGreaterThan(0);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.inbox.map(({ status }) => status)).toEqual(["answered"]);
    expect(state.blocker).toBeNull();
    const body = (await (await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/messages`)).json()) as {
      messages?: Array<{ role: string; text: string }>;
    };
    const messages = Array.isArray(body) ? body : (body.messages ?? []);
    expect(messages.some((message) => message.text === "Also keep the results short.")).toBe(true);
  });
  it("does not count time spent waiting for the user's answer toward the time limit", async () => {
    // The limit has headroom for a loaded machine; the wait below is still longer than it.
    const ctx = await fixture({ permission: true }, { maxWallClockMs: LIMIT });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() =>
      ctx.app.repos
        .listInteractions({ taskId: ctx.taskId })
        .some((entry) => entry.status === "pending"),
    );
    // The user answers late: longer than the whole limit.
    await new Promise((resolve) => setTimeout(resolve, LIMIT + scaled(1000)));
    for (const interaction of ctx.app.repos.listInteractions({ taskId: ctx.taskId }))
      if (interaction.status === "pending")
        ctx.app.coordinator.respond(interaction.id, { response: "once" });
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker ?? "").not.toContain("Time limit");
    expect(state.consumedMs).toBeLessThan(LIMIT);
  });
  it.each([false, true])(
    "gives a task more time when it is resumed after the time limit (just short=%s)",
    async (justShort) => {
      const ctx = await fixture({ hang: true }, { maxWallClockMs: LIMIT });
      await ctx.app.coordinator.start(ctx.taskId);
      const stopped = await finished(ctx.app, ctx.taskId);
      expect(stopped.blocker).toContain("Time limit reached");
      expect(stopped.blocker).toContain(`Resume to give it another ${LIMIT / 1000} seconds.`);
      if (justShort) {
        // Stopped by the earlier wall-clock rule with a little time still on the counter.
        const store = ctx.app.coordinator.workflows;
        const state = store.get(ctx.taskId)!;
        state.consumedMs = LIMIT - 10;
        state.blocker =
          "Task execution deadline exhausted. Review the preserved work before starting a new task.";
        store.save(ctx.taskId, state);
      }
      ctx.behavior.hang = false;
      await ctx.app.coordinator.start(ctx.taskId);
      const resumed = await finished(ctx.app, ctx.taskId);
      expect(resumed.blocker ?? "").not.toContain("Time limit");
      expect(resumed.reviewReady).toBe(true);
    },
  );
  it("routes parallel worker permissions to their own attempts and cancels all writers", async () => {
    const ctx = await fixture({ delegate: true, permission: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () =>
        ctx.app.repos
          .listInteractions({ taskId: ctx.taskId })
          .filter((entry) => entry.status === "pending").length === 2,
    );
    const interactions = ctx.app.repos.listInteractions({ taskId: ctx.taskId });
    expect(new Set(interactions.map((entry) => entry.attemptId)).size).toBe(2);
    await ctx.app.coordinator.stop(ctx.taskId, true);
    expect(ctx.app.coordinator.isActive(ctx.taskId)).toBe(false);
    expect(ctx.app.coordinator.core.get(ctx.taskId)?.phase).toBe("cancelled");
    for (const interaction of interactions)
      expect(() => ctx.app.coordinator.respond(interaction.id, { response: "once" })).toThrow();
  });
  it("does not recreate a missing task workspace when resuming", async () => {
    const ctx = await fixture({ hang: true });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() => !!ctx.app.coordinator.context(ctx.taskId)?.workspace);
    const path = ctx.app.coordinator.context(ctx.taskId)!.workspace!.path;
    expect(existsSync(path)).toBe(true);
    await ctx.app.coordinator.stop(ctx.taskId);
    await until(() => !ctx.app.coordinator.isActive(ctx.taskId));
    rmSync(path, { recursive: true, force: true });
    ctx.behavior.hang = false;
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () =>
        ctx.app.coordinator.core.get(ctx.taskId)!.phase === "needs_attention" &&
        !ctx.app.coordinator.isActive(ctx.taskId),
    );
    expect(ctx.app.repos.getTask(ctx.taskId)?.lastResultSummary).toMatch(
      /Workspace removed\. Execution cannot resume without its original workspace\./,
    );
    expect(existsSync(path)).toBe(false);
  });
  it.each([false, true])(
    "preserves and resumes a worker workspace across pause/restart=%s",
    async (restart) => {
      const ctx = await fixture({ delegate: true, dependencies: true, hang: true });
      await ctx.app.coordinator.start(ctx.taskId);
      await until(() => !!ctx.app.coordinator.context(ctx.taskId)!.workers[0]?.attemptId);
      const worker = ctx.app.coordinator.context(ctx.taskId)!.workers[0]!;
      writeFileSync(join(worker.worktreePath!, "result0.txt"), "partial progress");
      await ctx.app.coordinator.stop(ctx.taskId);
      expect(readFileSync(join(worker.worktreePath!, "result0.txt"), "utf8")).toBe(
        "partial progress",
      );
      ctx.behavior.hang = false;
      if (restart) {
        const old = ctx.app;
        await old.shutdown();
        apps.splice(apps.indexOf(old), 1);
        ctx.app = await createApp(old.config, {
          skipDiscovery: true,
          inventory: {
            runtimes: [fakeInstallation("codex"), fakeInstallation("opencode")],
            refreshedAt: new Date().toISOString(),
          },
          prepareSandbox: async () => undefined,
          prepareCheckSandbox: async () => undefined,
          adapterFactory: () => new WorkflowAdapter(ctx.behavior),
        });
        apps.push(ctx.app);
      }
      await ctx.app.coordinator.start(ctx.taskId);
      const state = await finished(ctx.app, ctx.taskId);
      expect(state.blocker).toBeNull();
      expect(state.workers[0]!.worktreePath).toBe(worker.worktreePath);
      expect(state.workers[0]!.attemptId).not.toBe(worker.attemptId);
      expect(state.reviewReady).toBe(true);
    },
  );
  it("reconciles an applied merge after interruption without applying it twice", async () => {
    const ctx = await fixture({ delegate: true, dependencies: true });
    const git = ctx.app.coordinator.workspace.git;
    const original = git.run.bind(git);
    let count = 0;
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const landed = new Promise<void>((resolve) => {
      entered = resolve;
    });
    git.run = async (...args: Parameters<typeof git.run>) => {
      const result = await original(...args);
      if (gitSubcommand(args[1]) === "merge" && args[1].includes("--no-ff") && ++count === 1) {
        entered();
        await barrier;
      }
      return result;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await landed;
    const stop = ctx.app.coordinator.stop(ctx.taskId);
    release();
    await stop;
    expect(ctx.app.coordinator.context(ctx.taskId)!.workers[0]!.integration!.state).toBe("intent");
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.reviewReady).toBe(true);
    expect(count).toBe(2); // one merge per worker, no replay of the first
  });
  it("works in a folder with uncommitted changes, reviews only its own and discards back to them", async () => {
    const ctx = await fixture(
      {
        implement: (cwd) => {
          appendFileSync(join(cwd, "notes.md"), "agent edit\n");
          writeFileSync(join(cwd, "other.txt"), "agent version\n");
          mkdirSync(join(cwd, "src"), { recursive: true });
          writeFileSync(join(cwd, "src", "new.txt"), "agent file\n");
          rmSync(join(cwd, "gone.txt"));
        },
      },
      { workspace: "project" },
    );
    const folder = ctx.project.canonicalPath;
    const git = ctx.app.coordinator.workspace.git;
    writeFileSync(join(folder, ".gitignore"), "secret.log\n");
    writeFileSync(join(folder, "notes.md"), "committed notes\n");
    writeFileSync(join(folder, "other.txt"), "committed other\n");
    writeFileSync(join(folder, "gone.txt"), "committed, deleted by the agent\n");
    await git.runOrThrow(folder, ["add", "-A"]);
    await git.runOrThrow(folder, ["commit", "-m", "Project files"]);
    // The user's own uncommitted work: an edited tracked file, a new plan, an ignored file,
    // and a staged change in their index.
    appendFileSync(join(folder, "notes.md"), "user edit\n");
    writeFileSync(join(folder, "plan.md"), "the user's plan\n");
    writeFileSync(join(folder, "secret.log"), "ignored\n");
    writeFileSync(join(folder, "README.md"), "staged by the user\n");
    await git.runOrThrow(folder, ["add", "README.md"]);
    const files = () =>
      Object.fromEntries(
        readdirSync(folder, { recursive: true, encoding: "utf8" })
          .filter((path) => !path.startsWith(".git/") && path !== ".git")
          .filter((path) => statSync(join(folder, path)).isFile())
          .sort()
          .map((path) => [path, readFileSync(join(folder, path), "utf8")]),
      );
    const before = files();
    const status = await git.runOrThrow(folder, ["status", "--porcelain=v1"]);

    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.reviewReady).toBe(true);
    expect(state.workspace!.baselineSha).not.toBe(state.workspace!.baseSha);
    // The task's skills were in the folder for its sessions only: none is left for the review.
    expect(ctx.app.repos.getProject(ctx.project.id)!.skillDefaults.length).toBeGreaterThan(0);
    expect(existsSync(join(folder, ".agents"))).toBe(false);
    expect(await git.runOrThrow(folder, ["rev-parse", `refs/kith/baseline/${ctx.taskId}`])).toBe(
      state.workspace!.baselineSha,
    );

    // The review holds only the agent's changes, never the user's own.
    const diff = (await (await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/diff`)).json()) as {
      files: Array<{ path: string; status: string }>;
      patch: string;
    };
    expect(diff.files.map((file) => `${file.status} ${file.path}`).sort()).toEqual([
      "added result.txt",
      "added src/new.txt",
      "deleted gone.txt",
      "modified notes.md",
      "modified other.txt",
    ]);
    expect(diff.patch).toContain("+agent edit");
    expect(diff.patch).not.toContain("+user edit");
    expect(diff.patch).not.toContain("plan");
    const notes = (await (
      await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/diff/file?path=notes.md`)
    ).json()) as { patch: string };
    expect(notes.patch).toContain("+agent edit");
    expect(notes.patch).not.toContain("+user edit");

    // The preview lists exactly what Discard will do, by kind.
    const preview = (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/in-place-review`)
    ).json()) as {
      changedSinceChecks: boolean;
      discard: { restore: string[]; bringBack: string[]; remove: string[] };
    };
    expect(preview.changedSinceChecks).toBe(false);
    expect(preview.discard).toEqual({
      restore: ["notes.md", "other.txt"],
      bringBack: ["gone.txt"],
      remove: ["result.txt", "src/new.txt"],
    });

    // Discarding puts the folder back exactly as the user left it.
    const discarded = await ctx.call(`/api/lead/tasks/${ctx.taskId}/discard`, {});
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    expect(files()).toEqual(before);
    expect(await git.runOrThrow(folder, ["status", "--porcelain=v1"])).toBe(status);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("cancelled");
    expect(ctx.app.repos.getTask(ctx.taskId)!.lastResultSummary).toContain("Folder restored");
    expect(
      (await git.run(folder, ["rev-parse", "--verify", `refs/kith/baseline/${ctx.taskId}`])).code,
    ).not.toBe(0);
  });
  it("detects external checkout changes between approved turns", async () => {
    const ctx = await fixture({}, { workspace: "project", continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    writeFileSync(join(ctx.project.canonicalPath, "external.txt"), "external");
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const decision = ctx.app.coordinator.core.decisions(ctx.taskId).at(-1)!;
    await ctx.app.coordinator.approve(
      ctx.taskId,
      run.generation,
      run.revision,
      decision.decision.id,
    );
    const blocked = await finished(ctx.app, ctx.taskId);
    expect(blocked.blocker).toContain("outside this task");
    expect(blocked.reviewReady).toBe(false);
    expect(state.plan).toHaveLength(1);
  });
  it("preserves child snapshots and task history through explicit child cleanup", async () => {
    const ctx = await fixture({ delegate: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const worker = state.workers[0]!;
    expect(
      (await ctx.call(`/api/lead/tasks/${ctx.taskId}/workers/${worker.input.id}/cleanup`, {}))
        .status,
    ).not.toBe(200);
    const cleaned = await ctx.call(
      `/api/lead/tasks/${ctx.taskId}/workers/${worker.input.id}/cleanup`,
      { force: true },
    );
    expect(cleaned.status, JSON.stringify(cleaned.body)).toBe(200);
    expect(existsSync(worker.worktreePath!)).toBe(false);
    expect(ctx.app.coordinator.context(ctx.taskId)!.workers[0]!.snapshot?.patch).toContain(
      "result",
    );
    expect(ctx.app.repos.getTask(ctx.taskId)).not.toBeNull();
    expect(
      (await ctx.call(`/api/lead/tasks/${ctx.taskId}/workers/${worker.input.id}/cleanup`, {}))
        .status,
    ).toBe(200);
  });
  it("keeps in-place changes: finishes the task, drops the baseline and frees the folder", async () => {
    const ctx = await fixture({}, { workspace: "project" });
    const folder = ctx.project.canonicalPath;
    const git = ctx.app.coordinator.workspace.git;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const second = await ctx.call("/api/lead/tasks", {
      task: {
        projectId: ctx.project.id,
        title: "Second writer",
        prompt: "Build result",
        acceptanceCriteria: "Result exists",
      },
      policy: { leadAgentId: ctx.leadId, workspace: "project", continueAutomatically: true },
    });
    const secondId = (second.body as { id: string }).id;
    await ctx.app.coordinator.start(secondId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ctx.app.coordinator.context(secondId)!.workspace).toBeNull();

    // Changing the folder after the checks does not stop keeping; the review only notes it.
    const review = async () =>
      (
        (await (
          await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/in-place-review`)
        ).json()) as { changedSinceChecks: boolean }
      ).changedSinceChecks;
    expect(await review()).toBe(false);
    writeFileSync(join(folder, "late.txt"), "late");
    expect(await review()).toBe(true);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    const task = ctx.app.repos.getTask(ctx.taskId)!;
    expect(task.status).toBe("done");
    expect(task.lastResultSummary).toBe("Changes left uncommitted in your folder");
    expect(existsSync(join(folder, ".agents")), "no skill copies left in the folder").toBe(false);
    expect(existsSync(join(folder, "result.txt"))).toBe(true);
    expect(existsSync(join(folder, "late.txt"))).toBe(true);
    expect(
      (await git.run(folder, ["rev-parse", "--verify", `refs/kith/baseline/${ctx.taskId}`])).code,
    ).not.toBe(0);
    await expect(ctx.app.coordinator.start(ctx.taskId, "more work")).rejects.toThrow(/closed/);
    // The waiting in-place task now starts on its own.
    const state = await finished(ctx.app, secondId);
    expect(state.blocker).toBeNull();
    expect(state.reviewReady).toBe(true);
  });
  it("keeps in-place changes whose check record predates content fingerprints", async () => {
    const ctx = await fixture({}, { workspace: "project" });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const state = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    delete state.verification.contentFingerprint;
    state.verification.fingerprint = "an older format";
    ctx.app.coordinator.workflows.save(ctx.taskId, state);
    const review = (await (
      await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/in-place-review`)
    ).json()) as { changedSinceChecks: boolean };
    expect(review.changedSinceChecks).toBe(true);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("done");
    expect(
      (
        await ctx.app.coordinator.workspace.git.run(ctx.project.canonicalPath, [
          "rev-parse",
          "--verify",
          `refs/kith/baseline/${ctx.taskId}`,
        ])
      ).code,
    ).not.toBe(0);
  });
  it("keeps changes only for in-place tasks", async () => {
    const ctx = await fixture();
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const kept = await ctx.call(`/api/lead/tasks/${ctx.taskId}/keep`, {
      generation: run.generation,
      revision: run.revision,
    });
    expect(kept.status).not.toBe(200);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("awaiting_review");
  });
  it("waits for an earlier in-place task's changes to be committed, then starts", async () => {
    const ctx = await fixture({}, { workspace: "project" });
    await ctx.app.coordinator.start(ctx.taskId);
    const first = await finished(ctx.app, ctx.taskId);
    expect(first.reviewReady).toBe(true);
    // The first task's change waits in the folder for the user; Kith never commits it.
    expect(existsSync(join(ctx.project.canonicalPath, "result.txt"))).toBe(true);
    const second = await ctx.call("/api/lead/tasks", {
      task: {
        projectId: ctx.project.id,
        title: "Second writer",
        prompt: "Build result",
        acceptanceCriteria: "Result exists",
      },
      policy: {
        leadAgentId: ctx.leadId,
        workspace: "project",
        continueAutomatically: true,
      },
    });
    const secondId = (second.body as { id: string }).id;
    await ctx.app.coordinator.start(secondId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    // It waits (not fails), and says why.
    expect(ctx.app.repos.getTask(secondId)!.status).not.toBe("needs_attention");
    expect(ctx.app.coordinator.waitingReason(secondId)).toContain(
      'uncommitted changes from "Workflow task"',
    );
    // The user commits the first task's change; the second then starts on its own.
    const git = ctx.app.coordinator.workspace.git;
    await git.runOrThrow(ctx.project.canonicalPath, ["add", "-A"]);
    await git.runOrThrow(ctx.project.canonicalPath, ["commit", "-m", "Keep the first task"]);
    const state = await finished(ctx.app, secondId);
    expect(state.blocker).toBeNull();
    expect(state.reviewReady).toBe(true);
  });
  it("keeps a second in-place writer queued until ownership is released", async () => {
    const ctx = await fixture({}, { workspace: "project", continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const second = await ctx.call("/api/lead/tasks", {
      task: {
        projectId: ctx.project.id,
        title: "Second writer",
        prompt: "Build result",
        acceptanceCriteria: "Result exists",
      },
      policy: {
        leadAgentId: ctx.leadId,
        workspace: "project",
        continueAutomatically: false,
      },
    });
    const secondId = (second.body as { id: string }).id;
    await ctx.app.coordinator.start(secondId);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ctx.app.coordinator.context(secondId)!.workspace).toBeNull();
    await ctx.app.coordinator.stop(ctx.taskId, true);
    const state = await finished(ctx.app, secondId);
    expect(state.plan).toHaveLength(1);
  });
  it("deduplicates start requests and rejects request ID reuse with changed guidance", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    const request = {
      text: "Use the saved objective",
      requestId: "start-once",
      expectedRevision: ctx.app.coordinator.core.get(ctx.taskId)!.revision,
    };
    expect((await ctx.call(`/api/lead/tasks/${ctx.taskId}/start`, request)).status).toBe(200);
    expect((await ctx.call(`/api/lead/tasks/${ctx.taskId}/start`, request)).status).toBe(200);
    expect(
      (
        await ctx.call(`/api/lead/tasks/${ctx.taskId}/start`, {
          ...request,
          text: "Different instruction",
        })
      ).status,
    ).not.toBe(200);
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.repos.listAttempts(ctx.taskId)).toHaveLength(1);
  });
  it("uses safe root cleanup for merged child workspaces and preserves their snapshots", async () => {
    const ctx = await fixture({ delegate: true });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const branch = (
      await ctx.app.coordinator.workspace.git.runOrThrow(ctx.project.canonicalPath, [
        "branch",
        "--show-current",
      ])
    ).trim();
    expect(
      (await ctx.call(`/api/tasks/${ctx.taskId}/merge`, { destinationBranch: branch })).status,
    ).toBe(200);
    const cleaned = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, { deleteBranch: false });
    expect(cleaned.status, JSON.stringify(cleaned.body)).toBe(200);
    expect(state.workers.every((worker) => !existsSync(worker.worktreePath!))).toBe(true);
    expect(
      ctx.app.coordinator.context(ctx.taskId)!.workers.every((worker) => !!worker.snapshot?.patch),
    ).toBe(true);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("done");
  });
  it("only creates lead tasks while allowing historical task reads", async () => {
    const ctx = await fixture();
    expect(
      (await ctx.call("/api/tasks", { projectId: ctx.project.id, title: "Old", prompt: "Old" }))
        .status,
    ).not.toBe(201);
    const created = await ctx.call("/api/lead/tasks", {
      task: { projectId: ctx.project.id, title: "New default", prompt: "Build result" },
      policy: { leadAgentId: ctx.leadId },
    });
    expect(created.status).toBe(201);
    expect(ctx.app.coordinator.core.get((created.body as { id: string }).id)).not.toBeNull();
  });
  it("settles workspace preparation before cancellation returns and never starts a native turn", async () => {
    const ctx = await fixture();
    const workspace = ctx.app.coordinator.workspace;
    const root = workspace.root.bind(workspace);
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const preparing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    workspace.root = async (...args: Parameters<typeof root>) => {
      entered();
      await barrier;
      return root(...args);
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await preparing;
    let stopped = false;
    const stop = ctx.app.coordinator.stop(ctx.taskId, true).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(stopped).toBe(false);
    release();
    await stop;
    expect(ctx.app.coordinator.isActive(ctx.taskId)).toBe(false);
    expect(ctx.app.repos.listAttempts(ctx.taskId)).toHaveLength(0);
    expect(ctx.app.repos.getTask(ctx.taskId)!.status).toBe("cancelled");
  });

  it("cancels a conflicting merge, then has it resolved on top of the task code without a lead turn", async () => {
    const ctx = await fixture({ delegate: true, dependencies: true });
    const git = ctx.app.coordinator.workspace.git;
    const run = git.run.bind(git);
    let injected = false;
    git.run = async (...args: Parameters<typeof git.run>) => {
      if (!injected && gitSubcommand(args[1]) === "merge" && args[1].includes("--no-ff")) {
        injected = true;
        writeFileSync(join(args[0], "result0.txt"), "conflicting edit");
        await run(args[0], ["add", "result0.txt"]);
        await run(args[0], ["commit", "-m", "External conflicting change"]);
      }
      return run(...args);
    };
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    // The conflicting merge was cancelled (the task branch stayed clean), the worker's work and
    // the conflict are recorded, and Kith started a resolution attempt itself: it replaced the
    // conflicted assignment and landed. The dependent step ran only after that.
    const [conflicted, resolution, dependent] = state.workers;
    expect(conflicted!.input.id).toBe("work-0-work");
    expect(conflicted!.integration?.state).toBe("conflicted");
    expect(conflicted!.integration?.conflictFiles).toEqual(["result0.txt"]);
    expect(conflicted!.snapshot?.patch).toContain("result");
    expect(resolution!.input.supersedesAssignmentId).toBe("work-0-work");
    expect(resolution!.integrationState).toBe("verified");
    expect(dependent!.input.stepIds).toEqual(["work-1"]);
    expect(dependent!.integrationState).toBe("verified");
    expect(state.repairs).toBe(1);
    expect(
      ctx.app.coordinator.core
        .decisions(ctx.taskId)
        .some((entry) => entry.decision.action === "repair"),
    ).toBe(false);
    expect(
      (await git.run(state.workspace!.path, ["rev-parse", "--verify", "MERGE_HEAD"])).code,
    ).not.toBe(0);
    expect((await git.runOrThrow(state.workspace!.path, ["status", "--porcelain=v1"])).trim()).toBe(
      "",
    );
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    expect(
      ctx.app.events
        .listSince(0, { taskId: ctx.taskId }, 5000)
        .some((event) => JSON.stringify(event.payload).includes("integration_conflict")),
    ).toBe(true);
  });
  it("lets a second task plan but holds its implementation back at the limit", async () => {
    const ctx = await fixture({ permission: true });
    ctx.app.settings.update({ maxLeadWorkerAgents: 1 });
    await ctx.app.coordinator.start(ctx.taskId);
    await until(() =>
      ctx.app.repos
        .listInteractions({ taskId: ctx.taskId })
        .some((entry) => entry.status === "pending"),
    );
    const created = await ctx.call("/api/lead/tasks", {
      task: {
        projectId: ctx.project.id,
        title: "Second account user",
        prompt: "Build result",
        acceptanceCriteria: "Result exists",
      },
      policy: {
        leadAgentId: ctx.leadId,
        continueAutomatically: true,
      },
    });
    const secondId = (created.body as { id: string }).id;
    await ctx.app.coordinator.start(secondId);
    await until(() => ctx.app.coordinator.context(secondId)!.plan.length > 0);
    expect(ctx.app.repos.listAttempts(secondId)).toHaveLength(1);
    await ctx.app.coordinator.stop(ctx.taskId, true);
    await until(() => ctx.app.repos.listAttempts(secondId).length > 1);
    await ctx.app.coordinator.stop(secondId, true);
    expect(ctx.app.coordinator.isActive(ctx.taskId)).toBe(false);
    expect(ctx.app.coordinator.isActive(secondId)).toBe(false);
  });

  it("lets the user revise a pending proposal without granting implementation authority", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const old = ctx.app.coordinator.core.get(ctx.taskId)!;
    const original = ctx.app.coordinator.core.decisions(ctx.taskId).at(-1)!;
    ctx.behavior.noProgress = true;
    const revised = await ctx.call(`/api/lead/tasks/${ctx.taskId}/revise`, {
      generation: old.generation,
      revision: old.revision,
      text: "Please revise the approach",
    });
    expect(revised.status).toBe(200);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.planRevisions).toHaveLength(2);
    expect(state.approved).toBe(false);
    expect(existsSync(join(state.workspace!.path, "result.txt"))).toBe(false);
    await expect(
      ctx.app.coordinator.approve(ctx.taskId, old.generation, old.revision, original.decision.id),
    ).rejects.toThrow();
  });
  it("waits for the just-finishing lead turn before taking a plan decision", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const registry = ctx.app.coordinator as unknown as {
      register(execution: unknown): void;
      unregister(id: string): void;
    };
    // The lead turn that proposed the plan is still ending.
    registry.register({ id: "finishing-lead", taskId: ctx.taskId, role: "supervisor", job: null });
    ctx.behavior.noProgress = true;
    let settled = false;
    const revising = ctx.app.coordinator
      .revise(ctx.taskId, run.generation, run.revision, "Please revise")
      .finally(() => {
        settled = true;
      });
    // Many event-loop turns pass: the decision still waits for the execution to end.
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    registry.unregister("finishing-lead");
    await expect(revising).resolves.toBeTruthy();
    await finished(ctx.app, ctx.taskId);
  });
  it("tells the user the lead is still finishing when its turn does not end in time", async () => {
    const ctx = await fixture({}, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    const proposal = ctx.app.coordinator.core
      .decisions(ctx.taskId)
      .find((entry) => entry.approval === "pending")!;
    const registry = ctx.app.coordinator as unknown as {
      register(execution: unknown): void;
      unregister(id: string): void;
    };
    registry.register({ id: "stuck-lead", taskId: ctx.taskId, role: "supervisor", job: null });
    ctx.app.coordinator.leadFinishWaitMs = 20;
    await expect(
      ctx.app.coordinator.approve(ctx.taskId, run.generation, run.revision, proposal.decision.id),
    ).rejects.toThrow("The lead is still finishing — try again in a moment.");
    await expect(
      ctx.app.coordinator.revise(ctx.taskId, run.generation, run.revision, "x"),
    ).rejects.toThrow("The lead is still finishing");
    registry.unregister("stuck-lead");
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).toBe("awaiting_approval");
  });
  it("persists bounded verification logs and explicitly labels truncated evidence", async () => {
    const ctx = await fixture();
    ctx.app.repos.updateProject(ctx.project.id, {
      verificationCommands: [
        {
          name: "large-log",
          kind: "test",
          argv: [process.execPath, "-e", "process.stdout.write('x'.repeat(300000))"],
          cwd: null,
          timeoutMs: 2000,
          required: true,
          enabled: true,
        },
      ],
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.verification.status).toBe("passed");
    const logs = ctx.app.coordinator.verification.listRuns(ctx.taskId);
    expect(logs[0]!.stdoutExcerpt).toContain("truncated");
    const artifact = JSON.parse(readFileSync(logs[0]!.artifactPath!, "utf8"));
    expect(artifact.captureTruncated).toBe(true);
    expect(artifact.stdout.length).toBeLessThan(263000);
  });
  it("approves delegated work packages without asking again for each worker or review turn", async () => {
    const ctx = await fixture({ delegate: true }, { continueAutomatically: false });
    await ctx.app.coordinator.start(ctx.taskId);
    let approvals = 0;
    for (let i = 0; i < 4; i++) {
      const state = await finished(ctx.app, ctx.taskId);
      if (state.reviewReady || state.blocker) break;
      const run = ctx.app.coordinator.core.get(ctx.taskId)!;
      expect(run.phase).toBe("awaiting_approval");
      const pending = ctx.app.coordinator.core.decisions(ctx.taskId).at(-1)!;
      await ctx.app.coordinator.approve(
        ctx.taskId,
        run.generation,
        run.revision,
        pending.decision.id,
      );
      approvals++;
    }
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker).toBeNull();
    expect(state.reviewReady).toBe(true);
    // Only the plan needs approval; Kith starts the approved steps itself.
    expect(approvals).toBe(1);
    expect(ctx.behavior.peak).toBe(2);
  });
});
