import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { submitWorkflowCommand } from "./fixtures/workflow-command.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

it("reads the complete command reply after the child exits", async () => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { end: vi.fn() },
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const reply = submitWorkflowCommand('"/usr/bin/node" "/tmp/command.mjs"', {});
  child.emit("exit", 0, null);
  child.stdout.emit("data", '{"ok":true,"result":{}}');
  child.emit("close", 0, null);
  await expect(reply).resolves.toEqual({ ok: true, result: {} });
});
