import { EnginePolicySchema, type HistoryPage, type LeadStep } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { takeForTurn } from "../apps/server/src/orchestration/lead-inbox.js";
import { buildRightNow } from "../apps/server/src/orchestration/right-now.js";
import { emptyWorkflow } from "../apps/server/src/orchestration/workflow-store.js";
import type { ChatItem } from "../apps/server/src/services/task-history-service.js";
import { HistoryFeed } from "../apps/web/src/historyFeed.js";
import { addedSteps, chatInbox, messageStatus } from "../apps/web/src/leadInbox.js";
import { historyWorld } from "./fixtures/history-world.js";
import { closeInboxFixtures } from "./fixtures/inbox-db.js";

afterEach(closeInboxFixtures);

const policy = EnginePolicySchema.parse({ leadAgentId: "lead" });
const build = (queued: Parameters<typeof takeForTurn>[1]) =>
  takeForTurn(emptyWorkflow(), queued, policy);

function everything(read: (before?: string) => HistoryPage<ChatItem>): ChatItem[] {
  const items: ChatItem[] = [];
  let before: string | undefined;
  for (;;) {
    const page = read(before);
    items.push(...page.items);
    if (!page.olderCursor) return items;
    before = page.olderCursor;
  }
}

const step = (id: string, title: string): LeadStep => ({
  id,
  title,
  dependsOn: [],
  status: "pending",
  outcome: null,
});

describe("Chat projection", () => {
  it("queued messages off the loaded page carry their place in the whole queue; it agrees with the queue", () => {
    const w = historyWorld();
    const queued = [w.post("one"), w.post("two"), w.post("three")];
    for (let i = 0; i < 150; i++) w.assistant(`note ${i}`, {});
    const first = w.service.chat(w.taskId, {});
    expect(first.items.some((item) => queued.includes(item.id))).toBe(false);
    const all = everything((before) => w.service.chat(w.taskId, before ? { before } : {}));
    const places = queued.map((id) => all.find((item) => item.id === id)!.inbox!.queue);
    expect(places).toEqual([
      { position: 1, total: 3 },
      { position: 2, total: 3 },
      { position: 3, total: 3 },
    ]);
    expect(places[0]!.total).toBe(w.inbox.queued(w.taskId).length);
    // The lead takes the first: catch-up re-sends the others with their new places.
    w.inbox.claim(w.taskId, "attempt-1", w.run.generation, (rows) => ({
      ...build(rows),
      messageIds: [rows[0]!.id],
    }));
    const after = w.service.chat(w.taskId, { after: first.watermark });
    const moved = Object.fromEntries(
      after.items.filter((item) => item.inbox).map((item) => [item.id, item.inbox!.queue]),
    );
    expect(moved[queued[1]!]).toEqual({ position: 1, total: 2 });
    expect(moved[queued[2]!]).toEqual({ position: 2, total: 2 });
    expect(moved[queued[0]!]).toBeUndefined();
  });

  it("Right now's waiting-message count and Chat's 'Queued · k of n' total agree after catch-up", async () => {
    const w = historyWorld();
    const queued = [w.post("one"), w.post("two"), w.post("three"), w.post("four")];
    for (let i = 0; i < 150; i++) w.assistant(`note ${i}`, {});
    const feed = new HistoryFeed<ChatItem>({
      fetchPage: async (query) => w.service.chat(w.taskId, query),
      key: (item) => item.id,
      order: (item) => item.seq,
    });
    await feed.start();
    // Scroll up until every queued message is on screen.
    while (feed.hasOlder) await feed.loadOlder();
    const waiting = () =>
      buildRightNow({
        state: w.workflows.get(w.taskId)!,
        messages: w.inbox.list(w.taskId),
        run: w.core.get(w.taskId)!,
        executions: [],
        running: [],
        limits: {
          maxLeadWorkerAgents: 3,
          loginCap: () => null,
          hold: () => null,
          helperCap: () => 4,
        },
        accountLabels: () => "Claude Code",
        now: new Date(),
        silenceLimitMs: 60_000,
      })!.waitingMessages;
    const totals = () =>
      new Set(
        queued.flatMap((id) => {
          const status = messageStatus(chatInbox(feed.items), id, 99) ?? "";
          const match = / of (\d+)$/.exec(status);
          return match ? [Number(match[1])] : [];
        }),
      );
    expect([...totals()]).toEqual([waiting()]);
    w.inbox.claim(w.taskId, "attempt-1", w.run.generation, (rows) => ({
      ...build(rows),
      messageIds: [rows[0]!.id],
    }));
    await feed.prompt();
    expect(waiting()).toBe(3);
    expect([...totals()]).toEqual([waiting()]);
  });

  it("a lead reply's Updated plan box comes from its answer facts and matches today's box", () => {
    const w = historyWorld();
    const plan1 = [step("s1", "Code"), step("s2", "Docs")];
    const plan2 = [step("s1", "Code"), step("s3", "Tests"), step("s2", "Docs")];
    w.revise("d1", plan1);
    w.revise("d2", plan2);
    const asked = w.post("Add tests please");
    const plain = w.post("How is it going?");
    const turn = w.inbox.claim(w.taskId, "attempt-1", w.run.generation, build);
    expect(turn.messageIds).toContain(asked);
    const reply = w.assistant("Added a test step.", {});
    const other = w.assistant("Fine.", {});
    w.db.transaction(() => {
      w.inbox.answer(
        w.taskId,
        "attempt-1",
        [asked],
        { kind: "plan", decisionId: "d2", revision: 2 },
        w.tick(),
        reply,
      );
      w.inbox.answer(
        w.taskId,
        "attempt-1",
        [plain],
        { kind: "reply", decisionId: "d3" },
        w.tick(),
        other,
      );
    });
    const items = w.service.chat(w.taskId, {}).items;
    const box = items.find((item) => item.id === reply)!.planReply!;
    // The revisions as the task page reads them (from their facts).
    const workflow = {
      ...w.workflows.get(w.taskId)!,
      planRevisions: w.workflows.planRevisions(w.taskId),
    };
    expect(box).toEqual({
      revision: 2,
      added: addedSteps(workflow as never, 2).map(({ id, number, title }) => ({
        id,
        number,
        title,
      })),
    });
    expect(box.added).toEqual([{ id: "s3", number: 2, title: "Tests" }]);
    expect(items.find((item) => item.id === other)!.planReply).toBeUndefined();
  });
});

describe("bounded summary reads", () => {
  it("the final completion, the permission 'allowed' count and reply boxes read through indexes", () => {
    const w = historyWorld();
    const plan = (sql: string, ...params: unknown[]) =>
      (
        w.db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{
          detail: string;
        }>
      )
        .map((row) => row.detail)
        .join("\n");
    expect(
      plan(
        "SELECT source_id FROM orchestration_journal WHERE task_id = ? AND kind = 'decision_accepted' AND schema_version > 0 AND json_extract(payload_json, '$.action') = 'propose_complete' ORDER BY json_extract(payload_json, '$.revision') DESC, id DESC LIMIT 1",
        w.taskId,
      ),
    ).toContain("orchestration_journal_decision_complete");
    expect(
      plan(
        "SELECT COUNT(*) FROM interactions i WHERE i.task_id = ? AND json_extract(i.reply_json, '$.permissionChange') = ?",
        w.taskId,
        1,
      ),
    ).toContain("interactions_permission_change");
    expect(
      plan(
        "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'message_answered' AND schema_version > 0 AND json_extract(payload_json, '$.transcriptId') IN (?)",
        w.taskId,
        "x",
      ),
    ).toContain("orchestration_journal_answer_reply");
  });
});

describe("Chat and plan data links from the server", () => {
  it("a lead reply carries its decision link; a plan revision carries what you asked", () => {
    const w = historyWorld();
    const asked = w.post("Please add tests");
    for (let i = 0; i < 120; i++) w.assistant(`filler ${i}`, {});
    const reply = w.assistant("On it.", {});
    w.decide(w.make("d1", { action: "reply" }), () => {}, reply);
    // (A revision fact needs at least an empty plan; the test only reads its request link.)
    w.revise("d1", [], { messageIds: [asked] });
    const item = w.service.chat(w.taskId, {}).items.find((entry) => entry.id === reply)!;
    expect(item.leadDecisionId).toBe("d1");
    expect(w.service.chat(w.taskId, {}).items.some((entry) => entry.id === asked)).toBe(false);
    expect(w.service.planRevisionsWithAsked(w.taskId, w.workflows.planRevisions(w.taskId))).toEqual(
      [expect.objectContaining({ decisionId: "d1", askedText: "Please add tests" })],
    );
  });
});
