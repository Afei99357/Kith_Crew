import type { NormalizedRuntimeEvent } from "@kith/adapter-contract";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { expect, it } from "vitest";
import { SessionRunner } from "../apps/server/src/orchestration/session-runner.js";
import { FakeAdapter } from "./fixtures/fake-adapter.js";

it("preserves a provider turn-start rejection instead of reporting a generic failure", async () => {
  const runner = new SessionRunner();
  const adapter = new FakeAdapter();
  adapter.startTurn = async () => {
    throw new Error("Provider rejected the configured model");
  };
  const events: NormalizedRuntimeEvent[] = [];
  const handle = await runner.open(
    {
      taskId: "task",
      attemptId: "attempt",
      cwd: "/tmp",
      selection: RuntimeSelectionSchema.parse({ runtime: "codex" }),
    },
    1,
    adapter,
    {
      current: () => true,
      emit: (event) => events.push(event),
      requestInteraction: async () => ({ response: "reject" }),
    },
  );
  try {
    expect(await runner.turn(handle, "work", 1000)).toBe("failed");
    expect(events).toContainEqual({
      type: "turn.failed",
      message: "Provider rejected the configured model",
    });
  } finally {
    await runner.close(handle);
  }
});
