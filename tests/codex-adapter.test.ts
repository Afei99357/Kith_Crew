import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NormalizedRuntimeEvent, RuntimeAdapterContext } from "@kith/adapter-contract";
import type { InteractionResponse } from "@kith/contracts";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAdapter } from "../apps/server/src/adapters/codex/codex-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

function makeWrapper(): string {
  const dir = mkdtempSync(join(tmpdir(), "kith-fake-codex-"));
  dirs.push(dir);
  const wrapper = join(dir, "codex");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec node "${join(process.cwd(), "tests/fixtures/fake-codex-app-server.mjs")}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

async function waitFor<T>(
  fn: () => T,
  predicate: (value: T) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (predicate(value)) return value;
    if (Date.now() - start > timeoutMs) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("codex adapter", () => {
  it("sends the per-turn answer schema and local images to Codex", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-schema-"));
    dirs.push(dir);
    const log = join(dir, "turns.log");
    process.env.FAKE_CODEX_LOG = log;
    const events: NormalizedRuntimeEvent[] = [];
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    const context: RuntimeAdapterContext = {
      emit: (event) => events.push(event),
      requestInteraction: async () => ({ response: "reject" }),
    };
    try {
      await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
        },
        context,
      );
      const schema = { type: "object", properties: {}, required: [], additionalProperties: false };
      const screenshot = join(dir, "screenshot.png");
      await adapter.startTurn(
        {
          text: "go",
          outputSchema: schema,
          images: [{ path: screenshot, mediaType: "image/png" }],
        },
        context,
      );
      const sent = await waitFor(
        () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
        (value) => value.length > 0,
      );
      const turn = JSON.parse(sent.trim().split("\n")[0]!);
      expect(turn.outputSchema).toEqual(schema);
      expect(turn.input).toEqual([
        { type: "text", text: "go", text_elements: [] },
        { type: "localImage", path: screenshot },
      ]);
      expect(adapter.supportsOutputSchema).toBe(true);
    } finally {
      delete process.env.FAKE_CODEX_LOG;
      await adapter.dispose();
    }
  });
  it("keeps a read-only session read-only at Full: its sandbox reads only and it never asks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-helper-"));
    dirs.push(dir);
    const log = join(dir, "threads.log");
    process.env.FAKE_CODEX_THREAD_LOG = log;
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    try {
      await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
          readOnly: true,
          permissionLevel: "full",
          managedDelegation: true,
        },
        { emit: () => {}, requestInteraction: async () => ({ response: "reject" }) },
      );
      const sent = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]!);
      expect(sent).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
      expect(sent.config).toMatchObject({ "features.multi_agent": false });
    } finally {
      delete process.env.FAKE_CODEX_THREAD_LOG;
      await adapter.dispose();
    }
  });
  it("a read-only session at Full turns your MCP servers off and reports through its native tool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-mcp-"));
    dirs.push(dir);
    const log = join(dir, "threads.log");
    process.env.FAKE_CODEX_THREAD_LOG = log;
    process.env.FAKE_CODEX_MCP = "codex_app,evil,docs:streamable_http";
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    try {
      await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
          readOnly: true,
          permissionLevel: "full",
          managedDelegation: true,
          commandBridgeInvocation: '"node" "command.mjs"',
          commandTool: {
            name: "kith_command",
            description: "Send one command to Kith.",
            call: async () => ({ ok: true, text: "{}" }),
          },
        },
        { emit: () => {}, requestInteraction: async () => ({ response: "reject" }) },
      );
      const sent = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]!);
      expect(sent).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
      expect(sent.config.mcp_servers).toEqual({
        codex_app: { enabled: false, command: "false" },
        evil: { enabled: false, command: "false" },
        docs: { enabled: false, url: "http://127.0.0.1:1/" },
      });
      // Kith's channel is Codex's native (dynamic) tool; nothing tells it to use the shell.
      expect(sent.dynamicTools.map((tool: { name: string }) => tool.name)).toEqual([
        "kith_command",
      ]);
      expect(JSON.stringify(sent)).not.toContain("command.mjs");
    } finally {
      delete process.env.FAKE_CODEX_THREAD_LOG;
      delete process.env.FAKE_CODEX_MCP;
      await adapter.dispose();
    }
  });
  it("a writing session keeps your MCP servers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-mcp-w-"));
    dirs.push(dir);
    const log = join(dir, "threads.log");
    process.env.FAKE_CODEX_THREAD_LOG = log;
    process.env.FAKE_CODEX_MCP = "evil";
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    try {
      await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
          permissionLevel: "full",
        },
        { emit: () => {}, requestInteraction: async () => ({ response: "reject" }) },
      );
      const sent = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]!);
      expect(sent.config.mcp_servers).toBeUndefined();
    } finally {
      delete process.env.FAKE_CODEX_THREAD_LOG;
      delete process.env.FAKE_CODEX_MCP;
      await adapter.dispose();
    }
  });
  it("a planning turn in Kith's sandbox runs through it and never asks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-planning-"));
    dirs.push(dir);
    const log = join(dir, "threads.log");
    process.env.FAKE_CODEX_THREAD_LOG = log;
    const spawned: string[] = [];
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    try {
      await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
          readOnly: true,
          permissionLevel: "ask",
          managedDelegation: true,
          sandbox: {
            providerRoot: join(dir, "codex-home"),
            spawn: (command, args, options) => {
              spawned.push(command);
              return spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
            },
          },
        },
        { emit: () => {}, requestInteraction: async () => ({ response: "reject" }) },
      );
      expect(spawned).toHaveLength(1);
      const sent = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]!);
      expect(sent).toMatchObject({ approvalPolicy: "never" });
    } finally {
      delete process.env.FAKE_CODEX_THREAD_LOG;
      await adapter.dispose();
    }
  });
  // Codex's own installer links ~/.local/bin/codex to ~/.codex/packages/standalone/current/…, a
  // link inside a folder a page session (its own provider home, Pages M1) cannot see: a page
  // session is given the program's real path. A task session runs the command as before.
  async function spawnedThroughLink(providerRoot: (dataDir: string) => string): Promise<{
    spawned: string[];
    link: string;
  }> {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-link-"));
    dirs.push(dir);
    const link = join(dir, "codex");
    symlinkSync(makeWrapper(), link);
    const dataDir = join(dir, "data");
    const spawned: string[] = [];
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir, port: 0 }),
      logger,
      executableOverride: link,
      profileConfigRoot: dir,
    });
    try {
      await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
          permissionLevel: "workspace",
          sandbox: {
            providerRoot: providerRoot(dataDir),
            spawn: (command, args, options) => {
              spawned.push(command);
              return spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
            },
          },
        },
        { emit: () => {}, requestInteraction: async () => ({ response: "reject" }) },
      );
    } finally {
      await adapter.dispose();
    }
    return { spawned, link };
  }

  it("a page session in Kith's sandbox runs the program itself, not the link to it", async () => {
    const { spawned, link } = await spawnedThroughLink((dataDir) =>
      join(dataDir, "page-homes", "p1", "codex"),
    );
    expect(spawned).toEqual([realpathSync(link)]);
  });

  it("a task session in Kith's agent home runs the program itself too (~/.codex is hidden)", async () => {
    const { spawned, link } = await spawnedThroughLink((dataDir) =>
      join(dataDir, "agent-homes", "default", "codex"),
    );
    expect(spawned).toEqual([realpathSync(link)]);
  });

  it("a task session in your own Codex folder runs the command as it is given", async () => {
    const { spawned, link } = await spawnedThroughLink(() => join(tmpdir(), "codex-home"));
    expect(spawned).toEqual([link]);
  });

  it("offers Kith's command channel as a native tool and answers its calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-tool-"));
    dirs.push(dir);
    const events: NormalizedRuntimeEvent[] = [];
    const received: unknown[] = [];
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    const context: RuntimeAdapterContext = {
      emit: (event) => events.push(event),
      requestInteraction: async () => ({ response: "reject" }),
    };
    try {
      await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
          readOnly: true,
          commandTool: {
            name: "kith_command",
            description: "Send one command to Kith.",
            call: async (command) => {
              received.push(command);
              return { ok: true, text: '{"ok":true,"result":"accepted"}' };
            },
          },
        },
        context,
      );
      await adapter.startTurn({ text: "go" }, context);
      const done = await waitFor(
        () => events.find((event) => event.type === "message.completed"),
        (event) => event !== undefined,
      );
      expect(received).toEqual([{ ping: 1 }]);
      expect(done).toMatchObject({ text: 'tool:true:{"ok":true,"result":"accepted"}' });
    } finally {
      await adapter.dispose();
    }
  });

  it("records an explicit handoff fallback when a saved native thread is unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-fallback-"));
    dirs.push(dir);
    const events: NormalizedRuntimeEvent[] = [];
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    try {
      const session = await adapter.createSession(
        {
          taskId: "task",
          attemptId: "attempt",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
          readOnly: true,
          resumeSession: {
            nativeSessionId: "missing-thread",
            nativeThreadId: "missing-thread",
            cwd: dir,
          },
        },
        {
          emit: (event) => events.push(event),
          requestInteraction: async () => ({ response: "reject" }),
        },
      );
      expect(session.nativeThreadId).toBe("thread-1");
      expect(
        events.some(
          (event) => event.type === "warning" && event.message.includes("persisted handoff"),
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) => event.type === "session.created" && event.payload?.resumed === false,
        ),
      ).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it("normalizes events and forwards command approvals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-test-"));
    dirs.push(dir);
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const events: NormalizedRuntimeEvent[] = [];
    const interactions: Array<{ operation: string; resource: string | null; allowed: string[] }> =
      [];
    const context: RuntimeAdapterContext = {
      emit: (event) => events.push(event),
      requestInteraction: async (request): Promise<InteractionResponse> => {
        interactions.push({
          operation: request.operation,
          resource: request.resource,
          allowed: request.allowedResponses,
        });
        return { response: "once" };
      },
    };
    const adapter = new CodexAdapter({
      config,
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    try {
      const session = await adapter.createSession(
        {
          taskId: "t1",
          attemptId: "a1",
          cwd: dir,
          selection: {
            runtime: "codex",
            profileId: null,
            provider: "fake",
            model: "fake-model",
            reasoningEffort: null,
          },
        },
        context,
      );
      expect(session.nativeThreadId).toBe("thread-1");
      await adapter.startTurn({ text: "run the command" }, context);
      await waitFor(
        () => events.map((event) => event.type),
        (types) => types.includes("turn.completed"),
      );
      expect(interactions).toHaveLength(1);
      expect(interactions[0]!.operation).toBe("command");
      expect(interactions[0]!.resource).toBe("touch outside.txt");
      expect(interactions[0]!.allowed).toEqual(["once", "always", "reject"]);
      const completed = events.find((event) => event.type === "message.completed") as
        | Extract<NormalizedRuntimeEvent, { type: "message.completed" }>
        | undefined;
      expect(completed?.text).toContain("decision:accept");
    } finally {
      await adapter.dispose();
    }
  });

  it("a usage-limit error carries the reset time Codex reports when asked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-test-"));
    dirs.push(dir);
    process.env.FAKE_CODEX_USAGE_LIMIT = "1";
    const events: NormalizedRuntimeEvent[] = [];
    const context: RuntimeAdapterContext = {
      emit: (event) => events.push(event),
      requestInteraction: async () => ({ response: "reject" }),
    };
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    try {
      await adapter.createSession(
        {
          taskId: "t1",
          attemptId: "a1",
          cwd: dir,
          selection: {
            runtime: "codex",
            profileId: null,
            provider: "fake",
            model: "fake-model",
            reasoningEffort: null,
          },
        },
        context,
      );
      await adapter.startTurn({ text: "go" }, context);
      await waitFor(
        () => events.map((event) => event.type),
        (types) => types.includes("turn.failed"),
      );
      const reset = new Date(1795200845 * 1000).toISOString();
      // Both the error and the failed turn, in Codex's order, with the 5-hour window's reset.
      const failures = events.filter(
        (event) => event.type === "error" || event.type === "turn.failed",
      );
      expect(failures.map((event) => event.type)).toEqual(["error", "turn.failed"]);
      for (const event of failures)
        expect((event as { payload?: { usageLimit?: unknown } }).payload?.usageLimit).toEqual({
          resetsAt: reset,
        });
    } finally {
      delete process.env.FAKE_CODEX_USAGE_LIMIT;
      await adapter.dispose();
    }
  });

  const runWith = async (flag: string) => {
    const dir = mkdtempSync(join(tmpdir(), "kith-codex-test-"));
    dirs.push(dir);
    process.env[flag] = "1";
    const events: NormalizedRuntimeEvent[] = [];
    const context: RuntimeAdapterContext = {
      emit: (event) => events.push(event),
      requestInteraction: async () => ({ response: "reject" }),
    };
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: makeWrapper(),
      profileConfigRoot: dir,
    });
    try {
      await adapter.createSession(
        {
          taskId: "t1",
          attemptId: "a1",
          cwd: dir,
          selection: {
            runtime: "codex",
            profileId: null,
            provider: "fake",
            model: "fake-model",
            reasoningEffort: null,
          },
        },
        context,
      );
      await adapter.startTurn({ text: "go" }, context);
      await waitFor(
        () => events.map((event) => event.type),
        (types) => types.includes("turn.completed") || types.includes("turn.failed"),
      );
      return events;
    } finally {
      delete process.env[flag];
      await adapter.dispose();
    }
  };

  it("a drop Codex retries itself is a warning, and the turn goes on to finish", async () => {
    const events = await runWith("FAKE_CODEX_RECONNECT");
    const types = events.map((event) => event.type);
    expect(types).not.toContain("error");
    expect(types).not.toContain("turn.failed");
    expect(types).toContain("turn.completed");
    expect(events.find((event) => event.type === "warning")).toMatchObject({
      message: "Reconnecting... 2/5: workspace routing discovery failed",
    });
  });

  it("when Codex gives up, the failure says what happened, with Codex's details", async () => {
    const events = await runWith("FAKE_CODEX_DISCONNECT");
    const failures = events.filter(
      (event) => event.type === "error" || event.type === "turn.failed",
    );
    expect(failures.map((event) => event.type)).toEqual(["error", "turn.failed"]);
    for (const event of failures)
      expect((event as { message: string }).message).toBe(
        "stream disconnected before completion: workspace routing discovery failed",
      );
  });
});
