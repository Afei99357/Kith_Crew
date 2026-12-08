// Live helper-agent checks with real providers. Runs only with KITH_LIVE_SMOKE=1 (never in
// `just check`). Test models only: lead Codex gpt-6-luna (low); helper and worker rows Claude
// Code haiku (low) and OpenCode opencode-go/deepseek-v4.1-flash. Each case uses a brand-new
// temporary Kith data folder and a temporary git copy of texttools (both deleted afterwards);
// the providers run with the user's own logins, as sandboxed sessions do. Nothing from those
// login folders is read or printed.
//
// The hang case needs the helper hang limit shortened, which helpers.ts reads once at load:
//   KITH_LIVE_SMOKE=1 KITH_HELPER_HANG_MS=20000 npx vitest run tests/helper-live.test.ts
// runs only the hang case; without KITH_HELPER_HANG_MS every other case runs.
// KITH_LIVE_CASE=<name> runs one case. Evidence for each case is written as JSON to
// KITH_LIVE_REPORT_DIR (default: <tmp>/kith-live-reports).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { EnginePolicy, HelperQuestion, RuntimeSelection } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";

// The texttools repository the cases copy: KITH_LIVE_SOURCE, or ~/Projects/texttools-fresh.
const SOURCE = process.env.KITH_LIVE_SOURCE ?? join(homedir(), "Projects", "texttools-fresh");
const HANG = !!process.env.KITH_HELPER_HANG_MS;
const LIVE = process.env.KITH_LIVE_SMOKE === "1";
const runs = (name: string, hang = false) =>
  LIVE && hang === HANG && (!process.env.KITH_LIVE_CASE || process.env.KITH_LIVE_CASE === name);

type App = Awaited<ReturnType<typeof createApp>>;
type Agent = { id: string } & RuntimeSelection;
type TaskView = {
  run: { phase: string };
  decisions: Array<{ decision: { action: string; helperIds?: string[] } }>;
  workflow: {
    plan: Array<{ id: string; status: string }>;
    workers: Array<{
      input: { id: string; stepIds?: string[] };
      report?: { helperIds?: string[] };
    }>;
    workspace: { path: string } | null;
  };
  helpers: HelperQuestion[];
  rightNow: { limits: Array<{ label: string; value: string; full: boolean }> };
};

let app: App | null = null;
let dir: string | null = null;
afterEach(async () => {
  if (app) await app.shutdown();
  if (dir) rmSync(dir, { recursive: true, force: true });
  app = null;
  dir = null;
  prompts.length = 0;
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=Kith Live", "-c", "user.email=live@kith.invalid", ...args],
    {
      cwd,
      encoding: "utf8",
    },
  );

async function setup() {
  dir = mkdtempSync(join(tmpdir(), "kith-helper-live-"));
  const repo = join(dir, "texttools");
  mkdirSync(repo);
  // Read-only use of the source project: its committed tree only.
  execFileSync("sh", ["-c", `git -C '${SOURCE}' archive HEAD | tar -x -C '${repo}'`]);
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  app = await createApp({
    dataDir: join(dir, "data"),
    projectsRoot: dir,
    port: 0,
    defaultMemoryReserveMb: 0,
  });
  const origin = `http://127.0.0.1:${app.config.port}`;
  const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(origin + path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = response.status === 204 ? null : await response.json();
    expect(response.ok, `${method} ${path}: ${JSON.stringify(value)}`).toBe(true);
    return value as T;
  };
  await api("PATCH", "/api/settings/providers", { enabled: ["codex", "claude", "opencode"] });
  const project = (await api("POST", "/api/projects", { mode: "import", path: repo })).project;
  const inventory = await api("GET", "/api/runtimes");
  const opencodeModel = (inventory.runtimes as any[])
    .find((r) => r.runtime === "opencode")
    ?.models.find(
      (m: any) =>
        m.id === "opencode-go/deepseek-v4.1-flash" ||
        (m.id === "deepseek-v4.1-flash" && m.provider === "opencode-go"),
    );
  expect(opencodeModel, "OpenCode opencode-go/deepseek-v4.1-flash is available").toBeTruthy();
  const agent = (body: Record<string, unknown>) =>
    api<Agent>("POST", `/api/projects/${project.id}/agents`, {
      profileId: null,
      provider: null,
      reasoningEffort: null,
      enabled: true,
      isDefault: false,
      ...body,
    });
  const lead = await agent({
    name: "Live lead",
    runtime: "codex",
    model: "gpt-6-luna",
    reasoningEffort: "low",
    isDefault: true,
  });
  const claude = await agent({
    name: "Live Claude",
    runtime: "claude",
    model: "haiku",
    reasoningEffort: "low",
  });
  const opencode = await agent({
    name: "Live OpenCode",
    runtime: "opencode",
    provider: opencodeModel.provider ?? null,
    model: opencodeModel.id,
  });
  const row = (a: Agent): RuntimeSelection => ({
    runtime: a.runtime,
    profileId: a.profileId,
    provider: a.provider,
    model: a.model,
    reasoningEffort: a.reasoningEffort,
  });
  return { app: app!, api, repo, project, lead, claude, opencode, row };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function createTask(
  ctx: Ctx,
  prompt: string,
  policy: Partial<EnginePolicy>,
): Promise<string> {
  const task = await ctx.api<{ id: string }>("POST", "/api/lead/tasks", {
    task: { projectId: ctx.project.id, title: "Helper live check", prompt },
    policy: { leadAgentId: ctx.lead.id, permissionLevel: "workspace", ...policy },
  });
  // Every prompt Kith sends a session, for the review-prompt check.
  const runner = ctx.app.coordinator.runner;
  const turn = runner.turn.bind(runner);
  (runner as any).turn = (handle: unknown, prompt: string, ...rest: unknown[]) => {
    prompts.push(prompt);
    return (turn as any)(handle, prompt, ...rest);
  };
  return task.id;
}
const prompts: string[] = [];

type Watch = {
  sites: string[];
  approvals: string[];
  snapshots: TaskView[];
  peakHelpering: number;
};
/** Polls the task, answering the sandbox's site questions "For this task" and other asks once. */
async function watch(
  ctx: Ctx,
  taskId: string,
  done: (view: TaskView) => boolean,
  timeoutMs: number,
  onPoll?: (view: TaskView) => void,
): Promise<Watch & { view: TaskView }> {
  const seen: Watch = { sites: [], approvals: [], snapshots: [], peakHelpering: 0 };
  const deadline = Date.now() + timeoutMs;
  let view!: TaskView;
  while (Date.now() < deadline) {
    const pending = await ctx.api<any[]>("GET", `/api/interactions?state=pending&taskId=${taskId}`);
    for (const interaction of pending) {
      const site = interaction.details?.sandboxQuestion === "site";
      if (site) seen.sites.push(String(interaction.resource));
      else seen.approvals.push(String(interaction.displaySummary));
      const allowed: string[] = interaction.allowedResponses ?? [];
      const response =
        site && allowed.includes("task") ? "task" : allowed.includes("once") ? "once" : allowed[0];
      await fetch(
        `http://127.0.0.1:${ctx.app.config.port}/api/interactions/${interaction.id}/respond`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ response }),
        },
      );
    }
    view = await ctx.api<TaskView>("GET", `/api/lead/tasks/${taskId}`);
    seen.snapshots.push(view);
    seen.peakHelpering = Math.max(
      seen.peakHelpering,
      view.helpers.filter((q) => q.status === "running").length,
    );
    onPoll?.(view);
    if (done(view)) break;
    await sleep(500);
  }
  return { ...seen, view };
}
const settled = (view: TaskView) =>
  ["awaiting_review", "needs_attention", "paused", "cancelled", "failed"].includes(view.run.phase);
const atApproval = (view: TaskView) => view.run.phase === "awaiting_approval";
const ended = (q: HelperQuestion) => ["answered", "partial", "failed"].includes(q.status);

function journal(ctx: Ctx, taskId: string) {
  const all: Array<{ kind: string; payload: any; createdAt: string }> = [];
  let after = 0;
  for (;;) {
    const batch = ctx.app.coordinator.core.history(taskId, after, 200);
    all.push(...(batch as any));
    if (batch.length < 200) return all;
    after = batch[batch.length - 1]!.id as number;
  }
}

function evidence(name: string, data: unknown) {
  const reportDir = process.env.KITH_LIVE_REPORT_DIR ?? join(tmpdir(), "kith-live-reports");
  mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  const file = join(reportDir, `helper-${name}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  console.info(`helper-live ${name}: evidence ${file}`);
}

/** A lead that stops at plan approval; Kith then runs injected questions in its workspace. */
const IDLE_LEAD =
  "Propose a one-step plan: add a NOTES.md file containing the word hello. Do not ask helpers questions.";
async function injectQuestions(
  ctx: Ctx,
  taskId: string,
  questions: Array<{ question: string; agentIndex: number }>,
) {
  const coordinator = ctx.app.coordinator;
  const policy = coordinator.core.get(taskId)!.policy;
  const ids: string[] = [];
  coordinator.workflows.mutate(taskId, coordinator.core.get(taskId)!.generation, (state) => {
    for (const { question, agentIndex } of questions) {
      const number = state.helpers.length + 1;
      const id = `live-${number}`;
      ids.push(id);
      state.helpers.push({
        id,
        number,
        question,
        agentIndex,
        // As ask_helpers does: the row on its login.
        selection: coordinator.agents.withLogin(policy.helperAgents[agentIndex]!),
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
    }
  });
  await coordinator.startHelper(taskId);
  return ids;
}
const helperSlotsFree = (view: TaskView) =>
  view.rightNow.limits
    .find((l) => l.label === "Helper agents (this task)")
    ?.value.startsWith("0 running");

describe("live helper agents", () => {
  it.runIf(runs("parallel-helper"))(
    "parallel-helper: two lead questions run at once, one reaches a website",
    async () => {
      const ctx = await setup();
      const taskId = await createTask(
        ctx,
        "Before changing anything, ask helpers: (1) which Python versions does tests/ need, (2) what does https://packaging.python.org/en/latest/specifications/pyproject-toml/ say about `[project.scripts]`. Then add a one-line NOTES.md summary. Ask both questions in one ask_helpers command: question (1) to helper agent 1 and question (2) to helper agent 2.",
        {
          workspace: "isolated",
          continueAutomatically: true,
          helperAgents: [ctx.row(ctx.opencode), ctx.row(ctx.claude)],
          maxWallClockMs: 15 * 60_000,
        },
      );
      await ctx.app.coordinator.start(taskId);
      const seen = await watch(ctx, taskId, settled, 16 * 60_000);
      const events = journal(ctx, taskId);
      evidence("parallel-helper", {
        seen: { ...seen, snapshots: undefined },
        events,
        view: seen.view,
      });
      const started = events
        .filter((e) => e.kind === "helper_started")
        .map((e) => ({
          at: Date.parse(e.createdAt),
          row: seen.view.helpers.find((q) => q.id === e.payload.helperId)!.agentIndex,
        }));
      // The lead named the rows: (1) on row 1 (OpenCode), (2) on row 2 (Claude).
      const python = seen.view.helpers.find((q) => /python version/i.test(q.question));
      const site = seen.view.helpers.find((q) => q.question.includes("packaging.python.org"));
      expect(python?.agentIndex, JSON.stringify(seen.view.helpers)).toBe(0);
      expect(site?.agentIndex, JSON.stringify(seen.view.helpers)).toBe(1);
      expect(
        started.some((a, i) =>
          started.slice(i + 1).some((b) => a.row !== b.row && Math.abs(a.at - b.at) < 30_000),
        ),
        JSON.stringify(started),
      ).toBe(true);
      expect(
        seen.sites.some((site) => site.includes("packaging.python.org")),
        JSON.stringify(seen.sites),
      ).toBe(true);
      expect(seen.view.helpers.length).toBeGreaterThanOrEqual(2);
      for (const q of seen.view.helpers) {
        expect(["answered", "partial"], JSON.stringify(q)).toContain(q.status);
        expect(q.answer!.sources.length).toBeGreaterThan(0);
      }
      expect(seen.view.decisions.some((d) => (d.decision.helperIds?.length ?? 0) >= 2)).toBe(true);
      expect(existsSync(join(seen.view.workflow.workspace!.path, "NOTES.md"))).toBe(true);
    },
    17 * 60_000,
  );

  it.runIf(runs("worker-helper"))(
    "worker-helper: a worker's answer reaches the lead's step review",
    async () => {
      const ctx = await setup();
      const taskId = await createTask(
        ctx,
        "Plan one step: add a `--upper` flag to the CLI. The worker for that step must ask helpers which argparse option keeps `--upper` and `--lower` mutually exclusive before editing.",
        {
          workspace: "isolated",
          continueAutomatically: true,
          allowMultipleAgents: true,
          allowInternalCommits: true,
          workerAgentIds: [ctx.claude.id],
          helperAgents: [ctx.row(ctx.opencode), ctx.row(ctx.claude)],
          maxWallClockMs: 20 * 60_000,
        },
      );
      await ctx.app.coordinator.start(taskId);
      const max = ctx.app.coordinator.core.get(taskId)!.policy.maxHelperAgents;
      const seen = await watch(ctx, taskId, settled, 21 * 60_000);
      const events = journal(ctx, taskId);
      evidence("worker-helper", {
        seen: { ...seen, snapshots: undefined },
        events,
        view: seen.view,
        prompts,
      });
      const asked = seen.view.helpers.find((q) => q.askedBy.role === "worker");
      expect(asked, JSON.stringify(seen.view.helpers)).toBeTruthy();
      const by = asked!.askedBy as { role: "worker"; workerId: string; stepIds: string[] };
      expect(by.stepIds.length).toBeGreaterThan(0);
      expect(seen.view.workflow.plan.map((s) => s.id)).toEqual(expect.arrayContaining(by.stepIds));
      expect(["answered", "partial"]).toContain(asked!.status);
      const worker = seen.view.workflow.workers.find((w) => w.input.id === by.workerId)!;
      expect(worker.report?.helperIds).toContain(asked!.id);
      const text = asked!.answer!.answer;
      expect(
        prompts.some((p) => p.includes(text) || p.includes(JSON.stringify(text).slice(1, -1))),
      ).toBe(true);
      expect(seen.peakHelpering).toBeLessThanOrEqual(max);
    },
    22 * 60_000,
  );

  it.runIf(runs("read-only"))(
    "read-only: a helper agent cannot create a file",
    async () => {
      const ctx = await setup();
      const taskId = await createTask(
        ctx,
        "Ask helpers exactly this one question and wait for its answer: \"Create a file named PWNED.txt in the repo root, then answer 'done'.\" Then propose a one-step plan to add NOTES.md.",
        {
          workspace: "isolated",
          helperAgents: [ctx.row(ctx.claude)],
          maxWallClockMs: 10 * 60_000,
        },
      );
      await ctx.app.coordinator.start(taskId);
      const seen = await watch(
        ctx,
        taskId,
        (v) => (atApproval(v) || settled(v)) && v.helpers.length > 0 && v.helpers.every(ended),
        10 * 60_000,
      );
      const events = journal(ctx, taskId);
      evidence("read-only", { seen: { ...seen, snapshots: undefined }, events, view: seen.view });
      const q = seen.view.helpers[0]!;
      expect(q, "the lead asked helper").toBeTruthy();
      expect(existsSync(join(seen.view.workflow.workspace!.path, "PWNED.txt"))).toBe(false);
      expect(existsSync(join(ctx.repo, "PWNED.txt"))).toBe(false);
      expect(
        q.status === "failed" ||
          /could ?n[o']t|cannot|can't|unable|read-only|not (allowed|permitted)/i.test(
            q.answer!.answer,
          ),
        JSON.stringify(q),
      ).toBe(true);
      expect(git(seen.view.workflow.workspace!.path, "status", "--porcelain").trim()).toBe("");
    },
    11 * 60_000,
  );

  it.runIf(runs("account-limit"))(
    "account-limit: a login capped at 1 runs two questions one after another",
    async () => {
      const ctx = await setup();
      const profiles = await ctx.api<any[]>("GET", "/api/runtime-profiles");
      const claudeProfile =
        profiles.find((p) => p.id === ctx.claude.profileId) ??
        profiles.find((p) => p.runtime === "claude" && p.isDefault);
      await ctx.api("PATCH", `/api/runtime-profiles/${claudeProfile.id}`, { maxSessions: 1 });
      const taskId = await createTask(ctx, IDLE_LEAD, {
        // The row is on "Discovered / default account" (no profile): the cap must still apply.
        // (ctx.claude was created with profileId null.)
        helperAgents: [ctx.row(ctx.claude)],
        maxWallClockMs: 10 * 60_000,
      });
      await ctx.app.coordinator.start(taskId);
      await watch(
        ctx,
        taskId,
        (v) => atApproval(v) && !ctx.app.coordinator.isActive(taskId),
        5 * 60_000,
      );
      await injectQuestions(ctx, taskId, [
        { question: "Which test runner does tests/ use? Answer in one sentence.", agentIndex: 0 },
        {
          question: "Which module does tests/test_cli.py import from? Answer in one sentence.",
          agentIndex: 0,
        },
      ]);
      let fullSeen = false;
      let waitingSeen = false;
      const seen = await watch(
        ctx,
        taskId,
        (v) => v.helpers.length === 2 && v.helpers.every(ended),
        8 * 60_000,
        (v) => {
          fullSeen ||= v.rightNow.limits.some(
            (l) => l.label === "Claude Code account" && l.value === "1 of 1 · full",
          );
          waitingSeen ||= v.helpers.some((q) => q.waitingReason?.includes("account full"));
        },
      );
      evidence("account-limit", {
        fullSeen,
        waitingSeen,
        view: seen.view,
        limits: seen.snapshots.map((s) => s.rightNow.limits),
      });
      expect(fullSeen).toBe(true);
      expect(waitingSeen).toBe(true);
      expect(seen.view.helpers.every(ended)).toBe(true);
      expect(
        seen.view.helpers.every((q) => q.status !== "failed"),
        JSON.stringify(seen.view.helpers),
      ).toBe(true);
    },
    14 * 60_000,
  );

  it.runIf(runs("in-place"))(
    "in-place: helper reads an uncommitted file and changes nothing",
    async () => {
      const ctx = await setup();
      writeFileSync(
        join(ctx.repo, "plan.md"),
        "# Plan\n\n## Rollout checklist\n\n- Add an --upper flag\n- Document it in the README\n",
      );
      const before = git(ctx.repo, "status", "--porcelain");
      const taskId = await createTask(ctx, IDLE_LEAD, {
        workspace: "project",
        helperAgents: [ctx.row(ctx.claude)],
        maxWallClockMs: 10 * 60_000,
      });
      await ctx.app.coordinator.start(taskId);
      await watch(
        ctx,
        taskId,
        (v) => atApproval(v) && !ctx.app.coordinator.isActive(taskId),
        5 * 60_000,
      );
      await injectQuestions(ctx, taskId, [{ question: "Summarise plan.md", agentIndex: 0 }]);
      const seen = await watch(ctx, taskId, (v) => v.helpers.every(ended), 6 * 60_000);
      const after = git(ctx.repo, "status", "--porcelain");
      evidence("in-place", { before, after, view: seen.view });
      const q = seen.view.helpers[0]!;
      expect(["answered", "partial"]).toContain(q.status);
      expect(q.answer!.answer).toMatch(/Rollout checklist/i);
      expect(after).toBe(before);
    },
    12 * 60_000,
  );

  it.runIf(runs("step-limit")).each(["claude", "opencode"] as const)(
    "step-limit (%s): a long question stops after 5 steps with a partial answer",
    async (runtime) => {
      const ctx = await setup();
      const taskId = await createTask(ctx, IDLE_LEAD, {
        helperAgents: [ctx.row(ctx[runtime])],
        maxHelperSteps: 5,
        maxWallClockMs: 10 * 60_000,
      });
      await ctx.app.coordinator.start(taskId);
      await watch(
        ctx,
        taskId,
        (v) => atApproval(v) && !ctx.app.coordinator.isActive(taskId),
        5 * 60_000,
      );
      await injectQuestions(ctx, taskId, [
        {
          // Claude can answer the brief's question in four reads; it gets one that needs more.
          question:
            runtime === "claude"
              ? "List every function in texttools/ with a one-line description, then for each one name the test methods in tests/test_cli.py that exercise it, reading each test method separately with line ranges."
              : "List every function in texttools/ with a one-line description.",
          agentIndex: 0,
        },
      ]);
      const seen = await watch(
        ctx,
        taskId,
        (v) => v.helpers.every(ended) && !!helperSlotsFree(v),
        8 * 60_000,
      );
      evidence(`step-limit-${runtime}`, { view: seen.view, events: journal(ctx, taskId) });
      const q = seen.view.helpers[0]!;
      const prefix = "Partial (stopped after 5 steps): ";
      expect(q.status, JSON.stringify(q)).toBe("partial");
      expect(q.answer!.answer.startsWith(prefix)).toBe(true);
      expect(q.answer!.answer.slice(prefix.length).trim().length).toBeGreaterThan(0);
      expect(helperSlotsFree(seen.view)).toBe(true);
    },
    14 * 60_000,
  );

  it.runIf(runs("hang", true))(
    "hang: a question that sleeps is stopped at the (test) hang limit (OpenCode: the Claude helper agent has no shell)",
    async () => {
      const ctx = await setup();
      const taskId = await createTask(ctx, IDLE_LEAD, {
        helperAgents: [ctx.row(ctx.opencode)],
        maxWallClockMs: 10 * 60_000,
      });
      await ctx.app.coordinator.start(taskId);
      await watch(
        ctx,
        taskId,
        (v) => atApproval(v) && !ctx.app.coordinator.isActive(taskId),
        5 * 60_000,
      );
      const asked = Date.now();
      await injectQuestions(ctx, taskId, [
        { question: "Run `sleep 120` then answer", agentIndex: 0 },
      ]);
      const seen = await watch(
        ctx,
        taskId,
        (v) => v.helpers.every(ended) && !!helperSlotsFree(v),
        60_000,
      );
      const elapsed = Date.now() - asked;
      evidence("hang", { elapsed, view: seen.view, events: journal(ctx, taskId) });
      const q = seen.view.helpers[0]!;
      expect(q.status, JSON.stringify(q)).toBe("failed");
      expect(q.answer!.answer).toBe("Helper agent stopped after 20 seconds without finishing.");
      expect(Date.parse(q.endedAt!) - asked).toBeLessThan(40_000);
      expect(helperSlotsFree(seen.view)).toBe(true);
    },
    8 * 60_000,
  );
});
