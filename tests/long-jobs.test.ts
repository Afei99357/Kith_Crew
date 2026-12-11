/**
 * A worker starts a long job through Kith and ends its turn: the step waits (no failure, no
 * prompting), and when the job ends Kith wakes the same worker once with its result.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readJob } from "../apps/server/src/sandbox/jobs.js";
import { sandboxAvailable } from "../apps/server/src/sandbox/sandbox-manager.js";
import { isProcessAlive as alive } from "../apps/server/src/util/process.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(cleanup);
const available = (await sandboxAvailable()).ok;

describe.skipIf(!available)("a long job", () => {
  it("runs on its own, the worker waits, and is woken once with the result", async () => {
    const ctx = await fixture({
      delegate: true,
      startJob: "sleep 2; echo trained > trained.txt; echo training done",
    });
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [job] = state.jobs ?? [];
    expect(job).toMatchObject({ state: "exited", exitCode: 0, name: "test job" });
    // Woken once, in its conversation, with the exit code and the output.
    expect(ctx.behavior.jobNotes).toHaveLength(1);
    expect(ctx.behavior.jobNotes![0]).toContain("finished with exit code 0");
    expect(ctx.behavior.jobNotes![0]).toContain("training done");
    // The note points to the full log, which the worker may read.
    expect(ctx.behavior.jobNotes![0]).toContain(
      `Its full log is ${join(job!.folder, "output.log")}`,
    );
    const worker = state.workers.find((entry) => entry.input.id === job!.workerId)!;
    expect(worker.attemptFailures ?? []).toEqual([]);
    expect(worker.report?.outcome).toBe("done");
    expect(worker.waitingJob ?? null).toBeNull();
    // The job ran in the worker's workspace: its file is part of the worker's result.
    expect(existsSync(join(worker.worktreePath!, "trained.txt"))).toBe(true);
  }, 90_000);

  it("resuming while a worker waits for its job: the task waits for it, nothing to start", async () => {
    const ctx = await fixture({ delegate: true, startJob: "sleep 120" });
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    const state = () => ctx.app.coordinator.workflows.get(ctx.taskId)!;
    // As on 8892 before the restart: the task is just waiting for a worker's job.
    const phase = () => ctx.app.coordinator.core.get(ctx.taskId)!.phase;
    const waiting = () =>
      phase() === "waiting_workers" &&
      state().workers.some((w) => w.waitingJob) &&
      state().workers.every((w) => w.waitingJob || w.integrationState === "verified") &&
      // …and the lead has checked them: only the waiting step is unfinished.
      state().plan.filter((step) => step.status !== "completed").length === 1 &&
      // …and its turn has ended: no agent runs, only the job.
      !ctx.app.coordinator.isActive(ctx.taskId);
    for (let i = 0; i < 1200 && !waiting(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(waiting()).toBe(true);
    expect(state().workers.some((w) => w.waitingJob)).toBe(true);
    // No agent runs, yet Kith goes on by itself: the page offers Pause, not Resume.
    expect(ctx.app.coordinator.isActive(ctx.taskId)).toBe(false);
    expect(ctx.app.coordinator.inMotion(ctx.taskId)).toBe(true);
    await ctx.app.coordinator.stop(ctx.taskId);
    // Paused: Kith waits for you (the job runs on), so Resume is the next step.
    expect(ctx.app.coordinator.inMotion(ctx.taskId)).toBe(false);
    const resumed = await ctx.app.coordinator.start(ctx.taskId);
    // Live (8892): resume set "queued", and the page offered "Start lead" for a running job.
    expect(resumed.phase).toBe("waiting_workers");
    expect(ctx.app.coordinator.inMotion(ctx.taskId)).toBe(true);
    await ctx.app.coordinator.stop(ctx.taskId, true);
  }, 90_000);

  it("a permission the task gets while a job runs reaches the job", async () => {
    const ctx = await fixture({ delegate: true, startJob: "sleep 120" });
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    const state = () => ctx.app.coordinator.workflows.get(ctx.taskId)!;
    for (let i = 0; i < 400 && !state().jobs?.length; i++)
      await new Promise((r) => setTimeout(r, 50));
    const job = state().jobs![0]!;
    const network = () =>
      JSON.parse(readFileSync(join(job.folder, "network.json"), "utf8")) as { internet: boolean };
    expect(network().internet).toBe(false);
    // The user allows the internet for the task (as from any agent's question).
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    ctx.app.coordinator.workflows.mutate(ctx.taskId, run.generation, (value) => {
      value.sandboxGrants = [...(value.sandboxGrants ?? []), "*"];
    });
    ctx.app.coordinator.checkJobs();
    expect(network().internet).toBe(true);
    await ctx.app.coordinator.stop(ctx.taskId, true);
  }, 90_000);

  it("a site a job may not reach yet is asked in Needs you; the answer reaches the running job", async () => {
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => res.end("hello")).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const ctx = await fixture({
        delegate: true,
        startJob: `curl -s -m 40 --noproxy '' -x "$HTTP_PROXY" -o /dev/null -w 'code=%{http_code}' http://localhost:${port}/; echo`,
      });
      const task = ctx.app.repos.getTask(ctx.taskId)!;
      // Local services ask first in this project.
      ctx.app.repos.updateProject(task.projectId, {
        agentAccess: { projectOnlyReads: false, noDevices: false, noLocalServices: true },
      });
      ctx.app.coordinator.watchJobs(200);
      await ctx.app.coordinator.start(ctx.taskId);
      const needs = () =>
        ctx.app.coordinator.needsOf(ctx.taskId).filter((item) => item.id.startsWith("jobask:"));
      for (let i = 0; i < 400 && !needs().length; i++) await new Promise((r) => setTimeout(r, 50));
      const [item] = needs();
      expect(item).toMatchObject({
        kind: "permission",
        topic: "site",
        title: `Allow localhost:${port}?`,
        detail: `The job "test job" wants to reach the local service localhost:${port}`,
      });
      expect(item!.actions.map((action) => action.id)).toEqual(["once", "deny"]);
      expect(item!.who).toMatch(/^Step \d+'s job$/);
      await ctx.app.coordinator.answerNeed(ctx.taskId, item!.id, { action: "once" });
      expect(needs()).toEqual([]);
      const state = await finished(ctx.app, ctx.taskId);
      // The held request went through: the job ended well and its worker reported.
      expect(state.jobs![0]).toMatchObject({ state: "exited", exitCode: 0 });
      expect(ctx.behavior.jobNotes![0]).toContain("code=200");
      // Answering twice is refused; the answer is in the task's permission record.
      await expect(
        ctx.app.coordinator.answerNeed(ctx.taskId, item!.id, { action: "deny" }),
      ).rejects.toThrow(/no longer waiting/);
      expect(state.accessAnswers).toMatchObject([
        { access: [{ kind: "site", value: `localhost:${port}` }], answer: "allow_once" },
      ]);
    } finally {
      server.close();
    }
  }, 90_000);

  it("a job's question closes when the task gets the permission another way; Deny refuses it", async () => {
    const ctx = await fixture({
      delegate: true,
      startJob: `curl -s -m 20 --noproxy '' -x "$HTTP_PROXY" -o /dev/null http://blocked.invalid/; echo "curl=$?"; curl -s -m 20 --noproxy '' -x "$HTTP_PROXY" -o /dev/null http://other.invalid/; echo "curl=$?"`,
    });
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    const needs = () =>
      ctx.app.coordinator.needsOf(ctx.taskId).filter((item) => item.id.startsWith("jobask:"));
    for (let i = 0; i < 400 && !needs().length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(needs()[0]).toMatchObject({
      topic: "internet",
      title: "Allow this task to use the internet?",
      detail: 'The job "test job" wants to reach blocked.invalid',
    });
    expect(needs()[0]!.actions.map((action) => action.id)).toEqual(["always", "deny", "task"]);
    // Denied: the held connection is refused at once and the job moves on to the next site.
    await ctx.app.coordinator.answerNeed(ctx.taskId, needs()[0]!.id, { action: "deny" });
    for (let i = 0; i < 400 && !needs().length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(needs()[0]!.detail).toContain("other.invalid");
    // The task gets the internet another way (as from an agent's own question): no longer asked.
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    ctx.app.coordinator.workflows.mutate(ctx.taskId, run.generation, (value) => {
      value.sandboxGrants = [...(value.sandboxGrants ?? []), "*"];
    });
    ctx.app.coordinator.checkJobs();
    expect(needs()).toEqual([]);
    await ctx.app.coordinator.stop(ctx.taskId, true);
  }, 90_000);

  it("checks in on a running job: its owner is woken with the log's end, then waits again", async () => {
    const ctx = await fixture({
      delegate: true,
      startJob: "for i in $(seq 1 32); do echo tick $i; sleep 0.25; done; echo trained",
    });
    // The 1st and 2nd check-ins, counted from the job's start (15 and 30 minutes in real use).
    ctx.app.coordinator.jobCheckInMs = (count) => [800, 4000][count] ?? 600_000;
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () => ctx.app.coordinator.core.get(ctx.taskId)!.phase === "awaiting_review",
      30_000,
    );
    const state = await finished(ctx.app, ctx.taskId);
    const [job] = state.jobs ?? [];
    expect(job).toMatchObject({ state: "exited", exitCode: 0, checkIns: 2 });
    expect(ctx.behavior.checkIns).toHaveLength(2);
    const [first, second] = ctx.behavior.checkIns!;
    expect(first).toContain(`check-in on your job ${job!.id}`);
    expect(first).toMatch(/tick \d+/);
    expect(first).toContain("since it started");
    expect(first).toContain(`{"kind":"job_stop","id":"${job!.id}"}`);
    expect(second).toContain("since the last check-in");
    // Checked twice, woken once for the end, no failure counted, and the step reported.
    expect(ctx.behavior.jobNotes).toHaveLength(1);
    const worker = state.workers.find((entry) => entry.input.id === job!.workerId)!;
    expect(worker.attemptFailures ?? []).toEqual([]);
    expect(worker.report?.outcome).toBe("done");
  }, 90_000);

  it("a stuck job: its owner stops it at the check-in and starts it again", async () => {
    const ctx = await fixture({
      delegate: true,
      startJob: "sleep 120",
      stopAtCheckIn: "echo restarted; echo trained > trained.txt",
    });
    ctx.app.coordinator.jobCheckInMs = (count) => [1000][count] ?? 600_000;
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () => ctx.app.coordinator.core.get(ctx.taskId)!.phase === "awaiting_review",
      30_000,
    );
    const state = await finished(ctx.app, ctx.taskId);
    expect(ctx.behavior.stopReply).toMatchObject({ ok: true, result: { stopped: true } });
    expect(state.jobs).toMatchObject([
      { state: "stopped", name: "test job" },
      { state: "exited", exitCode: 0, name: "test job again" },
    ]);
    // Its own stop is not reported back to it as the user's; only the new job's end is.
    expect(ctx.behavior.jobNotes).toHaveLength(1);
    expect(ctx.behavior.jobNotes![0]).toContain("restarted");
    expect(ctx.behavior.jobNotes![0]).not.toContain("was stopped by the user");
    const worker = state.workers.find((entry) => entry.input.id === state.jobs![0]!.workerId)!;
    expect(worker.report?.outcome).toBe("done");
    expect(worker.attemptFailures ?? []).toEqual([]);
  }, 90_000);

  it("cancelling the task stops its jobs; pausing leaves them running", async () => {
    const ctx = await fixture({ delegate: true, startJob: "sleep 120" });
    ctx.app.coordinator.watchJobs(200);
    await ctx.app.coordinator.start(ctx.taskId);
    const jobs = () => ctx.app.coordinator.workflows.get(ctx.taskId)?.jobs ?? [];
    for (let i = 0; i < 200 && !jobs().length; i++) await new Promise((r) => setTimeout(r, 50));
    const job = jobs()[0]!;
    const pid = readJob(job.folder).status!.pid!;
    await ctx.app.coordinator.stop(ctx.taskId);
    await new Promise((r) => setTimeout(r, 500));
    expect(alive(pid)).toBe(true);
    await ctx.app.coordinator.stop(ctx.taskId, true);
    for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
  }, 90_000);

  it("a cancelled task's jobs are recorded as stopped, and the job check passes over them", async () => {
    const ctx = await fixture({ delegate: true, startJob: "sleep 120" });
    await ctx.app.coordinator.start(ctx.taskId);
    const jobs = () => ctx.app.coordinator.workflows.get(ctx.taskId)?.jobs ?? [];
    for (let i = 0; i < 200 && !jobs().length; i++) await new Promise((r) => setTimeout(r, 50));
    const pid = readJob(jobs()[0]!.folder).status!.pid!;
    await ctx.app.coordinator.stop(ctx.taskId, true);
    expect(jobs()[0]).toMatchObject({ state: "stopped", endedAt: expect.any(String) });
    for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    // The job's process has ended: the check (on a timer, where a throw would end Kith) has
    // nothing to record on the cancelled task.
    expect(() => ctx.app.coordinator.checkJobs()).not.toThrow();
  }, 90_000);
});
