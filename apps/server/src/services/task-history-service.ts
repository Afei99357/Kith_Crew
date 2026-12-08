import {
  type Attempt,
  type ChatPlanReply,
  compareTimelinePosition,
  factSourceId,
  HarnessError,
  type HelperQuestion,
  type HistoryPage,
  type InboxRow,
  type Interaction,
  type LeadAssignment,
  type LeadDecision,
  LeadDecisionSchema,
  type ListEntry,
  type PermissionChange,
  type PermissionLevel,
  PermissionLevelSchema,
  stepRefsOf,
  type TaskFact,
  TaskFactSchema,
  type TaskListName,
  type TaskMessage,
  type TimelineItem,
  timelineLifecycleRank,
  type VerificationRun,
} from "@kith/contracts";
import { type MessageRow, mapMessage } from "../db/conversation-repository.js";
import type { Database } from "../db/database.js";
import { decisionBodies, decisionBody, latestCompleteDecision } from "../db/decision-records.js";
import { helperGroupKey } from "../db/history-facts.js";
import type { InboxRepository } from "../db/inbox-repository.js";
import { planRevisionHistory } from "../db/plan-revisions.js";
import {
  EARLIER_AT_STEP_SQL,
  EARLIER_LEAD_GROUP_SQL,
  FIRST_START_SQL,
  GROUP_MEMBERS_SQL,
} from "../db/task-journal.js";
import {
  mapVerification,
  type VerificationRepository,
  type VerificationRow,
} from "../db/verification-repository.js";
import type { WorkflowState } from "../orchestration/workflow-store.js";
import {
  type HelperGroup,
  helperGroups,
  type TimelineInput,
  timelineRows,
} from "./timeline-labels.js";

/** Visible records per page (binding values). */
export const PAGE_DEFAULT = 100;
export const PAGE_MAX = 200;

// A managed worker has its own transcript, keyed by the native attempt. Keep other assistant
// messages (including ordinary task Chat) and the worker's permission messages in Chat.
const CHAT_VISIBLE = `NOT EXISTS (
  SELECT 1 FROM attempts a WHERE a.id = task_messages.attempt_id AND a.task_id = task_messages.task_id
    AND a.subtask_id IS NOT NULL AND task_messages.dedupe_key = 'workflow:' || a.id
)`;

export type ChatItem = TaskMessage & {
  inbox?: InboxRow;
  planReply?: ChatPlanReply;
  /** The lead decision this message is the reply of (its `decision_accepted` fact). */
  leadDecisionId?: string;
  /** Selection recorded when this lead message's attempt started. */
  leadModel?: Pick<Attempt, "runtime" | "model">;
  /** A permission card's question, as it stands now (no task-wide interaction list). */
  interaction?: Interaction;
};

/** Fact kinds that are rows in "What happened". Everything else (and every diagnostic) is not. */
export const TIMELINE_KINDS = [
  "permission_changed",
  "decision_accepted",
  "decision_summary",
  "worker_start_failed",
  "worker_switched",
  "lead_agent_changed",
  "worker_fallback_exhausted",
  "worker_started",
  "worker_reported",
  "helper_asked",
  "helper_answered",
  "check_run",
  "message_posted",
] as const satisfies ReadonlyArray<TaskFact["kind"]>;

const TIMELINE_CATCH_UP_KINDS = [...TIMELINE_KINDS, "worker_attempt_ended"] as const;

/** Fact kinds that change a message's inbox annotation (Chat catch-up re-sends that message). */
export const INBOX_KINDS = [
  "message_posted",
  "turn_claimed",
  "claim_released",
  "claim_handed_off",
  "message_outcome",
  "message_answered",
  "message_dropped",
] as const satisfies ReadonlyArray<TaskFact["kind"]>;

export interface TaskHistoryDeps {
  database: Database;
  inbox: InboxRepository;
  verification: VerificationRepository;
  /** The task's current workflow state (plan, workers, helpers, criteria). */
  workflow: (taskId: string) => WorkflowState | null;
  /** The project's agents, for worker names. */
  agents: (taskId: string) => Array<{ id: string; name: string; runtime?: string }>;
  /** One interaction by id, for a permission card in Chat. */
  interaction?: (id: string) => Interaction | null;
}

interface Watermark {
  journal: number;
  change: number;
}

const formatWatermark = (w: Watermark) => `${w.journal}.${w.change}`;

function parseWatermark(value: string): Watermark {
  const match = /^(\d+)\.(\d+)$/.exec(value);
  if (!match) throw new HarnessError("VALIDATION_ERROR", "Invalid watermark.");
  return { journal: Number(match[1]), change: Number(match[2]) };
}

function parseCursor(value: string): number {
  if (!/^\d+$/.test(value)) throw new HarnessError("VALIDATION_ERROR", "Invalid cursor.");
  return Number(value);
}

interface TimelineCursor {
  at: string;
  rank: number;
  id: number;
}

function parseTimelineCursor(value: string): TimelineCursor {
  const cursor = /^([^|]+)\|(\d+)\|(\d+)$/.exec(value);
  if (!cursor || !Number.isFinite(Date.parse(cursor[1]!)))
    throw new HarnessError("VALIDATION_ERROR", "Invalid cursor.");
  return { at: cursor[1]!, rank: Number(cursor[2]), id: Number(cursor[3]) };
}

export function pageLimit(limit?: number | string | null): number {
  const n = Math.floor(Number(limit ?? PAGE_DEFAULT));
  if (!Number.isFinite(n) || n < 1) return PAGE_DEFAULT;
  return Math.min(PAGE_MAX, n);
}

/** Most loaded entries one list catch-up re-reads by key (the open ones the page shows). */
export const LIST_REREAD_MAX = 50;

function listKey(name: TaskListName, value: unknown): string {
  const entry = value as { id?: string; decisionId?: string; decision?: { id: string } };
  return name === "decisions"
    ? entry.decision!.id
    : name === "plan-revisions"
      ? entry.decisionId!
      : entry.id!;
}

interface ListTable {
  from: string;
  key: string;
  where: string;
}
/** Decisions in revision order, check runs in start order (indexes added in v44). */
const LIST_TABLES = {
  decisions: { from: "orchestration_decisions", key: "revision", where: "task_id" },
  checks: { from: "verification_runs", key: "started_at", where: "parent_task_id" },
} satisfies Record<string, ListTable>;

/** A (key, rowid)-ordered page read, newest first, optionally below a (key, rowid) cursor. */
function keyedSql(table: ListTable, cursor: boolean): { page: string; count: string } {
  const below = cursor ? ` AND (${table.key} < ? OR (${table.key} = ? AND rowid < ?))` : "";
  return {
    page: `SELECT rowid AS rid, * FROM ${table.from} WHERE ${table.where} = ?${below} ORDER BY ${table.key} DESC, rowid DESC LIMIT ?`,
    count: `SELECT COUNT(*) AS n FROM ${table.from} WHERE ${table.where} = ?${below}`,
  };
}

interface FactRow {
  id: number;
  created_at: string;
  payload_json: string;
}

/**
 * Bounded projections of one task's durable record for Chat and What happened. Every page and its
 * watermark are read in one read snapshot. Pages are newest first; `olderCursor` is exclusive;
 * `after=<watermark>` returns what changed since, oldest first, against a stable upper bound.
 */
export class TaskHistoryService {
  constructor(private readonly deps: TaskHistoryDeps) {}

  private get db() {
    return this.deps.database.raw;
  }

  watermark(taskId: string): Watermark {
    const journal = this.db
      .prepare("SELECT MAX(id) AS id FROM orchestration_journal WHERE task_id = ?")
      .get(taskId) as { id: number | null };
    const change = this.db
      .prepare("SELECT MAX(change_seq) AS seq FROM task_messages WHERE task_id = ?")
      .get(taskId) as { seq: number | null };
    return { journal: Number(journal.id ?? 0), change: Number(change.seq ?? 0) };
  }

  /**
   * Visible facts of `kinds`, one indexed range per kind (`orchestration_journal_task_kind`), so
   * diagnostics and other kinds are never read and rows touched stay under kinds × limit.
   */
  private factRows(
    taskId: string,
    kinds: readonly string[],
    range: { below?: number; above?: number; upTo?: number },
    limit: number,
    order: "asc" | "desc",
  ): Array<{ id: number; at: string; fact: TaskFact }> {
    const conditions = ["task_id = ?", "kind = ?", "schema_version > 0"];
    const bounds: number[] = [];
    if (range.below !== undefined) {
      conditions.push("id < ?");
      bounds.push(range.below);
    }
    if (range.above !== undefined) {
      conditions.push("id > ?");
      bounds.push(range.above);
    }
    if (range.upTo !== undefined) {
      conditions.push("id <= ?");
      bounds.push(range.upTo);
    }
    const dir = order === "desc" ? "DESC" : "ASC";
    const one = `SELECT * FROM (SELECT id, created_at, payload_json FROM orchestration_journal WHERE ${conditions.join(" AND ")} ORDER BY id ${dir} LIMIT ?)`;
    const sql = `${kinds.map(() => one).join(" UNION ALL ")} ORDER BY id ${dir} LIMIT ?`;
    const params = kinds.flatMap((kind) => [taskId, kind, ...bounds, limit]);
    const rows = this.db.prepare(sql).all(...params, limit) as unknown as FactRow[];
    return rows.map((row) => ({
      id: Number(row.id),
      at: row.created_at,
      fact: TaskFactSchema.parse(JSON.parse(row.payload_json)),
    }));
  }

  // ---------------------------------------------------------------- Chat

  /** The task's queued messages, in the order the lead reads them (index `task_inbox_status`). */
  private queuedIds(taskId: string): string[] {
    return (
      this.db
        .prepare(
          "SELECT message_id FROM task_inbox WHERE task_id = ? AND status = 'queued' ORDER BY seq",
        )
        .all(taskId) as Array<{ message_id: string }>
    ).map((row) => row.message_id);
  }

  /**
   * Each user message's inbox row (with its place in the whole queue, so "Queued · k of n" never
   * depends on which messages are loaded) and each lead reply's plan revision box, from facts.
   */
  private attachInbox(taskId: string, messages: TaskMessage[]): ChatItem[] {
    const rows = this.deps.inbox.list(taskId, {
      ids: messages.filter((m) => m.role === "user").map((m) => m.id),
    });
    const queued = rows.some((row) => row.status === "queued") ? this.queuedIds(taskId) : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const assistantIds = messages.filter((m) => m.role === "assistant").map((m) => m.id);
    const replies = this.planReplies(taskId, assistantIds);
    const decisions = this.replyDecisions(taskId, assistantIds);
    const leadAttempts = [
      ...new Set(
        messages.flatMap((message) =>
          message.role === "assistant" &&
          message.attemptId &&
          (message.agentName === "Lead" ||
            message.agentName === "Lead · Supervisor" ||
            decisions.has(message.id))
            ? [message.attemptId]
            : [],
        ),
      ),
    ];
    const leadModels = this.leadModels(taskId, leadAttempts);
    const interactionOf = (message: TaskMessage): { interaction?: Interaction } => {
      const id = message.kind === "permission" ? message.payload.interactionId : undefined;
      const interaction = typeof id === "string" ? this.deps.interaction?.(id) : null;
      return interaction ? { interaction } : {};
    };
    return messages.map((message) => {
      const inbox = byId.get(message.id);
      const planReply = replies.get(message.id);
      const leadDecisionId = decisions.get(message.id);
      const position = queued.indexOf(message.id);
      const leadModel =
        message.role === "assistant" && message.attemptId
          ? leadModels.get(message.attemptId)
          : undefined;
      return {
        ...message,
        ...(inbox
          ? {
              inbox:
                inbox.status === "queued" && position >= 0
                  ? { ...inbox, queue: { position: position + 1, total: queued.length } }
                  : inbox,
            }
          : {}),
        ...(planReply ? { planReply } : {}),
        ...(leadDecisionId ? { leadDecisionId } : {}),
        ...(leadModel ? { leadModel } : {}),
        ...interactionOf(message),
      };
    });
  }

  private leadModels(
    taskId: string,
    attemptIds: string[],
  ): Map<string, NonNullable<ChatItem["leadModel"]>> {
    if (!attemptIds.length) return new Map();
    const rows = this.db
      .prepare(
        `SELECT id, runtime, model FROM attempts
       WHERE task_id = ? AND id IN (${attemptIds.map(() => "?").join(", ")})`,
      )
      .all(taskId, ...attemptIds) as Array<Pick<Attempt, "id" | "runtime" | "model">>;
    return new Map(rows.map(({ id, runtime, model }) => [id, { runtime, model }]));
  }

  /** Which decision each of `ids` is the reply of (index `orchestration_journal_decision_reply`). */
  private replyDecisions(taskId: string, ids: string[]): Map<string, string> {
    if (!ids.length) return new Map();
    const rows = this.db
      .prepare(
        `SELECT json_extract(payload_json, '$.transcriptId') AS reply, source_id FROM orchestration_journal
         WHERE task_id = ? AND kind = 'decision_accepted' AND schema_version > 0
           AND json_extract(payload_json, '$.transcriptId') IN (${ids.map(() => "?").join(", ")})`,
      )
      .all(taskId, ...ids) as Array<{ reply: string; source_id: string }>;
    return new Map(rows.map((row) => [row.reply, row.source_id]));
  }

  /**
   * Plan revisions with the text of the message that asked for each (by id, one indexed read per
   * revision), so "because you asked" never depends on which Chat pages are loaded.
   */
  planRevisionsWithAsked<R extends { messageIds?: string[] }>(
    taskId: string,
    revisions: R[],
  ): Array<R & { askedText?: string }> {
    const text = this.db.prepare("SELECT text FROM task_messages WHERE id = ? AND task_id = ?");
    return revisions.map((revision) => {
      const id = revision.messageIds?.[0];
      const row = id ? (text.get(id, taskId) as { text: string } | undefined) : undefined;
      return row ? { ...revision, askedText: row.text } : revision;
    });
  }

  /**
   * Lead replies that answered with a plan revision (`message_answered` facts whose transcript is
   * the reply; index `orchestration_journal_answer_reply`), with the steps that revision added.
   */
  private planReplies(taskId: string, ids: string[]): Map<string, ChatPlanReply> {
    const out = new Map<string, ChatPlanReply>();
    if (!ids.length) return out;
    const rows = this.db
      .prepare(
        `SELECT json_extract(payload_json, '$.transcriptId') AS reply, payload_json FROM orchestration_journal
         WHERE task_id = ? AND kind = 'message_answered' AND schema_version > 0
           AND json_extract(payload_json, '$.transcriptId') IN (${ids.map(() => "?").join(", ")})
         ORDER BY id`,
      )
      .all(taskId, ...ids) as Array<{ reply: string; payload_json: string }>;
    if (!rows.length) return out;
    const revisions = planRevisionHistory(this.db, taskId);
    for (const row of rows) {
      const fact = TaskFactSchema.parse(JSON.parse(row.payload_json));
      if (fact.kind !== "message_answered") continue;
      const revision = fact.answer.kind === "plan" ? fact.answer.revision : undefined;
      if (!revision) continue;
      const before = new Set(revisions[revision - 2]?.steps.map(({ id }) => id));
      const added = (revisions[revision - 1]?.steps ?? []).flatMap((step, index) =>
        before.has(step.id) ? [] : [{ id: step.id, number: index + 1, title: step.title }],
      );
      out.set(row.reply, { revision, added });
    }
    return out;
  }

  chat(
    taskId: string,
    q: { before?: string; after?: string; around?: string; limit?: number },
  ): HistoryPage<ChatItem> {
    const limit = pageLimit(q.limit);
    if (q.around !== undefined) {
      const located = this.locate(taskId, q.around, limit);
      if (!located) throw new HarnessError("NOT_FOUND", "Message not found.");
      const page = this.chat(taskId, { before: located.cursor, limit });
      const newerCount = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ? AND ${CHAT_VISIBLE} AND seq >= ?`,
        )
        .get(taskId, Number(located.cursor)) as { n: number };
      return { ...page, newerCount: Number(newerCount.n) };
    }
    return this.deps.database.read(() => {
      const mark = this.watermark(taskId);
      if (q.after !== undefined)
        return this.chatAfter(taskId, parseWatermark(q.after), mark, limit);
      const before = q.before === undefined ? null : parseCursor(q.before);
      const rows = this.db
        .prepare(
          `SELECT * FROM task_messages WHERE task_id = ? AND ${CHAT_VISIBLE}${before === null ? "" : " AND seq < ?"} ORDER BY seq DESC LIMIT ?`,
        )
        .all(
          ...(before === null ? [taskId] : [taskId, before]),
          limit + 1,
        ) as unknown as MessageRow[];
      const page = rows.slice(0, limit).map(mapMessage);
      return {
        items: this.attachInbox(taskId, page),
        olderCursor: rows.length > limit ? String(page.at(-1)!.seq) : null,
        watermark: formatWatermark(mark),
        complete: true,
      };
    });
  }

  /**
   * Messages changed since `from` (text streamed, status, or their inbox annotation), oldest first,
   * up to the watermark read now. Incomplete when either source had more than `limit`: the
   * returned watermark is then how far this page got, to continue from.
   */
  private chatAfter(
    taskId: string,
    from: Watermark,
    upper: Watermark,
    limit: number,
  ): HistoryPage<ChatItem> {
    const changed = this.db
      .prepare(
        `SELECT * FROM task_messages WHERE task_id = ? AND ${CHAT_VISIBLE} AND change_seq > ? AND change_seq <= ? ORDER BY change_seq LIMIT ?`,
      )
      .all(taskId, from.change, upper.change, limit + 1) as unknown as Array<
      MessageRow & { change_seq: number }
    >;
    const facts = this.factRows(
      taskId,
      INBOX_KINDS,
      { above: from.journal, upTo: upper.journal },
      limit + 1,
      "asc",
    );
    const messagesFull = changed.length > limit;
    const factsFull = facts.length > limit;
    const usedMessages = changed.slice(0, limit);
    const usedFacts = facts.slice(0, limit);
    const reached: Watermark = {
      change: messagesFull ? Number(usedMessages.at(-1)!.change_seq) : upper.change,
      journal: factsFull ? usedFacts.at(-1)!.id : upper.journal,
    };
    const byId = new Map(usedMessages.map((row) => [row.id, mapMessage(row)]));
    const annotated = new Set<string>();
    for (const { fact } of usedFacts)
      for (const id of "messageIds" in fact
        ? fact.messageIds
        : "messageId" in fact
          ? [fact.messageId]
          : [])
        if (!byId.has(id)) annotated.add(id);
    // A claim or answer moves every queued message's place in the queue: re-send them all.
    if (usedFacts.length)
      for (const id of this.queuedIds(taskId)) if (!byId.has(id)) annotated.add(id);
    if (annotated.size) {
      const ids = [...annotated];
      const rows = this.db
        .prepare(
          `SELECT * FROM task_messages WHERE task_id = ? AND ${CHAT_VISIBLE} AND id IN (${ids.map(() => "?").join(", ")})`,
        )
        .all(taskId, ...ids) as unknown as MessageRow[];
      for (const row of rows) byId.set(row.id, mapMessage(row));
    }
    const items = [...byId.values()].sort((a, b) => a.seq - b.seq);
    return {
      items: this.attachInbox(taskId, items),
      olderCursor: null,
      watermark: formatWatermark(reached),
      complete: !messagesFull && !factsFull,
    };
  }

  /**
   * The `before` cursor of the Chat page that holds `messageId`, with the target in the page's
   * older half: an indexed lookup of the message and at most limit/2 newer seqs.
   */
  locate(taskId: string, messageId: string, limit = PAGE_DEFAULT): { cursor: string } | null {
    const target = this.db
      .prepare(`SELECT seq FROM task_messages WHERE id = ? AND task_id = ? AND ${CHAT_VISIBLE}`)
      .get(messageId, taskId) as { seq: number } | undefined;
    if (!target) return null;
    const newer = Math.max(1, Math.floor(pageLimit(limit) / 2));
    const top = this.db
      .prepare(
        `SELECT MAX(seq) AS seq FROM (SELECT seq FROM task_messages WHERE task_id = ? AND ${CHAT_VISIBLE} AND seq >= ? ORDER BY seq LIMIT ?)`,
      )
      .get(taskId, target.seq, newer) as { seq: number };
    return { cursor: String(Number(top.seq) + 1) };
  }

  // ---------------------------------------------------------------- Task page lists

  /** SQL of a decisions or check-runs page below a cursor (newest first), for query-plan tests. */
  listSql(name: "decisions" | "checks"): string {
    return keyedSql(LIST_TABLES[name], true).page;
  }

  /**
   * One page of a task page list, newest first, each entry with its place in the list's order
   * (`n`, 1-based for decisions and checks, the array index for the workflow's lists).
   * `before` is the previous page's `olderCursor`; `after` (catch-up) re-reads the newest page,
   * where entries change (a pending decision, a running helper).
   */
  list(
    taskId: string,
    name: TaskListName,
    q: { before?: string; after?: string; limit?: number; ids?: string[] },
  ): HistoryPage<ListEntry<unknown>> {
    const limit = pageLimit(q.limit);
    const before = q.after !== undefined ? undefined : q.before;
    return this.deps.database.read(() => {
      const page =
        name === "decisions"
          ? this.decisionPage(taskId, before, limit)
          : name === "checks"
            ? this.checkPage(taskId, before, limit)
            : this.workflowPage(taskId, name, before, limit);
      // Catch-up also re-reads the loaded entries the page still shows open (a pending decision,
      // a waiting or running helper) by key, wherever they are: at most LIST_REREAD_MAX.
      if (q.after !== undefined && q.ids?.length) {
        const have = new Set(page.items.map((entry) => listKey(name, entry.value)));
        const wanted = q.ids.slice(0, LIST_REREAD_MAX).filter((id) => !have.has(id));
        page.items.push(...this.listEntriesById(taskId, name, wanted));
      }
      return { ...page, watermark: "0", complete: true };
    });
  }

  /** Entries of a list by key, with their place (decisions and helpers change; others never do). */
  private listEntriesById(taskId: string, name: TaskListName, ids: string[]): ListEntry<unknown>[] {
    if (!ids.length) return [];
    if (name === "helpers") {
      const helpers = this.deps.workflow(taskId)?.helpers ?? [];
      return helpers.flatMap((question, index) =>
        ids.includes(question.id) ? [{ n: index, value: question }] : [],
      );
    }
    if (name !== "decisions") return [];
    const rows = this.db
      .prepare(
        `SELECT d.rowid AS rid, d.decision_id, d.approval, d.revision, d.created_at,
           (SELECT COUNT(*) FROM orchestration_decisions e WHERE e.task_id = d.task_id
              AND (e.revision < d.revision OR (e.revision = d.revision AND e.rowid <= d.rowid))) AS number
         FROM orchestration_decisions d WHERE d.task_id = ? AND d.decision_id IN (SELECT value FROM json_each(?))`,
      )
      .all(taskId, JSON.stringify(ids)) as Array<{
      decision_id: string;
      approval: string;
      revision: number;
      created_at: string;
      number: number;
    }>;
    const bodies = decisionBodies(
      this.db,
      taskId,
      rows.map((row) => row.decision_id),
    );
    return rows.map((row) => ({
      n: Number(row.number),
      value: {
        decision: bodies.get(row.decision_id) as LeadDecision,
        approval: row.approval,
        revision: row.revision,
        createdAt: row.created_at,
        number: Number(row.number),
      },
    }));
  }

  /** Rows of a (key, rowid)-ordered table below a "key|rowid" cursor, numbered by position. */
  private keyedPage<R extends { rid: number }>(
    table: ListTable,
    taskId: string,
    before: string | undefined,
    limit: number,
    keyOf: (row: R) => string | number,
  ): { rows: R[]; numbers: number[]; olderCursor: string | null } {
    let cursor: { key: string; rid: number } | null = null;
    if (before !== undefined) {
      const split = before.lastIndexOf("|");
      const rid = Number(before.slice(split + 1));
      if (split < 0 || !Number.isInteger(rid))
        throw new HarnessError("VALIDATION_ERROR", "Invalid cursor.");
      cursor = { key: before.slice(0, split), rid };
    }
    const sql = keyedSql(table, cursor !== null);
    const args: Array<string | number> = cursor
      ? [taskId, cursor.key, cursor.key, cursor.rid]
      : [taskId];
    const rows = this.db.prepare(sql.page).all(...args, limit + 1) as unknown as R[];
    const count = this.db.prepare(sql.count).get(...args) as { n: number };
    const used = rows.slice(0, limit);
    const total = Number(count.n);
    const last = used.at(-1);
    return {
      rows: used,
      numbers: used.map((_, index) => total - index),
      olderCursor: rows.length > limit && last ? `${keyOf(last)}|${last.rid}` : null,
    };
  }

  private decisionPage(taskId: string, before: string | undefined, limit: number) {
    type Row = {
      rid: number;
      decision_id: string;
      approval: string;
      revision: number;
      created_at: string;
    };
    if (before !== undefined && !/^\d+\|\d+$/.test(before))
      throw new HarnessError("VALIDATION_ERROR", "Invalid cursor.");
    const { rows, numbers, olderCursor } = this.keyedPage<Row>(
      LIST_TABLES.decisions,
      taskId,
      before,
      limit,
      (row) => row.revision,
    );
    const bodies = decisionBodies(
      this.db,
      taskId,
      rows.map((row) => row.decision_id),
    );
    return {
      items: rows.map((row, index) => ({
        n: numbers[index]!,
        value: {
          decision: bodies.get(row.decision_id) as LeadDecision,
          approval: row.approval,
          revision: row.revision,
          createdAt: row.created_at,
          number: numbers[index]!,
        },
      })),
      olderCursor,
    };
  }

  private checkPage(taskId: string, before: string | undefined, limit: number) {
    const { rows, numbers, olderCursor } = this.keyedPage<VerificationRow & { rid: number }>(
      LIST_TABLES.checks,
      taskId,
      before,
      limit,
      (row) => row.started_at,
    );
    return {
      items: rows.map((row, index) => ({ n: numbers[index]!, value: mapVerification(row) })),
      olderCursor,
    };
  }

  /** Helpers and plan revisions live in the workflow's state: pages of its arrays. */
  private workflowPage(
    taskId: string,
    name: "helpers" | "plan-revisions",
    before: string | undefined,
    limit: number,
  ) {
    const workflow = this.deps.workflow(taskId);
    // Plan revisions are read from their facts (their one owner).
    const revisions =
      name === "plan-revisions" && workflow ? planRevisionHistory(this.db, taskId) : [];
    const list: unknown[] = (name === "helpers" ? workflow?.helpers : revisions) ?? [];
    const end = before === undefined ? list.length : Math.min(list.length, parseCursor(before));
    const start = Math.max(0, end - limit);
    const indexes = Array.from({ length: end - start }, (_, i) => end - 1 - i);
    const withAsked =
      name === "plan-revisions"
        ? this.planRevisionsWithAsked(
            taskId,
            indexes.map((index) => revisions[index]!),
          )
        : [];
    return {
      items: indexes.map((index, i) => {
        if (name === "helpers") return { n: index, value: list[index] };
        const previous = new Set(revisions[index - 1]?.steps.map((entry) => entry.id) ?? []);
        return {
          n: index,
          value: {
            ...withAsked[i]!,
            addedStepIds: revisions[index]!.steps.map((entry) => entry.id).filter(
              (id) => !previous.has(id),
            ),
          },
        };
      }),
      olderCursor: start > 0 ? String(start) : null,
    };
  }

  // ---------------------------------------------------------------- What happened

  /**
   * One kind's visible facts, with their display time and number of rows (`weight`).
   * Older pages use display order. Catch-up consumes facts by journal ID.
   */
  private branch(
    kind: string,
    page: { mode: "older"; before: boolean } | { mode: "catch-up" },
  ): string {
    let weight = "1";
    let from = "orchestration_journal j";
    let join = "";
    let where = "";
    let at = "j.created_at";
    const rank = timelineLifecycleRank(kind);
    switch (kind) {
      case "decision_accepted":
        // A reply decision is a row only with the reply that answered your message; any other
        // decision also gets the reply's own row unless the reply revised the plan.
        // The reply is the decision's transcript row when `message_answered` facts name both
        // (index `orchestration_journal_answer_reply`); a revision on any answer revised the plan.
        {
          const answers = (extra: string) =>
            `EXISTS (SELECT 1 FROM orchestration_journal a WHERE a.task_id = j.task_id
              AND json_extract(a.payload_json, '$.transcriptId') = m.id AND a.kind = 'message_answered'
              AND a.schema_version > 0 AND json_extract(a.payload_json, '$.answer.decisionId') = j.source_id${extra})`;
          weight = `CASE WHEN m.id IS NULL OR NOT ${answers("")} THEN (CASE WHEN json_extract(j.payload_json, '$.action') = 'reply' THEN 0 ELSE 1 END)
          WHEN ${answers(" AND json_type(a.payload_json, '$.answer.revision') IN ('integer', 'real')")} OR json_extract(j.payload_json, '$.action') = 'reply' THEN 1 ELSE 2 END`;
        }
        join = ` LEFT JOIN task_messages m ON m.id = json_extract(j.payload_json, '$.transcriptId')`;
        where = ` AND EXISTS (SELECT 1 FROM orchestration_decisions d WHERE d.task_id = j.task_id AND d.decision_id = j.source_id) AND weight > 0`;
        break;
      case "worker_started":
      case "worker_reported":
        if (page.mode === "older") {
          // Look up each current attempt directly. The assignment owns its display times.
          from = "json_each(?) a CROSS JOIN orchestration_journal j";
          where = " AND j.source_id = json_extract(a.value, '$.id')";
          at =
            kind === "worker_started"
              ? "json_extract(a.value, '$.start')"
              : "json_extract(a.value, '$.report')";
          where += ` AND ${at} IS NOT NULL`;
        } else {
          where = " AND j.source_id IN (SELECT value FROM json_each(?))";
        }
        break;
      case "worker_attempt_ended":
        weight = "0";
        where = " AND j.source_id IN (SELECT value FROM json_each(?))";
        break;
      case "helper_asked":
        // One row per question group, anchored at the group's first question.
        where = " AND json_extract(j.payload_json, '$.opensGroup') = 1";
        break;
      case "check_run":
        where = " AND EXISTS (SELECT 1 FROM verification_runs v WHERE v.id = j.source_id)";
        break;
      case "message_posted":
        where =
          " AND EXISTS (SELECT 1 FROM task_messages p WHERE p.id = j.source_id AND trim(p.text) <> '')";
        break;
    }
    const range =
      page.mode === "catch-up"
        ? " AND j.id > ? AND j.id <= ?"
        : page.before
          ? ` AND (${at}, ${rank}, j.id) < (?, ?, ?)`
          : "";
    const order = page.mode === "catch-up" ? "j.id ASC" : `${at} DESC, j.id DESC`;
    return `SELECT * FROM (SELECT j.id, ${at} AS created_at, ${rank} AS lifecycle_rank, j.payload_json, ${weight} AS weight FROM ${from}${join} WHERE j.task_id = ? AND j.kind = '${kind}' AND j.schema_version > 0${range}${where} ORDER BY ${order} LIMIT ?)`;
  }

  /** SQL of a timeline page read (newest first, below a cursor), for query-plan tests. */
  timelineSql(before = true): string {
    return `${TIMELINE_KINDS.map((kind) => this.branch(kind, { mode: "older", before })).join(" UNION ALL ")} ORDER BY created_at DESC, lifecycle_rank DESC, id DESC LIMIT ?`;
  }

  /** Visible "What happened" facts in a range, with the rows each makes. */
  private visible(
    taskId: string,
    workflow: WorkflowState,
    range: { before?: TimelineCursor } | { above: number; upTo: number },
    limit: number,
  ): Visible[] {
    const workers = workflow.workers.filter(({ attemptId }) => attemptId);
    let sql: string;
    let params: Array<string | number>;
    if ("above" in range) {
      const attempts = JSON.stringify(workers.map(({ attemptId }) => attemptId));
      sql = `${TIMELINE_CATCH_UP_KINDS.map((kind) => this.branch(kind, { mode: "catch-up" })).join(" UNION ALL ")} ORDER BY id ASC LIMIT ?`;
      params = TIMELINE_CATCH_UP_KINDS.flatMap((kind) => [
        taskId,
        range.above,
        range.upTo,
        ...(kind === "worker_started" ||
        kind === "worker_reported" ||
        kind === "worker_attempt_ended"
          ? [attempts]
          : []),
        limit,
      ]);
    } else {
      const { before } = range;
      const attempts = JSON.stringify(
        workers.map(({ attemptId, dispatchState, startedAt, finishedAt }) => ({
          id: attemptId,
          start: startedAt,
          report:
            startedAt && !(dispatchState === "running" && !finishedAt)
              ? (finishedAt ?? startedAt)
              : null,
        })),
      );
      sql = this.timelineSql(before !== undefined);
      params = TIMELINE_KINDS.flatMap((kind) => [
        ...(kind === "worker_started" || kind === "worker_reported" ? [attempts] : []),
        taskId,
        ...(before === undefined ? [] : [before.at, before.rank, before.id]),
        limit,
      ]);
    }
    return (
      this.db.prepare(sql).all(...params, limit) as unknown as Array<FactRow & { weight: number }>
    ).map((row) => ({
      id: Number(row.id),
      at: row.created_at,
      fact: TaskFactSchema.parse(JSON.parse(row.payload_json)),
      weight: Number(row.weight),
    }));
  }

  private oneFact(taskId: string, kind: TaskFact["kind"], sourceId: string): Visible | null {
    const row = this.db
      .prepare(
        "SELECT id, created_at, payload_json FROM orchestration_journal WHERE task_id = ? AND kind = ? AND source_id = ?",
      )
      .get(taskId, kind, sourceId) as FactRow | undefined;
    return row
      ? {
          id: Number(row.id),
          at: row.created_at,
          fact: TaskFactSchema.parse(JSON.parse(row.payload_json)),
          weight: 1,
        }
      : null;
  }

  private decisionRow(taskId: string, decisionId: string) {
    const row = this.db
      .prepare(
        "SELECT created_at, revision FROM orchestration_decisions WHERE task_id = ? AND decision_id = ?",
      )
      .get(taskId, decisionId) as { created_at: string; revision: number } | undefined;
    return row
      ? {
          decision: LeadDecisionSchema.parse(
            decisionBody(this.db, taskId, decisionId),
          ) as LeadDecision,
          createdAt: row.created_at,
          revision: Number(row.revision),
        }
      : null;
  }

  /**
   * Rows already shown whose label a newer fact changes, by row key: another question in a
   * helper group, a decision on a worker's result, a newer final completion.
   */
  private changedBy(taskId: string, workflow: WorkflowState, entry: Visible): string[] {
    const { fact } = entry;
    if (fact.kind === "helper_asked" && !fact.opensGroup) return [`helper:${fact.groupKey}`];
    if (fact.kind === "worker_attempt_ended") return [`assignment:${fact.workerId}`];
    if (fact.kind !== "decision_accepted") return [];
    const command = this.decisionRow(taskId, fact.decisionId);
    if (!command) return [];
    const keys: string[] = [];
    const assignmentId = command.decision.assignmentId;
    const worker = assignmentId
      ? workflow.workers.find((entry) => entry.input.id === assignmentId)
      : undefined;
    if (worker?.attemptId && this.oneFact(taskId, "worker_reported", worker.attemptId))
      keys.push(`assignment:${worker.input.id}`);
    if (command.decision.action === "propose_complete") {
      const previous = latestCompleteDecision(this.db, taskId, command.revision);
      if (previous) keys.push(`decision:${previous}`);
    }
    return keys;
  }

  /** The fact a row key is anchored at (for re-sending a changed row). */
  private anchorOf(taskId: string, workflow: WorkflowState, key: string): Visible | null {
    const [kind, ...rest] = key.split(":");
    const id = rest.join(":");
    if (kind === "helper") {
      const first = workflow.helpers.find((question) => helperGroupKey(question) === id);
      return first ? this.oneFact(taskId, "helper_asked", first.id) : null;
    }
    if (kind === "assignment") {
      const attempt = workflow.workers.find((worker) => worker.input.id === id)?.attemptId;
      return attempt ? this.oneFact(taskId, "worker_reported", attempt) : null;
    }
    if (kind === "decision") return this.oneFact(taskId, "decision_accepted", id);
    return null;
  }

  timeline(
    taskId: string,
    q: { before?: string; after?: string; limit?: number },
  ): HistoryPage<TimelineItem> {
    // A decision with its reply is two rows that share one cursor: a page holds at least two.
    const limit = Math.max(2, pageLimit(q.limit));
    return this.deps.database.read(() => {
      const mark = this.watermark(taskId);
      const workflow = this.deps.workflow(taskId);
      if (!workflow)
        return { items: [], olderCursor: null, watermark: formatWatermark(mark), complete: true };
      if (q.after !== undefined)
        return this.timelineAfter(taskId, workflow, parseWatermark(q.after), mark, limit);
      const before = q.before === undefined ? undefined : parseTimelineCursor(q.before);
      const facts = this.visible(taskId, workflow, { before }, limit + 1);
      const taken: Visible[] = [];
      let rows = 0;
      for (const entry of facts) {
        if (rows + entry.weight > limit) break;
        taken.push(entry);
        rows += entry.weight;
      }
      const more = taken.length < facts.length;
      const oldest = taken.at(-1);
      return {
        items: this.build(taskId, workflow, taken).sort((a, b) => compareTimelinePosition(b, a)),
        olderCursor:
          more && oldest
            ? `${oldest.at}|${timelineLifecycleRank(oldest.fact.kind)}|${oldest.id}`
            : null,
        watermark: formatWatermark(mark),
        complete: true,
      };
    });
  }

  /**
   * New rows since `from`, oldest first, plus rows already shown whose label changed, re-sent
   * under their row key (the client replaces by key). At most `limit` rows; when more changed,
   * `complete` is false and the watermark says how far this page got.
   */
  private timelineAfter(
    taskId: string,
    workflow: WorkflowState,
    from: Watermark,
    upper: Watermark,
    limit: number,
  ): HistoryPage<TimelineItem> {
    const range = { above: from.journal, upTo: upper.journal };
    const visible = this.visible(taskId, workflow, range, limit + 1);
    const asked = (
      this.db
        .prepare(
          `SELECT id, created_at, payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'helper_asked'
           AND schema_version > 0 AND id > ? AND id <= ? AND json_extract(payload_json, '$.opensGroup') IS NULL
           ORDER BY id LIMIT ?`,
        )
        .all(taskId, range.above, range.upTo, limit + 1) as unknown as FactRow[]
    ).map((row) => ({
      id: Number(row.id),
      at: row.created_at,
      fact: TaskFactSchema.parse(JSON.parse(row.payload_json)),
      weight: 0,
    }));
    let boundary = Number.POSITIVE_INFINITY;
    if (visible.length > limit) boundary = Math.min(boundary, visible[limit]!.id);
    if (asked.length > limit) boundary = Math.min(boundary, asked[limit]!.id);
    const events = [...visible, ...asked]
      .filter((entry) => entry.id < boundary)
      .sort((a, b) => a.id - b.id);
    const taken: Visible[] = [];
    const changed = new Set<string>();
    let rows = 0;
    let reached = from.journal;
    let stopped = false;
    for (const entry of events) {
      const fresh = this.changedBy(taskId, workflow, entry).filter((key) => !changed.has(key));
      const cost = entry.weight + fresh.length;
      if (rows + cost > limit) {
        stopped = true;
        break;
      }
      rows += cost;
      if (entry.weight) taken.push(entry);
      for (const key of fresh) changed.add(key);
      reached = entry.id;
    }
    const complete = !stopped && boundary === Number.POSITIVE_INFINITY;
    return {
      items: this.build(taskId, workflow, taken, changed).sort(compareTimelinePosition),
      olderCursor: null,
      watermark: formatWatermark(complete ? upper : { journal: reached, change: upper.change }),
      complete,
    };
  }

  /**
   * The rows of a page's facts (and of the changed row keys), labelled from facts wherever a fact
   * records it: group members, answers, attempt numbers, step numbers. Text a fact does not
   * carry (a report's words, an agent's name) comes from the record the fact names.
   */
  private build(
    taskId: string,
    workflow: WorkflowState,
    page: Visible[],
    changed: Set<string> = new Set(),
  ): TimelineItem[] {
    const db = this.db;
    const facts = new Map(page.map((entry) => [entry.id, entry]));
    for (const key of changed) {
      const anchor = this.anchorOf(taskId, workflow, key);
      if (anchor) facts.set(anchor.id, anchor);
    }
    const keys = new Map<string, number>();
    const decisions: TimelineInput["decisions"] = [];
    const permissionChanges: PermissionChange[] = [];
    const fallbackFacts: NonNullable<TimelineInput["fallbackFacts"]> = [];
    const messages = new Map<string, TaskMessage>();
    const runs: VerificationRun[] = [];
    const answered: HelperQuestion[] = [];
    const groupAnchors: Array<{ key: string; id: number }> = [];
    const workers = new Set<string>();
    let decisionSummary: TimelineInput["decisionSummary"] = null;
    const replies: NonNullable<TimelineInput["replies"]> = [];
    // The answers a reply carried (index `orchestration_journal_answer_reply`).
    const answersOf = db.prepare(
      `SELECT json_extract(payload_json, '$.answer.revision') AS revision FROM orchestration_journal
       WHERE task_id = ? AND kind = 'message_answered' AND schema_version > 0
         AND json_extract(payload_json, '$.transcriptId') = ?
         AND json_extract(payload_json, '$.answer.decisionId') = ?
       ORDER BY id`,
    );
    let hasComplete = false;
    const message = (id: string) => {
      const row = db.prepare("SELECT * FROM task_messages WHERE id = ?").get(id) as
        | MessageRow
        | undefined;
      return row ? mapMessage(row) : null;
    };
    const question = (id: string) => workflow.helpers.find((entry) => entry.id === id);
    for (const { id, at, fact } of facts.values()) {
      switch (fact.kind) {
        case "permission_changed": {
          // The fact's journal row is the change: waiting questions it answered point at its id.
          const row = db
            .prepare(
              "SELECT COUNT(*) AS allowed FROM interactions WHERE task_id = ? AND json_extract(reply_json, '$.permissionChange') = ?",
            )
            .get(taskId, id) as { allowed: number };
          const when = at;
          permissionChanges.push({
            id,
            from: fact.from,
            to: fact.to,
            at: when,
            allowed: Number(row.allowed),
          });
          keys.set(`permission:${when}`, id);
          break;
        }
        case "decision_accepted": {
          const command = this.decisionRow(taskId, fact.decisionId);
          if (!command) break;
          decisions.push({ decision: command.decision, createdAt: command.createdAt });
          if (command.decision.action === "propose_complete") hasComplete = true;
          if (fact.transcriptId) {
            const reply = message(fact.transcriptId);
            if (reply) messages.set(reply.id, reply);
            const answers = answersOf.all(taskId, fact.transcriptId, fact.decisionId) as Array<{
              revision: number | null;
            }>;
            if (reply && answers.length) {
              const revision = answers.find(
                (answer) => typeof answer.revision === "number",
              )?.revision;
              replies.push({
                decisionId: fact.decisionId,
                messageId: reply.id,
                ...(typeof revision === "number" ? { revision } : {}),
              });
            }
          }
          keys.set(`decision:${fact.decisionId}`, id);
          keys.set(`reply:${fact.decisionId}`, id);
          break;
        }
        case "decision_summary":
          decisionSummary = { action: fact.action, reason: fact.reason, at: fact.at };
          keys.set("decision:last", id);
          break;
        case "worker_start_failed":
          workers.add(fact.assignmentId);
          keys.set(`start-failure:${fact.assignmentId}:${fact.at}`, id);
          break;
        case "lead_agent_changed":
        case "worker_switched":
        case "worker_fallback_exhausted":
          fallbackFacts.push(fact);
          keys.set(factSourceId(fact), id);
          break;
        case "worker_started":
        case "worker_reported":
          workers.add(fact.workerId);
          keys.set(
            `${fact.kind === "worker_started" ? "assignment-start" : "assignment"}:${fact.workerId}`,
            id,
          );
          break;
        case "helper_asked":
          groupAnchors.push({ key: fact.groupKey, id });
          keys.set(`helper:${fact.groupKey}`, id);
          break;
        case "helper_answered": {
          const asked = question(fact.questionId);
          if (!asked) break;
          answered.push({
            ...asked,
            status: fact.status,
            endedAt: asked.endedAt ?? at,
            answer:
              fact.answer !== undefined && fact.confidence
                ? {
                    status: fact.status,
                    answer: fact.answer,
                    sources: asked.answer?.sources ?? [],
                    confidence: fact.confidence as "high",
                  }
                : null,
          });
          keys.set(`helper-answer:${fact.questionId}`, id);
          break;
        }
        case "check_run": {
          const run = this.deps.verification.getVerification(fact.runId);
          if (run) runs.push(run);
          keys.set(`run:${fact.runId}`, id);
          break;
        }
        case "message_posted": {
          const posted = message(fact.messageId);
          if (posted) messages.set(posted.id, posted);
          keys.set(`message:${fact.messageId}`, id);
          break;
        }
      }
    }
    if (!keys.size) return [];
    // Question groups: their members are the group's helper_asked facts.
    const groups: HelperGroup[] = [];
    const members = db.prepare(GROUP_MEMBERS_SQL);
    const earlierLead = db.prepare(EARLIER_LEAD_GROUP_SQL);
    for (const anchor of groupAnchors) {
      const questions = (
        members.all(taskId, anchor.key) as Array<{ payload_json: string }>
      ).flatMap((row) => {
        const asked = question((JSON.parse(row.payload_json) as { questionId: string }).questionId);
        return asked ? [asked] : [];
      });
      const group = helperGroups(questions)[0];
      if (!group) continue;
      group.more = group.asker === "lead" && Boolean(earlierLead.get(taskId, anchor.id));
      groups.push(group);
    }
    // Attempt numbers: 1 + the workers at the same step whose first attempt started earlier.
    const attemptNumber = new Map<string, number>();
    const firstStart = db.prepare(FIRST_START_SQL);
    const earlierAtStep = db.prepare(EARLIER_AT_STEP_SQL);
    const assignments = workflow.workers.filter((worker) => workers.has(worker.input.id));
    for (const worker of assignments) {
      const stepId = worker.input.stepIds?.[0];
      if (!stepId) continue;
      const first = firstStart.get(taskId, worker.input.id) as { id: number } | undefined;
      if (!first) continue;
      const earlier = earlierAtStep.get(taskId, stepId, first.id) as { n: number };
      attemptNumber.set(worker.input.id, Number(earlier.n) + 1);
    }
    const run = db
      .prepare("SELECT policy_json FROM orchestration_runs WHERE task_id = ?")
      .get(taskId) as { policy_json: string } | undefined;
    const firstChange = db
      .prepare(
        "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'permission_changed' AND schema_version > 0 ORDER BY id LIMIT 1",
      )
      .get(taskId) as { payload_json: string } | undefined;
    const startingLevel: PermissionLevel = PermissionLevelSchema.catch("ask").parse(
      firstChange
        ? (JSON.parse(firstChange.payload_json) as { from?: string }).from
        : run
          ? (JSON.parse(run.policy_json) as { permissionLevel?: string }).permissionLevel
          : undefined,
    );
    const attemptLevel = new Map<string, PermissionLevel>();
    const levelOf = db.prepare(
      "SELECT permission_level FROM attempts WHERE id = ? AND permission_level IS NOT NULL",
    );
    for (const worker of assignments) {
      if (!worker.attemptId) continue;
      const row = levelOf.get(worker.attemptId) as { permission_level: string } | undefined;
      if (row)
        attemptLevel.set(
          worker.attemptId,
          PermissionLevelSchema.catch("ask").parse(row.permission_level),
        );
    }
    const finalComplete = hasComplete ? latestCompleteDecision(db, taskId) : undefined;
    const ordered = [...messages.values()].sort((a, b) => a.seq - b.seq);
    // The task's first non-empty user message started it (whatever wrote it: task creation
    // writes the prompt without an `initialPrompt` payload), as the Phase 1 page labelled it.
    // Candidates are filtered with JS `trim` (the oracle's whitespace), not SQL `trim`.
    let opening: { id: string } | undefined;
    if (ordered.some((entry) => entry.role === "user"))
      for (const row of db
        .prepare(
          "SELECT id, text FROM task_messages WHERE task_id = ? AND role = 'user' ORDER BY seq",
        )
        .iterate(taskId) as Iterable<{ id: string; text: string }>)
        if (row.text.trim()) {
          opening = row;
          break;
        }
    const rows = timelineRows({
      // A reply's "Updated plan" row reads the revisions from their facts.
      workflow: {
        ...workflow,
        planRevisions: replies.some(({ revision }) => revision !== undefined)
          ? planRevisionHistory(db, taskId)
          : [],
      },
      decisions,
      // All of them: a check run names its worker's step. Only the page's keys become rows.
      assignments: workflow.workers as LeadAssignment[],
      helpers: answered,
      groups,
      attemptNumber,
      fallbackFacts,
      permissionChanges,
      messages: ordered,
      runs,
      agents: this.deps.agents(taskId),
      startingLevel,
      attemptLevel,
      ...(finalComplete ? { finalComplete } : {}),
      ...(opening ? { firstUserMessageId: opening.id } : {}),
      decisionSummary,
      replies,
    });
    const items: TimelineItem[] = [];
    for (const row of rows) {
      const journalId = keys.get(row.id);
      if (journalId === undefined) continue;
      // A worker still at work shows only the live "working" row: a report filed mid-turn is
      // durable history once the worker leaves running (Phase 1 showed no row until then).
      if (row.kind === "worker_reported" && row.tone === "live") continue;
      const stepRefs = stepRefsOf(row.title);
      const at =
        row.kind === "worker_started" || row.kind === "worker_reported"
          ? row.at
          : facts.get(journalId)!.at;
      items.push({ ...row, at, journalId, ...(stepRefs.length ? { stepRefs } : {}) });
    }
    return items;
  }
}

interface Visible {
  id: number;
  at: string;
  fact: TaskFact;
  /** How many rows the fact makes (a decision with its reply makes two). */
  weight: number;
}
