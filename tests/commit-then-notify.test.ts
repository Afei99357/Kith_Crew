import type { EventEnvelope } from "@kith/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { commitWithEvents } from "../apps/server/src/db/commit.js";
import { WebhookRepository } from "../apps/server/src/db/webhook-repository.js";
import { ChatBridge, type KithActions } from "../apps/server/src/services/chat/chat-bridge.js";
import type {
  ChatConnector,
  ChatHandlers,
  ChatPost,
} from "../apps/server/src/services/chat/connector.js";
import { SecretBox } from "../apps/server/src/services/secret-box.js";
import { WebhookService } from "../apps/server/src/services/webhook-service.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

/** A task whose saved result waits for review: a new message is queued for the lead. */
async function reviewing(onMessages?: NonNullable<Parameters<typeof fixture>[0]>["onMessages"]) {
  const setup = await fixture(
    {
      alreadySatisfied: true,
      onMessages: onMessages ?? (() => ({ action: "reply", message: "Noted." })),
    },
    {},
    false,
  );
  await setup.app.coordinator.start(setup.taskId);
  await finished(setup.app, setup.taskId);
  return setup;
}

const queued = (event: EventEnvelope) =>
  event.type === "process.output" && event.payload.kind === "message_queued";

function inboxRows(app: Awaited<ReturnType<typeof fixture>>["app"], taskId: string) {
  return app.db.raw
    .prepare("SELECT message_id FROM task_inbox WHERE task_id = ?")
    .all(taskId) as Array<{ message_id: string }>;
}
/** Inbox posts' facts (the opening prompt's own `message_posted` fact is not an inbox post). */
function postedFacts(app: Awaited<ReturnType<typeof fixture>>["app"], taskId: string) {
  return app.db.raw
    .prepare(
      `SELECT j.source_id FROM orchestration_journal j WHERE j.task_id = ? AND j.kind = 'message_posted'
       AND j.source_id IN (SELECT message_id FROM task_inbox WHERE task_id = j.task_id)`,
    )
    .all(taskId) as Array<{ source_id: string }>;
}

it("message post: event row, inbox row, message_posted fact commit together; subscriber sees event only after commit", async () => {
  const { app, taskId } = await reviewing();
  const before = inboxRows(app, taskId).length;
  const record = app.events.record.bind(app.events);
  const inside: Array<{
    inTransaction: boolean;
    inbox: number;
    facts: number;
  }> = [];
  vi.spyOn(app.events, "record").mockImplementation((type, data) => {
    const event = record(type, data);
    if (queued(event))
      inside.push({
        inTransaction: app.db.inTransaction,
        inbox: inboxRows(app, taskId).length,
        facts: postedFacts(app, taskId).length,
      });
    return event;
  });
  const seen: Array<{ inTransaction: boolean; inbox: number }> = [];
  app.events.subscribe((event) => {
    if (queued(event))
      seen.push({
        inTransaction: app.db.inTransaction,
        inbox: inboxRows(app, taskId).length,
      });
  });
  await app.coordinator.start(taskId, "Also check the docs.");
  expect(inside).toEqual([{ inTransaction: true, inbox: before + 1, facts: before + 1 }]);
  expect(seen).toEqual([{ inTransaction: false, inbox: before + 1 }]);
});

it("throw after record -> no events row, nothing published", async () => {
  const { app, taskId } = await reviewing();
  const inbox = inboxRows(app, taskId).length;
  const lastId = app.events.listSince(0, {}, 100000).at(-1)?.id ?? 0;
  const record = app.events.record.bind(app.events);
  vi.spyOn(app.events, "record").mockImplementation((type, data) => {
    const event = record(type, data);
    if (queued(event)) throw new Error("crash after record");
    return event;
  });
  const published: EventEnvelope[] = [];
  app.events.subscribe((event) => {
    if (queued(event)) published.push(event);
  });
  await expect(app.coordinator.start(taskId, "Never stored.")).rejects.toThrow();
  expect(published).toEqual([]);
  expect(app.events.listSince(lastId, { taskId }).filter(queued)).toEqual([]);
  expect(inboxRows(app, taskId)).toHaveLength(inbox);
  expect(
    app.coordinator.transcript.list(taskId).filter(({ text }) => text === "Never stored."),
  ).toEqual([]);
});

it("crash between commit and publish: rows durable; reconnect replay delivers event from events table", async () => {
  const { app, taskId } = await reviewing();
  const inbox = inboxRows(app, taskId).length;
  const lastId = app.events.listSince(0, {}, 100000).at(-1)?.id ?? 0;
  const published: EventEnvelope[] = [];
  app.events.subscribe((event) => {
    if (queued(event)) published.push(event);
  });
  // The process dies after COMMIT, before any subscriber hears of it.
  vi.spyOn(app.events, "publish").mockImplementation(() => undefined);
  await app.coordinator.start(taskId, "Survives the crash.");
  expect(published).toEqual([]);
  const replay = app.events.listSince(lastId, { taskId }).filter(queued);
  expect(replay).toHaveLength(1);
  expect(inboxRows(app, taskId)).toHaveLength(inbox + 1);
});

it("integration (webhook/chat-bridge) receives message_queued exactly once in normal path", async () => {
  const { app, taskId } = await reviewing();
  const received: EventEnvelope[] = [];
  app.events.subscribe((event) => {
    if (queued(event)) received.push(event);
  });
  await app.coordinator.start(taskId, "Exactly once.");
  expect(received).toHaveLength(1);
  expect(received[0]!.payload).toMatchObject({
    role: "supervisor",
    workflowChanged: true,
  });
});

it("plan.proposed transcript row exists in same txn (no evt:<id> subscriber row afterwards, no duplicate)", async () => {
  const { app, taskId } = await reviewing();
  let inside = 0;
  const event = commitWithEvents(app.db, app.events, (tx) => {
    const recorded = tx.record("plan.proposed", {
      taskId,
      payload: { subtasks: "2", revision: "1" },
    });
    inside = app.db.raw
      .prepare("SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ? AND dedupe_key = ?")
      .get(taskId, `evt:${recorded.id}`)!.n as number;
    return recorded;
  });
  expect(inside).toBe(1);
  const rows = app.coordinator.transcript
    .list(taskId)
    .filter(({ text }) => text === "Plan proposed with 2 subtasks (revision 1).");
  expect(rows).toHaveLength(1);
  expect(
    app.db.raw
      .prepare("SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ? AND dedupe_key = ?")
      .get(taskId, `evt:${event.id}`)!.n,
  ).toBe(1);
});

it("confirm_no_changes precheck result is re-validated inside txn (review result changed -> NOT_READY)", async () => {
  const { app, taskId } = await reviewing(() => ({
    action: "confirm_no_changes",
    message: "Close the current result.",
  }));
  const coordinator = app.coordinator as unknown as {
    checkNoChangesApproval(taskId: string, resultId: string, executionId: string): Promise<number>;
  };
  const check = coordinator.checkNoChangesApproval.bind(coordinator);
  vi.spyOn(coordinator, "checkNoChangesApproval").mockImplementation(async (...args) => {
    const generation = await check(...args);
    // A newer review result replaces the one the precheck inspected while it ran.
    app.coordinator.workflows.mutate(taskId, generation, (state) => {
      state.completion = {
        ...state.completion!,
        id: "newer-result",
      } as never;
    });
    return generation;
  });
  await app.coordinator.start(taskId, "You can close it.");
  const rejected = () =>
    (
      app.db.raw
        .prepare(
          "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'answer_rejected'",
        )
        .all(taskId) as Array<{ payload_json: string }>
    ).map(({ payload_json }) => JSON.parse(payload_json).problem as string);
  await until(() => rejected().some((problem) => problem.includes("review result changed")));
  expect(app.repos.getTask(taskId)?.status).not.toBe("done");
  expect(app.coordinator.context(taskId)!.completion?.status).not.toBe("accepted");
});

it("append inside a mutate callback: subscriber sees nothing until the outer commit", async () => {
  const { app, taskId } = await reviewing();
  const generation = app.coordinator.core.get(taskId)!.generation;
  const seen: Array<{ type: string; inTransaction: boolean }> = [];
  app.events.subscribe((event) => {
    if (event.taskId === taskId && event.type.startsWith("task."))
      seen.push({ type: event.type, inTransaction: app.db.inTransaction });
  });
  app.coordinator.workflows.mutate(taskId, generation, () => {
    app.events.append("task.updated", { taskId, payload: { n: 1 } });
    app.db.transaction(() => app.events.append("task.archived", { taskId }));
    app.events.append("task.unarchived", { taskId });
    expect(seen).toEqual([]);
  });
  // Published after COMMIT, in record order.
  expect(seen).toEqual([
    { type: "task.updated", inTransaction: false },
    { type: "task.archived", inTransaction: false },
    { type: "task.unarchived", inTransaction: false },
  ]);
});

it("append inside a transaction that later throws: no event row, no publish", async () => {
  const { app, taskId } = await reviewing();
  const generation = app.coordinator.core.get(taskId)!.generation;
  const lastId = app.events.listSince(0, {}, 100000).at(-1)?.id ?? 0;
  const seen: EventEnvelope[] = [];
  app.events.subscribe((event) => {
    if (event.type === "task.updated" && event.taskId === taskId) seen.push(event);
  });
  expect(() =>
    app.coordinator.workflows.mutate(taskId, generation, () => {
      app.events.append("task.updated", { taskId, payload: { lost: true } });
      throw new Error("outer fails");
    }),
  ).toThrow("outer fails");
  expect(seen).toEqual([]);
  expect(
    app.events.listSince(lastId, { taskId }).filter(({ type }) => type === "task.updated"),
  ).toEqual([]);
});

it("a chat close posts exactly one webhook delivery and one chat update (real subscribers, fake transports)", async () => {
  const setup = await fixture(
    {
      alreadySatisfied: true,
      onMessages: () => ({ action: "confirm_no_changes", message: "Close the current result." }),
    },
    {},
    false,
  );
  const { app, taskId, project } = setup;
  const updates: Array<{ ref: string; text: string }> = [];
  const posts: string[] = [];
  let next = 0;
  const fake: ChatConnector = {
    platform: "discord",
    async start(handlers: ChatHandlers) {
      handlers.onStatus("connected");
    },
    async stop() {},
    async createThread() {
      return "T1";
    },
    async setThreadTitle() {},
    async lookupUsers() {
      return {};
    },
    async post(_thread: string, post: ChatPost) {
      posts.push(post.text);
      return `T1/M${++next}`;
    },
    async update(ref: string, post: ChatPost) {
      updates.push({ ref, text: post.text });
    },
    async notice() {},
  };
  const kith = new Proxy(
    {},
    {
      get: (_target, name) =>
        name === "pendingPlan"
          ? () => null
          : name === "reviewLine"
            ? () => ""
            : name === "canMerge"
              ? async () => ({ ok: true, reason: null, conflict: false })
              : name === "phase"
                ? () => null
                : name === "isActive"
                  ? () => false
                  : name === "leadQuestions"
                    ? () => ({ questions: [], plan: [] })
                    : async () => undefined,
    },
  ) as KithActions;
  const secrets = new SecretBox(app.config.dataDir);
  const bridge = new ChatBridge(app.db, app.repos, app.events, secrets, kith, () => fake);
  await bridge.start();
  await bridge.configure("discord", { enabled: true, botToken: "fake-token", channelId: "C1" });
  const webhooks = new WebhookService(
    new WebhookRepository(app.db),
    app.repos,
    app.events,
    secrets,
  );
  const webhook = webhooks.create(project.id, {
    name: "Hook",
    kind: "slack.v1",
    url: "https://hooks.slack.com/services/TEST/TEST/TEST",
    secret: "shh",
    profile: "minimal",
    preset: "custom",
    events: ["task.completed_no_changes"],
    graceSeconds: 0,
    enabled: true,
  });
  vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
  webhooks.start();
  try {
    await app.coordinator.start(taskId);
    await finished(app, taskId);
    const lastId = app.events.listSince(0, {}, 100000).at(-1)?.id ?? 0;
    await app.coordinator.start(taskId, "You can close it.");
    await until(() => app.repos.getTask(taskId)?.status === "done", 20000);
    await until(() => updates.some(({ text }) => text.includes("Closed with no changes")), 20000);
    // Settle deterministically: once the task's work has ended nothing emits another close, and
    // the bridge handles events one at a time, so draining its queue means every event appended
    // so far (a duplicate close included) has had its chat update.
    await until(() => !app.coordinator.isActive(taskId), 20000);
    const drained = bridge as unknown as { queue: Promise<void> };
    for (let pending = drained.queue; ; pending = drained.queue) {
      await pending;
      if (pending === drained.queue) break;
    }
    const closed = app.events
      .listSince(lastId, { taskId })
      .filter(({ type }) => type === "task.completed_no_changes");
    expect(closed).toHaveLength(1);
    expect(Object.keys(closed[0]!.payload).sort()).toEqual([
      "approval",
      "inspectedSha",
      "resultId",
    ]);
    const deliveries = webhooks
      .deliveries(project.id, webhook.id)
      .filter(({ eventType }) => eventType === "task.completed_no_changes");
    expect(deliveries).toHaveLength(1);
    expect(updates.filter(({ text }) => text.includes("Closed with no changes"))).toHaveLength(1);
    expect(posts.filter((text) => text.includes("review the result"))).toHaveLength(1);
  } finally {
    webhooks.stop();
    await bridge.stop();
    vi.unstubAllGlobals();
  }
});
