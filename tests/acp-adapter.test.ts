import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NormalizedRuntimeEvent, RuntimeAdapterContext } from "@kith/adapter-contract";
import type { InteractionResponse } from "@kith/contracts";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACP_RUNTIMES,
  AcpAdapter,
  isKithTool,
  openCodePermission,
} from "../apps/server/src/adapters/acp/acp-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { acpAccount, listAcpModels } from "../apps/server/src/services/runtime-discovery.js";
import { until } from "./fixtures/wait.js";

const dirs: string[] = [];
const adapters: AcpAdapter[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(
  options: {
    runtime?: "copilot" | "cursor" | "antigravity" | "opencode";
    noAuth?: boolean;
    configOptions?: boolean;
    respond?: (request: { operation: string }) => InteractionResponse;
    opencodeDatabase?: string;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "kith-acp-"));
  dirs.push(dir);
  const logFile = join(dir, "agent.log");
  const wrapper = join(dir, "agent-bin");
  writeFileSync(
    wrapper,
    `#!/bin/sh\n${options.noAuth ? "FAKE_ACP_NOAUTH=1 " : ""}${options.configOptions ? "FAKE_ACP_CONFIG_OPTIONS=1 " : ""}FAKE_ACP_LOG="${logFile}" exec node "${join(process.cwd(), "tests/fixtures/fake-acp-agent.mjs")}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const events: NormalizedRuntimeEvent[] = [];
  const requests: Array<{ operation: string; resource: string | null; nativeRequestId: string }> =
    [];
  const context: RuntimeAdapterContext = {
    emit: (event) => events.push(event),
    requestInteraction: async (request) => {
      requests.push(request);
      return (options.respond ?? (() => ({ response: "once" })))(request);
    },
  };
  const runtime = options.runtime ?? "antigravity";
  const make = () => {
    const adapter = new AcpAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      spec: ACP_RUNTIMES[runtime],
      executableOverride: wrapper,
      // Never the user's real OpenCode store in tests.
      opencodeDatabase: options.opencodeDatabase ?? join(dir, "no-opencode.db"),
    });
    adapters.push(adapter);
    return adapter;
  };
  const agentLog = () =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  return { dir, events, requests, context, make, agentLog, runtime, wrapper };
}

type Ctx = ReturnType<typeof setup>;

function start(
  ctx: Ctx,
  adapter: AcpAdapter,
  extra: Partial<Parameters<AcpAdapter["createSession"]>[0]> = {},
) {
  return adapter.createSession(
    {
      taskId: "task",
      attemptId: "attempt",
      cwd: ctx.dir,
      selection: RuntimeSelectionSchema.parse({ runtime: ctx.runtime, model: "m1" }),
      ...extra,
    },
    ctx.context,
  );
}

async function turn(ctx: Ctx, adapter: AcpAdapter, text: string) {
  const before = ctx.events.filter(
    (e) => e.type === "turn.completed" || e.type === "turn.failed",
  ).length;
  await adapter.startTurn({ text }, ctx.context);
  await until(
    () =>
      ctx.events.filter((e) => e.type === "turn.completed" || e.type === "turn.failed").length >
      before,
  );
  return ctx.events.at(-1)!;
}

const lastText = (ctx: Ctx) =>
  ctx.events.flatMap((e) => (e.type === "message.completed" ? [e.text] : [])).at(-1);

describe("OpenCode permission map", () => {
  it.each([true, false])("asks nothing at Full (managed delegation %s)", (managed) => {
    const map = openCodePermission("full", managed);
    expect(Object.values(map)).not.toContain("ask");
    expect(map.webfetch).toBe("allow");
    expect(map.websearch).toBe("allow");
    expect(map.codesearch).toBe("allow");
    expect(map.doom_loop).toBe("allow");
  });

  it("keeps the web tools denied and doom_loop asking below Full", () => {
    for (const level of ["ask", "workspace"] as const) {
      const map = openCodePermission(level, false);
      expect(map.webfetch).toBe("deny");
      expect(map.doom_loop).toBe("ask");
    }
  });
});

describe("ACP model discovery", () => {
  it("lists the models the agent offers when a session opens", async () => {
    const ctx = setup({ runtime: "cursor" });
    const { models, error } = await listAcpModels("cursor", ctx.wrapper, ["acp"]);
    expect(error).toBeNull();
    expect(models.map((model) => [model.runtime, model.id])).toEqual([["cursor", "m1"]]);
  });

  it("returns no models and the agent's reason when the CLI is not signed in", async () => {
    const ctx = setup({ runtime: "cursor", noAuth: true });
    const listing = await listAcpModels("cursor", ctx.wrapper, ["acp"]);
    expect(listing.models).toEqual([]);
    expect(listing.error).toBe("Authentication required");
    expect(acpAccount(0, listing.error, null).state).toBe("signed-out");
  });
});

describe("ACP discovery with a CLI that exits at once", () => {
  it("reports the failure instead of crashing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-acp-stub-"));
    dirs.push(dir);
    const stub = join(dir, "stub");
    writeFileSync(stub, "#!/bin/sh\necho 'CLI was not found'\nexit 0\n");
    chmodSync(stub, 0o755);
    const listing = await listAcpModels("copilot", stub, ["--acp"], 5000);
    expect(listing.models).toEqual([]);
    expect(listing.error).toBe("Runtime process exited before responding.");
  });
});

describe("ACP session config options (OpenCode 2)", () => {
  it("lists models and effort levels from configOptions", async () => {
    const ctx = setup({ runtime: "opencode", configOptions: true });
    const { models } = await listAcpModels("opencode", ctx.wrapper, ["acp"]);
    expect(models.map((model) => [model.id, model.displayName])).toEqual([
      ["p/m0", "P M0"],
      ["m1", "P M1"],
    ]);
    expect(models[0]?.reasoningEfforts).toEqual(["low", "high"]);
  });

  it("selects model, effort and read-only mode with session/set_config_option", async () => {
    const ctx = setup({ runtime: "opencode", configOptions: true });
    const adapter = ctx.make();
    adapters.push(adapter);
    await start(ctx, adapter, {
      readOnly: true,
      selection: RuntimeSelectionSchema.parse({
        runtime: "opencode",
        model: "m1",
        reasoningEffort: "high",
      }),
    });
    const set = ctx
      .agentLog()
      .filter((entry) => entry.method === "session/set_config_option")
      .map((entry) => {
        const params = entry.params as { configId: string; value: string };
        return [params.configId, params.value];
      });
    expect(set).toEqual([
      ["model", "m1"],
      ["effort", "high"],
      ["mode", "plan"],
    ]);
    expect(ctx.agentLog()[0]).toEqual({ argv: ["acp"] });
  });
});

describe("ACP adapter", () => {
  it("initializes, selects the model, streams a turn and follows up", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    const session = await start(ctx, adapter);
    expect(session.nativeSessionId).toBe("s-new");
    const log = ctx.agentLog();
    expect(log[0]).toEqual({ argv: ["acp"] });
    expect(log.some((entry) => entry.method === "session/set_model")).toBe(true);
    expect(log.some((entry) => "missingJsonrpc" in entry)).toBe(false);

    expect(await turn(ctx, adapter, "hello")).toMatchObject({
      type: "turn.completed",
      status: "completed",
    });
    expect(lastText(ctx)).toBe("Hi there");
    expect(ctx.events.filter((e) => e.type === "message.delta")).toHaveLength(2);
    expect(ctx.events.some((e) => e.type === "reasoning.delta")).toBe(true);
    await turn(ctx, adapter, "hello again");
    expect(ctx.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
  });

  it("routes permissions through Kith and maps each answer to the agent's option", async () => {
    for (const [response, expected] of [
      ["once", "allow-once"],
      ["always", "allow-always"],
      ["reject", "reject-once"],
    ] as const) {
      const ctx = setup({ respond: () => ({ response }) });
      const adapter = ctx.make();
      await start(ctx, adapter);
      await turn(ctx, adapter, "perm");
      expect(lastText(ctx)).toBe(`perm:${expected}`);
      expect(ctx.requests).toEqual([
        expect.objectContaining({ operation: "command", resource: "ls -la" }),
      ]);
    }
  });

  it("asks OpenCode's question for a path outside the session as a folder question", async () => {
    const ctx = setup({ runtime: "opencode" });
    const adapter = ctx.make();
    await start(ctx, adapter);
    await turn(ctx, adapter, "outside");
    expect(lastText(ctx)).toBe("outside:allow-once");
    expect(ctx.requests).toEqual([
      expect.objectContaining({
        operation: "external_directory",
        resource: "/srv/shared",
        details: expect.objectContaining({ patterns: ["/srv/shared"] }),
      }),
    ]);
  });

  it("asks each of OpenCode's questions for one shell tool call as its own question", async () => {
    const ctx = setup({ runtime: "opencode" });
    const adapter = ctx.make();
    await start(ctx, adapter);
    await turn(ctx, adapter, "two-questions");
    expect(lastText(ctx)).toBe("two-questions:allow-once,allow-once");
    expect(ctx.requests).toEqual([
      expect.objectContaining({
        operation: "external_directory",
        resource: "/srv/shared",
        details: expect.objectContaining({ patterns: ["/srv/shared"] }),
      }),
      expect.objectContaining({ operation: "command", resource: "ls /srv/shared" }),
    ]);
    const [folder, command] = ctx.requests;
    expect(folder!.nativeRequestId).not.toBe(command!.nativeRequestId);
  });

  it("enforces read-only sessions without asking, keeping shell only for the command bridge", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    await start(ctx, adapter, { readOnly: true });
    expect(ctx.agentLog().some((e) => e.method === "session/set_mode")).toBe(true);
    await turn(ctx, adapter, "edit");
    expect(lastText(ctx)).toBe("edit:reject-once");
    await turn(ctx, adapter, "perm");
    expect(lastText(ctx)).toBe("perm:reject-once");
    expect(ctx.requests).toHaveLength(0);

    const bridged = setup();
    const bridgedAdapter = bridged.make();
    await start(bridged, bridgedAdapter, { readOnly: true, commandBridgeInvocation: "kith-cmd" });
    await turn(bridged, bridgedAdapter, "perm");
    expect(bridged.requests).toHaveLength(1);
  });

  it("recognises Kith's own tool however an agent names it, and nothing else", () => {
    for (const name of [
      "kith_kith_command",
      "mcp__kith__kith_command",
      "Run mcp_kith_kith_command",
      "kith/kith_command",
    ])
      expect(isKithTool({ title: name }), name).toBe(true);
    for (const name of [
      "bash",
      "kith_command_x",
      "evil_kith_kith_command",
      "Run other_kith_command",
    ])
      expect(isKithTool({ title: name }), name).toBe(false);
  });

  it("recognises a page session's own tools by their names, and only those", () => {
    const names = ["submit_page", "request_library"];
    for (const name of [
      "kith_submit_page",
      "mcp__kith__request_library",
      "Run mcp_kith_submit_page",
    ])
      expect(isKithTool({ title: name }, names), name).toBe(true);
    for (const name of ["kith_kith_command", "submit_page", "other_submit_page", "kith_bash"])
      expect(isKithTool({ title: name }, names), name).toBe(false);
    expect(isKithTool({ title: "kith_submit_page" })).toBe(false);
  });

  it("gives OpenCode Kith's channel as the kith MCP server; its lead then has no shell", async () => {
    const ctx = setup({ runtime: "opencode" });
    const adapter = ctx.make();
    expect(adapter.supportsCommandTool).toBe(true);
    await start(ctx, adapter, {
      readOnly: true,
      commandBridgeInvocation: "kith-cmd",
      commandTool: {
        name: "kith_command",
        description: "Send it.",
        call: async () => ({ ok: true, text: "{}" }),
      },
      commandToolServer: { command: "/usr/bin/node", args: ["/tmp/kith-cmd-x/mcp.mjs"] },
    });
    const created = ctx.agentLog().find((e) => e.method === "session/new") as {
      params: { mcpServers: unknown[] };
    };
    expect(created.params.mcpServers).toEqual([
      {
        name: "kith",
        command: "/usr/bin/node",
        args: ["/tmp/kith-cmd-x/mcp.mjs"],
        env: [{ name: "KITH_TOOL_DESCRIPTION", value: "Send it." }],
      },
    ]);
    // A command, even one shaped like the old channel, is refused without asking anyone.
    await turn(ctx, adapter, "perm");
    expect(ctx.requests).toHaveLength(0);
    // Antigravity takes it too; agents not yet run live with Kith keep the shell channel.
    expect(setup({ runtime: "antigravity" }).make().supportsCommandTool).toBe(true);
    expect(setup({ runtime: "copilot" }).make().supportsCommandTool).toBe(false);
    expect(setup({ runtime: "cursor" }).make().supportsCommandTool).toBe(false);
  });

  it("rejects edits in a read-only helper session even at Full", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    await start(ctx, adapter, { readOnly: true, permissionLevel: "full", managedDelegation: true });
    await turn(ctx, adapter, "edit");
    expect(lastText(ctx)).toBe("edit:reject-once");
    expect(ctx.requests).toHaveLength(0);
  });

  it("ends every tool call it started: already finished on arrival, or cancelled", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    await start(ctx, adapter);
    await turn(ctx, adapter, "tools-end");
    const calls = (type: string) =>
      ctx.events.flatMap((e) => (e.type === type && "callId" in e ? [e.callId] : []));
    expect(calls("tool.started")).toEqual(["done-at-once", "dropped"]);
    expect(calls("tool.completed")).toEqual(["done-at-once", "dropped"]);
    expect(
      ctx.events.find((e) => e.type === "tool.completed" && e.callId === "dropped"),
    ).toMatchObject({ payload: { status: "cancelled", isError: true } });
  });

  it("serves file reads and writes inside the workspace only", async () => {
    const ctx = setup();
    writeFileSync(join(ctx.dir, "in.txt"), "input");
    const adapter = ctx.make();
    await start(ctx, adapter);
    await turn(ctx, adapter, "fs");
    expect(lastText(ctx)).toBe("fs:input|write-ok|escape-blocked");
    expect(readFileSync(join(ctx.dir, "sub", "out.txt"), "utf8")).toBe("written");
  });

  it("cancels a running turn as interrupted and reports refusals as failures", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    await start(ctx, adapter);
    await adapter.startTurn({ text: "hang" }, ctx.context);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await adapter.interrupt();
    await until(() => ctx.events.some((e) => e.type === "turn.completed"));
    expect(ctx.events.find((e) => e.type === "turn.completed")).toMatchObject({
      status: "interrupted",
    });
    expect(await turn(ctx, adapter, "refuse")).toMatchObject({ type: "turn.failed" });
  });

  const promptsOf = (ctx: Ctx) =>
    ctx.agentLog().flatMap((entry) => (typeof entry.prompt === "string" ? [entry.prompt] : []));

  it("gives a new session Kith's instructions at the head of its first prompt, once", async () => {
    const ctx = setup({ runtime: "opencode" });
    const adapter = ctx.make();
    await start(ctx, adapter, { developerInstructions: "KITH-RULES: one file." });
    await turn(ctx, adapter, "hello");
    await turn(ctx, adapter, "hello again");
    expect(promptsOf(ctx)).toEqual(["KITH-RULES: one file.\n\nhello", "hello again"]);
  });

  it("does not repeat the instructions in a reloaded session, and gives them when the saved one is gone", async () => {
    const kept = setup({ runtime: "opencode" });
    const reloaded = kept.make();
    await start(kept, reloaded, {
      developerInstructions: "KITH-RULES",
      resumeSession: { nativeSessionId: "saved", nativeThreadId: "saved", cwd: kept.dir },
    });
    await turn(kept, reloaded, "hello");
    expect(promptsOf(kept)).toEqual(["hello"]);

    const lost = setup({ runtime: "opencode" });
    const fresh = lost.make();
    await start(lost, fresh, {
      developerInstructions: "KITH-RULES",
      resumeSession: { nativeSessionId: "gone", nativeThreadId: "gone", cwd: lost.dir },
    });
    await turn(lost, fresh, "hello");
    expect(promptsOf(lost)).toEqual(["KITH-RULES\n\nhello"]);
  });

  it("sends the prompt as it is when there are no instructions", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    await start(ctx, adapter);
    await turn(ctx, adapter, "hello");
    expect(promptsOf(ctx)).toEqual(["hello"]);
  });

  it("reloads a saved session without replaying history, and falls back when it is gone", async () => {
    const ctx = setup();
    const resumed = await start(ctx, ctx.make(), {
      resumeSession: { nativeSessionId: "saved", nativeThreadId: "saved", cwd: ctx.dir },
    });
    expect(resumed.nativeSessionId).toBe("saved");
    expect(ctx.events.some((e) => e.type === "message.delta")).toBe(false);
    const fresh = await start(ctx, ctx.make(), {
      resumeSession: { nativeSessionId: "gone", nativeThreadId: "gone", cwd: ctx.dir },
    });
    expect(fresh.nativeSessionId).toBe("s-new");
    expect(ctx.events.some((e) => e.type === "warning")).toBe(true);
  });

  it("runs Antigravity CLI (agy) through its official ACP server, `agy acp`", async () => {
    const ctx = setup({ runtime: "antigravity" });
    const adapter = ctx.make();
    await start(ctx, adapter);
    // Launched as plain `agy acp` (it rejects --model); the model goes over the protocol.
    expect(ctx.agentLog()[0]).toEqual({ argv: ["acp"] });
    expect(ctx.agentLog().some((entry) => entry.method === "session/set_model")).toBe(true);
    expect(await turn(ctx, adapter, "hello")).toMatchObject({
      type: "turn.completed",
      status: "completed",
    });
    expect(lastText(ctx)).toBe("Hi there");
  });

  it("blocks OpenCode's own sub-agents when Kith manages delegation, and only then", async () => {
    const managed = setup({ runtime: "opencode" });
    await start(managed, managed.make(), { managedDelegation: true });
    const entry = managed.agentLog().find((line) => "openCodeConfig" in line);
    expect(JSON.parse(String(entry!.openCodeConfig))).toMatchObject({
      permission: { task: "deny" },
    });
    const plain = setup({ runtime: "opencode" });
    await start(plain, plain.make());
    const config = plain.agentLog().find((line) => "openCodeConfig" in line);
    expect(JSON.parse(String(config!.openCodeConfig)).permission.task).toBeUndefined();
  });

  it("explains how to sign in to Antigravity CLI when it is not authenticated", async () => {
    const ctx = setup({ runtime: "antigravity", noAuth: true });
    await expect(start(ctx, ctx.make())).rejects.toThrow(/not signed in.*agy/);
  });

  it("explains how to sign in when the CLI is not authenticated", async () => {
    const ctx = setup({ runtime: "copilot", noAuth: true });
    await expect(start(ctx, ctx.make())).rejects.toThrow(
      /not signed in.*copilot login.*Log in with Fake/,
    );
  });

  it("answers Cursor's blocking extension requests so the agent never stalls", async () => {
    const ctx = setup({ runtime: "cursor" });
    const adapter = ctx.make();
    await start(ctx, adapter);
    expect(ctx.agentLog()[0]).toEqual({ argv: ["acp"] });
    await turn(ctx, adapter, "cursor");
    expect(lastText(ctx)).toBe("cursor:skipped");
  });
});

describe("OpenCode usage", () => {
  it("falls back to the prompt response's usage when OpenCode's store can't be read", async () => {
    const ctx = setup({ runtime: "opencode" });
    const adapter = ctx.make();
    await start(ctx, adapter);
    expect(adapter.usageIdentity()).toEqual({ billing: "unknown", model: "m1" });
    await turn(ctx, adapter, "usage one");
    await turn(ctx, adapter, "usage two");
    const reports = ctx.events.flatMap((e) => (e.type === "tokens.reported" ? [e.report] : []));
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({
      runtime: "opencode",
      kind: "turn",
      model: "m1",
      // totalTokens counts the cache reads on top of inputTokens, so they are added back.
      tokens: { input: 140, output: 20, cacheRead: 40, cacheWrite: 0 },
      // The first running total only sets the baseline.
      costUsd: null,
    });
    expect(reports[1]).toMatchObject({ kind: "turn" });
    expect((reports[1] as { costUsd: number }).costUsd).toBeCloseTo(0.02, 9);
    expect(new Set(reports.map((r) => (r as { reportId: string }).reportId)).size).toBe(2);
  });

  it("does not report usage for other ACP runtimes yet", async () => {
    const ctx = setup({ runtime: "cursor" });
    const adapter = ctx.make();
    await start(ctx, adapter);
    await turn(ctx, adapter, "usage");
    expect(ctx.events.some((e) => e.type === "tokens.reported")).toBe(false);
  });
});

describe("OpenCode usage from its stored messages", () => {
  it("reports every step of a turn once, with each step's own model, tokens and cost", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dbDir = mkdtempSync(join(tmpdir(), "kith-ocdb-"));
    dirs.push(dbDir);
    const file = join(dbDir, "opencode.db");
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
    );
    const add = (id: string, session: string, at: number, data: object) =>
      db
        .prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
        .run(id, session, at, at, JSON.stringify(data));
    const now = Date.now() + 5000;
    const step = (provider: string, model: string, input: number, read: number, cost: number) => ({
      role: "assistant",
      providerID: provider,
      modelID: model,
      cost,
      tokens: { input, output: 30, reasoning: 5, cache: { read, write: 0 } },
    });
    add("msg_user", "s-new", now, { role: "user" });
    add("msg_a", "s-new", now + 1, step("openrouter", "anthropic/claude-haiku", 100, 900, 0.002));
    add("msg_b", "s-new", now + 2, step("opencode-go", "deepseek-v4-pro", 50, 0, 0.001));
    add("msg_old", "s-new", 1000, step("openrouter", "x", 1, 0, 0)); // before this session
    add("msg_other", "s-other", now + 3, step("openrouter", "x", 1, 0, 0));
    db.close();

    const ctx = setup({ runtime: "opencode", opencodeDatabase: file });
    const adapter = ctx.make();
    await start(ctx, adapter);
    await turn(ctx, adapter, "usage one");
    await turn(ctx, adapter, "usage two"); // reads the same messages again
    const reports = ctx.events.flatMap((e) => (e.type === "tokens.reported" ? [e.report] : []));
    const ids = new Set(reports.map((r) => (r as { reportId: string }).reportId));
    expect([...ids].sort()).toEqual(["msg_a", "msg_b"]);
    expect(reports.find((r) => (r as { reportId: string }).reportId === "msg_a")).toMatchObject({
      model: "openrouter/anthropic/claude-haiku",
      billing: "api-key",
      tokens: { input: 1000, output: 35, cacheRead: 900, cacheWrite: 0 },
      costUsd: 0.002,
    });
    expect(reports.find((r) => (r as { reportId: string }).reportId === "msg_b")).toMatchObject({
      model: "opencode-go/deepseek-v4-pro",
      billing: "subscription",
    });
  });
});
