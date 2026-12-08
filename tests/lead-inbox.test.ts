import { EnginePolicySchema } from "@kith/contracts";
import { afterEach, expect, it } from "vitest";
import { takeForTurn, targetStillCurrent } from "../apps/server/src/orchestration/lead-inbox.js";
import { emptyWorkflow } from "../apps/server/src/orchestration/workflow-store.js";
import { closeInboxFixtures, inboxFixture } from "./fixtures/inbox-db.js";

afterEach(closeInboxFixtures);

const policy = EnginePolicySchema.parse({ leadAgentId: "lead" });

it("takes each message once in order and leaves later messages queued", () => {
  const state = emptyWorkflow();
  // The inbox lives in its table now: messages are posted there and read back from it.
  const { db, taskId, run, inbox, post } = inboxFixture();
  const first = post("first");
  const second = post("second");
  db.transaction(() => inbox.post(taskId, { messageId: first, seq: 99, at: "c" }));
  const turn = inbox.claim(taskId, "attempt-1", run.generation, (queued) =>
    takeForTurn(state, queued, policy),
  );
  expect(turn.messageIds).toEqual([first, second]);
  expect(turn.actions).toContain("reply");
  const third = post("third");
  const answer = { kind: "reply", decisionId: "reply" } as const;
  db.transaction(() => {
    inbox.answer(taskId, "attempt-1", [...turn.messageIds, third], answer, "e", "reply-message");
    inbox.answer(taskId, "attempt-1", [first], answer, "f", "reply-message");
  });
  expect(inbox.list(taskId).map(({ status, answeredAt }) => [status, answeredAt])).toEqual([
    ["answered", "e"],
    ["answered", "e"],
    ["queued", undefined],
  ]);
  inbox.claim(taskId, "attempt-2", run.generation, (queued) => takeForTurn(state, queued, policy));
  inbox.release(taskId, "attempt-2", "turn_ended_uncommitted");
  inbox.dropOpen(taskId);
  expect(inbox.list(taskId).map(({ status }) => status)).toEqual([
    "answered",
    "answered",
    "dropped",
  ]);
});

it("rejects an update to a replaced proposal without blocking an update beside worker progress", () => {
  const state = emptyWorkflow();
  const step = {
    id: "first",
    title: "First",
    dependsOn: [],
    status: "pending",
    outcome: null,
  } as const;
  state.plan = [{ ...step, dependsOn: [] }];
  state.latestRevision = { revision: 1, decisionId: "proposal" };
  state.approved = true;
  const turn = takeForTurn(
    state,
    [{ id: "1", text: "Add something", at: "b", status: "queued", seq: 1, claimAttemptId: null }],
    policy,
  );
  state.plan[0]!.status = "running";
  expect(targetStillCurrent(turn, state, "update_plan")).toBe(true);
  state.latestRevision = { revision: 2, decisionId: "newer" };
  expect(targetStillCurrent(turn, state, "update_plan")).toBe(false);
});
