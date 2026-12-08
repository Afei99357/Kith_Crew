import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  NormalizedRuntimeEvent,
  RuntimeAdapterContext,
  SandboxBinding,
} from "@kith/adapter-contract";
import type { InteractionResponse } from "@kith/contracts";
import { piModelArg, RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { PiAdapter } from "../apps/server/src/adapters/pi/pi-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { openCommandBridge } from "../apps/server/src/orchestration/command-bridge.js";
import { until } from "./fixtures/wait.js";

const dirs: string[] = [];
const adapters: PiAdapter[] = [];
const logger = createLogger({ toStdout: false, level: "error" });

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(
  respond: (request: { operation: string }) => InteractionResponse = () => ({ response: "once" }),
) {
  const dir = mkdtempSync(join(tmpdir(), "kith-pi-"));
  dirs.push(dir);
  const wrapper = join(dir, "pi");
  const argsFile = join(dir, "args.jsonl");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nFAKE_PI_ARGS="${argsFile}" exec node "${join(process.cwd(), "tests/fixtures/fake-pi.mjs")}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const events: NormalizedRuntimeEvent[] = [];
  const requests: Array<{ operation: string; resource: string | null }> = [];
  const context: RuntimeAdapterContext = {
    emit: (event) => events.push(event),
    requestInteraction: async (request) => {
      requests.push(request);
      return respond(request);
    },
  };
  const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
  // Never the user's real pi folder in tests.
  const piRoot = join(dir, "pi-agent");
  mkdirSync(piRoot, { recursive: true });
  const make = () => {
    const adapter = new PiAdapter({
      config,
      logger,
      executableOverride: wrapper,
      profileConfigRoot: piRoot,
    });
    adapters.push(adapter);
    return adapter;
  };
  const args = () =>
    readFileSync(argsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
  return { dir, config, events, requests, context, make, args, piRoot };
}

type Ctx = ReturnType<typeof setup>;

function start(
  ctx: Ctx,
  adapter: PiAdapter,
  extra: Partial<Parameters<PiAdapter["createSession"]>[0]> = {},
) {
  return adapter.createSession(
    {
      taskId: "task",
      attemptId: "attempt",
      cwd: ctx.dir,
      selection: RuntimeSelectionSchema.parse({
        runtime: "pi",
        provider: "opencode",
        model: "claude-haiku-5-5",
        reasoningEffort: "low",
      }),
      ...extra,
    },
    ctx.context,
  );
}

const ended = (ctx: Ctx, n = 1) =>
  until(
    () =>
      ctx.events.filter((e) => e.type === "turn.completed" || e.type === "turn.failed").length >= n,
  );

describe("pi adapter", () => {
  it("reports each model step's usage with billing from the model's provider", async () => {
    const ctx = setup();
    writeFileSync(
      join(ctx.piRoot, "models.json"),
      JSON.stringify({ providers: { intuition: { baseUrl: "http://intuition.local:1234/v1" } } }),
    );
    writeFileSync(join(ctx.piRoot, "auth.json"), JSON.stringify({ paid: { type: "api_key" } }));
    const adapter = ctx.make();
    await start(ctx, adapter, {
      selection: RuntimeSelectionSchema.parse({
        runtime: "pi",
        provider: "intuition",
        model: "unsloth/Qwen",
      }),
    });
    expect(adapter.usageIdentity()).toEqual({ billing: "local", model: "unsloth/Qwen" });
    await adapter.startTurn({ text: "usage" }, ctx.context);
    await ended(ctx);
    const reports = ctx.events.flatMap((e) => (e.type === "tokens.reported" ? [e.report] : []));
    expect(reports).toEqual([
      expect.objectContaining({
        runtime: "pi",
        kind: "turn",
        reportId: "r1",
        model: "intuition/unsloth/Qwen",
        billing: "local",
        tokens: { input: 150, output: 10, cacheRead: 50, cacheWrite: 0 },
        costUsd: 0,
      }),
      expect.objectContaining({
        reportId: "r2",
        model: "paid/unsloth/Qwen",
        billing: "api-key",
        tokens: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0 },
        costUsd: 0.004,
      }),
    ]);
  });

  it("passes selection, session and extension flags and streams follow-up turns", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    const session = await start(ctx, adapter, { developerInstructions: "Be brief." });
    const args = ctx.args()[0]!;
    expect(args).toEqual(
      expect.arrayContaining(["--mode", "rpc", "--session-id", session.nativeSessionId]),
    );
    expect(args[args.indexOf("--model") + 1]).toBe("opencode/claude-haiku-5-5");
    expect(args[args.indexOf("--thinking") + 1]).toBe("low");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("Be brief.");
    expect(readFileSync(args[args.indexOf("--extension") + 1]!, "utf8")).toContain(
      "KITH_PERMISSION:",
    );

    await adapter.startTurn({ text: "one" }, ctx.context);
    await ended(ctx);
    await adapter.startTurn({ text: "two" }, ctx.context);
    await ended(ctx, 2);
    const texts = ctx.events.flatMap((e) => (e.type === "message.completed" ? [e.text] : []));
    expect(texts).toEqual(["echo:one", "echo:two"]);
    expect(ctx.events.some((e) => e.type === "message.delta")).toBe(true);
    expect(ctx.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
  });

  it("routes tool approvals through Kith in both directions", async () => {
    const allow = setup(() => ({ response: "once" }));
    const allowed = allow.make();
    await start(allow, allowed);
    await allowed.startTurn({ text: "tool" }, allow.context);
    await ended(allow);
    expect(allow.requests.map((r) => [r.operation, r.resource])).toEqual([["command", "echo hi"]]);
    expect(allow.events.some((e) => e.type === "tool.started")).toBe(true);
    // The output so far, while the command runs.
    expect(allow.events).toContainEqual(
      expect.objectContaining({
        type: "process.output",
        text: "hi\n",
        payload: { itemId: "c1", replace: true },
      }),
    );
    expect(
      allow.events.some((e) => e.type === "message.completed" && e.text === "tool:Allow once"),
    ).toBe(true);

    const deny = setup(() => ({ response: "reject" }));
    const denied = deny.make();
    await start(deny, denied);
    await denied.startTurn({ text: "tool" }, deny.context);
    await ended(deny);
    expect(deny.events.some((e) => e.type === "tool.started")).toBe(false);
    expect(
      deny.events.some((e) => e.type === "message.completed" && e.text === "tool:Reject"),
    ).toBe(true);
  });

  it("declines dialogs from other extensions instead of hanging", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    await start(ctx, adapter);
    await adapter.startTurn({ text: "other-dialog" }, ctx.context);
    await ended(ctx);
    expect(ctx.events.some((e) => e.type === "message.completed" && e.text === "other:true")).toBe(
      true,
    );
    expect(ctx.requests).toHaveLength(0);
  });

  it("reports interrupts as interrupted and model errors as failures", async () => {
    const ctx = setup();
    const adapter = ctx.make();
    await start(ctx, adapter);
    await adapter.startTurn({ text: "hang" }, ctx.context);
    await adapter.interrupt();
    await ended(ctx);
    expect(ctx.events.find((e) => e.type === "turn.completed")).toMatchObject({
      status: "interrupted",
    });

    await adapter.startTurn({ text: "fail" }, ctx.context);
    await until(() => ctx.events.some((e) => e.type === "turn.failed"));
    expect(ctx.events.find((e) => e.type === "turn.failed")).toMatchObject({
      message: "provider exploded",
    });

    await adapter.startTurn({ text: "reject-prompt" }, ctx.context);
    await until(() => ctx.events.filter((e) => e.type === "turn.failed").length === 2);
  });

  it("sandboxed, writes Kith's extension in a folder of its own: not pi's folder, not Kith's data folder", async () => {
    const ctx = setup();
    const providerRoot = mkdtempSync(join(tmpdir(), "kith-pi-home-"));
    dirs.push(providerRoot);
    // A link the last session left in pi's folder, where the extension used to go.
    const outside = join(ctx.dir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(providerRoot, "kith-extension"));
    const sandbox = {
      providerRoot,
      spawn: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) =>
        spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }),
    } as unknown as SandboxBinding;
    const adapter = ctx.make();
    await start(ctx, adapter, { sandbox });
    const [args] = ctx.args();
    const extension = args![args!.indexOf("--extension") + 1]!;
    expect(existsSync(extension)).toBe(true);
    expect(extension.startsWith(providerRoot)).toBe(false);
    expect(extension.startsWith(ctx.config.dataDir)).toBe(false);
    // Kith's own folder: made new for this session, only Kith writes it.
    expect(statSync(dirname(extension)).mode & 0o777).toBe(0o700);
    expect(readdirSync(outside)).toEqual([]);
    await adapter.dispose();
    expect(existsSync(dirname(extension))).toBe(false);
  });

  it("sandboxed, a second session on one adapter removes the first session's extension folder", async () => {
    const ctx = setup();
    const providerRoot = mkdtempSync(join(tmpdir(), "kith-pi-home-"));
    dirs.push(providerRoot);
    const sandbox = {
      providerRoot,
      spawn: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) =>
        spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }),
    } as unknown as SandboxBinding;
    const adapter = ctx.make();
    await start(ctx, adapter, { sandbox });
    await start(ctx, adapter, { sandbox });
    const [first, second] = ctx
      .args()
      .map((args) => dirname(args[args.indexOf("--extension") + 1]!));
    expect(first).not.toBe(second);
    expect(existsSync(first!)).toBe(false);
    expect(existsSync(second!)).toBe(true);
    await adapter.dispose();
    expect(existsSync(second!)).toBe(false);
  });

  it("a second session on one adapter stops the first session's pi first, without failing the new turn", async () => {
    const ctx = setup();
    const spawned: number[] = [];
    const exited: number[] = [];
    const context: RuntimeAdapterContext = {
      ...ctx.context,
      onProcessSpawned: (pid) => spawned.push(pid),
      onProcessExited: () => exited.push(spawned.length),
    };
    const adapter = ctx.make();
    await adapter.createSession(
      {
        taskId: "task",
        attemptId: "a1",
        cwd: ctx.dir,
        selection: RuntimeSelectionSchema.parse({
          runtime: "pi",
          provider: "opencode",
          model: "m",
        }),
      },
      context,
    );
    await until(() => spawned.length === 1);
    const first = spawned[0]!;
    await adapter.createSession(
      {
        taskId: "task",
        attemptId: "a2",
        cwd: ctx.dir,
        selection: RuntimeSelectionSchema.parse({
          runtime: "pi",
          provider: "opencode",
          model: "m",
        }),
      },
      context,
    );
    await until(() => exited.length >= 1);
    expect(() => process.kill(first, 0)).toThrow();
    expect(ctx.events.some((event) => event.type === "turn.failed")).toBe(false);
  });

  it("in a page session, loads nothing from pi's folder or the project but Kith's extension", async () => {
    const ctx = setup();
    const adapter = new PiAdapter({
      config: ctx.config,
      logger,
      executableOverride: join(ctx.dir, "pi"),
      profileConfigRoot: ctx.piRoot,
      isolated: true,
    });
    adapters.push(adapter);
    await start(ctx, adapter);
    const [args] = ctx.args();
    for (const flag of [
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-approve",
    ])
      expect(args, flag).toContain(flag);
    expect(args).toContain("--extension");
    // A task's session is unchanged.
    await start(ctx, ctx.make());
    expect(ctx.args()[1]).not.toContain("--no-extensions");
  });

  it("limits tools for read-only sessions, keeping bash only for the command bridge", async () => {
    const ctx = setup();
    await start(ctx, ctx.make(), { readOnly: true });
    await start(ctx, ctx.make(), { readOnly: true, commandBridgeInvocation: "kith-cmd" });
    const [plain, bridged] = ctx.args();
    expect(plain![plain!.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
    expect(bridged![bridged!.indexOf("--tools") + 1]).toBe("read,grep,find,ls,bash");
    for (const args of [plain!, bridged!]) expect(args).toContain("--no-mcp");
  });

  it("with Kith's channel as a tool: no shell for read-only roles, the tool added for writers", async () => {
    const ctx = setup();
    const channel = {
      commandBridgeInvocation: "kith-cmd",
      commandTool: {
        name: "kith_command",
        description: "Send it.",
        call: async () => ({ ok: true, text: "{}" }),
      },
      commandToolServer: { command: "/usr/bin/node", args: ["/tmp/kith-cmd-x/mcp.mjs"] },
    };
    await start(ctx, ctx.make(), { readOnly: true, ...channel });
    await start(ctx, ctx.make(), { managedDelegation: true, ...channel });
    const [lead, writer] = ctx.args();
    expect(lead![lead!.indexOf("--tools") + 1]).toBe("read,grep,find,ls,kith_command");
    expect(writer![writer!.indexOf("--tools") + 1]).toBe("+kith_command");
    expect(writer![writer!.indexOf("--exclude-tools") + 1]).toBe("subagent");
    expect(ctx.make().supportsCommandTool).toBe(true);
  });

  it("a read-only helper at Full gets only read tools: no edit, no write, no MCP", async () => {
    const ctx = setup();
    await start(ctx, ctx.make(), {
      readOnly: true,
      permissionLevel: "full",
      managedDelegation: true,
      commandBridgeInvocation: "kith-cmd",
    });
    const [args] = ctx.args();
    expect(args![args!.indexOf("--tools") + 1]).toBe("read,grep,find,ls,bash");
    expect(args).toContain("--no-mcp");
    expect(args).not.toContain("--exclude-tools");
  });

  it("blocks the sub-agent tool when Kith manages delegation, and only then", async () => {
    const ctx = setup();
    await start(ctx, ctx.make(), { managedDelegation: true });
    await start(ctx, ctx.make(), { managedDelegation: true, readOnly: true });
    await start(ctx, ctx.make());
    const [managed, readOnly, plain] = ctx.args();
    expect(managed![managed!.indexOf("--exclude-tools") + 1]).toBe("subagent");
    expect(readOnly![readOnly!.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
    expect(plain).not.toContain("--exclude-tools");
  });

  it("resumes a saved session and falls back with a warning when it is gone", async () => {
    const ctx = setup();
    const sessions = join(ctx.config.dataDir, "pi-sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "2026-01-01T00-00-00_saved-id.jsonl"), "{}\n");
    const resumed = await start(ctx, ctx.make(), {
      resumeSession: { nativeSessionId: "saved-id", nativeThreadId: "saved-id", cwd: ctx.dir },
    });
    expect(resumed.nativeSessionId).toBe("saved-id");
    const fresh = await start(ctx, ctx.make(), {
      resumeSession: { nativeSessionId: "gone", nativeThreadId: "gone", cwd: ctx.dir },
    });
    expect(fresh.nativeSessionId).not.toBe("gone");
    expect(ctx.events.some((e) => e.type === "warning")).toBe(true);
    await expect(
      start(ctx, ctx.make(), {
        resumeSession: { nativeSessionId: "x", nativeThreadId: "x", cwd: "/elsewhere" },
      }),
    ).rejects.toThrow(/different workspace/);
  });
});

describe("pi with a page session's command channel (named tools, secret token)", () => {
  async function submitThrough(withToken: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "kith-pi-page-"));
    dirs.push(dir);
    const logFile = join(dir, "agent.log");
    const html = join(dir, "page.html.src");
    writeFileSync(html, "<p>page</p>");
    const executable = join(dir, "pi");
    writeFileSync(
      executable,
      `#!/bin/sh\nexport FAKE_PAGE_LOG='${logFile}' FAKE_PAGE_HTML='${html}'\nexec '${process.execPath}' '${join(process.cwd(), "tests/fixtures/fake-pi-page.mjs")}' "$@"\n`,
      { mode: 0o755 },
    );
    const calls: unknown[] = [];
    const bridge = await openCommandBridge(
      async (call) => {
        calls.push(call);
        return { ok: true, text: JSON.stringify({ ok: true, version: 1 }) };
      },
      {
        tools: [
          { name: "submit_page", description: "Submit." },
          { name: "request_library", description: "Ask." },
        ],
        secretToken: true,
      },
    );
    try {
      const piRoot = join(dir, "pi-agent");
      mkdirSync(piRoot);
      const adapter = new PiAdapter({
        config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
        logger,
        executableOverride: executable,
        profileConfigRoot: piRoot,
      });
      adapters.push(adapter);
      const events: NormalizedRuntimeEvent[] = [];
      const context: RuntimeAdapterContext = {
        emit: (event) => events.push(event),
        requestInteraction: async () => ({ response: "deny" }),
      };
      const tool = (name: string) => ({
        name,
        description: `${name}.`,
        call: async () => ({ ok: true, text: "unused: the channel answers" }),
      });
      const { env, ...server } = bridge.toolServer;
      expect(env?.KITH_BRIDGE_TOKEN).toBeTruthy();
      await adapter.createSession(
        {
          taskId: "page",
          attemptId: "a",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({ runtime: "pi", model: "opencode-go/m" }),
          commandTool: tool("submit_page"),
          moreCommandTools: [tool("request_library")],
          commandToolServer: withToken ? bridge.toolServer : server,
        },
        context,
      );
      await adapter.startTurn({ text: "make it" }, context);
      await until(() => events.some((event) => event.type === "turn.completed"));
      return { log: JSON.parse(readFileSync(logFile, "utf8").trim()), calls };
    } finally {
      await bridge.close();
    }
  }

  it("offers the page's tools by name; a call reaches the channel with the token from pi's environment", async () => {
    const { log, calls } = await submitThrough(true);
    expect(log.tools).toEqual(["submit_page", "request_library"]);
    expect(log.toolsFlag).toBe("+submit_page,+request_library");
    // Kith's own tools are not put to Kith as questions.
    expect(log.approval).toBeNull();
    expect(log.submitted).toEqual({ text: JSON.stringify({ ok: true, version: 1 }) });
    expect(calls).toEqual([
      { tool: "submit_page", command: { file: "page.html", whatChanged: "First version" } },
    ]);
    // The extension takes the token out of pi's environment, so the commands pi starts don't
    // inherit it (it can still be read from pi's own process; it opens only this session's channel).
    expect(log.tokenInEnv).toBe(false);
  });

  it("without the token the channel refuses the call", async () => {
    const { log, calls } = await submitThrough(false);
    expect(log.submitted.error).toContain("Not allowed");
    expect(calls).toEqual([]);
  });
});

describe("pi's model argument", () => {
  it("joins a separate provider and model, as the session and its sign-in check use it", () => {
    expect(piModelArg("opencode-go", "deepseek-v4.1-flash")).toBe(
      "opencode-go/deepseek-v4.1-flash",
    );
    expect(piModelArg(null, "deepseek-v4.1-flash")).toBe("deepseek-v4.1-flash");
    expect(piModelArg("opencode-go", "opencode-go/deepseek-v4.1-flash")).toBe(
      "opencode-go/deepseek-v4.1-flash",
    );
  });
});
