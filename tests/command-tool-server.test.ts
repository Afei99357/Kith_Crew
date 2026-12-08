import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import {
  COMMAND_TIMEOUT_MS,
  openCommandBridge,
} from "../apps/server/src/orchestration/command-bridge.js";
import {
  LAUNCH_BACKSTOP_MS,
  RENDER_BACKSTOP_MARGIN_MS,
  RENDER_LIMITS,
} from "../apps/server/src/pages/page-renderer.js";

/** Talk to Kith's MCP tool server the way an agent CLI does: JSON-RPC lines over stdio. */
async function session(command: string, args: string[], env?: Record<string, string>) {
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, ...env },
  });
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (method: string, params: unknown = {}) => {
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    const { value } = await lines.next();
    return JSON.parse(String(value));
  };
  return { call, close: () => child.kill() };
}

describe("Kith's command channel as an MCP tool", () => {
  it("lists kith_command and delivers a call to the same handler as the shell client", async () => {
    const seen: unknown[] = [];
    const bridge = await openCommandBridge(async (input) => {
      seen.push(input);
      return { accepted: true };
    });
    const mcp = await session(bridge.toolServer.command, bridge.toolServer.args);
    try {
      const init = await mcp.call("initialize", { protocolVersion: "2025-06-18" });
      expect(init.result.capabilities).toEqual({ tools: {} });
      const tools = await mcp.call("tools/list");
      expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
        "kith_command",
      ]);
      const done = await mcp.call("tools/call", {
        name: "kith_command",
        arguments: { command: { id: "d1", action: "propose_work" } },
      });
      expect(done.result.isError).toBe(false);
      expect(JSON.parse(done.result.content[0].text)).toEqual({
        ok: true,
        result: { accepted: true },
      });
      // A model that passes the command as JSON text is understood too.
      await mcp.call("tools/call", {
        name: "kith_command",
        arguments: { command: '{"id":"d2"}' },
      });
      expect(seen).toEqual([{ id: "d1", action: "propose_work" }, { id: "d2" }]);
    } finally {
      mcp.close();
      await bridge.close();
    }
  });

  it("reports a rejected command as a tool error", async () => {
    const bridge = await openCommandBridge(async () => {
      throw new Error("Not now.");
    });
    const mcp = await session(bridge.toolServer.command, bridge.toolServer.args);
    try {
      await mcp.call("initialize");
      const done = await mcp.call("tools/call", {
        name: "kith_command",
        arguments: { command: { id: "x" } },
      });
      expect(done.result.isError).toBe(true);
      expect(done.result.content[0].text).toContain("Not now.");
      const unknown = await mcp.call("tools/call", { name: "other", arguments: {} });
      expect(unknown.error.code).toBe(-32602);
    } finally {
      mcp.close();
      await bridge.close();
    }
  });

  it("offers named tools (a page session's submit_page and request_library), each routed by name", async () => {
    const seen: unknown[] = [];
    const bridge = await openCommandBridge(
      async (input) => {
        seen.push(input);
        const { tool } = input as { tool: string };
        return { ok: tool === "submit_page", text: `answer of ${tool}` };
      },
      {
        tools: [
          { name: "submit_page", description: "Submit the page." },
          { name: "request_library", description: "Ask for a library." },
        ],
      },
    );
    const mcp = await session(bridge.toolServer.command, bridge.toolServer.args);
    try {
      await mcp.call("initialize");
      const tools = await mcp.call("tools/list");
      expect(
        tools.result.tools.map((tool: { name: string; description: string }) => [
          tool.name,
          tool.description,
        ]),
      ).toEqual([
        ["submit_page", "Submit the page."],
        ["request_library", "Ask for a library."],
      ]);
      const submitted = await mcp.call("tools/call", {
        name: "submit_page",
        arguments: { command: { file: "page.html", whatChanged: "First" } },
      });
      expect(submitted.result).toEqual({
        content: [{ type: "text", text: "answer of submit_page" }],
        isError: false,
      });
      const asked = await mcp.call("tools/call", {
        name: "request_library",
        arguments: { command: '{"id":"plotly"}' },
      });
      expect(asked.result).toEqual({
        content: [{ type: "text", text: "answer of request_library" }],
        isError: true,
      });
      expect(seen).toEqual([
        { tool: "submit_page", command: { file: "page.html", whatChanged: "First" } },
        { tool: "request_library", command: { id: "plotly" } },
      ]);
      expect(
        (await mcp.call("tools/call", { name: "kith_command", arguments: {} })).error.code,
      ).toBe(-32602);
      expect(bridge.directory).toBe(dirname(bridge.toolServer.args[0]!));
    } finally {
      mcp.close();
      await bridge.close();
    }
  });

  it("a channel with a secret token refuses a call without it; only its tool server has the token", async () => {
    const seen: unknown[] = [];
    const bridge = await openCommandBridge(
      async (input) => {
        seen.push(input);
        return { ok: true, text: "done" };
      },
      { tools: [{ name: "submit_page", description: "Submit." }], secretToken: true },
    );
    try {
      // Nothing readable from the folder gives the token away.
      for (const name of readdirSync(bridge.directory))
        expect(readFileSync(join(bridge.directory, name), "utf8")).not.toContain(
          bridge.toolServer.env!.KITH_BRIDGE_TOKEN!,
        );
      const port = Number(bridge.endpoint.split(":")[1]);
      for (const token of [
        undefined,
        "wrong",
        JSON.parse(readFileSync(join(bridge.directory, "bridge.json"), "utf8")).token,
      ])
        expect(await post(port, token), String(token)).toBe(403);
      // The tool server started with the token in its environment reaches the channel.
      const mcp = await session(
        bridge.toolServer.command,
        bridge.toolServer.args,
        bridge.toolServer.env,
      );
      try {
        await mcp.call("initialize");
        const done = await mcp.call("tools/call", {
          name: "submit_page",
          arguments: { command: { file: "page.html" } },
        });
        expect(done.result).toEqual({ content: [{ type: "text", text: "done" }], isError: false });
      } finally {
        mcp.close();
      }
      // Without it, the same server is refused.
      const bare = await session(bridge.toolServer.command, bridge.toolServer.args);
      try {
        await bare.call("initialize");
        const refused = await bare.call("tools/call", {
          name: "submit_page",
          arguments: { command: {} },
        });
        expect(refused.result.isError).toBe(true);
      } finally {
        bare.close();
      }
      expect(seen).toEqual([{ tool: "submit_page", command: { file: "page.html" } }]);
    } finally {
      await bridge.close();
    }
  });
});

/** The HTTP status of one call to a channel on 127.0.0.1 with this token (none: no header). */
function post(port: number, token: string | undefined): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/command",
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token === undefined ? {} : { "x-kith-token": token }),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
}

describe("how long a command may take", () => {
  /** Runs the shell client with one command; its output and exit code. */
  const shell = (directory: string, command: unknown) =>
    new Promise<{ out: string; code: number | null }>((resolve) => {
      const child = spawn(process.execPath, [join(directory, "command.mjs")], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout!.on("data", (chunk) => (out += chunk));
      child.stderr!.on("data", (chunk) => (out += chunk));
      child.on("close", (code) => resolve({ out: out.trim(), code }));
      child.stdin!.end(JSON.stringify(command));
    });

  it("a command a little under the limit answers through the shell client and the tool server; one over it fails", async () => {
    const bridge = await openCommandBridge(
      async (input) => {
        await new Promise((resolve) => setTimeout(resolve, (input as { wait: number }).wait));
        return { done: true };
      },
      { timeoutMs: 1_000 },
    );
    const mcp = await session(bridge.toolServer.command, bridge.toolServer.args);
    try {
      const under = await shell(bridge.directory, { wait: 700 });
      expect(under.code).toBe(0);
      expect(JSON.parse(under.out)).toEqual({ ok: true, result: { done: true } });
      await mcp.call("initialize");
      const viaTool = await mcp.call("tools/call", {
        name: "kith_command",
        arguments: { command: { wait: 700 } },
      });
      expect(viaTool.result.isError).toBe(false);
      expect(JSON.parse(viaTool.result.content[0].text)).toEqual({
        ok: true,
        result: { done: true },
      });
      const over = await shell(bridge.directory, { wait: 1_500 });
      expect(over.code).toBe(2);
      expect(over.out).toMatch(/timed out|socket hang up/);
    } finally {
      mcp.close();
      await bridge.close();
    }
  }, 15_000);

  it("is at least the page renderer's worst case: two tries (a launch and a render each), behind one other render", () => {
    const oneTry = LAUNCH_BACKSTOP_MS + RENDER_LIMITS.timeoutMs + RENDER_BACKSTOP_MARGIN_MS;
    const oneRender = 2 * oneTry; // a shared try, then alone after a shared crash
    const queued = RENDER_LIMITS.concurrency * oneRender; // one render ahead in its slot
    expect(COMMAND_TIMEOUT_MS).toBeGreaterThanOrEqual(queued);
  });
});
