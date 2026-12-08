import { afterEach, expect, it } from "vitest";
import { Database } from "../apps/server/src/db/database.js";
import { WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";
import { cleanup, fixture } from "./fixtures/workflow-app.js";

afterEach(cleanup);

it("start with requestId whose response was lost returns the original messageId after process restart", async () => {
  const { app, taskId, call } = await fixture({ hang: true });
  const first = await call(`/api/lead/tasks/${taskId}/start`, {
    text: "Build it with care.",
    requestId: "req-1",
  });
  expect(first.status).toBe(200);
  const messageId = (first.body as { messageId?: string }).messageId;
  expect(messageId).toMatch(/^msg/);
  // The response was lost: the client retries the same request.
  const retry = await call(`/api/lead/tasks/${taskId}/messages`, {
    text: "Build it with care.",
    requestId: "req-1",
  });
  expect(retry.status).toBe(200);
  expect((retry.body as { messageId?: string }).messageId).toBe(messageId);
  expect(
    app.coordinator.transcript.list(taskId).filter(({ text }) => text === "Build it with care."),
  ).toHaveLength(1);
  // A new process reads the same database.
  const reopened = new Database(app.config.dbPath, app.logger);
  try {
    expect(
      new WorkflowStore(reopened).request(taskId, "req-1", "start", "Build it with care."),
    ).toEqual({ fresh: false, result: { messageId } });
  } finally {
    reopened.close();
  }
});

it("same requestId different text -> VALIDATION_ERROR", async () => {
  const { taskId, call } = await fixture({ hang: true });
  expect(
    (
      await call(`/api/lead/tasks/${taskId}/start`, {
        text: "First.",
        requestId: "req-2",
      })
    ).status,
  ).toBe(200);
  const reused = await call(`/api/lead/tasks/${taskId}/messages`, {
    text: "Different.",
    requestId: "req-2",
  });
  expect(reused.status).toBeGreaterThanOrEqual(400);
  expect(JSON.stringify(reused.body)).toContain("VALIDATION_ERROR");
});
