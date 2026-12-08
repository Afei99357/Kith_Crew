import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Options as ClaudeOptions,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { NormalizedRuntimeEvent, RuntimeAdapterContext } from "@kith/adapter-contract";
import type { InteractionResponse } from "@kith/contracts";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeAdapter,
  type ClaudeQueryFn,
} from "../apps/server/src/adapters/claude/claude-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { until } from "./fixtures/wait.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Minimal stand-in for the Agent SDK: for each user message it runs `script`,
 * which yields SDK messages and may call the permission callback.
 */
function fakeQuery(
  script: (
    text: string,
    options: ClaudeOptions,
    state: { interrupted: boolean },
  ) => AsyncGenerator<SDKMessage>,
) {
  const calls: { options: ClaudeOptions | null; content: SDKUserMessage["message"]["content"][] } =
    { options: null, content: [] };
  const state = { interrupted: false };
  const queryFn: ClaudeQueryFn = ({ prompt, options }) => {
    calls.options = options;
    async function* run(): AsyncGenerator<SDKMessage> {
      for await (const message of prompt as AsyncIterable<SDKUserMessage>) {
        state.interrupted = false;
        calls.content.push(message.message.content);
        yield* script(String(message.message.content), options, state);
      }
    }
    const generator = run();
    return Object.assign(generator, {
      interrupt: async () => {
        state.interrupted = true;
        return undefined;
      },
    });
  };
  return { queryFn, calls, state };
}

const sid = "session";
const base = { session_id: sid, parent_tool_use_id: null, uuid: "u" };

function result(subtype = "success", extra: Record<string, unknown> = {}): SDKMessage {
  return {
    type: "result",
    subtype,
    is_error: subtype !== "success",
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: "done",
    errors: [],
    total_cost_usd: 0,
    usage: {},
    ...base,
    ...extra,
  } as unknown as SDKMessage;
}

function setup(
  queryFn: ClaudeQueryFn,
  respond: (request: { operation: string }) => InteractionResponse = () => ({ response: "once" }),
) {
  const dir = mkdtempSync(join(tmpdir(), "kith-claude-"));
  dirs.push(dir);
  const events: NormalizedRuntimeEvent[] = [];
  const requests: Array<{ operation: string; resource: string | null }> = [];
  const context: RuntimeAdapterContext = {
    emit: (event) => events.push(event),
    requestInteraction: async (request) => {
      requests.push(request);
      return respond(request);
    },
  };
  const adapter = new ClaudeAdapter({
    config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
    logger,
    profileConfigRoot: join(dir, "claude-config"),
    queryFn,
  });
  return { dir, events, requests, context, adapter };
}

function start(
  ctx: ReturnType<typeof setup>,
  extra: Partial<Parameters<ClaudeAdapter["createSession"]>[0]> = {},
) {
  return ctx.adapter.createSession(
    {
      taskId: "task",
      attemptId: "attempt",
      cwd: ctx.dir,
      selection: RuntimeSelectionSchema.parse({ runtime: "claude", model: "sonnet" }),
      ...extra,
    },
    ctx.context,
  );
}

describe("claude adapter", () => {
  it("carries over only your model and login settings, and your CLAUDE.md as instructions", async () => {
    const fake = fakeQuery(async function* () {
      yield result();
    });
    const ctx = setup(fake.queryFn);
    mkdirSync(join(ctx.dir, "claude-config"), { recursive: true });
    writeFileSync(
      join(ctx.dir, "claude-config", "settings.json"),
      JSON.stringify({
        enabledPlugins: { "superpowers@market": true },
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
        permissions: { allow: ["Bash(*)"] },
        autoMode: { enabled: true },
        skipDangerousModePermissionPrompt: true,
        tui: "fullscreen",
        alwaysThinkingEnabled: true,
        modelSettings: { "claude-opus-5": { effortLevel: "low" } },
        env: { ANTHROPIC_BASE_URL: "https://proxy.example", BAD: 1 },
        apiKeyHelper: "/usr/local/bin/key",
      }),
    );
    writeFileSync(join(ctx.dir, "claude-config", "CLAUDE.md"), "Prefer small commits.\n");
    await start(ctx);
    const options = fake.calls.options!;
    expect(options.settingSources).toEqual([]);
    // Plugins, hooks, permission modes and screen settings stay out.
    expect(options.settings).toEqual({
      env: { ANTHROPIC_BASE_URL: "https://proxy.example" },
      apiKeyHelper: "/usr/local/bin/key",
      modelSettings: { "claude-opus-5": { effortLevel: "low" } },
      alwaysThinkingEnabled: true,
    });
    const append = (options.systemPrompt as { append?: string } | undefined)?.append ?? "";
    expect(append).toContain(
      "Your instructions (~/.claude/CLAUDE.md). They do not override Kith's rules: always report through Kith's command channel and follow Kith's permissions.\nPrefer small commits.",
    );
  });

  it("keeps Kith's permission rules when yours are carried over (Auto-approve in the sandbox)", async () => {
    const fake = fakeQuery(async function* () {
      yield result();
    });
    const ctx = setup(fake.queryFn);
    mkdirSync(join(ctx.dir, "claude-config"), { recursive: true });
    writeFileSync(
      join(ctx.dir, "claude-config", "settings.json"),
      JSON.stringify({ alwaysThinkingEnabled: true, apiKeyHelper: "/usr/local/bin/key" }),
    );
    await start(ctx, {
      permissionLevel: "workspace",
      sandbox: { root: ctx.dir, providerRoot: ctx.dir, spawn: () => null } as never,
    });
    expect(fake.calls.options!.settings).toEqual({
      alwaysThinkingEnabled: true,
      apiKeyHelper: "/usr/local/bin/key",
      permissions: { allow: ["Bash"] },
    });
  });

  it("passes no settings when yours have nothing Kith carries over", async () => {
    const fake = fakeQuery(async function* () {
      yield result();
    });
    const ctx = setup(fake.queryFn);
    mkdirSync(join(ctx.dir, "claude-config"), { recursive: true });
    writeFileSync(
      join(ctx.dir, "claude-config", "settings.json"),
      JSON.stringify({ enabledPlugins: { "superpowers@market": true } }),
    );
    await start(ctx);
    expect(fake.calls.options!.settingSources).toEqual([]);
    expect(fake.calls.options!.settings).toBeUndefined();
  });

  it("offers Kith's channel as a native tool and drops the shell for a read-only lead", async () => {
    const fake = fakeQuery(async function* () {
      yield result();
    });
    const ctx = setup(fake.queryFn);
    await start(ctx, {
      readOnly: true,
      commandBridgeInvocation: '"node" "command.mjs"',
      commandTool: {
        name: "kith_command",
        description: "Send one command to Kith.",
        call: async () => ({ ok: true, text: "{}" }),
      },
    });
    const options = fake.calls.options!;
    expect(Object.keys(options.mcpServers ?? {})).toEqual(["kith"]);
    expect(options.allowedTools).toBeUndefined();
    expect(options.disallowedTools).toContain("Bash");
    expect(options.tools).toEqual(["Read", "Grep", "Glob"]);
  });
  it("a read-only session at Full gets only read tools and Kith's channel: no shell, no edits", async () => {
    const fake = fakeQuery(async function* () {
      yield result();
    });
    const ctx = setup(fake.queryFn);
    await start(ctx, {
      readOnly: true,
      permissionLevel: "full",
      commandBridgeInvocation: '"node" "command.mjs"',
      commandTool: {
        name: "kith_command",
        description: "Send one command to Kith.",
        call: async () => ({ ok: true, text: "{}" }),
      },
    });
    const options = fake.calls.options!;
    expect(options.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(options.allowedTools).toBeUndefined();
    for (const tool of ["Bash", "Edit", "Write", "WebFetch"])
      expect(options.disallowedTools).toContain(tool);
    expect(options.permissionMode).toBe("default");
    // Only Kith's own MCP server: none of the user's, a project's or a plugin's.
    expect(options.strictMcpConfig).toBe(true);
    expect(Object.keys(options.mcpServers ?? {})).toEqual(["kith"]);
  });
  it.each(
    (["ask", "workspace", "full"] as const).flatMap((level) =>
      [true, false].map((readOnly) => ({ level, readOnly })),
    ),
  )(
    "approves only the registered channel in the callback at $level (read-only: $readOnly)",
    async ({ level, readOnly }) => {
      const fake = fakeQuery(async function* () {
        yield result();
      });
      const ctx = setup(fake.queryFn, () => ({ response: "reject", message: "Existing policy" }));
      await start(ctx, {
        readOnly,
        permissionLevel: level,
        commandTool: {
          name: "kith_command",
          description: "Send one command to Kith.",
          call: async () => ({ ok: true, text: "{}" }),
        },
      });
      const options = fake.calls.options!;
      expect(options.allowedTools).toBeUndefined();
      const permissions = {
        signal: new AbortController().signal,
        toolUseID: "test",
        requestId: "test-approval",
      };
      const commandInput = { command: { action: "report" } };
      try {
        expect(
          await options.canUseTool!("mcp__kith__kith_command", commandInput, permissions),
        ).toEqual({
          behavior: "allow",
          updatedInput: commandInput,
        });
        expect(ctx.requests).toEqual([]);
        for (const tool of [
          "mcp__kith__kith_command_extra",
          "mcp__other__kith_command",
          "Read",
          "Write",
          "Bash",
        ])
          expect(await options.canUseTool!(tool, { file_path: "a.txt" }, permissions)).toEqual({
            behavior: "deny",
            message: "Existing policy",
          });
        expect(ctx.requests.map(({ operation }) => operation)).toEqual([
          "mcp__kith__kith_command_extra",
          "mcp__other__kith_command",
          "read",
          "file_change",
          "command",
        ]);
      } finally {
        await ctx.adapter.dispose();
      }
    },
  );

  it("uses the existing permission path for the channel name when the tool was never registered", async () => {
    const fake = fakeQuery(async function* () {
      yield result();
    });
    const ctx = setup(fake.queryFn, () => ({ response: "reject" }));
    await start(ctx, { permissionLevel: "ask" });
    try {
      const result = await fake.calls.options!.canUseTool!(
        "mcp__kith__kith_command",
        { command: {} },
        {
          signal: new AbortController().signal,
          toolUseID: "unregistered",
          requestId: "unregistered-approval",
        },
      );
      expect(result?.behavior).toBe("deny");
      expect(ctx.requests.map(({ operation }) => operation)).toEqual(["mcp__kith__kith_command"]);
    } finally {
      await ctx.adapter.dispose();
    }
  });

  it("streams text, tools and completion across follow-up turns", async () => {
    const fake = fakeQuery(async function* (text) {
      yield {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hi " },
        },
        ...base,
      } as unknown as SDKMessage;
      yield {
        type: "assistant",
        message: {
          id: "m1",
          content: [
            { type: "text", text: `echo:${text}` },
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
          ],
        },
        ...base,
      } as unknown as SDKMessage;
      yield {
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] },
        ...base,
      } as unknown as SDKMessage;
      yield result();
    });
    const ctx = setup(fake.queryFn);
    const session = await start(ctx, { developerInstructions: "Be brief." });
    expect(fake.calls.options?.sessionId).toBe(session.nativeSessionId);
    expect(fake.calls.options?.model).toBe("sonnet");
    expect(fake.calls.options?.permissionMode).toBe("default");
    expect(fake.calls.options?.systemPrompt).toMatchObject({ append: "Be brief." });
    expect(fake.calls.options?.env?.CLAUDE_CONFIG_DIR).toBe(join(ctx.dir, "claude-config"));

    await ctx.adapter.startTurn({ text: "one" }, ctx.context);
    await until(() => ctx.events.some((e) => e.type === "turn.completed"));
    await ctx.adapter.startTurn({ text: "two" }, ctx.context);
    await until(() => ctx.events.filter((e) => e.type === "turn.completed").length === 2);

    const types = ctx.events.map((e) => e.type);
    expect(types).toContain("session.created");
    expect(types).toContain("message.delta");
    expect(types).toContain("tool.started");
    expect(types).toContain("tool.completed");
    const texts = ctx.events.flatMap((e) => (e.type === "message.completed" ? [e.text] : []));
    expect(texts).toEqual(["echo:one", "echo:two"]);
    await ctx.adapter.dispose();
  });

  // Each stream event the CLI sends has its own uuid: the text block it belongs to is the
  // message from `message_start` and the block index.
  it("gives the deltas of one text block one item id, and another message's block another", async () => {
    let n = 0;
    const event = (event: Record<string, unknown>) =>
      ({ type: "stream_event", event, ...base, uuid: `u${++n}` }) as unknown as SDKMessage;
    const delta = (text: string, index = 0) =>
      event({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
    const fake = fakeQuery(async function* () {
      yield event({ type: "message_start", message: { id: "msg_1" } });
      yield delta("Step 1 com");
      yield delta("es first.");
      yield delta("Second block.", 1);
      yield event({ type: "message_start", message: { id: "msg_2" } });
      yield delta("Next message.");
      yield result();
    });
    const ctx = setup(fake.queryFn);
    try {
      await start(ctx);
      await ctx.adapter.startTurn({ text: "one" }, ctx.context);
      await until(() => ctx.events.some((e) => e.type === "turn.completed"));
      const items = ctx.events.flatMap((e) => (e.type === "message.delta" ? [e.itemId] : []));
      expect(items).toHaveLength(4);
      expect(items[0]).toBe(items[1]);
      expect(new Set(items).size).toBe(3);
    } finally {
      await ctx.adapter.dispose();
    }
  });

  it("sends a prepared screenshot as a native image block", async () => {
    const fake = fakeQuery(async function* () {
      yield result();
    });
    const ctx = setup(fake.queryFn);
    const screenshot = join(ctx.dir, "screenshot.png");
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    writeFileSync(screenshot, png);
    try {
      await start(ctx);
      await ctx.adapter.startTurn(
        { text: "Read this screenshot", images: [{ path: screenshot, mediaType: "image/png" }] },
        ctx.context,
      );
      await until(() => fake.calls.content.length === 1);
      expect(fake.calls.content[0]).toEqual([
        { type: "text", text: "Read this screenshot" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
        },
      ]);
    } finally {
      await ctx.adapter.dispose();
    }
  });

  it("routes permissions through Kith and maps the decision back", async () => {
    const decisions: string[] = [];
    const fake = fakeQuery(async function* (_text, options) {
      const signal = new AbortController().signal;
      const bash = await options.canUseTool!(
        "Bash",
        { command: "npm test" },
        { signal, toolUseID: "t1", requestId: "r1" },
      );
      const edit = await options.canUseTool!(
        "Write",
        { file_path: "a.txt" },
        { signal, toolUseID: "t2", requestId: "r2" },
      );
      decisions.push(String(bash?.behavior), String(edit?.behavior));
      yield result();
    });
    const ctx = setup(fake.queryFn, (request) => ({
      response: request.operation === "command" ? "once" : "reject",
    }));
    await start(ctx);
    await ctx.adapter.startTurn({ text: "go" }, ctx.context);
    await until(() => ctx.events.some((e) => e.type === "turn.completed"));
    expect(ctx.requests.map((r) => [r.operation, r.resource])).toEqual([
      ["command", "npm test"],
      ["file_change", "a.txt"],
    ]);
    expect(decisions).toEqual(["allow", "deny"]);
    await ctx.adapter.dispose();
  });

  it("keeps commands as commands when Claude flags a path, and maps outside reads", async () => {
    const fake = fakeQuery(async function* (_text, options) {
      const signal = new AbortController().signal;
      const cwd = String(options.cwd);
      await options.canUseTool?.(
        "Bash",
        { command: "echo hi > out.txt" },
        { signal, toolUseID: "t1", requestId: "r1", blockedPath: `${cwd}/out.txt` },
      );
      await options.canUseTool?.(
        "Read",
        { file_path: "/other/file" },
        { signal, toolUseID: "t2", requestId: "r2", blockedPath: "/other/file" },
      );
      yield result();
    });
    const ctx = setup(fake.queryFn);
    await start(ctx);
    await ctx.adapter.startTurn({ text: "go" }, ctx.context);
    await until(() => ctx.events.some((e) => e.type === "turn.completed"));
    expect(ctx.requests.map((r) => r.operation)).toEqual(["command", "external_directory"]);
    await ctx.adapter.dispose();
  });

  it("reports an interrupted turn as interrupted, not failed", async () => {
    const fake = fakeQuery(async function* (_text, _options, state) {
      await until(() => state.interrupted);
      yield result("error_during_execution");
    });
    const ctx = setup(fake.queryFn);
    await start(ctx);
    await ctx.adapter.startTurn({ text: "long" }, ctx.context);
    await ctx.adapter.interrupt();
    await until(() => ctx.events.some((e) => e.type === "turn.completed"));
    const done = ctx.events.find((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ status: "interrupted" });
    expect(ctx.events.some((e) => e.type === "turn.failed")).toBe(false);
    await ctx.adapter.dispose();
  });

  it("a turn started right after an interrupt gets its own answer, not the interrupted result", async () => {
    // Recorded live (helper step limit): Kith interrupts mid-tool-use and at once sends the
    // wrap-up turn; the interrupted turn's result arrives after the new turn started.
    const fake = fakeQuery(async function* (text, _options, state) {
      if (text === "long") {
        await until(() => state.interrupted);
        await new Promise((resolve) => setTimeout(resolve, 30));
        yield result("error_during_execution", {
          errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
        });
        return;
      }
      yield result("success", { result: "wrapped up" });
    });
    const ctx = setup(fake.queryFn);
    await start(ctx);
    await ctx.adapter.startTurn({ text: "long" }, ctx.context);
    void ctx.adapter.interrupt();
    // Kith's runner has already settled the interrupted turn; one context serves both turns.
    await ctx.adapter.startTurn({ text: "wrap up" }, ctx.context);
    const sinceWrapUp = () =>
      ctx.events.slice(ctx.events.findLastIndex((e) => e.type === "turn.started"));
    await until(() =>
      sinceWrapUp().some((e) => e.type === "turn.completed" || e.type === "turn.failed"),
    );
    expect(
      sinceWrapUp().filter((e) => e.type === "turn.completed" || e.type === "turn.failed"),
    ).toEqual([expect.objectContaining({ type: "turn.completed", status: "completed" })]);
    // Nothing from the interrupted turn arrives once the next turn is under way.
    expect(ctx.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    await ctx.adapter.dispose();
  });

  it("an interrupted turn's result arriving long after the next turn started is still dropped", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const late = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fake = fakeQuery(async function* (text) {
        if (text === "long") {
          // Arrives only when the test says so: well past any wait the adapter might use.
          await late;
          yield result("error_during_execution", {
            errors: [
              "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use",
            ],
          });
          return;
        }
        yield result("success", { result: "wrapped up" });
      });
      const ctx = setup(fake.queryFn);
      await start(ctx);
      await ctx.adapter.startTurn({ text: "long" }, ctx.context);
      void ctx.adapter.interrupt();
      await ctx.adapter.startTurn({ text: "wrap up" }, ctx.context);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctx.events.some((e) => e.type === "turn.failed" || e.type === "turn.completed")).toBe(
        false,
      );
      release();
      await vi.advanceTimersByTimeAsync(10);
      const outcomes = ctx.events.filter(
        (e) => e.type === "turn.completed" || e.type === "turn.failed",
      );
      expect(outcomes).toEqual([
        expect.objectContaining({ type: "turn.completed", status: "completed" }),
      ]);
      await ctx.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an interrupted turn's trailing activity and usage state never reach the next turn", async () => {
    const fake = fakeQuery(async function* (text, _options, state) {
      if (text === "long") {
        yield {
          type: "rate_limit_event",
          rate_limit_info: { status: "rejected", resetsAt: 1 },
          ...base,
        } as unknown as SDKMessage;
        await until(() => state.interrupted);
        await new Promise((resolve) => setTimeout(resolve, 20));
        // Trailing output of the interrupted turn, after the next turn was sent.
        yield {
          type: "assistant",
          message: {
            id: "old",
            content: [
              { type: "text", text: "stale text" },
              { type: "tool_use", id: "old-tool", name: "Read", input: { file_path: "x" } },
            ],
          },
          ...base,
        } as unknown as SDKMessage;
        yield result("error_during_execution", { errors: ["interrupted"] });
        return;
      }
      yield {
        type: "assistant",
        message: { id: "new", content: [{ type: "text", text: "fresh text" }] },
        ...base,
      } as unknown as SDKMessage;
      yield result("error_max_turns", { errors: ["too many turns"] });
    });
    const ctx = setup(fake.queryFn);
    await start(ctx);
    await ctx.adapter.startTurn({ text: "long" }, ctx.context);
    void ctx.adapter.interrupt();
    await ctx.adapter.startTurn({ text: "wrap up" }, ctx.context);
    const since = ctx.events.findLastIndex((e) => e.type === "turn.started");
    await until(() => ctx.events.slice(since).some((e) => e.type === "turn.failed"));
    const next = ctx.events.slice(since);
    const text = JSON.stringify(next);
    expect(text).toContain("fresh text");
    expect(text).not.toContain("stale text");
    expect(next.some((e) => e.type === "tool.started")).toBe(false);
    const failed = next.find((e) => e.type === "turn.failed")!;
    expect(failed).toMatchObject({ message: "too many turns" });
    // The interrupted turn's rate-limit rejection is not attached to the next turn's failure.
    expect(JSON.stringify(failed)).not.toContain("rateLimitInfo");
    await ctx.adapter.dispose();
  });

  it("reports a failed result as turn.failed", async () => {
    const fake = fakeQuery(async function* () {
      yield result("error_max_turns", { errors: ["too many turns"] });
    });
    const ctx = setup(fake.queryFn);
    await start(ctx);
    await ctx.adapter.startTurn({ text: "x" }, ctx.context);
    await until(() => ctx.events.some((e) => e.type === "turn.failed"));
    expect(ctx.events.find((e) => e.type === "turn.failed")).toMatchObject({
      message: "too many turns",
    });
    await ctx.adapter.dispose();
  });

  it("restricts tools for read-only and managed delegation sessions", async () => {
    const fake = fakeQuery(async function* () {});
    const ctx = setup(fake.queryFn);
    await start(ctx, { readOnly: true, managedDelegation: true });
    const disallowed = fake.calls.options?.disallowedTools ?? [];
    expect(disallowed).toEqual(
      expect.arrayContaining([
        "Edit",
        "Write",
        "MultiEdit",
        "NotebookEdit",
        "Bash",
        "Task",
        "Agent",
      ]),
    );
    await ctx.adapter.dispose();

    const bridged = fakeQuery(async function* () {});
    const ctx2 = setup(bridged.queryFn);
    await start(ctx2, { readOnly: true, commandBridgeInvocation: "kith-cmd" });
    expect(bridged.calls.options?.disallowedTools).not.toContain("Bash");
    expect(bridged.calls.options?.disallowedTools).toContain("Edit");
    await ctx2.adapter.dispose();
  });

  it("resumes a saved session and falls back with a warning when it is gone", async () => {
    const fake = fakeQuery(async function* () {});
    const ctx = setup(fake.queryFn);
    const projectDir = join(ctx.dir, "claude-config", "projects", "encoded");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "saved-id.jsonl"), "{}\n");
    const resumed = await start(ctx, {
      resumeSession: { nativeSessionId: "saved-id", nativeThreadId: "saved-id", cwd: ctx.dir },
    });
    expect(resumed.nativeSessionId).toBe("saved-id");
    expect(fake.calls.options?.resume).toBe("saved-id");
    await ctx.adapter.dispose();

    const missing = fakeQuery(async function* () {});
    const ctx2 = setup(missing.queryFn);
    const fresh = await start(ctx2, {
      resumeSession: { nativeSessionId: "gone", nativeThreadId: "gone", cwd: ctx2.dir },
    });
    expect(fresh.nativeSessionId).not.toBe("gone");
    expect(missing.calls.options?.resume).toBeUndefined();
    expect(ctx2.events.some((e) => e.type === "warning")).toBe(true);
    await ctx2.adapter.dispose();
  });

  it("refuses to resume a session from another workspace", async () => {
    const ctx = setup(fakeQuery(async function* () {}).queryFn);
    await expect(
      start(ctx, {
        resumeSession: { nativeSessionId: "x", nativeThreadId: "x", cwd: "/elsewhere" },
      }),
    ).rejects.toThrow(/different workspace/);
  });
});
