import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelOption } from "@kith/contracts";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAdapter } from "../apps/server/src/adapters/codex/codex-adapter.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { keepReasoning, reasoningLabel, reasoningOptions } from "../apps/web/src/reasoning.js";

const dirs: string[] = [];
const logger = createLogger({ toStdout: false, level: "error" });
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const model = (provider: string, id: string, reasoningEfforts: string[]): ModelOption => ({
  runtime: "codex",
  provider,
  id,
  displayName: id,
  description: null,
  reasoningEfforts,
  supportsImages: false,
  status: "verified",
});

describe("reasoning level helpers", () => {
  const models = [
    model("openai", "gpt-6-luna", ["low", "medium", "high", "xhigh"]),
    model("openai", "plain", []),
  ];

  it("lists only the selected model's levels", () => {
    expect(reasoningOptions(models, "openai", "gpt-6-luna")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(reasoningOptions(models, "openai", "plain")).toEqual([]);
    // Runtime default: only the levels every leveled model supports.
    expect(
      reasoningOptions([...models, model("openai", "mini", ["low", "medium", "high"])], null, null),
    ).toEqual(["low", "medium", "high"]);
    expect(reasoningOptions([model("openai", "plain", [])], null, null)).toEqual([]);
    expect(reasoningOptions(models, "other", "gpt-6-luna")).toEqual([]);
  });

  it("keeps a level only when the new model supports it", () => {
    expect(keepReasoning("high", ["low", "high"])).toBe("high");
    expect(keepReasoning("xhigh", ["low", "high"])).toBeNull();
    expect(keepReasoning(null, ["low"])).toBeNull();
    expect(reasoningLabel("xhigh")).toBe("Extra high");
    expect(reasoningLabel("medium")).toBe("Medium");
  });
});

describe("adapters send the chosen reasoning level", () => {
  it("passes effort to Codex turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-effort-codex-"));
    dirs.push(dir);
    const wrapper = join(dir, "codex");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nexec node "${join(process.cwd(), "tests/fixtures/fake-codex-app-server.mjs")}" "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    const logFile = join(dir, "turns.jsonl");
    process.env.FAKE_CODEX_LOG = logFile;
    const adapter = new CodexAdapter({
      config: loadConfig({ dataDir: join(dir, "data"), port: 0 }),
      logger,
      executableOverride: wrapper,
      profileConfigRoot: dir,
    });
    const types: string[] = [];
    const context = {
      emit: (event: { type: string }) => types.push(event.type),
      requestInteraction: async () => ({ response: "reject" as const }),
    };
    try {
      await adapter.createSession(
        {
          taskId: "t",
          attemptId: "a",
          cwd: dir,
          selection: RuntimeSelectionSchema.parse({
            runtime: "codex",
            model: "gpt-6-luna",
            reasoningEffort: "high",
          }),
        },
        context,
      );
      await adapter.startTurn({ text: "hi" }, context);
      for (
        let i = 0;
        i < 300 && !types.some((t) => t.startsWith("turn.c") || t === "turn.failed");
        i++
      )
        await new Promise((resolve) => setTimeout(resolve, 10));
      const params = JSON.parse(readFileSync(logFile, "utf8").trim().split("\n")[0]!);
      expect(params.effort).toBe("high");
    } finally {
      delete process.env.FAKE_CODEX_LOG;
      await adapter.dispose();
    }
  });
});
