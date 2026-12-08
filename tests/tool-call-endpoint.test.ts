import { afterEach, describe, expect, it } from "vitest";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

afterEach(cleanup);

describe("GET /api/lead/tasks/:id/tool-calls/:callId", () => {
  it("returns one tool call's start and end, with its full command and output", async () => {
    const long = `cargo test -p pilot-portal ${"--features x ".repeat(30)}`.trim();
    const ctx = await fixture({ delegate: true }, {}, false);
    ctx.behavior.workers = [ctx.behavior.workers[0]!];
    ctx.behavior.onWorkerTurn = async (_text, _cwd, context) => {
      for (const [callId, command] of [
        ["call-a", long],
        ["call-b", "ls"],
      ] as const) {
        context.emit({
          type: "tool.started",
          tool: "command",
          callId,
          payload: { name: "bash", input: { command } },
        } as never);
        context.emit({
          type: "tool.completed",
          tool: "command",
          callId,
          payload: { name: "bash", input: { command }, output: `out of ${callId}`, exitCode: 0 },
        } as never);
      }
    };
    await ctx.app.coordinator.start(ctx.taskId);
    await finished(ctx.app, ctx.taskId);
    const response = await fetch(`${ctx.origin}/api/lead/tasks/${ctx.taskId}/tool-calls/call-a`);
    expect(response.status).toBe(200);
    const events = (await response.json()) as Array<{ payload: { event: Record<string, any> } }>;
    expect(events.map((e) => e.payload.event.type)).toEqual(["tool.started", "tool.completed"]);
    expect(events[0]!.payload.event.payload.input.command).toBe(long);
    expect(events[1]!.payload.event.payload.output).toBe("out of call-a");
    const missing = await fetch(`${ctx.origin}/api/lead/tasks/nope/tool-calls/call-a`);
    expect(missing.status).toBe(404);
  });
});
