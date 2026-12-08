// Real providers in Kith's sandbox. Runs only with KITH_LIVE=1 (never in `just check`).
// Test models only. Each run uses a brand-new temporary Kith data folder (deleted afterwards);
// the provider runs with the user's own provider folders and login, as sandboxed sessions do.
// Nothing from those folders is printed.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRuntimeAdapter,
  NormalizedRuntimeEvent,
  RuntimeAdapterContext,
} from "@kith/adapter-contract";
import { type RuntimeName, RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ACP_RUNTIMES, AcpAdapter } from "../apps/server/src/adapters/acp/acp-adapter.js";
import { ClaudeAdapter } from "../apps/server/src/adapters/claude/claude-adapter.js";
import { CodexAdapter } from "../apps/server/src/adapters/codex/codex-adapter.js";
import { PiAdapter } from "../apps/server/src/adapters/pi/pi-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { providerHome } from "../apps/server/src/sandbox/provider-homes.js";
import { prepareSessionSandbox } from "../apps/server/src/sandbox/session-preparation.js";

const logger = createLogger({ toStdout: false, level: "error" });
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CASES: Array<{
  runtime: Extract<RuntimeName, "codex" | "claude" | "opencode" | "pi">;
  model: string;
  effort: string | null;
}> = [
  { runtime: "codex", model: "gpt-6-luna", effort: "low" },
  { runtime: "claude", model: "haiku", effort: "low" },
];

describe.runIf(process.env.KITH_LIVE === "1")("live providers in Kith's sandbox", () => {
  it.each(CASES)(
    "$runtime answers a tiny request from inside the sandbox",
    async ({ runtime, model, effort }) => {
      const dir = mkdtempSync(join(tmpdir(), "kith-sbx-live-"));
      dirs.push(dir);
      const worktree = join(dir, "work");
      mkdirSync(worktree);
      const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
      const root = providerHome(config, runtime, null).root;
      const asks: string[] = [];
      const denied: string[] = [];
      const sandbox = await prepareSessionSandbox({
        config,
        level: "workspace",
        runtime,
        profile: null,
        model,
        worktree,
        readOnly: false,
        bridge: null,
        taskGrants: [],
        rules: [],
        requestInteraction: async (request) => {
          asks.push(String(request.resource));
          return { response: "deny" };
        },
        grantForTask: () => {},
        saveRule: () => {},
        onDenied: (denial) => denied.push(denial.host),
      });
      expect(sandbox?.providerRoot).toBe(root);
      const adapter: AgentRuntimeAdapter =
        runtime === "codex"
          ? new CodexAdapter({ config, logger })
          : runtime === "claude"
            ? new ClaudeAdapter({ config, logger })
            : runtime === "pi"
              ? new PiAdapter({ config, logger })
              : new AcpAdapter({ config, logger, spec: ACP_RUNTIMES.opencode });
      const events: NormalizedRuntimeEvent[] = [];
      const context: RuntimeAdapterContext = {
        emit: (event) => events.push(event),
        requestInteraction: async () => ({ response: "once" }),
      };
      try {
        await adapter.createSession(
          {
            taskId: "live",
            attemptId: "live",
            cwd: worktree,
            selection: RuntimeSelectionSchema.parse({
              runtime,
              model,
              reasoningEffort: effort,
            }),
            permissionLevel: "workspace",
            sandbox,
          },
          context,
        );
        await adapter.startTurn(
          { text: "Reply with exactly the word KITHOK and nothing else." },
          context,
        );
        const start = Date.now();
        while (
          !events.some((event) => event.type === "turn.completed" || event.type === "turn.failed")
        ) {
          if (Date.now() - start > 170000) throw new Error("No answer in time");
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        const failure = events.find((event) => event.type === "turn.failed");
        expect(failure, JSON.stringify(failure)).toBeUndefined();
        const text = events
          .flatMap((event) =>
            event.type === "message.delta" || event.type === "message.completed"
              ? [event.text]
              : [],
          )
          .join("");
        expect(text).toContain("KITHOK");
        // The provider's own hosts are allowed without a question.
        console.log(
          `[live ${runtime}] asked: ${JSON.stringify(asks)} denied: ${JSON.stringify(denied)}`,
        );
      } finally {
        await adapter.dispose();
      }
    },
    200000,
  );
  it.each(["claude", "codex", "opencode", "pi"] as const)(
    "%s: `cat .env` fails in the sandbox until the file is allowed for the task",
    async (runtime) => {
      const dir = mkdtempSync(join(tmpdir(), "kith-sbx-live-"));
      dirs.push(dir);
      const worktree = join(dir, "work");
      mkdirSync(worktree);
      writeFileSync(join(worktree, ".env"), "TOKEN=x\n");
      const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
      const cat = async (folderReadGrants: string[]) => {
        const sandbox = await prepareSessionSandbox({
          config,
          level: "workspace",
          runtime,
          profile: null,
          model: null,
          worktree,
          readOnly: false,
          bridge: null,
          taskGrants: [],
          folderReadGrants,
          rules: [],
          requestInteraction: async () => ({ response: "deny" }),
          grantForTask: () => {},
          saveRule: () => {},
          onDenied: () => {},
        });
        if (!sandbox) throw new Error("no sandbox at workspace");
        const child = sandbox.spawn("sh", ["-c", "cat .env || echo hidden"], {
          cwd: worktree,
          env: process.env,
        });
        let stdout = "";
        child.stdout.on("data", (d) => (stdout += d));
        await new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        return stdout;
      };
      expect(await cat([])).toContain("hidden");
      expect(await cat([join(worktree, ".env")])).toContain("TOKEN=x");
    },
    60000,
  );
  it("keeps a worktree's protected files read-only; other files are writable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-sbx-live-"));
    dirs.push(dir);
    const worktree = join(dir, "work");
    mkdirSync(join(worktree, ".claude"), { recursive: true });
    for (const name of [".mcp.json", ".envrc", ".claude/settings.json"])
      writeFileSync(join(worktree, name), "x");
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const sandbox = await prepareSessionSandbox({
      config,
      level: "workspace",
      runtime: "codex",
      profile: null,
      model: "gpt-6-luna",
      worktree,
      readOnly: false,
      bridge: null,
      taskGrants: [],
      rules: [],
      requestInteraction: async () => ({ response: "deny" }),
      grantForTask: () => {},
      saveRule: () => {},
      onDenied: () => {},
    });
    if (!sandbox) throw new Error("no sandbox at workspace");
    const script = [
      "(echo x >> .mcp.json) 2>/dev/null && echo wrote-mcp || echo blocked-mcp",
      "(echo x >> .envrc) 2>/dev/null && echo wrote-envrc || echo blocked-envrc",
      "(echo x >> .claude/settings.json) 2>/dev/null && echo wrote-settings || echo blocked-settings",
      "echo x > src.txt && echo wrote-src",
    ].join("\n");
    const child = sandbox.spawn("sh", ["-c", script], { cwd: worktree, env: process.env });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d));
    await new Promise((resolve) => child.once("exit", resolve));
    // Ends the sandbox session (proxy, temp folder) the binding started.
    child.kill();
    expect(stdout).toContain("blocked-mcp");
    expect(stdout).toContain("blocked-envrc");
    expect(stdout).toContain("blocked-settings");
    expect(stdout).toContain("wrote-src");
    for (const name of [".mcp.json", ".envrc", ".claude/settings.json"])
      expect(readFileSync(join(worktree, name), "utf8")).toBe("x");
    expect(readFileSync(join(worktree, "src.txt"), "utf8")).toBe("x\n");
  }, 60000);
});
