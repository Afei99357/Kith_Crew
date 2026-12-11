import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventEnvelope } from "@kith/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonRpcClient } from "../apps/server/src/adapters/codex/rpc-client.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { createLogger, type Logger } from "../apps/server/src/logger.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

type Entry = { level: string; scope: string; message: string; meta?: Record<string, unknown> };

/** A logger that keeps what is logged at warn and error. */
function recording(entries: Entry[], scope = "kith"): Logger {
  const quiet = createLogger({ toStdout: false, level: "error" });
  return {
    ...quiet,
    warn: (message, meta) => entries.push({ level: "warn", scope, message, meta }),
    error: (message, meta) => entries.push({ level: "error", scope, message, meta }),
    child: (child) => recording(entries, `${scope}.${child}`),
  };
}

const dirs: string[] = [];
afterEach(async () => {
  await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const event: EventEnvelope = {
  id: 1,
  timestamp: "2026-12-10T00:00:00.000Z",
  type: "task.updated",
  taskId: null,
  attemptId: null,
  projectId: null,
  payload: {},
};

describe("errors that used to vanish are logged", () => {
  it("an event subscriber that throws is logged, and the others still get the event", () => {
    const entries: Entry[] = [];
    const dir = mkdtempSync(join(tmpdir(), "kith-logged-"));
    dirs.push(dir);
    const db = new Database(join(dir, "test.sqlite"), recording(entries));
    const store = new EventStore(db);
    const seen: number[] = [];
    store.subscribe(() => {
      throw new Error("subscriber bug");
    });
    store.subscribe((received) => seen.push(received.id));
    store.publish(event);
    expect(seen).toEqual([1]);
    expect(entries).toEqual([
      expect.objectContaining({
        level: "error",
        message: "Event subscriber failed",
        meta: expect.objectContaining({ type: "task.updated", error: "subscriber bug" }),
      }),
    ]);
    db.close();
  });

  it("a Codex notification handler that throws is logged, and the next handler still runs", () => {
    const entries: Entry[] = [];
    const client = new JsonRpcClient({ executable: "codex", args: [], logger: recording(entries) });
    const seen: string[] = [];
    client.onNotification(() => {
      throw new Error("handler bug");
    });
    client.onNotification((method) => seen.push(method));
    (client as unknown as { handleLine(line: string): void }).handleLine(
      JSON.stringify({ method: "turn/started", params: {} }),
    );
    expect(seen).toEqual(["turn/started"]);
    expect(entries).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "Notification handler failed",
        meta: expect.objectContaining({ method: "turn/started", error: "handler bug" }),
      }),
    ]);
  });

  it("a failed step after a session ends is logged, and the session still lets go of the task", async () => {
    const { app, taskId } = await fixture();
    const errors = vi.spyOn(app.db.log, "error");
    const finish = app.coordinator.transcript.finishAssistant.bind(app.coordinator.transcript);
    let thrown = false;
    vi.spyOn(app.coordinator.transcript, "finishAssistant").mockImplementation((...args) => {
      if (args[1] === "interrupted" && !thrown) {
        thrown = true;
        throw new Error("bookkeeping bug");
      }
      return finish(...args);
    });
    await app.coordinator.start(taskId);
    await finished(app, taskId);
    expect(thrown).toBe(true);
    expect(app.coordinator.isActive(taskId)).toBe(false);
    expect(errors).toHaveBeenCalledWith(
      "Ending an agent run failed",
      expect.objectContaining({ taskId, error: "bookkeeping bug" }),
    );
  });
});
