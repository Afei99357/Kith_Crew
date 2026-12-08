import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

/** A turn that failed while you were still being asked waits for your answer (pi timed out). */
describe("a turn that fails while a question waits for you", () => {
  for (const [response, outcome] of [
    ["task", "restarts the turn and finishes"],
    ["deny", "stops as a failure"],
  ] as const)
    it(`${response}: ${outcome}`, async () => {
      const ctx = await fixture({ siteTimeout: true }, { permissionLevel: "ask" });
      await ctx.app.coordinator.start(ctx.taskId);
      const pending = () =>
        ctx.app.repos
          .listInteractions({ taskId: ctx.taskId, status: "pending" })
          .find((item) => item.operation === "network");
      await until(() => pending() !== undefined, 15000);
      // The turn has already failed; the task has not stopped: it waits for this answer.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ctx.app.coordinator.core.get(ctx.taskId)!.phase).not.toBe("needs_attention");
      ctx.app.coordinator.respond(pending()!.id, { response });
      const state = await finished(ctx.app, ctx.taskId);
      const kinds = ctx.app.coordinator.core.history(ctx.taskId, 0, 500).map((e) => e.kind);
      if (response === "task") {
        expect(kinds).toContain("session_restart");
        expect(state.blocker, state.blocker ?? "").toBeNull();
      } else {
        expect(kinds).not.toContain("session_restart");
        expect(state.blocker ?? "").toContain("Request timed out");
      }
    });
});
