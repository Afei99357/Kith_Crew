import type { DatabaseSync } from "node:sqlite";
import { EnginePolicySchema, type LeadDecision, type LeadStep } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  type LeadTurn,
  openRequests,
  resolveMessages,
  takeForTurn,
  targetStillCurrent,
} from "../apps/server/src/orchestration/lead-inbox.js";
import { emptyWorkflow, WorkflowStore } from "../apps/server/src/orchestration/workflow-store.js";
import { closeInboxFixtures, inboxFixture } from "./fixtures/inbox-db.js";

afterEach(closeInboxFixtures);
const policy = EnginePolicySchema.parse({ leadAgentId: "lead" });
const state = emptyWorkflow();
const build = (queued: Parameters<typeof takeForTurn>[1]) => takeForTurn(state, queued, policy);

function claims(db: ReturnType<typeof inboxFixture>["db"], taskId: string) {
  return db.raw
    .prepare(
      "SELECT attempt_id, generation, turn_json, state FROM lead_turn_claims WHERE task_id = ? ORDER BY created_at, attempt_id",
    )
    .all(taskId) as Array<{
    attempt_id: string;
    generation: number;
    turn_json: string;
    state: string;
  }>;
}

describe("inbox claims", () => {
  it("message arriving after claim stays queued for next turn", () => {
    const { taskId, run, inbox, post } = inboxFixture();
    const first = post("first");
    const turn = inbox.claim(taskId, "attempt-1", run.generation, build);
    const second = post("second");
    expect(turn.messageIds).toEqual([first]);
    expect(inbox.list(taskId).map(({ id, status }) => [id, status])).toEqual([
      [first, "reading"],
      [second, "queued"],
    ]);
    expect(inbox.queued(taskId).map(({ id }) => id)).toEqual([second]);
  });

  it("claim records attempt id and exact ids", () => {
    const { db, taskId, run, inbox, journal, post } = inboxFixture();
    const ids = [post("one"), post("two")];
    inbox.claim(taskId, "attempt-1", run.generation, build);
    const [claim] = claims(db, taskId);
    expect(claim).toMatchObject({
      attempt_id: "attempt-1",
      generation: run.generation,
      state: "open",
    });
    expect((JSON.parse(claim!.turn_json) as LeadTurn).messageIds).toEqual(ids);
    expect(inbox.list(taskId).map(({ claimAttemptId }) => claimAttemptId)).toEqual([
      "attempt-1",
      "attempt-1",
    ]);
    const facts = journal.facts(taskId, { kinds: ["turn_claimed"], limit: 10, order: "asc" });
    expect(facts.map(({ fact }) => fact)).toEqual([
      {
        kind: "turn_claimed",
        v: 1,
        attemptId: "attempt-1",
        generation: run.generation,
        messageIds: ids,
        stage: "plan",
      },
    ]);
    expect(inbox.openClaim(taskId)).toMatchObject({
      attemptId: "attempt-1",
      turn: { messageIds: ids },
    });
  });

  it("permission restart hands the same ids to the new attempt, newer message stays queued", () => {
    const { db, taskId, run, inbox, journal, post } = inboxFixture();
    const first = post("first");
    const turn = inbox.claim(taskId, "attempt-1", run.generation, build);
    const newer = post("newer");
    const handed = inbox.handOff(taskId, "attempt-1", "attempt-2", "permission");
    expect(handed).toEqual(turn);
    expect(
      inbox.list(taskId).map(({ id, status, claimAttemptId }) => [id, status, claimAttemptId]),
    ).toEqual([
      [first, "reading", "attempt-2"],
      [newer, "queued", null],
    ]);
    expect(claims(db, taskId).map(({ attempt_id, state }) => [attempt_id, state])).toEqual([
      ["attempt-1", "handed_off"],
      ["attempt-2", "open"],
    ]);
    expect(
      journal.facts(taskId, { kinds: ["claim_handed_off"], limit: 10, order: "asc" })[0]!.fact,
    ).toEqual({
      kind: "claim_handed_off",
      v: 1,
      fromAttemptId: "attempt-1",
      toAttemptId: "attempt-2",
      messageIds: [first],
      reason: "permission",
    });
    // Only an open claim can be handed off.
    expect(inbox.handOff(taskId, "attempt-1", "attempt-3", "stall")).toBeNull();
  });

  it("crash during claimed turn -> recover releases only that attempt's reading rows", () => {
    const { db, taskId, run, inbox, journal, post } = inboxFixture();
    const answered = post("answered before the crash");
    const first = inbox.claim(taskId, "attempt-1", run.generation, build);
    db.transaction(() =>
      inbox.answer(
        taskId,
        "attempt-1",
        first.messageIds,
        { kind: "reply", decisionId: "d1" },
        "t",
        "reply-1",
      ),
    );
    const held = post("held by the crashed turn");
    inbox.claim(taskId, "attempt-2", run.generation, build);
    const waiting = post("arrived during the crash");
    expect(inbox.releaseAll(taskId, "restart_recovery")).toEqual([held]);
    expect(inbox.list(taskId).map(({ id, status }) => [id, status])).toEqual([
      [answered, "answered"],
      [held, "queued"],
      [waiting, "queued"],
    ]);
    expect(claims(db, taskId).map(({ attempt_id, state }) => [attempt_id, state])).toEqual([
      ["attempt-1", "committed"],
      ["attempt-2", "released"],
    ]);
    expect(
      journal
        .facts(taskId, { kinds: ["claim_released"], limit: 10, order: "asc" })
        .map(({ fact }) => fact),
    ).toEqual([
      {
        kind: "claim_released",
        v: 1,
        attemptId: "attempt-2",
        messageIds: [held],
        reason: "restart_recovery",
      },
    ]);
  });

  it("answer commits once when the turn re-reads after interruption (second apply with same decision id is no-op)", () => {
    const { db, taskId, run, inbox, journal, post } = inboxFixture();
    const workflows = new WorkflowStore(db);
    workflows.save(taskId, emptyWorkflow());
    const message = post("question");
    inbox.claim(taskId, "attempt-1", run.generation, build);
    inbox.handOff(taskId, "attempt-1", "attempt-2", "stall");
    const decision = (): LeadDecision => ({
      protocolVersion: 1,
      id: "decision-1",
      generation: run.generation,
      expectedRevision: workflows.database.raw
        .prepare("SELECT revision FROM orchestration_runs WHERE task_id = ?")
        .get(taskId)!.revision as number,
      reason: "Answer",
      message: "Here you go",
      action: "reply",
      assignments: [],
      messageOutcomes: [{ messageId: message, kind: "answered" }],
    });
    let applies = 0;
    const apply = () => {
      applies += 1;
      inbox.answer(
        taskId,
        "attempt-2",
        [message],
        { kind: "reply", decisionId: "decision-1" },
        `at-${applies}`,
        "reply-1",
      );
    };
    expect(workflows.decision(taskId, decision(), apply)).toBe(true);
    expect(workflows.decision(taskId, decision(), apply)).toBe(false);
    expect(applies).toBe(1);
    expect(inbox.list(taskId)[0]).toMatchObject({ status: "answered", answeredAt: "at-1" });
    expect(
      journal.facts(taskId, { kinds: ["message_answered"], limit: 10, order: "asc" }),
    ).toHaveLength(1);
  });

  it("pause requeues; cancel drops queued and reading; dropped stays dropped after recover", () => {
    const { taskId, run, inbox, journal, post } = inboxFixture();
    const first = post("first");
    inbox.claim(taskId, "attempt-1", run.generation, build);
    expect(inbox.releaseAll(taskId, "pause")).toEqual([first]);
    expect(inbox.list(taskId).map(({ status }) => status)).toEqual(["queued"]);
    inbox.claim(taskId, "attempt-2", run.generation, build);
    const second = post("second");
    expect(inbox.dropOpen(taskId)).toEqual([first, second]);
    inbox.releaseAll(taskId, "restart_recovery");
    expect(inbox.list(taskId).map(({ status }) => status)).toEqual(["dropped", "dropped"]);
    expect(inbox.openClaim(taskId)).toBeNull();
    expect(
      journal
        .facts(taskId, { kinds: ["message_dropped"], limit: 10, order: "asc" })
        .map(({ fact }) => fact),
    ).toEqual([
      { kind: "message_dropped", v: 1, messageId: first, reason: "cancelled" },
      { kind: "message_dropped", v: 1, messageId: second, reason: "cancelled" },
    ]);
    expect(
      journal
        .facts(taskId, { kinds: ["claim_released"], limit: 10, order: "asc" })
        .map(({ fact }) => fact),
    ).toContainEqual({
      kind: "claim_released",
      v: 1,
      attemptId: "attempt-2",
      messageIds: [first],
      reason: "cancelled",
    });
  });

  it("audits a handoff and commit even when the turn has no messages", () => {
    const { db, taskId, run, inbox, journal } = inboxFixture();
    const turn = inbox.claim(taskId, "attempt-1", run.generation, build);
    expect(turn.messageIds).toEqual([]);
    expect(inbox.handOff(taskId, "attempt-1", "attempt-2", "permission")).toEqual(turn);
    inbox.commit(taskId, "attempt-2");
    inbox.commit(taskId, "attempt-2");
    expect(claims(db, taskId).map(({ attempt_id, state }) => [attempt_id, state])).toEqual([
      ["attempt-1", "handed_off"],
      ["attempt-2", "committed"],
    ]);
    expect(
      journal
        .facts(taskId, {
          kinds: ["turn_claimed", "claim_handed_off", "claim_committed", "claim_released"],
          limit: 10,
          order: "asc",
        })
        .map(({ fact }) => fact),
    ).toEqual([
      {
        kind: "claim_handed_off",
        v: 1,
        fromAttemptId: "attempt-1",
        toAttemptId: "attempt-2",
        messageIds: [],
        reason: "permission",
      },
      { kind: "claim_committed", v: 1, attemptId: "attempt-2" },
    ]);
  });

  describe("a restarted lead turn keeps its original target (Phase 1 parity)", () => {
    const step = {
      id: "s1",
      title: "First",
      dependsOn: [],
      status: "pending",
      outcome: null,
    } as const;
    const proposal = () => {
      const value = emptyWorkflow();
      value.plan = [{ ...step, dependsOn: [] }];
      value.latestRevision = { revision: 1, decisionId: "proposal" };
      return value;
    };
    const gaps = {
      "approved during the gap": (value: ReturnType<typeof emptyWorkflow>) => {
        value.approved = true;
      },
      "revised during the gap": (value: ReturnType<typeof emptyWorkflow>) => {
        value.latestRevision = { revision: 2, decisionId: "revised" };
      },
    };
    for (const withMessages of [false, true])
      for (const [gap, change] of Object.entries(gaps))
        it(`${withMessages ? "with" : "without"} messages, ${gap}: the old-target decision is stale`, () => {
          const { taskId, run, inbox, post } = inboxFixture();
          const before = proposal();
          if (withMessages) post("Add a step");
          // The same call the coordinator makes when it launches the lead.
          const turnOf = (
            attemptId: string,
            value: typeof before,
            restart: { stalls?: number } | null,
          ) =>
            inbox.turnFor(taskId, attemptId, run.generation, restart, (queued) =>
              takeForTurn(value, queued, policy),
            );
          const original = turnOf("attempt-1", before, null);
          expect(targetStillCurrent(original, before, "update_plan")).toBe(true);
          const after = proposal();
          change(after);
          // A newer message waits for the next turn; it does not join the restarted one.
          const newer = post("Arrived during the restart");
          const restarted = turnOf("attempt-2", after, {});
          expect(restarted).toEqual(original);
          expect(restarted.actions).toEqual(original.actions);
          // supervisor-protocol treats the decision as stale exactly when this is false.
          expect(targetStillCurrent(restarted, after, "update_plan")).toBe(false);
          expect(inbox.queued(taskId).map(({ id }) => id)).toEqual([newer]);
          // A turn rebuilt from current state would have hidden the change.
          expect(targetStillCurrent(takeForTurn(after, [], policy), after, "update_plan")).toBe(
            true,
          );
        });
  });

  it("message_posted records the start request id", () => {
    const { db, taskId, inbox, journal, conversations } = inboxFixture();
    db.transaction(() => {
      const message = conversations.createMessage({
        taskId,
        role: "user",
        kind: "message",
        text: "hi",
      });
      inbox.post(taskId, {
        messageId: message.id,
        seq: message.seq,
        at: message.createdAt,
        requestId: "req-1",
      });
    });
    expect(
      journal.facts(taskId, { kinds: ["message_posted"], limit: 5, order: "asc" })[0]?.fact,
    ).toMatchObject({ requestId: "req-1" });
  });

  it("newer question answered while older change request awaits clarification", () => {
    const { db, taskId, run, inbox, post } = inboxFixture();
    const older = post("Change the output format");
    const first = inbox.claim(taskId, "attempt-1", run.generation, build);
    db.transaction(() => {
      inbox.setOutcome(taskId, older, { kind: "clarification" }, { decisionId: "ask" });
      inbox.answer(
        taskId,
        "attempt-1",
        first.messageIds,
        { kind: "other", decisionId: "ask" },
        "t",
        "ask-reply",
      );
    });
    const newer = post("What test runner is used?");
    const turn = inbox.claim(taskId, "attempt-2", run.generation, build);
    expect(turn.messageIds).toEqual([newer]);
    const decision: LeadDecision = {
      protocolVersion: 1,
      id: "reply",
      generation: run.generation,
      expectedRevision: 0,
      reason: "Answer the question",
      message: "Vitest.",
      action: "reply",
      assignments: [],
      messageOutcomes: [{ messageId: newer, kind: "answered" }],
    };
    const { ids, outcomes } = resolveMessages(
      state,
      inbox.list(taskId),
      turn,
      decision,
      state.plan,
    );
    expect(ids).toEqual([newer]);
    expect([...outcomes]).toEqual([[newer, { kind: "answered" }]]);
    db.transaction(() =>
      inbox.answer(
        taskId,
        "attempt-2",
        ids,
        { kind: "reply", decisionId: "reply" },
        "t2",
        "reply-2",
      ),
    );
    expect(openRequests(state, inbox.list(taskId)).map(({ id }) => id)).toEqual([older]);
    expect(inbox.list(taskId, { ids: [older] })[0]?.outcome).toEqual({ kind: "clarification" });
  });

  it("a revision may edit a step an earlier request is scheduled in, and may relink the request", () => {
    const { db, taskId, run, inbox, post } = inboxFixture();
    const step = (title: string): LeadStep => ({
      id: "s1",
      title,
      dependsOn: [],
      status: "pending",
      outcome: null,
    });
    const request = post("Add a flag");
    inbox.claim(taskId, "attempt-0", run.generation, build);
    db.transaction(() => {
      inbox.setOutcome(
        taskId,
        request,
        { kind: "scheduled", stepIds: ["s1"] },
        { decisionId: "plan-1", revision: 1 },
      );
      inbox.answer(
        taskId,
        "attempt-0",
        [request],
        { kind: "plan", decisionId: "plan-1", revision: 1 },
        "t",
        "plan-reply",
      );
    });
    const newer = post("Rename the step");
    const turn = inbox.claim(taskId, "attempt-1", run.generation, build);
    const revised = { ...emptyWorkflow(), plan: [step("Add a --flag option")] };
    const decision = (outcomes: LeadDecision["messageOutcomes"]): LeadDecision => ({
      protocolVersion: 1,
      id: "plan-2",
      generation: run.generation,
      expectedRevision: 0,
      reason: "Revise",
      message: "Revised.",
      action: "update_plan",
      assignments: [],
      messageOutcomes: outcomes,
    });
    const previous = [step("Add a flag")];
    // Editing the linked step keeps the earlier request scheduled in it (Kith_Harness-tan).
    expect(
      resolveMessages(
        revised,
        inbox.list(taskId),
        turn,
        decision([{ messageId: newer, kind: "answered" }]),
        previous,
        2,
      ).ids,
    ).toEqual([newer]);
    const rescheduled = resolveMessages(
      revised,
      inbox.list(taskId),
      turn,
      decision([
        { messageId: newer, kind: "answered" },
        { messageId: request, kind: "scheduled", stepIds: ["s1"] },
      ]),
      previous,
      2,
    );
    expect(rescheduled.ids).toEqual([newer, request]);
    // Keeping the linked step unchanged needs nothing either.
    expect(
      resolveMessages(
        { ...emptyWorkflow(), plan: previous },
        inbox.list(taskId),
        turn,
        decision([{ messageId: newer, kind: "answered" }]),
        previous,
      ).ids,
    ).toEqual([newer]);
  });

  it("a scheduled request is open while one of its steps is in the plan and not completed", () => {
    const scheduled = (stepIds: string[]) => ({ outcome: { kind: "scheduled" as const, stepIds } });
    const plan = (steps: Array<[string, LeadStep["status"]]>) => ({
      plan: steps.map(([id, status]) => ({ id, title: id, dependsOn: [], status, outcome: null })),
    });
    expect(openRequests(plan([["s1", "pending"]]), [scheduled(["s1"])])).toHaveLength(1);
    expect(openRequests(plan([["s1", "completed"]]), [scheduled(["s1"])])).toHaveLength(0);
    // Its step left the plan: no longer open (the Chat says the plan changed), never blocking.
    expect(openRequests(plan([["s2", "pending"]]), [scheduled(["s1"])])).toHaveLength(0);
    expect(openRequests(plan([["s2", "pending"]]), [scheduled(["s1", "s2"])])).toHaveLength(1);
  });

  it("stale review confirmation rejected", () => {
    const { taskId, run, inbox, post } = inboxFixture();
    const review = {
      ...emptyWorkflow(),
      completion: {
        id: "result-2",
        kind: "already_satisfied" as const,
        status: "review" as const,
        head: "h",
        tree: "t",
        committedTree: null,
        baseline: "b",
        repository: "r",
        checks: "[]",
        permissionLevel: policy.permissionLevel,
        requestIds: [],
      },
    };
    post("Looks good, close it", { reviewResultId: "result-1" });
    const stale = inbox.claim(taskId, "attempt-1", run.generation, (queued) =>
      takeForTurn(review, queued, policy),
    );
    expect(stale.actions).not.toContain("confirm_no_changes");
    inbox.release(taskId, "attempt-1", "turn_ended_uncommitted");
    post("Close it", { reviewResultId: "result-2" });
    const current = inbox.claim(taskId, "attempt-2", run.generation, (queued) =>
      takeForTurn(review, queued, policy),
    );
    expect(current.actions).toContain("confirm_no_changes");
  });

  it("outcome change leaves message_outcome history with previous", () => {
    const { db, taskId, inbox, journal, post } = inboxFixture();
    const message = post("Change it");
    db.transaction(() => {
      inbox.setOutcome(taskId, message, { kind: "clarification" }, { decisionId: "d1" });
      inbox.setOutcome(
        taskId,
        message,
        { kind: "scheduled", stepIds: ["s1"] },
        { decisionId: "d2", revision: 2 },
      );
    });
    expect(inbox.list(taskId)[0]?.outcome).toEqual({ kind: "scheduled", stepIds: ["s1"] });
    expect(
      journal
        .facts(taskId, { kinds: ["message_outcome"], limit: 10, order: "asc" })
        .map(({ fact }) => fact),
    ).toEqual([
      {
        kind: "message_outcome",
        v: 1,
        messageId: message,
        outcome: { kind: "clarification" },
        decisionId: "d1",
      },
      {
        kind: "message_outcome",
        v: 1,
        messageId: message,
        outcome: { kind: "scheduled", stepIds: ["s1"] },
        previous: { kind: "clarification" },
        decisionId: "d2",
        revision: 2,
        stepIds: ["s1"],
      },
    ]);
  });

  it("injected failure after inbox update but before commit leaves rows and facts unchanged", () => {
    const { db, taskId, run, inbox, journal, post } = inboxFixture();
    const message = post("question");
    inbox.claim(taskId, "attempt-1", run.generation, build);
    const before = {
      rows: inbox.list(taskId),
      facts: journal.facts(taskId, { limit: 100, order: "asc" }),
    };
    const failure = new Error("injected");
    let thrown: unknown;
    try {
      db.transaction(() => {
        // Joined (nested) writers, as inside workflows.decision.
        inbox.setOutcome(taskId, message, { kind: "answered" }, { decisionId: "d1" });
        inbox.answer(
          taskId,
          "attempt-1",
          [message],
          { kind: "reply", decisionId: "d1" },
          "t",
          "reply-1",
        );
        db.transaction(() => {
          throw failure;
        });
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
    expect(inbox.list(taskId)).toEqual(before.rows);
    expect(journal.facts(taskId, { limit: 100, order: "asc" })).toEqual(before.facts);
    expect(claims(db, taskId).map(({ state }) => state)).toEqual(["open"]);
  });

  it("a swallowed nested failure rolls back and keeps the first error as the cause", () => {
    const { db } = inboxFixture();
    const first = new Error("first inner failure");
    let thrown: Error | undefined;
    try {
      db.transaction(() => {
        try {
          db.transaction(() => {
            throw first;
          });
        } catch {
          /* swallowed */
        }
      });
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.cause).toBe(first);
  });
});

describe("migration 42 inbox backfill", () => {
  it("moves state.inbox to rows, keeps a recorded claim, requeues an unrecorded read and counts missing messages", async () => {
    const { migrateInboxToTable } = await import("../apps/server/src/db/migrations.js");
    const { db, taskId, run, conversations, journal } = inboxFixture();
    const message = (text: string) =>
      conversations.createMessage({ taskId, role: "user", kind: "message", text });
    const [answered, reading, queued, dropped, unclaimed] = ["a", "b", "c", "d", "e"].map(message);
    const legacy = {
      ...emptyWorkflow(),
      inbox: [
        {
          id: answered!.id,
          text: "a",
          at: "t1",
          status: "answered",
          answeredAt: "t2",
          outcome: { kind: "answered" },
          answer: { kind: "reply", decisionId: "d1" },
        },
        { id: reading!.id, text: "b", at: "t3", status: "reading" },
        { id: queued!.id, text: "c", at: "t4", status: "queued", reviewResultId: "r1" },
        { id: dropped!.id, text: "d", at: "t5", status: "dropped" },
        { id: "msg_missing", text: "gone", at: "t6", status: "queued" },
      ],
      sessionRestarts: {
        supervisor: {
          contextKey: "supervisor",
          stepKey: "",
          generation: run.generation,
          folders: [],
          leadTurn: {
            stage: { kind: "plan" },
            actions: [],
            messageIds: [reading!.id],
            proposalId: null,
            approved: false,
          },
        },
      },
    };
    const workflows = new WorkflowStore(db);
    workflows.save(taskId, legacy as never);
    expect(db.transaction((raw) => migrateInboxToTable(raw))).toEqual({ rows: 4, skipped: 1 });
    expect(
      workflows.leadInbox
        .list(taskId)
        .map(({ id, status, claimAttemptId }) => [id, status, claimAttemptId]),
    ).toEqual([
      [answered!.id, "answered", null],
      [reading!.id, "reading", `legacy:${run.generation}`],
      [queued!.id, "queued", null],
      [dropped!.id, "dropped", null],
    ]);
    expect(workflows.leadInbox.list(taskId)[0]).toMatchObject({
      answeredAt: "t2",
      outcome: { kind: "answered" },
      answer: { kind: "reply", decisionId: "d1" },
    });
    expect(workflows.leadInbox.list(taskId)[2]?.reviewResultId).toBe("r1");
    expect(workflows.leadInbox.openClaim(taskId)).toMatchObject({
      attemptId: `legacy:${run.generation}`,
      turn: { messageIds: [reading!.id] },
    });
    expect(
      journal.facts(taskId, { kinds: ["history_snapshot"], limit: 5, order: "asc" })[0]?.fact,
    ).toMatchObject({
      scope: "inbox-backfill",
      fields: { inbox: [{ id: "msg_missing" }] },
    });
    // The saved JSON keeps its legacy copy until migration 45.
    expect(
      JSON.parse(
        (
          db.raw
            .prepare("SELECT state_json FROM orchestration_workflows WHERE task_id = ?")
            .get(taskId) as { state_json: string }
        ).state_json,
      ).inbox,
    ).toHaveLength(5);

    // Without a recorded turn, a message being read goes back in line (Phase 1 startup rule).
    db.raw.prepare("DELETE FROM task_inbox").run();
    db.raw.prepare("DELETE FROM lead_turn_claims").run();
    workflows.save(taskId, {
      ...legacy,
      sessionRestarts: {},
      inbox: [{ id: unclaimed!.id, text: "e", at: "t7", status: "reading" }],
    } as never);
    db.transaction((raw) => migrateInboxToTable(raw));
    expect(workflows.leadInbox.list(taskId).map(({ status }) => status)).toEqual(["queued"]);
    expect(workflows.leadInbox.openClaim(taskId)).toBeNull();
  });
});

describe("migration 42 upgrade from schema 41", () => {
  const { mkdtempSync, rmSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");

  async function legacyDatabase() {
    const { MIGRATIONS } = await import("../apps/server/src/db/migrations.js");
    const { Database } = await import("../apps/server/src/db/database.js");
    const { Repositories } = await import("../apps/server/src/db/repositories.js");
    const { OrchestrationStore } = await import("../apps/server/src/orchestration/store.js");
    const { createLogger } = await import("../apps/server/src/logger.js");
    const { FAKE_SELECTION } = await import("./fixtures/fake-adapter.js");
    const logger = createLogger({ toStdout: false, level: "error" });
    const dir = mkdtempSync(join(tmpdir(), "kith-v41-"));
    const path = join(dir, "test.sqlite");
    const later = MIGRATIONS.splice(MIGRATIONS.findIndex(({ version }) => version > 41));
    let ids: Record<string, string> = {};
    let taskId = "";
    let generation = 0;
    try {
      const db = new Database(path, logger);
      const repos = new Repositories(db);
      const project = repos.createProject({
        name: "Legacy",
        canonicalPath: join(dir, "repo"),
        gitCommonDir: null,
        isGitRepo: true,
        baseRef: "main",
        defaultSelection: FAKE_SELECTION,
        harnessInstructions: null,
      });
      taskId = repos.createTask({
        projectId: project.id,
        title: "Legacy task",
        prompt: "Do it",
        acceptanceCriteria: "Works",
        baseRef: "main",
        selection: FAKE_SELECTION,
        priority: 2,
      }).id;
      generation = new OrchestrationStore(db).initialize(taskId, {
        leadAgentId: "lead",
      }).generation;
      const insert = db.raw.prepare(
        "INSERT INTO task_messages (id, task_id, role, kind, text, status, created_at) VALUES (?, ?, 'user', 'message', ?, 'delivered', ?)",
      );
      for (const name of ["answered", "claimed", "queued", "dropped"]) {
        ids[name] = `msg_${name}`;
        insert.run(ids[name]!, taskId, name, `at-${name}`);
      }
      const state = {
        ...emptyWorkflow(),
        inbox: [
          {
            id: ids.answered,
            text: "answered",
            at: "t1",
            status: "answered",
            answeredAt: "t2",
            outcome: { kind: "scheduled", stepIds: ["s1"] },
            answer: { kind: "plan", decisionId: "d1", revision: 2 },
          },
          { id: ids.claimed, text: "claimed", at: "t3", status: "reading" },
          { id: ids.queued, text: "queued", at: "t4", status: "queued", reviewResultId: "r1" },
          { id: ids.dropped, text: "dropped", at: "t5", status: "dropped" },
        ],
        sessionRestarts: {
          supervisor: {
            contextKey: "supervisor",
            stepKey: "",
            generation,
            folders: [],
            leadTurn: {
              stage: { kind: "plan" },
              actions: ["reply"],
              messageIds: [ids.claimed],
              proposalId: null,
              approved: false,
            },
          },
        },
      };
      db.raw
        .prepare("INSERT OR REPLACE INTO orchestration_workflows VALUES (?, ?, 't')")
        .run(taskId, JSON.stringify(state));
      // A second task: its reading message has no recorded turn.
      const other = repos.createTask({
        projectId: project.id,
        title: "Other",
        prompt: "Do it",
        acceptanceCriteria: "Works",
        baseRef: "main",
        selection: FAKE_SELECTION,
        priority: 2,
      }).id;
      new OrchestrationStore(db).initialize(other, { leadAgentId: "lead" });
      insert.run("msg_unclaimed", other, "unclaimed", "at-u");
      // Plain ? parameters: Node 22.18's SQLite does not bind numbered ones (?1) by position.
      db.raw.prepare("INSERT OR REPLACE INTO orchestration_workflows VALUES (?, ?, 't')").run(
        other,
        JSON.stringify({
          ...emptyWorkflow(),
          inbox: [{ id: "msg_unclaimed", text: "unclaimed", at: "t6", status: "reading" }],
        }),
      );
      ids = { ...ids, other, unclaimed: "msg_unclaimed" };
      db.close();
    } finally {
      MIGRATIONS.push(...later);
    }
    const open = () => new Database(path, logger);
    return { dir, path, open, ids, taskId, generation, MIGRATIONS };
  }

  const counts = (db: { raw: DatabaseSync }) =>
    ["task_inbox", "lead_turn_claims", "orchestration_journal"].map(
      (table) => (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
    );

  it("upgrades a real schema 41 database, and running migrations again changes nothing", async () => {
    const legacy = await legacyDatabase();
    const { applyMigrations, currentSchemaVersion } = await import(
      "../apps/server/src/db/migrations.js"
    );
    const db = legacy.open();
    try {
      expect(currentSchemaVersion(db.raw)).toBeGreaterThanOrEqual(43);
      const inbox = new WorkflowStore(db).leadInbox;
      const { ids, taskId, generation } = legacy;
      expect(
        inbox.list(taskId).map(({ id, status, claimAttemptId }) => [id, status, claimAttemptId]),
      ).toEqual([
        [ids.answered, "answered", null],
        [ids.claimed, "reading", `legacy:${generation}`],
        [ids.queued, "queued", null],
        [ids.dropped, "dropped", null],
      ]);
      expect(inbox.list(taskId)[0]).toMatchObject({
        answeredAt: "t2",
        outcome: { kind: "scheduled", stepIds: ["s1"] },
        answer: { kind: "plan", decisionId: "d1", revision: 2 },
      });
      expect(inbox.list(taskId)[2]?.reviewResultId).toBe("r1");
      expect(inbox.openClaim(taskId)).toMatchObject({
        attemptId: `legacy:${generation}`,
        generation,
        turn: { messageIds: [ids.claimed] },
      });
      expect(inbox.list(ids.other!).map(({ status }) => status)).toEqual(["queued"]);
      expect(inbox.openClaim(ids.other!)).toBeNull();
      // No missing messages, so no backfill snapshot.
      expect(
        db.raw
          .prepare(
            "SELECT COUNT(*) AS n FROM orchestration_journal WHERE kind = 'history_snapshot' AND source_id = 'inbox-backfill'",
          )
          .get(),
      ).toEqual({ n: 0 });
      const before = counts(db);
      expect(applyMigrations(db.raw).applied).toEqual([]);
      expect(counts(db)).toEqual(before);
    } finally {
      db.close();
      rmSync(legacy.dir, { recursive: true, force: true });
    }
  });

  it("a failure inside the backfill leaves schema 41 and the data as they were", async () => {
    const legacy = await legacyDatabase();
    const { DatabaseSync } = await import("node:sqlite");
    const { currentSchemaVersion, runMigrationUp } = await import(
      "../apps/server/src/db/migrations.js"
    );
    const index = legacy.MIGRATIONS.findIndex(({ version }) => version === 42);
    const real = legacy.MIGRATIONS[index]!;
    const snapshot = () => {
      const raw = new DatabaseSync(legacy.path);
      try {
        return {
          version: currentSchemaVersion(raw),
          workflows: raw
            .prepare("SELECT task_id, state_json FROM orchestration_workflows ORDER BY task_id")
            .all(),
          journal: raw.prepare("SELECT COUNT(*) AS n FROM orchestration_journal").get(),
          inboxTable: raw
            .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'task_inbox'")
            .get(),
          columns: raw.prepare("SELECT name FROM pragma_table_info('orchestration_journal')").all(),
        };
      } finally {
        raw.close();
      }
    };
    const before = snapshot();
    legacy.MIGRATIONS[index] = {
      ...real,
      up: (raw) => {
        runMigrationUp(raw, real);
        throw new Error("injected backfill failure");
      },
    };
    try {
      expect(() => legacy.open()).toThrow(/injected backfill failure/);
    } finally {
      legacy.MIGRATIONS[index] = real;
    }
    const after = snapshot();
    expect(after).toEqual(before);
    expect(after.version).toBe(41);
    expect(after.inboxTable).toEqual({ n: 0 });
    rmSync(legacy.dir, { recursive: true, force: true });
  });
});
