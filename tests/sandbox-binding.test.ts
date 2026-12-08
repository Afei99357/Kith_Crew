import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentProcess,
  NormalizedRuntimeEvent,
  RuntimeAdapterContext,
  SandboxBinding,
} from "@kith/adapter-contract";
import {
  canonicalHost,
  HarnessError,
  isKithServer,
  type PermissionRule,
  RuntimeSelectionSchema,
} from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ACP_RUNTIMES, AcpAdapter } from "../apps/server/src/adapters/acp/acp-adapter.js";
import { ClaudeAdapter } from "../apps/server/src/adapters/claude/claude-adapter.js";
import { CodexAdapter } from "../apps/server/src/adapters/codex/codex-adapter.js";
import { PiAdapter } from "../apps/server/src/adapters/pi/pi-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import {
  kithBridgePorts,
  openCommandBridge,
} from "../apps/server/src/orchestration/command-bridge.js";
import { autoDecision, sandboxFolders } from "../apps/server/src/orchestration/permission-gate.js";
import { createLeadAdapter } from "../apps/server/src/orchestration/runtime-factory.js";
import {
  sessionRestartStepKey as folderStepKey,
  sessionRestartFor,
} from "../apps/server/src/orchestration/workflow-session.js";
import { providerHome } from "../apps/server/src/sandbox/provider-homes.js";
import { startSandboxed } from "../apps/server/src/sandbox/sandbox-manager.js";
import {
  isLoopback,
  LOOPBACK_RESPONSES,
  NETWORK_RESPONSES,
  networkAsk,
  prepareCheckSandbox,
  prepareSessionSandbox,
  SANDBOX_MISSING_MESSAGE,
  type SessionSandboxRequest,
} from "../apps/server/src/sandbox/session-preparation.js";
import { sessionSandbox } from "../apps/server/src/sandbox/session-sandbox.js";
import { VerificationService } from "../apps/server/src/services/verification-service.js";
import { useFakeHome } from "./fixtures/fake-home.js";
import { realSandbox } from "./fixtures/real-sandbox.js";
import { until } from "./fixtures/wait.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

// No test here may touch the user's real provider folders.
const fakeHome = useFakeHome();

// Keep the test servers' JSON logs out of the output.
process.env.KITH_LOG_LEVEL = "error";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function wrapper(dir: string, script: string, prefix = ""): string {
  const path = join(dir, "agent-bin");
  writeFileSync(
    path,
    `#!/bin/sh\n${prefix}exec node "${join(process.cwd(), "tests/fixtures", script)}" "$@"\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** A binding that records what it was asked to start and starts it directly. */
function recordingBinding(root: string) {
  const started: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const binding: SandboxBinding = {
    providerRoot: root,
    spawn: (command, args, { cwd, env }) => {
      started.push({ command, args, env });
      return spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    },
  };
  return { binding, started };
}

function context(respond: () => "once" | "reject" = () => "once"): RuntimeAdapterContext & {
  events: NormalizedRuntimeEvent[];
  requests: Array<{ details: Record<string, unknown> }>;
} {
  const events: NormalizedRuntimeEvent[] = [];
  const requests: Array<{ details: Record<string, unknown> }> = [];
  return {
    events,
    requests,
    emit: (event) => events.push(event),
    requestInteraction: async (request) => {
      requests.push(request);
      return { response: respond() };
    },
  };
}

function sandboxRequest(overrides: Partial<SessionSandboxRequest> = {}): SessionSandboxRequest {
  const dir = temp("kith-sbx-prep-");
  return {
    config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
    level: "workspace",
    runtime: "codex",
    profile: null,
    model: null,
    worktree: dir,
    readOnly: false,
    bridge: null,
    taskGrants: [],
    rules: [],
    requestInteraction: async () => ({ response: "deny" }),
    grantForTask: () => {},
    saveRule: () => {},
    onDenied: () => {},
    ...overrides,
  };
}

describe("choosing the sandbox per level and provider", () => {
  it("runs Full without a sandbox", async () => {
    expect(await prepareSessionSandbox(sandboxRequest({ level: "full" }))).toBeUndefined();
    // Even a provider Kith cannot sandbox yet runs at Full.
    expect(
      await prepareSessionSandbox(sandboxRequest({ level: "full", runtime: "cursor" })),
    ).toBeUndefined();
  });

  it.each(["antigravity", "copilot", "cursor"] as const)(
    "refuses %s at Ask and Workspace with a clear, non-retried message",
    async (runtime) => {
      for (const level of ["ask", "workspace"] as const) {
        const error = await prepareSessionSandbox(sandboxRequest({ level, runtime })).catch(
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(HarnessError);
        expect((error as HarnessError).retryable).toBe(false);
        expect((error as HarnessError).message).toMatch(
          /^.+ can't run in Kith's sandbox yet\. Set this task's permissions to Full access to use it, or pick another agent\.$/,
        );
      }
    },
  );

  it.runIf(realSandbox)("gives the provider the user's own folder, as at Full", async () => {
    const request = sandboxRequest({ level: "workspace" });
    const binding = await prepareSessionSandbox(request);
    expect(binding?.providerRoot).toBe(join(fakeHome, ".codex"));
    // Nothing is created in it just by preparing the session.
    expect(existsSync(join(fakeHome, ".codex"))).toBe(false);
  });
});

describe("the user's own provider folders", () => {
  const config = () => loadConfig({ dataDir: join(temp("kith-home-data-"), "data"), port: 0 });
  const withEnv = (vars: Record<string, string>, run: () => void) => {
    Object.assign(process.env, vars);
    try {
      run();
    } finally {
      for (const name of Object.keys(vars)) delete process.env[name];
    }
  };

  it("uses the CLI's default folder", () => {
    expect(providerHome(config(), "codex", null)).toEqual({ root: join(fakeHome, ".codex") });
    // Claude Code keeps ~/.claude.json next to ~/.claude when CLAUDE_CONFIG_DIR is not set.
    expect(providerHome(config(), "claude", null)).toEqual({
      root: join(fakeHome, ".claude"),
      stateFile: join(fakeHome, ".claude.json"),
    });
    expect(providerHome(config(), "pi", null)).toEqual({ root: join(fakeHome, ".pi", "agent") });
    expect(providerHome(config(), "opencode", null)).toEqual({
      root: join(fakeHome, ".config", "opencode"),
      opencode: {
        data: join(fakeHome, ".local", "share", "opencode"),
        config: join(fakeHome, ".config", "opencode"),
        cache: join(fakeHome, ".cache", "opencode"),
        state: join(fakeHome, ".local", "state", "opencode"),
      },
    });
  });

  it("follows the CLI's own environment variables", () => {
    const dir = temp("kith-env-home-");
    withEnv(
      {
        CODEX_HOME: join(dir, "codex"),
        CLAUDE_CONFIG_DIR: join(dir, "claude"),
        PI_CODING_AGENT_DIR: join(dir, "pi"),
        XDG_DATA_HOME: join(dir, "data"),
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_CACHE_HOME: join(dir, "cache"),
        XDG_STATE_HOME: join(dir, "state"),
      },
      () => {
        expect(providerHome(config(), "codex", null)).toEqual({ root: join(dir, "codex") });
        // With CLAUDE_CONFIG_DIR, .claude.json lives inside it.
        expect(providerHome(config(), "claude", null)).toEqual({ root: join(dir, "claude") });
        expect(providerHome(config(), "pi", null)).toEqual({ root: join(dir, "pi") });
        expect(providerHome(config(), "opencode", null).opencode).toEqual({
          data: join(dir, "data", "opencode"),
          config: join(dir, "config", "opencode"),
          cache: join(dir, "cache", "opencode"),
          state: join(dir, "state", "opencode"),
        });
      },
    );
  });

  it("uses the profile's folder when it has one", () => {
    const dir = temp("kith-profile-home-");
    for (const runtime of ["codex", "claude", "pi"] as const)
      expect(providerHome(config(), runtime, { nativeConfigRoot: join(dir, runtime) })).toEqual({
        root: join(dir, runtime),
      });
  });
});

describe("the sandbox's network question", () => {
  function ask(response: string) {
    const grants: string[] = [];
    const rules: PermissionRule[] = [];
    const requests: Array<Record<string, unknown>> = [];
    const question = networkAsk({
      runtime: "codex",
      requestInteraction: async (request) => {
        requests.push(request);
        return { response: response as "once" };
      },
      grantForTask: (host) => grants.push(host),
      saveRule: (rule) => rules.push(rule),
    });
    return { question, grants, rules, requests };
  }

  it("asks as a network permission with its four answers (no single connection)", async () => {
    const { question, requests } = ask("once");
    await question({ id: "1", kind: "network", host: "pypi.org", port: 443 });
    expect(requests[0]).toMatchObject({
      kind: "permission",
      operation: "network",
      resource: "pypi.org",
      details: { host: "pypi.org", port: 443, runtime: "codex", sandboxed: true },
      allowedResponses: ["task", "always", "deny", "always_deny"],
    });
    expect(NETWORK_RESPONSES).toEqual(["task", "always", "deny", "always_deny"]);
  });

  it("maps each answer", async () => {
    const q = { id: "1", kind: "network" as const, host: "pypi.org", port: 443 };
    const once = ask("once");
    expect(await once.question(q)).toEqual({ allow: true, scope: "once" });
    expect(once.grants).toEqual([]);

    const task = ask("task");
    expect(await task.question(q)).toEqual({ allow: true, scope: "session" });
    // "For this task" lets the task use the whole internet, not only this site.
    expect(task.grants).toEqual(["*"]);
    expect(task.rules).toEqual([]);

    const always = ask("always");
    expect(await always.question(q)).toEqual({ allow: true, scope: "session" });
    expect(always.rules).toEqual([{ kind: "site", value: "pypi.org", action: "allow" }]);

    const deny = ask("deny");
    // Deny refuses this request only: nothing is remembered for the task or the project.
    expect(await deny.question(q)).toEqual({
      allow: false,
      reason: "The user denied pypi.org this time.",
    });
    expect(deny.grants).toEqual([]);
    expect(deny.rules).toEqual([]);

    const never = ask("always_deny");
    expect((await never.question(q)).allow).toBe(false);
    expect(never.rules).toEqual([{ kind: "site", value: "pypi.org", action: "deny" }]);
  });

  it("canonicalizes odd spellings of local addresses and offers only once/deny", async () => {
    for (const host of [
      "127.1",
      "2130706433",
      "0x7f000001",
      "0177.0.0.1",
      "localhost.",
      "[::ffff:127.0.0.1]",
      "::ffff:7f00:1",
      "::",
      "0.0.0.0",
    ])
      expect(isLoopback(host), host).toBe(true);
    expect(canonicalHost("0x7f000001")).toBe("127.0.0.1");
    expect(canonicalHost("[::ffff:127.0.0.1]")).toBe("127.0.0.1");
    expect(canonicalHost("Example.COM.")).toBe("example.com");
    expect(isKithServer("127.1", 8799, [8799])).toBe(true);
    expect(isKithServer("192.168.1.5", 8799, [8799], ["192.168.1.5"])).toBe(true);
    expect(isKithServer("192.168.1.5", 8799, [8799])).toBe(false);
    const { question, requests } = ask("once");
    await question({ id: "1", kind: "network", host: "127.0.0.1", port: 5432 });
    expect(requests[0]).toMatchObject({
      resource: "127.0.0.1:5432",
      allowedResponses: LOOPBACK_RESPONSES,
    });
  });

  it("names local addresses with their port everywhere", async () => {
    for (const [host, label] of [
      ["127.0.0.1", "127.0.0.1:5432"],
      ["localhost", "localhost:5432"],
      ["::1", "[::1]:5432"],
    ] as const) {
      const { question, requests } = ask("deny");
      await expect(question({ id: "1", kind: "network", host, port: 5432 })).resolves.toEqual({
        allow: false,
        reason: `The user denied ${label} this time.`,
      });
      expect(requests[0]).toMatchObject({
        resource: label,
        displaySummary: `The agent wants to reach the local service ${label}`,
        details: { host, port: 5432 },
      });
    }
    // Other sites keep their plain name.
    const { question, requests } = ask("once");
    await question({ id: "1", kind: "network", host: "pypi.org", port: 443 });
    expect(requests[0]).toMatchObject({
      displaySummary: "Allow this task to use the internet? The agent wants to reach pypi.org",
      details: { internet: true },
    });
  });

  it("offers only once/deny for local addresses and never remembers them", async () => {
    for (const host of ["127.0.0.1", "localhost", "::1", "[::1]", "127.0.0.53", "api.localhost"])
      expect(isLoopback(host)).toBe(true);
    for (const host of ["pypi.org", "127.example.com", "localhost.evil.com"])
      expect(isLoopback(host)).toBe(false);
    const q = { id: "1", kind: "network" as const, host: "127.0.0.1", port: 8000 };
    const task = ask("task");
    expect(await task.question(q)).toMatchObject({ allow: false });
    expect(task.requests[0]!.allowedResponses).toEqual(LOOPBACK_RESPONSES);
    expect(task.grants).toEqual([]);
    const always = ask("always");
    expect((await always.question(q)).allow).toBe(false);
    expect(always.rules).toEqual([]);
    const once = ask("once");
    expect(await once.question(q)).toEqual({ allow: true, scope: "once" });
  });

  it("is never approved automatically at Workspace", () => {
    const request = {
      kind: "permission",
      operation: "network",
      resource: "pypi.org",
      details: { host: "pypi.org", sandboxed: true },
      allowedResponses: NETWORK_RESPONSES,
    };
    expect(autoDecision("workspace", request, "/tmp")).toBeNull();
  });
});

describe("workflow sessions and the sandbox", () => {
  it("binds every session, keeps 'for this task' sites and reuses them in later sessions", async () => {
    const ctx = await fixture({ multiStep: true });
    const calls: SessionSandboxRequest[] = [];
    const root = temp("kith-binding-root-");
    const { binding } = recordingBinding(root);
    ctx.app.coordinator.prepareSandbox = async (request) => {
      calls.push(request);
      if (calls.length === 1) request.grantForTask("pypi.org");
      return binding;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady).toBe(true);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[0]!.level).toBe("ask");
    expect(calls[0]!.bridge?.endpoint).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(calls[0]!.bridge?.directory).toContain("kith-cmd");
    expect(calls[0]!.taskGrants).toEqual([]);
    expect(calls.slice(1).every((call) => call.taskGrants.includes("pypi.org"))).toBe(true);
    // The read-only lead's worktree is read-only in the sandbox too.
    expect(calls.some((call) => call.readOnly)).toBe(true);
    expect(ctx.behavior.sessionInputs!.every((input) => input.sandbox === binding)).toBe(true);
    expect(ctx.app.coordinator.context(ctx.taskId)!.sandboxGrants).toEqual(["pypi.org"]);
  });

  it("stops the task without retrying when the session cannot start in the sandbox", async () => {
    const ctx = await fixture({ multiStep: true });
    let calls = 0;
    ctx.app.coordinator.prepareSandbox = async () => {
      calls++;
      throw new HarnessError("SANDBOX_UNAVAILABLE", SANDBOX_MISSING_MESSAGE, false);
    };
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).toBe("needs_attention");
    expect(state.blocker).toContain("bubblewrap is missing");
    expect(calls).toBe(1);
    expect(ctx.behavior.sessionInputs ?? []).toEqual([]);
  });

  it("sandboxes the checks too; their site questions are the task's and answers apply", async () => {
    const ctx = await fixture({ multiStep: true });
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    const seen: Array<{ level: string; worktree: string }> = [];
    let answer: unknown = null;
    ctx.app.coordinator.prepareCheckSandbox = async (request) => {
      seen.push({ level: request.level, worktree: request.worktree });
      if (seen.length === 1) {
        const ask = networkAsk({ ...request, runtime: null });
        answer = await ask({ id: "c1", kind: "network", host: "registry.npmjs.org", port: 443 });
      }
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await until(
      () =>
        ctx.app.repos
          .listInteractions({ taskId: ctx.taskId, status: "pending" })
          .some((item) => item.operation === "network"),
      15000,
    );
    const question = ctx.app.repos
      .listInteractions({ taskId: ctx.taskId, status: "pending" })
      .find((item) => item.operation === "network")!;
    expect(question.details).toMatchObject({
      sandboxQuestion: "site",
      source: "checks",
      host: "registry.npmjs.org",
    });
    ctx.app.coordinator.respond(question.id, { response: "task" });
    await finished(ctx.app, ctx.taskId);
    expect(answer).toEqual({ allow: true, scope: "session" });
    expect(seen[0]!.level).toBe("ask");
    // "For this task" is the internet for the whole task.
    expect(ctx.app.coordinator.context(ctx.taskId)!.sandboxGrants).toEqual(["*"]);
  }, 30000);

  async function folderQuestion(ctx: Awaited<ReturnType<typeof fixture>>) {
    await until(
      () =>
        ctx.app.repos
          .listInteractions({ taskId: ctx.taskId, status: "pending" })
          .some((item) => item.operation === "file_change"),
      15000,
    );
    return ctx.app.repos
      .listInteractions({ taskId: ctx.taskId, status: "pending" })
      .find((item) => item.operation === "file_change")!;
  }

  it.runIf(realSandbox)(
    "a folder answer 'for this task' restarts the step: same provider session, folder writable",
    async () => {
      const outside = temp("kith-binding-outside-");
      const ctx = await fixture({ multiStep: true, folderRequest: outside });
      const calls: SessionSandboxRequest[] = [];
      ctx.app.coordinator.prepareSandbox = async (request) => {
        calls.push(request);
        return undefined;
      };
      await ctx.app.coordinator.start(ctx.taskId);
      const question = await folderQuestion(ctx);
      // No "once": the running room cannot open a folder.
      expect(question.allowedResponses).toEqual(["task", "always", "deny", "always_deny"]);
      // Marked by the server so the web app shows the folder answers, whatever the operation.
      expect(question.details.sandboxQuestion).toBe("folder");
      ctx.app.coordinator.respond(question.id, { response: "task" });
      const state = await finished(ctx.app, ctx.taskId);
      expect(state.reviewReady).toBe(true);
      expect(ctx.behavior.folderReplies).toEqual([
        {
          response: "reject",
          message: `Allowed. Kith restarts this step so ${outside} becomes writable.`,
        },
      ]);
      expect(ctx.app.coordinator.context(ctx.taskId)!.folderGrants).toEqual([outside]);
      const writers = calls.filter((call) => !call.readOnly);
      expect(writers.length).toBeGreaterThan(1);
      expect(writers[0]!.folderGrants).toEqual([]);
      const restarted = writers[1]!;
      expect(restarted.folderGrants).toEqual([outside]);
      // The same provider session is resumed.
      const inputs = ctx.behavior.sessionInputs!.filter((input) => !input.readOnly);
      expect(inputs[1]!.resumeSession?.nativeSessionId).toBeTruthy();
      expect(inputs[1]!.resumeSession?.cwd).toBe(inputs[0]!.cwd);
      // Not a failure: an event, and no correction or retry counted.
      const kinds = ctx.app.coordinator.core.history(ctx.taskId, 0, 500).map((event) => event.kind);
      expect(kinds).toContain("session_restart");
      expect(ctx.app.coordinator.context(ctx.taskId)!.corrections).toBe(0);
      // The restarted session's sandbox, as Kith builds it, can write the folder (real bwrap).
      if (process.platform === "linux") {
        const folders = sandboxFolders(
          restarted.rules,
          restarted.folderGrants ?? [],
          ctx.app.config.dataDir,
        );
        expect(folders.writablePaths).toEqual([outside]);
        const other = temp("kith-binding-other-");
        const session = await startSandboxed({
          runtime: null,
          providerHome: { root: "" },
          worktree: restarted.worktree,
          argv: [
            "node",
            "-e",
            'for (const f of process.argv.slice(1)) { try { require("node:fs").writeFileSync(f, "y"); console.log("wrote " + f) } catch { console.log("blocked " + f) } }',
            join(outside, "a.txt"),
            join(other, "a.txt"),
          ],
          cwd: restarted.worktree,
          env: { PATH: process.env.PATH },
          allowedDomains: [],
          deniedDomains: [],
          ask: async () => ({ allow: false }),
          ...folders,
        });
        let stdout = "";
        session.stdout.on("data", (d) => (stdout += d));
        await new Promise((resolve) => session.child.once("exit", resolve));
        await session.stop();
        expect(stdout).toContain(`wrote ${join(outside, "a.txt")}`);
        expect(stdout).toContain(`blocked ${join(other, "a.txt")}`);
      }
    },
    30000,
  );

  it("restarting the lead's implementation (several agents) keeps its uncommitted work and tells it why", async () => {
    const outside = temp("kith-binding-outside-");
    const ctx = await fixture(
      { multiStep: true, folderRequest: outside },
      { allowMultipleAgents: true },
    );
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    await ctx.app.coordinator.start(ctx.taskId);
    ctx.app.coordinator.respond((await folderQuestion(ctx)).id, { response: "task" });
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.blocker ?? null).toBeNull();
    expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).not.toBe("needs_attention");
    expect(state.reviewReady).toBe(true);
    const kinds = ctx.app.coordinator.core.history(ctx.taskId, 0, 500).map((event) => event.kind);
    expect(kinds).toContain("session_restart");
    const prompts = ctx.behavior.writerPrompts!;
    const note = `Kith note: Kith restarted this step after the user allowed ${outside}. It is available now; retry what was blocked.`;
    expect(prompts[0]).not.toContain("Kith restarted this step");
    expect(prompts[1]!.startsWith(note)).toBe(true);
    // Only the resumed turn gets the note.
    expect(prompts.slice(2).some((prompt) => prompt.includes("Kith restarted this step"))).toBe(
      false,
    );
    expect(
      ctx.app.coordinator.context(ctx.taskId)!.sessionRestarts?.implementation,
    ).toBeUndefined();
  }, 30000);

  it("a folder-restart marker only applies to the same context, step and generation", () => {
    const folders = ["/x"];
    const state = {
      stepId: "s2",
      workers: [{ input: { id: "w1", stepIds: ["s1"] } }],
      sessionRestarts: {
        implementation: { contextKey: "implementation", stepKey: "s1", generation: 3, folders },
      },
    };
    // A marker left by step s1 does not skip the clean check for step s2.
    expect(sessionRestartFor(state, "implementation", null, 3)).toBeNull();
    const current = { ...state, stepId: "s1" };
    expect(sessionRestartFor(current, "implementation", null, 3)).toEqual({
      folders,
      stalls: 0,
      readOnce: [],
    });
    expect(sessionRestartFor(current, "implementation", null, 4)).toBeNull();
    expect(sessionRestartFor(current, "supervisor", null, 3)).toBeNull();
    const worker = {
      ...state,
      sessionRestarts: {
        "worker:w1": { contextKey: "worker:w1", stepKey: "s1", generation: 3, folders },
      },
    };
    expect(sessionRestartFor(worker, "worker:w1", "w1", 3)).toEqual({
      folders,
      stalls: 0,
      readOnce: [],
    });
    expect(folderStepKey(worker, "w1")).toBe("s1");
  });

  it.runIf(realSandbox)(
    "an allow for a file that does not exist yet creates its folder, which the resumed room can write",
    async () => {
      const base = temp("kith-binding-new-");
      const target = join(base, "out", "new.txt");
      const folder = join(base, "out");
      const ctx = await fixture({ multiStep: true, folderRequest: target });
      const calls: SessionSandboxRequest[] = [];
      ctx.app.coordinator.prepareSandbox = async (request) => {
        calls.push(request);
        return undefined;
      };
      await ctx.app.coordinator.start(ctx.taskId);
      ctx.app.coordinator.respond((await folderQuestion(ctx)).id, { response: "task" });
      await finished(ctx.app, ctx.taskId);
      expect(existsSync(folder)).toBe(true);
      expect(ctx.app.coordinator.context(ctx.taskId)!.folderGrants).toEqual([folder]);
      const restarted = calls.filter((call) => !call.readOnly)[1]!;
      const folders = sandboxFolders(
        restarted.rules,
        restarted.folderGrants ?? [],
        ctx.app.config.dataDir,
      );
      expect(folders.writablePaths).toEqual([folder]);
      if (process.platform === "linux") {
        const session = await startSandboxed({
          runtime: null,
          providerHome: { root: "" },
          worktree: restarted.worktree,
          argv: ["node", "-e", 'require("node:fs").writeFileSync(process.argv[1], "y")', target],
          cwd: restarted.worktree,
          env: { PATH: process.env.PATH },
          allowedDomains: [],
          deniedDomains: [],
          ask: async () => ({ allow: false }),
          ...folders,
        });
        const code = await new Promise((resolve) => session.child.once("exit", resolve));
        await session.stop();
        expect(code).toBe(0);
        expect(readFileSync(target, "utf8")).toBe("y");
      }
    },
    30000,
  );

  it("saves an 'always' folder answer as a project rule", async () => {
    const outside = temp("kith-binding-outside-");
    const ctx = await fixture({ multiStep: true, folderRequest: outside });
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    await ctx.app.coordinator.start(ctx.taskId);
    ctx.app.coordinator.respond((await folderQuestion(ctx)).id, { response: "always" });
    await finished(ctx.app, ctx.taskId);
    expect(ctx.app.repos.getPermissionRules(ctx.project.id)).toEqual([
      { kind: "folder", value: outside, action: "allow" },
    ]);
  }, 30000);

  it("refuses a protected folder at once without asking and tells the agent why; no restart", async () => {
    mkdirSync(join(homedir(), ".ssh"), { recursive: true });
    const ctx = await fixture({ multiStep: true, folderRequest: join(homedir(), ".ssh") });
    ctx.app.coordinator.prepareSandbox = async () => undefined;
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    // Recorded, but answered by Kith: the user never sees a question for it.
    const asked = ctx.app.repos
      .listInteractions({ taskId: ctx.taskId })
      .filter((i) => i.operation === "file_change");
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((i) => i.status === "resolved")).toBe(true);
    expect(ctx.behavior.folderReplies![0]).toMatchObject({ response: "reject" });
    expect(ctx.behavior.folderReplies![0]!.message).toContain(".ssh");
    expect(ctx.app.coordinator.context(ctx.taskId)!.folderGrants ?? []).toEqual([]);
    const kinds = ctx.app.coordinator.core.history(ctx.taskId, 0, 500).map((event) => event.kind);
    expect(kinds).not.toContain("session_restart");
  }, 30000);
  it("lists, adds (validated) and removes project permission rules over the API", async () => {
    const ctx = await fixture({ multiStep: true });
    const url = `${ctx.origin}/api/projects/${ctx.project.id}/permission-rules`;
    const send = async (method: string, body?: unknown) => {
      const response = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    const outside = temp("kith-binding-rule-");
    expect(await send("GET")).toEqual({ status: 200, body: [] });
    expect(
      (await send("POST", { kind: "folder", value: `${outside}/`, action: "allow" })).body,
    ).toEqual([{ kind: "folder", value: outside, action: "allow" }]);
    expect((await send("POST", { kind: "site", value: "PyPI.org", action: "deny" })).status).toBe(
      201,
    );
    // Protected folders, match-all sites, removed or unknown kinds, malformed: refused.
    const refused = [
      { kind: "folder", value: join(ctx.project.canonicalPath, ".git", "hooks"), action: "allow" },
      { kind: "folder", value: ctx.app.config.dataDir, action: "allow" },
      { kind: "folder", value: "relative", action: "allow" },
      { kind: "folder", value: join(homedir(), ".ssh"), action: "allow" },
      { kind: "folder", value: "/etc", action: "allow" },
      { kind: "site", value: "*", action: "allow" },
      { kind: "command", value: "npm test", action: "allow" },
      { kind: "network", value: "x", action: "allow" },
      { kind: "site", value: "", action: "allow" },
    ];
    for (const body of refused) expect((await send("POST", body)).status).toBe(400);
    expect((await send("DELETE", { kind: "folder", value: outside })).body).toEqual([
      { kind: "site", value: "pypi.org", action: "deny" },
    ]);
    expect((await send("GET")).body).toEqual([{ kind: "site", value: "pypi.org", action: "deny" }]);
  }, 30000);

  it("records a sandbox refusal as a task event", async () => {
    const ctx = await fixture({ multiStep: true });
    ctx.app.coordinator.prepareSandbox = async (request) => {
      request.onDenied({ host: "pypi.org", port: 443, reason: "denied", runtime: "codex" });
      return undefined;
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const events = ctx.app.coordinator.core
      .history(ctx.taskId, 0, 200)
      .filter((event) => event.kind === "sandbox_denied");
    expect(events[0]?.payload).toMatchObject({
      host: "pypi.org",
      reason: "denied",
      runtime: "codex",
    });
  });
});

describe("adapters started through the sandbox", () => {
  it("Codex runs with its own sandbox off and marks permission requests", async () => {
    const dir = temp("kith-codex-sbx-");
    const log = join(dir, "threads.log");
    const bin = wrapper(dir, "fake-codex-app-server.mjs", `FAKE_CODEX_THREAD_LOG="${log}" `);
    const { binding, started } = recordingBinding(join(dir, "home"));
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: bin,
    });
    const ctx = context();
    try {
      await adapter.createSession(
        {
          taskId: "t",
          attemptId: "a",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
          permissionLevel: "ask",
          sandbox: binding,
        },
        ctx,
      );
      expect(started[0]!.command).toBe(bin);
      expect(started[0]!.env.CODEX_HOME).toBe(join(dir, "home"));
      const thread = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]!);
      expect(thread.sandbox).toBe("danger-full-access");
      expect(thread.approvalPolicy).toBe("untrusted");
      expect(thread.config).toMatchObject({ web_search: "disabled" });
    } finally {
      await adapter.dispose();
    }
  });

  it("Claude starts its CLI through the sandbox with non-essential traffic off", async () => {
    const dir = temp("kith-claude-sbx-");
    let options: Record<string, unknown> | null = null;
    const adapter = new ClaudeAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      queryFn: ({ options: given }) => {
        options = given as Record<string, unknown>;
        return Object.assign((async function* () {})(), {
          interrupt: async () => undefined,
        }) as never;
      },
    });
    const spawned: string[][] = [];
    const binding: SandboxBinding = {
      providerRoot: join(dir, "home"),
      spawn: (command, args) => {
        spawned.push([command, ...args]);
        return spawn("cat", [], { stdio: ["pipe", "pipe", "pipe"] }) as AgentProcess;
      },
    };
    await adapter.createSession(
      {
        taskId: "t",
        attemptId: "a",
        cwd: dir,
        selection: RuntimeSelectionSchema.parse({ runtime: "claude", model: "haiku" }),
        permissionLevel: "workspace",
        sandbox: binding,
      },
      context(),
    );
    const given = options as unknown as {
      env: Record<string, string>;
      sandbox?: unknown;
      permissionMode: string;
      spawnClaudeCodeProcess: (o: unknown) => { kill(signal: string): boolean };
    };
    // No profile: Claude Code uses its normal folder, as when run by hand.
    expect(given.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(given.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(given.sandbox).toBeUndefined();
    // Auto-approve: Claude Code's own mode accepts edits (the sandbox is the wall).
    expect(given.permissionMode).toBe("acceptEdits");
    const abort = new AbortController();
    const child = given.spawnClaudeCodeProcess({
      command: "/bin/claude",
      args: ["--x"],
      cwd: dir,
      env: {},
      signal: abort.signal,
    });
    expect(spawned).toEqual([["/bin/claude", "--x"]]);
    child.kill("SIGTERM");
    // A task session keeps your claude.ai connectors (each call asks through Kith).
    expect(given.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();
    await adapter.dispose();
  });

  it("a Claude Code page session loads no claude.ai connectors and no web tools (they run on Anthropic's side)", async () => {
    const dir = temp("kith-claude-page-");
    let options: Record<string, unknown> | null = null;
    const adapter = new ClaudeAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      queryFn: ({ options: given }) => {
        options = given as Record<string, unknown>;
        return Object.assign((async function* () {})(), {
          interrupt: async () => undefined,
        }) as never;
      },
    });
    const binding: SandboxBinding = {
      providerRoot: join(dir, "data", "page-homes", "p1", "claude"),
      spawn: () => spawn("cat", [], { stdio: ["pipe", "pipe", "pipe"] }) as AgentProcess,
    };
    await adapter.createSession(
      {
        taskId: "p1",
        attemptId: "a",
        cwd: dir,
        selection: RuntimeSelectionSchema.parse({ runtime: "claude", model: "haiku" }),
        permissionLevel: "workspace",
        sandbox: binding,
      },
      context(),
    );
    const given = options as unknown as {
      env: Record<string, string>;
      disallowedTools: string[];
    };
    expect(given.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(given.disallowedTools).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    await adapter.dispose();
  });

  it("ACP agents get no Kith file access when sandboxed and mark permission requests", async () => {
    const dir = temp("kith-acp-sbx-");
    const log = join(dir, "agent.log");
    const bin = wrapper(dir, "fake-acp-agent.mjs", `FAKE_ACP_LOG="${log}" `);
    const { binding, started } = recordingBinding(join(dir, "home"));
    const adapter = new AcpAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      spec: ACP_RUNTIMES.opencode,
      executableOverride: bin,
    });
    const ctx = context();
    try {
      await adapter.createSession(
        {
          taskId: "t",
          attemptId: "a",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "opencode", model: "m1" }),
          sandbox: binding,
        },
        ctx,
      );
      expect(started[0]!.args).toEqual(["acp"]);
      const init = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((entry) => entry.method === "initialize");
      expect(init.params.clientCapabilities.fs).toEqual({
        readTextFile: false,
        writeTextFile: false,
      });
      const handle = (
        adapter as unknown as {
          handleAgentRequest(method: string, params: unknown): Promise<unknown>;
        }
      ).handleAgentRequest.bind(adapter);
      await expect(
        handle("fs/write_text_file", { path: join(dir, "x.txt"), content: "x" }),
      ).rejects.toThrow();
      expect(existsSync(join(dir, "x.txt"))).toBe(false);
    } finally {
      await adapter.dispose();
    }
  });

  it("ACP agents keep Kith file access when not sandboxed", async () => {
    const dir = temp("kith-acp-plain-");
    const log = join(dir, "agent.log");
    const bin = wrapper(dir, "fake-acp-agent.mjs", `FAKE_ACP_LOG="${log}" `);
    const adapter = new AcpAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      spec: ACP_RUNTIMES.opencode,
      executableOverride: bin,
    });
    try {
      await adapter.createSession(
        {
          taskId: "t",
          attemptId: "a",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "opencode", model: "m1" }),
        },
        context(),
      );
      const init = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((entry) => entry.method === "initialize");
      expect(init.params.clientCapabilities.fs).toEqual({
        readTextFile: true,
        writeTextFile: true,
      });
    } finally {
      await adapter.dispose();
    }
  });

  it("pi keeps its sessions in Kith's pi home when sandboxed", async () => {
    const dir = temp("kith-pi-sbx-");
    const bin = wrapper(dir, "fake-pi.mjs");
    const { binding, started } = recordingBinding(join(dir, "home"));
    const adapter = new PiAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: bin,
    });
    try {
      await adapter.createSession(
        {
          taskId: "t",
          attemptId: "a",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "pi" }),
          sandbox: binding,
        },
        context(),
      );
      const args = started[0]!.args;
      expect(args[args.indexOf("--session-dir") + 1]).toBe(join(dir, "home", "kith-sessions"));
    } finally {
      await adapter.dispose();
    }
  });

  it("drives every OpenCode version through ACP", () => {
    const dir = temp("kith-factory-");
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const repos = {
      getRuntimeProfile: () => null,
      getRuntimeInstallation: () => ({ runtime: "opencode", version: "1.19.5" }),
      getSetting: () => null,
    } as never;
    const adapter = createLeadAdapter(
      config,
      repos,
      logger,
      RuntimeSelectionSchema.parse({ runtime: "opencode" }),
    );
    expect(adapter).toBeInstanceOf(AcpAdapter);
  });
});

describe.runIf(realSandbox)("inside a real sandbox", () => {
  function realSandbox(
    allowed: string[],
    asks: string[],
    kithPorts?: number[],
    readablePaths?: string[],
  ) {
    const root = temp("kith-real-home-");
    const worktree = temp("kith-real-wt-");
    return {
      worktree,
      binding: sessionSandbox({
        runtime: "opencode",
        providerHome: {
          root: join(root, "config"),
          opencode: {
            data: join(root, "data"),
            config: join(root, "config"),
            cache: join(root, "cache"),
            state: join(root, "state"),
          },
        },
        worktree,
        allowedDomains: allowed,
        deniedDomains: [],
        kithPorts,
        readablePaths,
        ask: async ({ host, port }) => {
          asks.push(`${host}:${port}`);
          return { allow: false, reason: `The user denied ${host} this time.` };
        },
      }),
    };
  }

  async function runClient(binding: SandboxBinding, cwd: string, invocation: string, body: string) {
    const [node, client] = [...invocation.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
    const child = binding.spawn(node!, [client!], { cwd, env: process.env });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stdin.end(body);
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    return { code, out };
  }

  it("reaches Kith's command channel only through the allowed endpoint", async () => {
    const bridge = await openCommandBridge(async (input) => ({ echoed: input }));
    // Another execution's command channel, open when this session starts.
    const other = await openCommandBridge(async () => "other");
    try {
      const asks: string[] = [];
      // As session preparation does: every other command channel is refused like Kith's server.
      // Both folders readable here, so the refusal shown is the port's (a session reads only
      // its own folder: see sandbox-manager.test.ts).
      const allowed = realSandbox(
        [bridge.endpoint],
        asks,
        kithBridgePorts().filter((port) => `127.0.0.1:${port}` !== bridge.endpoint),
        [bridge.directory, other.directory],
      );
      const ok = await runClient(allowed.binding, allowed.worktree, bridge.invocation, '{"a":1}');
      expect(ok.code).toBe(0);
      expect(JSON.parse(ok.out)).toEqual({ ok: true, result: { echoed: { a: 1 } } });
      expect(asks).toEqual([]);

      // Local services are reachable without asking, but another execution's endpoint is
      // refused without a question, and the command does not get through.
      const blocked = await runClient(allowed.binding, allowed.worktree, other.invocation, "{}");
      expect(blocked.code).not.toBe(0);
      expect(asks).toEqual([]);
    } finally {
      await other.close();
      await bridge.close();
    }
  }, 30000);

  it("reports the sandboxed command's process group, so ending it ends the whole tree", async () => {
    const { binding, worktree } = realSandbox([], []);
    const child = binding.spawn("sh", ["-c", "sleep 30 & sleep 30"], {
      cwd: worktree,
      env: process.env,
    });
    await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
    const pid = child.pid!;
    expect(() => process.kill(-pid, 0)).not.toThrow();
    const exited = new Promise((resolve) => child.once("exit", resolve));
    process.kill(-pid, "SIGKILL");
    await exited;
    await until(() => {
      try {
        process.kill(-pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  }, 30000);

  it("runs check commands in the sandbox at Workspace: the worktree only", async () => {
    const worktree = temp("kith-check-wt-");
    const outside = join(temp("kith-check-out-"), "escape.txt");
    const asks: string[] = [];
    const sandbox = await prepareCheckSandbox({
      config: loadConfig({ dataDir: join(worktree, "..", "unused-data"), port: 0 }),
      level: "workspace",
      worktree,
      taskGrants: [],
      rules: [],
      requestInteraction: async (request) => {
        asks.push(String(request.resource));
        return { response: "deny" };
      },
      grantForTask: () => {},
      saveRule: () => {},
      onDenied: () => {},
    });
    expect(sandbox).toBeDefined();
    const recorded: Array<{ exitCode: number | null; passed: boolean }> = [];
    const command = (name: string, script: string) => ({
      name,
      kind: "test" as const,
      argv: [process.execPath, "-e", script],
      cwd: null,
      timeoutMs: 10000,
      required: true,
      enabled: true,
    });
    const service = new VerificationService(
      {
        getProject: () => ({
          id: "p",
          verificationCommands: [
            command("inside", "require('fs').writeFileSync('inside.txt', 'ok')"),
            command("outside", `require('fs').writeFileSync(${JSON.stringify(outside)}, 'x')`),
          ],
        }),
      } as never,
      {
        recordVerification: (run: { exitCode: number | null; result: string }) => {
          recorded.push({ exitCode: run.exitCode, passed: run.result === "passed" });
          return { id: `run-${recorded.length}`, ...run };
        },
      } as never,
      { append: () => {} } as never,
      logger,
    );
    const outcome = await service.runParent({
      taskId: "t",
      projectId: "p",
      worktreePath: worktree,
      sandbox,
    });
    expect(existsSync(join(worktree, "inside.txt"))).toBe(true);
    expect(existsSync(outside)).toBe(false);
    expect(outcome.passed).toBe(false);
    expect(recorded.map((run) => run.passed)).toEqual([true, false]);
    // At Full the checks run as before.
    expect(
      await prepareCheckSandbox({
        config: loadConfig({ dataDir: join(worktree, "..", "unused-data"), port: 0 }),
        level: "full",
        worktree,
        taskGrants: [],
        rules: [],
        requestInteraction: async () => ({ response: "deny" }),
        grantForTask: () => {},
        saveRule: () => {},
        onDenied: () => {},
      }),
    ).toBeUndefined();
  }, 30000);

  it.each(["ask", "workspace"] as const)(
    "hides both secret files at %s and opens only the granted file",
    async (level) => {
      const worktree = temp("kith-secret-read-wt-");
      writeFileSync(join(worktree, ".env"), "DEMO=one\n");
      writeFileSync(join(worktree, ".envrc"), "DEMO=two\n");
      const config = loadConfig({ dataDir: join(worktree, "..", "unused-data"), port: 0 });
      const probe = async (allowEnv: boolean) => {
        const sandbox = await prepareCheckSandbox({
          config,
          level,
          worktree,
          taskGrants: [],
          rules: allowEnv ? [{ kind: "file", value: ".env", access: "read", action: "allow" }] : [],
          requestInteraction: async () => ({ response: "deny" }),
          grantForTask: () => {},
          saveRule: () => {},
          onDenied: () => {},
        });
        const child = sandbox!.spawn(
          "sh",
          [
            "-c",
            `test "$(cat .env 2>/dev/null)" ${allowEnv ? "=" : "!="} 'DEMO=one' && test "$(cat .envrc 2>/dev/null)" != 'DEMO=two'`,
          ],
          { cwd: worktree, env: process.env },
        );
        child.stdin.end();
        return new Promise<number | null>((resolve, reject) => {
          child.once("exit", resolve);
          child.once("error", reject);
        });
      };
      expect(await probe(false)).toBe(0);
      expect(await probe(true)).toBe(0);
    },
    30000,
  );

  it("a check that fails with secret files hidden says which, and that they can be allowed", async () => {
    const worktree = temp("kith-check-wt-");
    writeFileSync(join(worktree, ".env"), "TOKEN=x\n");
    const sandbox = await prepareCheckSandbox({
      config: loadConfig({ dataDir: join(worktree, "..", "unused-data"), port: 0 }),
      level: "workspace",
      worktree,
      taskGrants: [],
      rules: [],
      requestInteraction: async () => ({ response: "deny" }),
      grantForTask: () => {},
      saveRule: () => {},
      onDenied: () => {},
    });
    const service = new VerificationService(
      {
        getProject: () => ({
          id: "p",
          verificationCommands: [
            {
              name: "env",
              kind: "test" as const,
              argv: [process.execPath, "-e", "require('fs').readFileSync('.env')"],
              cwd: null,
              timeoutMs: 10000,
              required: true,
              enabled: true,
            },
          ],
        }),
      } as never,
      { recordVerification: (run: object) => ({ id: "run-1", ...run }) } as never,
      { append: () => {} } as never,
      logger,
    );
    const outcome = await service.runParent({
      taskId: "t",
      projectId: "p",
      worktreePath: worktree,
      sandbox,
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.output).toContain(
      "Kith's sandbox hid these secret files from the check: .env. The user can allow them for the task.",
    );
  }, 30000);

  it("runs an ACP agent over stdio with the user's own OpenCode folders", async () => {
    const asks: string[] = [];
    const { binding, worktree } = realSandbox([], asks);
    const log = join(worktree, "agent.log");
    const bin = wrapper(
      worktree,
      "fake-acp-agent.mjs",
      `echo "$XDG_DATA_HOME|$HOME" > "${join(worktree, "xdg.txt")}"\nFAKE_ACP_LOG="${log}" `,
    );
    const adapter = new AcpAdapter({
      config: loadConfig({ dataDir: join(worktree, "data"), port: 0 }),
      logger,
      spec: ACP_RUNTIMES.opencode,
      executableOverride: bin,
    });
    const ctx = context();
    try {
      await adapter.createSession(
        {
          taskId: "t",
          attemptId: "a",
          cwd: worktree,
          selection: RuntimeSelectionSchema.parse({ runtime: "opencode", model: "m1" }),
          sandbox: binding,
        },
        ctx,
      );
      await adapter.startTurn({ text: "hello" }, ctx);
      await until(() => ctx.events.some((event) => event.type === "turn.completed"));
      // The sandbox does not move OpenCode to other folders.
      expect(readFileSync(join(worktree, "xdg.txt"), "utf8").trim()).toBe(`|${fakeHome}`);
    } finally {
      await adapter.dispose();
    }
  }, 30000);
});

describe("one internet question per task", () => {
  it("a per-site answer is not applied to another site waiting on the same question", async () => {
    const { networkAsk } = await import("../apps/server/src/sandbox/session-preparation.js");
    const asked: string[] = [];
    const answers: Array<(value: { response: string }) => void> = [];
    const ask = networkAsk({
      runtime: "opencode",
      requestInteraction: async (request: { resource: string | null }) => {
        asked.push(String(request.resource));
        return new Promise((resolve) => answers.push(resolve as never));
      },
      grantForTask() {},
      saveRule() {},
    } as never);
    const first = ask({ id: "1", kind: "network", host: "pypi.org", port: 443 } as never);
    const second = ask({ id: "2", kind: "network", host: "github.com", port: 443 } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toEqual(["pypi.org"]);
    answers[0]!({ response: "once" });
    expect((await first).allow).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // github.com gets its own question rather than pypi.org's "once".
    expect(asked).toEqual(["pypi.org", "github.com"]);
    answers[1]!({ response: "deny" });
    expect((await second).allow).toBe(false);
  });
});
