import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  NativeSession,
  NormalizedRuntimeEvent,
  RuntimeAdapterContext,
} from "@kith/adapter-contract";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ACP_RUNTIMES, AcpAdapter } from "../apps/server/src/adapters/acp/acp-adapter.js";
import { CodexAdapter } from "../apps/server/src/adapters/codex/codex-adapter.js";
import { createApp } from "../apps/server/src/app.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { SessionRunner } from "../apps/server/src/orchestration/session-runner.js";

function nativeTransitions(app: Awaited<ReturnType<typeof createApp>>, taskId: string) {
  const facts: Array<{ workerId: string | null; type: string; at: number; resumed: boolean }> = [];
  let after = 0;
  for (let page = 0; page < 100; page++) {
    const batch = app.coordinator.core.history(taskId, after, 200);
    for (const entry of batch) {
      const payload = entry.payload as {
        workerId?: string;
        event?: { type?: string; payload?: { resumed?: boolean } };
      };
      const type = payload.event?.type;
      if (
        type &&
        ["session.created", "turn.started", "turn.completed", "turn.failed"].includes(type)
      )
        facts.push({
          workerId: payload.workerId ?? null,
          type,
          at: Date.parse(entry.createdAt as string),
          resumed: payload.event?.payload?.resumed === true,
        });
    }
    if (batch.length < 200) return { facts, truncated: false };
    after = batch[batch.length - 1]!.id as number;
  }
  return { facts, truncated: true };
}
function workerTurnsOverlap(facts: ReturnType<typeof nativeTransitions>["facts"]): boolean {
  const windows = new Map<string, { start: number; end: number }>();
  for (const fact of facts) {
    if (!fact.workerId) continue;
    if (fact.type === "turn.started") windows.set(fact.workerId, { start: fact.at, end: Infinity });
    if (fact.type === "turn.completed" && windows.has(fact.workerId))
      windows.get(fact.workerId)!.end = fact.at;
  }
  const turns = [...windows.values()].filter((window) => Number.isFinite(window.end));
  return turns.some((a, index) =>
    turns.slice(index + 1).some((b) => Math.max(a.start, b.start) < Math.min(a.end, b.end)),
  );
}

// Explicit opt-in: native provider execution can consume the user's account quota.
// Authentication and any native permission responses must be supplied by the operator.
const liveProviders = (["codex", "opencode"] as const).filter(
  (runtime) => !process.env.KITH_LIVE_PROVIDER || process.env.KITH_LIVE_PROVIDER === runtime,
);
describe.skipIf(process.env.KITH_LIVE_SMOKE !== "1")("live supervisor provider acceptance", () => {
  let app: Awaited<ReturnType<typeof createApp>> | null = null;
  let dir: string | null = null;
  afterEach(async () => {
    if (app) await app.shutdown();
    if (dir) rmSync(dir, { recursive: true, force: true });
    app = null;
    dir = null;
  });
  it
    .skipIf(!!process.env.KITH_LIVE_CASE && process.env.KITH_LIVE_CASE !== "resume")
    .each(liveProviders)(
    "%s preserves a native context after its process restarts",
    async (runtime) => {
      dir = mkdtempSync(join(tmpdir(), "kith-context-live-"));
      const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
      const logger = createLogger({ toStdout: false, level: "error" });
      const factory = () =>
        runtime === "codex"
          ? new CodexAdapter({ config, logger })
          : new AcpAdapter({ config, logger, spec: ACP_RUNTIMES.opencode });
      const selection = RuntimeSelectionSchema.parse({ runtime });
      const runner = new SessionRunner();
      let saved: NativeSession | undefined;
      const events: NormalizedRuntimeEvent[] = [];
      let text = "";
      const callbacks = {
        current: () => true,
        emit: (event: NormalizedRuntimeEvent) => {
          events.push(event);
          if (event.type === "session.created")
            saved = {
              nativeSessionId: event.nativeSessionId,
              nativeThreadId: event.nativeThreadId,
              cwd: dir!,
            };
          if (event.type === "message.delta") text += event.text;
          if (event.type === "message.completed" && !text) text = event.text;
        },
        requestInteraction: (async () => ({
          response: "reject",
        })) as RuntimeAdapterContext["requestInteraction"],
      };
      const input = {
        taskId: "native-context-test",
        attemptId: "first",
        cwd: dir,
        selection,
        readOnly: true,
        developerInstructions:
          "This is a read-only conversation persistence test. Do not run commands, use tools or modify files. Reply only as requested.",
      };
      const first = await runner.open(input, 1, factory(), callbacks);
      try {
        expect(
          await runner.turn(
            first,
            "Remember the marker KITH_CONTEXT_7. Reply only: remembered",
            60000,
          ),
        ).toBe("completed");
      } finally {
        await runner.close(first);
      }
      expect(saved).toBeDefined();
      const original = saved!.nativeSessionId;
      text = "";
      const second = await runner.open(
        { ...input, attemptId: "second", resumeSession: saved },
        1,
        factory(),
        callbacks,
      );
      try {
        expect(
          await runner.turn(
            second,
            "What marker did I ask you to remember? Reply only with that marker.",
            60000,
          ),
        ).toBe("completed");
        expect(text).toContain("KITH_CONTEXT_7");
        expect(saved!.nativeSessionId).toBe(original);
        expect(
          events.some(
            (event) => event.type === "session.created" && event.payload?.resumed === true,
          ),
        ).toBe(true);
      } finally {
        await runner.close(second);
      }
    },
    150000,
  );
  it
    .skipIf(!!process.env.KITH_LIVE_CASE && process.env.KITH_LIVE_CASE !== "single")
    .each(liveProviders)(
    "%s single lead finishes a four-step temperature task",
    async (runtime) => {
      dir = mkdtempSync(join(tmpdir(), "kith-control-live-"));
      mkdirSync(join(dir, "projects"));
      app = await createApp({
        dataDir: join(dir, "data"),
        projectsRoot: join(dir, "projects"),
        port: 0,
        defaultMemoryReserveMb: 0,
      });
      const project = (
        await app.projects.createProject({
          name: "Native single lead",
          parentDir: join(dir, "projects"),
          slug: "temperature",
          initializeGit: true,
          createReadme: true,
          createInitialCommit: true,
        })
      ).project;
      app.repos.updateProject(project.id, {
        verificationCommands: [
          {
            name: "unittest",
            kind: "test",
            argv: ["python3", "-m", "unittest", "-v"],
            cwd: null,
            timeoutMs: 10000,
            required: true,
            enabled: true,
          },
        ],
      });
      const origin = `http://127.0.0.1:${app.config.port}`;
      const post = async (path: string, body: unknown) => {
        const response = await fetch(origin + path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const value = await response.json();
        expect(response.ok, JSON.stringify(value)).toBe(true);
        return value as { id: string };
      };
      const agent = await post(`/api/projects/${project.id}/agents`, {
        name: `Native ${runtime}`,
        runtime,
        model: null,
        provider: null,
        profileId: null,
        enabled: true,
        isDefault: true,
      });
      const task = await post("/api/lead/tasks", {
        task: {
          projectId: project.id,
          title: "Four-step native acceptance",
          prompt:
            "Build a minimal Python stdlib temperature CLI. First propose exactly four dependent plan steps: conversion functions, argparse CLI, unittest tests, README. Implement temperature.py (0 --from c prints 32 F; 32 --from f prints 0 C), test_temperature.py with at least four meaningful unittest tests including negatives and invalid input without traceback, and README.md. Use the Kith command channel to assess each reported step before its dependent step runs. After all steps finish, examine independent verification and request completion. Do not delegate, commit, merge, push or add dependencies.",
          acceptanceCriteria: "Temperature conversions work and unittest passes",
        },
        policy: {
          leadAgentId: agent.id,
          continueAutomatically: true,
          allowMultipleAgents: false,
          maxRepairs: 2,
          maxWallClockMs: 360000,
        },
      });
      await app.coordinator.start(task.id);
      const deadline = Date.now() + 365000;
      while (Date.now() < deadline) {
        if (
          ["awaiting_review", "needs_attention", "awaiting_approval"].includes(
            app.coordinator.core.get(task.id)!.phase,
          ) &&
          !app.coordinator.isActive(task.id)
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      const state = app.coordinator.context(task.id)!;
      const transitions = nativeTransitions(app, task.id);
      const reportDir = process.env.KITH_LIVE_REPORT_DIR ?? join(tmpdir(), "kith-live-reports");
      mkdirSync(reportDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(reportDir, `single-${runtime}-${Date.now()}.json`),
        JSON.stringify(
          {
            runtime,
            taskId: task.id,
            state,
            attempts: app.repos.listAttempts(task.id),
            nativeTransitions: transitions,
            checks: app.coordinator.verification.listRuns(task.id),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      expect(
        state.blocker,
        JSON.stringify({ phase: app.coordinator.core.get(task.id)!.phase, state }),
      ).toBeNull();
      expect(state.plan).toHaveLength(4);
      expect(state.plan.every((step) => step.status === "completed")).toBe(true);
      expect(state.reviewReady).toBe(true);
      expect(state.verification.status).toBe("passed");
      expect(state.workers).toHaveLength(0);
      const runs = app.coordinator.verification.listRuns(task.id);
      expect(
        runs.some(
          (run) =>
            Number(
              `${run.stdoutExcerpt}\n${run.stderrExcerpt}`.match(/Ran (\d+) tests?/)?.[1] ?? 0,
            ) >= 4,
        ),
      ).toBe(true);
    },
    390000,
  );
  it
    .skipIf(!!process.env.KITH_LIVE_CASE && process.env.KITH_LIVE_CASE !== "parallel")
    .each(liveProviders)(
    "%s lead with cross-provider parallel workers",
    async (runtime) => {
      dir = mkdtempSync(join(tmpdir(), "kith-workflow-live-"));
      mkdirSync(join(dir, "projects"));
      app = await createApp({
        dataDir: join(dir, "data"),
        projectsRoot: join(dir, "projects"),
        port: 0,
        defaultMemoryReserveMb: 0,
      });
      const project = (
        await app.projects.createProject({
          name: "Live workflow",
          parentDir: join(dir, "projects"),
          slug: "live",
          initializeGit: true,
          createReadme: true,
          createInitialCommit: true,
        })
      ).project;
      app.repos.updateProject(project.id, {
        verificationCommands: [
          {
            name: "output-check",
            kind: "test",
            argv: [
              process.execPath,
              "-e",
              "const fs=require('fs');for(const p of ['alpha.txt','beta.txt'])if(!fs.readFileSync(p,'utf8').trim())process.exit(1)",
            ],
            cwd: null,
            timeoutMs: 3000,
            required: true,
            enabled: true,
          },
        ],
      });
      const origin = `http://127.0.0.1:${app.config.port}`;
      const post = async (path: string, body: unknown) => {
        const res = await fetch(origin + path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const value = await res.json();
        expect(res.ok, JSON.stringify(value)).toBe(true);
        return value as { id: string };
      };
      const workers = [];
      for (const provider of ["codex", "opencode"])
        workers.push(
          await post(`/api/projects/${project.id}/agents`, {
            name: `Live ${provider}`,
            runtime: provider,
            model:
              provider === "codex"
                ? (process.env.KITH_LIVE_CODEX_MODEL ?? null)
                : (process.env.KITH_LIVE_OPENCODE_MODEL ?? null),
            provider: null,
            profileId: null,
            enabled: true,
            isDefault: provider === runtime,
          }),
        );
      const leadId = workers[runtime === "codex" ? 0 : 1]!.id;
      const task = await post("/api/lead/tasks", {
        task: {
          projectId: project.id,
          title: "Live native acceptance",
          prompt:
            "Create two nonempty plain text files alpha.txt and beta.txt. First persist a small plan, then delegate EXACTLY two independent assignments to the two different allowed providers, one file per worker, with disjoint scopes. Each worker should inspect README.md before writing. Review both reports and saved diffs, integrate them, run configured checks, and assess completion. Do not create other files. Do not commit or merge yourself; Kith owns internal Git operations.",
          acceptanceCriteria: "Both alpha.txt and beta.txt exist and contain text",
        },
        policy: {
          leadAgentId: leadId,
          workerAgentIds: workers.map((worker) => worker.id),
          allowMultipleAgents: true,
          continueAutomatically: true,
          allowInternalCommits: true,
          maxRepairs: 2,
          maxWallClockMs: 600000,
        },
      });
      console.info(`Live acceptance UI: ${origin} · task ${task.id}`);
      await app.coordinator.start(task.id);
      let overlapping = false;
      const deadline = Date.now() + 610000;
      while (Date.now() < deadline) {
        const state = app.coordinator.context(task.id)!;
        const nativeWorkers = state.workers.filter(
          (worker) =>
            worker.dispatchState === "running" &&
            worker.attemptId &&
            app!.repos.getAttempt(worker.attemptId)?.state === "running",
        );
        overlapping ||= nativeWorkers.length >= 2;
        const phase = app.coordinator.core.get(task.id)!.phase;
        if (
          ["awaiting_review", "needs_attention", "paused", "cancelled"].includes(phase) &&
          !app.coordinator.isActive(task.id)
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      const state = app.coordinator.context(task.id)!;
      const transitions = nativeTransitions(app, task.id);
      const reportDir = process.env.KITH_LIVE_REPORT_DIR ?? join(tmpdir(), "kith-live-reports");
      mkdirSync(reportDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(reportDir, `${runtime}-${Date.now()}.json`),
        JSON.stringify(
          {
            runtime,
            taskId: task.id,
            overlapping,
            nativeTurnOverlap: workerTurnsOverlap(transitions.facts),
            nativeTransitions: transitions,
            nativeContexts: state.nativeContexts,
            phase: app.coordinator.core.get(task.id)!.phase,
            planRevisions: state.planRevisions,
            workers: state.workers,
            verification: app.coordinator.verification.listRuns(task.id),
            criteria: state.criteria,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      expect(state.blocker).toBeNull();
      expect(state.reviewReady).toBe(true);
      expect(state.workers).toHaveLength(2);
      expect(overlapping).toBe(true);
      expect(transitions.truncated).toBe(false);
      expect(workerTurnsOverlap(transitions.facts)).toBe(true);
      expect(
        state.workers.every((worker) => worker.reviewed && worker.integrationState === "verified"),
      ).toBe(true);
      expect(state.verification.status).toBe("passed");
    },
    630000,
  );
});
