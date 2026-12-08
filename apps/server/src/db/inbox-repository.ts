import type { InboxRow, LeadInboxMessage, LeadStep, TaskFact } from "@kith/contracts";
import type { LeadTurn } from "../orchestration/lead-inbox.js";
import { openRequests } from "../orchestration/lead-inbox.js";
import type { Database } from "./database.js";
import type { TaskJournal } from "./task-journal.js";

export type InboxStatus = LeadInboxMessage["status"];
type Outcome = NonNullable<LeadInboxMessage["outcome"]>;
type Answer = NonNullable<LeadInboxMessage["answer"]>;
type ReleaseReason = "pause" | "restart_recovery" | "turn_ended_uncommitted" | "cancelled";

interface Row {
  message_id: string;
  seq: number;
  status: InboxStatus;
  claim_attempt_id: string | null;
  review_result_id: string | null;
  outcome_json: string | null;
  answer_json: string | null;
  answered_at: string | null;
  created_at: string;
  text: string;
}

function toRow(row: Row): InboxRow {
  return {
    id: row.message_id,
    text: row.text,
    at: row.created_at,
    status: row.status,
    seq: Number(row.seq),
    claimAttemptId: row.claim_attempt_id,
    ...(row.answered_at ? { answeredAt: row.answered_at } : {}),
    ...(row.review_result_id ? { reviewResultId: row.review_result_id } : {}),
    ...(row.outcome_json ? { outcome: JSON.parse(row.outcome_json) as Outcome } : {}),
    ...(row.answer_json ? { answer: JSON.parse(row.answer_json) as Answer } : {}),
  };
}

/**
 * The lead's per-message inbox (`task_inbox`) and the turn claims that read it
 * (`lead_turn_claims`). Every change writes its typed fact in the same transaction; writers must
 * run inside one (they join the caller's).
 */
export class InboxRepository {
  constructor(
    private readonly database: Database,
    private readonly journal: TaskJournal,
  ) {}
  private get db() {
    return this.database.raw;
  }

  /** Journals a fact for a task with a run; a task without one has no typed history. */
  private fact(taskId: string, fact: TaskFact, at?: string): number | null {
    const run = this.db
      .prepare("SELECT generation, revision FROM orchestration_runs WHERE task_id = ?")
      .get(taskId) as { generation: number; revision: number } | undefined;
    if (!run) return null;
    return this.journal.append(taskId, run.generation, run.revision, fact, at).id;
  }
  private touch(taskId: string, messageId: string, journalId: number | null): void {
    if (journalId !== null)
      this.db
        .prepare(
          "UPDATE task_inbox SET updated_journal_id = ? WHERE task_id = ? AND message_id = ?",
        )
        .run(journalId, taskId, messageId);
  }
  private write<T>(fn: () => T): T {
    return this.database.transaction(() => fn());
  }

  post(
    taskId: string,
    m: { messageId: string; seq: number; at: string; reviewResultId?: string; requestId?: string },
  ): void {
    this.write(() => {
      const inserted = this.db
        .prepare(
          `INSERT INTO task_inbox (task_id, message_id, seq, status, review_result_id, created_at)
           VALUES (?, ?, ?, 'queued', ?, ?) ON CONFLICT (task_id, message_id) DO NOTHING`,
        )
        .run(taskId, m.messageId, m.seq, m.reviewResultId ?? null, m.at);
      if (!inserted.changes) return;
      const id = this.fact(
        taskId,
        {
          kind: "message_posted",
          v: 1,
          messageId: m.messageId,
          transcriptId: m.messageId,
          ...(m.reviewResultId ? { reviewResultId: m.reviewResultId } : {}),
          ...(m.requestId ? { requestId: m.requestId } : {}),
        },
        m.at,
      );
      this.touch(taskId, m.messageId, id);
    });
  }

  list(taskId: string, filter?: { status?: InboxStatus[]; ids?: string[] }): InboxRow[] {
    const conditions = ["i.task_id = ?"];
    const params: string[] = [taskId];
    if (filter?.status) {
      if (!filter.status.length) return [];
      conditions.push(`i.status IN (${filter.status.map(() => "?").join(", ")})`);
      params.push(...filter.status);
    }
    if (filter?.ids) {
      if (!filter.ids.length) return [];
      conditions.push(`i.message_id IN (${filter.ids.map(() => "?").join(", ")})`);
      params.push(...filter.ids);
    }
    return (
      this.db
        .prepare(
          `SELECT i.*, m.text FROM task_inbox i JOIN task_messages m ON m.id = i.message_id
           WHERE ${conditions.join(" AND ")} ORDER BY i.seq`,
        )
        .all(...params) as unknown as Row[]
    ).map(toRow);
  }
  queued(taskId: string): InboxRow[] {
    return this.list(taskId, { status: ["queued"] });
  }
  openRequests(taskId: string, plan: LeadStep[]): InboxRow[] {
    return openRequests({ plan }, this.list(taskId));
  }

  /** Takes the queued messages for a lead attempt; `build` decides the turn from them. */
  claim(
    taskId: string,
    attemptId: string,
    generation: number,
    build: (queued: InboxRow[]) => LeadTurn,
  ): LeadTurn {
    return this.write(() => {
      const turn = build(this.queued(taskId));
      const mark = this.db.prepare(
        "UPDATE task_inbox SET status = 'reading', claim_attempt_id = ? WHERE task_id = ? AND message_id = ? AND status = 'queued'",
      );
      for (const id of turn.messageIds) mark.run(attemptId, taskId, id);
      // Every turn keeps its claim row (a restart reuses the exact turn), but a turn without
      // messages needs no Chat annotation at claim time.
      this.db
        .prepare(
          "INSERT INTO lead_turn_claims (task_id, attempt_id, generation, turn_json, state, created_at) VALUES (?, ?, ?, ?, 'open', ?)",
        )
        .run(taskId, attemptId, generation, JSON.stringify(turn), new Date().toISOString());
      if (!turn.messageIds.length) return turn;
      const id = this.fact(taskId, {
        kind: "turn_claimed",
        v: 1,
        attemptId,
        generation,
        messageIds: turn.messageIds,
        stage: turn.stage.kind,
      });
      for (const messageId of turn.messageIds) this.touch(taskId, messageId, id);
      return turn;
    });
  }

  /**
   * The turn a lead attempt works on. A session restarted for permissions or a stall (`restart`,
   * the run's restart marker for this generation) takes over its predecessor's open claim and
   * reuses that exact turn, so a decision for the old target is still recognised as stale.
   * Otherwise the attempt claims a new turn from the queued messages.
   */
  turnFor(
    taskId: string,
    attemptId: string,
    generation: number,
    restart: { stalls?: number } | null,
    build: (queued: InboxRow[]) => LeadTurn,
  ): LeadTurn {
    return this.write(() => {
      const open = restart ? this.openClaim(taskId) : null;
      return (
        (open?.generation === generation &&
          this.handOff(
            taskId,
            open.attemptId,
            attemptId,
            restart?.stalls ? "stall" : "permission",
          )) ||
        this.claim(taskId, attemptId, generation, build)
      );
    });
  }

  /** A restarted lead session takes over its predecessor's open claim: same turn, same ids. */
  handOff(
    taskId: string,
    fromAttemptId: string,
    toAttemptId: string,
    reason: "permission" | "stall",
  ): LeadTurn | null {
    return this.write(() => {
      const from = this.db
        .prepare(
          "SELECT generation, turn_json FROM lead_turn_claims WHERE task_id = ? AND attempt_id = ? AND state = 'open'",
        )
        .get(taskId, fromAttemptId) as { generation: number; turn_json: string } | undefined;
      if (!from) return null;
      const turn = JSON.parse(from.turn_json) as LeadTurn;
      this.db
        .prepare(
          "UPDATE task_inbox SET claim_attempt_id = ? WHERE task_id = ? AND claim_attempt_id = ? AND status = 'reading'",
        )
        .run(toAttemptId, taskId, fromAttemptId);
      this.db
        .prepare(
          "UPDATE lead_turn_claims SET state = 'handed_off' WHERE task_id = ? AND attempt_id = ?",
        )
        .run(taskId, fromAttemptId);
      this.db
        .prepare(
          "INSERT INTO lead_turn_claims (task_id, attempt_id, generation, turn_json, state, created_at) VALUES (?, ?, ?, ?, 'open', ?)",
        )
        .run(taskId, toAttemptId, from.generation, from.turn_json, new Date().toISOString());
      const id = this.fact(taskId, {
        kind: "claim_handed_off",
        v: 1,
        fromAttemptId,
        toAttemptId,
        messageIds: turn.messageIds,
        reason,
      });
      for (const messageId of turn.messageIds) this.touch(taskId, messageId, id);
      return turn;
    });
  }

  /** Puts the attempt's messages still being read back in line; answered ones stay answered. */
  release(taskId: string, attemptId: string, reason: ReleaseReason): string[] {
    return this.write(() => {
      const ids = (
        this.db
          .prepare(
            "SELECT message_id FROM task_inbox WHERE task_id = ? AND claim_attempt_id = ? AND status = 'reading' ORDER BY seq",
          )
          .all(taskId, attemptId) as Array<{ message_id: string }>
      ).map(({ message_id }) => message_id);
      this.db
        .prepare(
          "UPDATE lead_turn_claims SET state = 'released' WHERE task_id = ? AND attempt_id = ? AND state = 'open'",
        )
        .run(taskId, attemptId);
      // Nothing was held (a turn without messages, or all answered): the claim ends quietly.
      if (!ids.length) return [];
      this.db
        .prepare(
          "UPDATE task_inbox SET status = 'queued', claim_attempt_id = NULL WHERE task_id = ? AND claim_attempt_id = ? AND status = 'reading'",
        )
        .run(taskId, attemptId);
      const id = this.fact(taskId, {
        kind: "claim_released",
        v: 1,
        attemptId,
        messageIds: ids,
        reason,
      });
      for (const messageId of ids) this.touch(taskId, messageId, id);
      return ids;
    });
  }

  /** The attempt's decision was accepted: its claim is done once no message is still being read. */
  commit(taskId: string, attemptId: string): void {
    this.write(() => {
      const result = this.db
        .prepare(
          `UPDATE lead_turn_claims SET state = 'committed' WHERE task_id = ? AND attempt_id = ? AND state = 'open'
           AND NOT EXISTS (SELECT 1 FROM task_inbox WHERE task_id = ? AND claim_attempt_id = ? AND status = 'reading')`,
        )
        .run(taskId, attemptId, taskId, attemptId);
      if (result.changes) this.fact(taskId, { kind: "claim_committed", v: 1, attemptId });
    });
  }

  /** Releases every open claim of the task (pause, startup recovery). */
  releaseAll(taskId: string, reason: ReleaseReason): string[] {
    return this.write(() => {
      const attempts = (
        this.db
          .prepare(
            "SELECT attempt_id FROM lead_turn_claims WHERE task_id = ? AND state = 'open' ORDER BY created_at",
          )
          .all(taskId) as Array<{ attempt_id: string }>
      ).map(({ attempt_id }) => attempt_id);
      return attempts.flatMap((attemptId) => this.release(taskId, attemptId, reason));
    });
  }

  answer(
    taskId: string,
    attemptId: string,
    ids: string[],
    answer: Answer,
    at: string,
    transcriptId: string,
  ): void {
    this.write(() => {
      const held = this.list(taskId, { status: ["reading"], ids }).filter(
        (row) => row.claimAttemptId === attemptId,
      );
      const update = this.db.prepare(
        "UPDATE task_inbox SET status = 'answered', answer_json = ?, answered_at = ?, claim_attempt_id = NULL WHERE task_id = ? AND message_id = ?",
      );
      for (const row of held) {
        update.run(JSON.stringify(answer), at, taskId, row.id);
        const id = this.fact(
          taskId,
          { kind: "message_answered", v: 1, messageId: row.id, answer, transcriptId },
          at,
        );
        this.touch(taskId, row.id, id);
      }
      this.commit(taskId, attemptId);
    });
  }

  /** Points already-answered messages at a later answer (a rescheduled earlier request). */
  relinkAnswer(taskId: string, ids: string[], answer: Answer, transcriptId: string): void {
    this.write(() => {
      const update = this.db.prepare(
        "UPDATE task_inbox SET answer_json = ? WHERE task_id = ? AND message_id = ?",
      );
      for (const row of this.list(taskId, { ids })) {
        if (row.status === "reading" || row.answer?.decisionId === answer.decisionId) continue;
        update.run(JSON.stringify(answer), taskId, row.id);
        const id = this.fact(taskId, {
          kind: "message_answered",
          v: 1,
          messageId: row.id,
          answer,
          transcriptId,
        });
        this.touch(taskId, row.id, id);
      }
    });
  }

  /** Records a message's outcome; the history of earlier outcomes lives in the facts. */
  setOutcome(
    taskId: string,
    messageId: string,
    outcome: Outcome,
    ctx: { decisionId: string; revision?: number },
  ): void {
    this.write(() => {
      const row = this.db
        .prepare("SELECT outcome_json FROM task_inbox WHERE task_id = ? AND message_id = ?")
        .get(taskId, messageId) as { outcome_json: string | null } | undefined;
      if (!row) throw new Error(`Unknown inbox message ${messageId}.`);
      const previous = row.outcome_json ? (JSON.parse(row.outcome_json) as Outcome) : undefined;
      this.db
        .prepare("UPDATE task_inbox SET outcome_json = ? WHERE task_id = ? AND message_id = ?")
        .run(JSON.stringify(outcome), taskId, messageId);
      const id = this.fact(taskId, {
        kind: "message_outcome",
        v: 1,
        messageId,
        outcome,
        ...(previous ? { previous } : {}),
        decisionId: ctx.decisionId,
        ...(ctx.revision ? { revision: ctx.revision } : {}),
        ...(outcome.stepIds ? { stepIds: outcome.stepIds } : {}),
      });
      this.touch(taskId, messageId, id);
    });
  }

  /** Cancel: queued and unanswered messages are dropped for good; open claims end. */
  dropOpen(taskId: string): string[] {
    return this.write(() => {
      // Open claims end first (their reading rows go back to queued), then everything queued drops.
      this.releaseAll(taskId, "cancelled");
      const ids = this.list(taskId, { status: ["queued", "reading"] }).map(({ id }) => id);
      const drop = this.db.prepare(
        "UPDATE task_inbox SET status = 'dropped', claim_attempt_id = NULL WHERE task_id = ? AND message_id = ?",
      );
      for (const messageId of ids) {
        drop.run(taskId, messageId);
        const id = this.fact(taskId, {
          kind: "message_dropped",
          v: 1,
          messageId,
          reason: "cancelled",
        });
        this.touch(taskId, messageId, id);
      }
      return ids;
    });
  }

  openClaim(taskId: string): { attemptId: string; generation: number; turn: LeadTurn } | null {
    const row = this.db
      .prepare(
        "SELECT attempt_id, generation, turn_json FROM lead_turn_claims WHERE task_id = ? AND state = 'open' ORDER BY created_at DESC LIMIT 1",
      )
      .get(taskId) as { attempt_id: string; generation: number; turn_json: string } | undefined;
    return row
      ? {
          attemptId: row.attempt_id,
          generation: Number(row.generation),
          turn: JSON.parse(row.turn_json) as LeadTurn,
        }
      : null;
  }
}
