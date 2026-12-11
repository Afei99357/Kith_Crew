// Task sessions and helpers below Full access run their CLI in Kith's agent home: the adapter and
// the sandbox get the same home, and its login is synced when the session ends.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentRuntimeAdapter } from "@kith/adapter-contract";
import {
  type HelperQuestion,
  type RuntimeSelection,
  RuntimeSelectionSchema,
} from "@kith/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { type AgentHome, sessionAgentHome } from "../apps/server/src/sandbox/agent-homes.js";
import type { SessionSandboxRequest } from "../apps/server/src/sandbox/session-preparation.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

process.env.KITH_LOG_LEVEL = "error";
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanup();
});

type Ctx = Awaited<ReturnType<typeof fixture>>;

/** Records what each session got: the home asked for, the adapter's, the sandbox's, the syncs. */
function watch(ctx: Ctx) {
  const coordinator = ctx.app.coordinator;
  const seen = {
    asked: [] as Array<{ runtime: string; level: string }>,
    adapters: [] as Array<AgentHome | undefined>,
    sandboxes: [] as SessionSandboxRequest[],
    synced: [] as AgentHome[],
  };
  coordinator.agentHome = (selection: RuntimeSelection, level) => {
    seen.asked.push({ runtime: selection.runtime, level });
    if (level === "full") return undefined;
    return {
      runtime: "pi",
      home: { root: `/kith/agent-homes/${seen.asked.length}` },
      real: { root: "/you/.pi/agent" },
      credentialFiles: [],
      env: {},
    } as AgentHome;
  };
  const adapter = coordinator.adapter;
  Object.defineProperty(coordinator, "adapter", {
    value: (selection: RuntimeSelection, home?: AgentHome): AgentRuntimeAdapter => {
      seen.adapters.push(home);
      return adapter(selection, home);
    },
  });
  coordinator.prepareSandbox = async (request) => {
    seen.sandboxes.push(request);
    return undefined;
  };
  coordinator.syncAgentHome = (home) => {
    seen.synced.push(home);
  };
  return seen;
}

describe("sessions in an agent home", () => {
  it("below Full access, each session's adapter and sandbox get the same home, synced at its end", async () => {
    const ctx = await fixture({});
    const seen = watch(ctx);
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(seen.sandboxes.length).toBeGreaterThan(0);
    expect(seen.adapters).toHaveLength(seen.sandboxes.length);
    expect(seen.asked.every((entry) => entry.level === "ask")).toBe(true);
    seen.sandboxes.forEach((request, index) => {
      expect(request.agentHome).toBeDefined();
      expect(request.agentHome).toBe(seen.adapters[index]);
    });
    // Every session's home is synced once when it ends, however it ended.
    expect(seen.synced).toEqual(seen.adapters);
  });

  it("at Full access there is none", async () => {
    const ctx = await fixture({}, { permissionLevel: "full" });
    const seen = watch(ctx);
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    expect(seen.asked.length).toBeGreaterThan(0);
    expect(seen.asked.every((entry) => entry.level === "full")).toBe(true);
    expect(seen.adapters.every((home) => home === undefined)).toBe(true);
    expect(seen.synced).toEqual([]);
  });

  it("a helper's session gets one too", async () => {
    const ctx = await fixture(
      {
        helpers: async (turn) => {
          await submitWorkflowCommand(turn.text, {
            status: "answered",
            answer: "Yes.",
            sources: [],
            confidence: "high",
          });
          turn.context.emit({ type: "turn.completed", nativeTurnId: "turn", status: "completed" });
        },
      },
      { continueAutomatically: false },
    );
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const seen = watch(ctx);
    const coordinator = ctx.app.coordinator;
    coordinator.workflows.mutate(
      ctx.taskId,
      coordinator.core.get(ctx.taskId)!.generation,
      (state) => {
        state.helpers.push({
          id: "q1",
          number: 1,
          question: "Is it there?",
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
        } satisfies HelperQuestion);
      },
    );
    await coordinator.startHelper(ctx.taskId);
    await until(
      () =>
        coordinator.context(ctx.taskId)!.helpers.find((h) => h.id === "q1")!.status === "answered",
      8000,
    );
    await until(() => seen.synced.length === 1, 4000);
    expect(seen.sandboxes).toHaveLength(1);
    expect(seen.sandboxes[0]!.agentHome).toBe(seen.adapters[0]);
    expect(seen.synced).toEqual([seen.adapters[0]]);
  });
});

describe("which sessions get an agent home", () => {
  it("pi below Full access does; Full access and agents without one yet do not", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kith-session-home-"));
    try {
      const real = path.join(dir, "pi");
      mkdirSync(real);
      writeFileSync(path.join(real, "auth.json"), "{}");
      vi.stubEnv("PI_CODING_AGENT_DIR", real);
      const config = loadConfig({ dataDir: path.join(dir, "data"), port: 0, pagesPort: 0 });
      expect(sessionAgentHome(config, "pi", "ask", null)?.home.root).toBe(
        path.join(config.dataDir, "agent-homes", "default", "pi"),
      );
      expect(sessionAgentHome(config, "pi", "workspace", null)).toBeDefined();
      expect(sessionAgentHome(config, "pi", "full", null)).toBeUndefined();
      expect(sessionAgentHome(config, "cursor", "ask", null)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a login refreshed during a session", () => {
  it("goes back to your file while the session runs, not only at its end", async () => {
    vi.useFakeTimers();
    try {
      const { keepAgentHomeInSync } = await import("../apps/server/src/sandbox/agent-homes.js");
      const home = { runtime: "codex" } as never;
      const sync = vi.fn();
      const stop = keepAgentHomeInSync(home, sync, 15_000);
      vi.advanceTimersByTime(14_000);
      expect(sync).not.toHaveBeenCalled();
      vi.advanceTimersByTime(31_000);
      expect(sync).toHaveBeenCalledTimes(3);
      expect(sync).toHaveBeenCalledWith(home);
      stop();
      vi.advanceTimersByTime(60_000);
      expect(sync).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the provider an OpenCode task's model is from", () => {
  it("is the model's own prefix when it has one, else the agent's provider", async () => {
    const { modelProvider } = await import("../apps/server/src/sandbox/agent-homes.js");
    expect(modelProvider({ provider: "opencode", model: "anthropic/claude-sonnet" })).toBe(
      "anthropic",
    );
    expect(modelProvider({ provider: "opencode-go", model: "deepseek-v4.1-flash" })).toBe(
      "opencode-go",
    );
    expect(modelProvider({ provider: null, model: null })).toBeNull();
  });
});
