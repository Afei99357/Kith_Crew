import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { pageModelContext } from "../apps/server/src/pages/page-routes.js";
import { discoverRuntime } from "../apps/server/src/services/runtime-discovery.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pi's model context sizes", () => {
  it("are read from its model list and found by the page's model name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-pi-context-"));
    dirs.push(dir);
    const executable = join(dir, "pi");
    // A stand-in that answers `--version` and, in rpc mode, `get_available_models`.
    writeFileSync(
      executable,
      `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("1.5.0"); process.exit(0); }
process.stdin.on("data", () => {
  console.log(JSON.stringify({ id: "models", success: true, data: { models: [
    { provider: "intuition", id: "unsloth/Qwen3.8-27B-GGUF", name: "Qwen", contextWindow: 32768 },
    { provider: "opencode-go", id: "deepseek-v4.1-flash", name: "Flash" },
  ] } }));
});
`,
    );
    chmodSync(executable, 0o755);
    vi.stubEnv("KITH_PI_EXECUTABLE", executable);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
    const config = loadConfig({ dataDir: join(dir, "data"), port: 0 });
    const pi = await discoverRuntime(
      "pi",
      config,
      createLogger({ toStdout: false, level: "error" }),
    );
    expect(pi.models.map((model) => model.contextWindow)).toEqual([32768, undefined]);
    const inventory = { runtimes: [pi] } as unknown as Parameters<typeof pageModelContext>[0];
    expect(pageModelContext(inventory, "pi", "intuition/unsloth/Qwen3.8-27B-GGUF")).toBe(32768);
    expect(pageModelContext(inventory, "pi", "opencode-go/deepseek-v4.1-flash")).toBeNull();
    expect(pageModelContext(inventory, "pi", "nope/none")).toBeNull();
  });
});
