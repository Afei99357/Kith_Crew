import { describe, expect, it } from "vitest";
import { isKithControlTool, latestThought } from "../apps/server/src/orchestration/activity.js";

describe("lead thinking in chat", () => {
  it("shows the tail of the reasoning from a sentence start", () => {
    expect(latestThought("")).toBeUndefined();
    expect(latestThought("  Look at\n the data. ")).toBe("Look at the data.");
    const long = `${"Old idea here. ".repeat(40)}Now I will check the GPU setup first.`;
    const thought = latestThought(long, 60)!;
    expect(thought.length).toBeLessThanOrEqual(60);
    expect(thought.endsWith("check the GPU setup first.")).toBe(true);
    expect(thought.startsWith(" ")).toBe(false);
  });

  it("recognises Kith's command tool under every provider's name", () => {
    for (const name of ["kith_command", "mcp__kith__kith_command", "kith_kith_command"])
      expect(isKithControlTool(name)).toBe(true);
    expect(isKithControlTool("other", { name: "kith_kith_command" })).toBe(true);
    expect(isKithControlTool("read", { name: "read" })).toBe(false);
  });
});

describe("tool lines", () => {
  it("describes Codex's finished command from item.command", async () => {
    const { describeTool } = await import("../apps/server/src/orchestration/activity.js");
    const finished = {
      item: {
        type: "commandExecution",
        command: '/usr/bin/bash -lc "lspci -nn"',
        commandActions: [{ type: "unknown", command: "lspci -nn" }],
      },
    };
    expect(describeTool("command", finished)).toMatch(/^Running: lspci -nn/);
  });
});
