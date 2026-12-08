import type {
  AgentSession,
  AgentSessionState,
  RuntimeName,
  TaskMessage,
  TaskMessageKind,
  TaskMessageRole,
  TaskMessageStatus,
} from "@kith/contracts";
import type { Database } from "./database.js";
import { nowIso, parseJson } from "./database.js";
import { newId } from "./repositories.js";
import { TaskJournal } from "./task-journal.js";

/** Next per-task `task_messages.change_seq`; every insert or update of a message sets it (chat catch-up keys on it). */
const NEXT_CHANGE =
  "(SELECT COALESCE(MAX(m.change_seq), 0) + 1 FROM task_messages m WHERE m.task_id = {t})";

interface SessionRow {
  id: string;
  task_id: string;
  runtime: string;
  model: string | null;
  native_session_id: string | null;
  native_thread_id: string | null;
  state: string;
  created_at: string;
  closed_at: string | null;
  last_activity_at: string;
}

export interface MessageRow {
  seq: number;
  id: string;
  task_id: string;
  session_id: string | null;
  attempt_id: string | null;
  role: string;
  kind: string;
  agent_id: string | null;
  agent_name: string | null;
  text: string;
  reasoning?: string;
  payload_json: string;
  status: string;
  dedupe_key: string | null;
  created_at: string;
  delivered_at: string | null;
}

function mapSession(row: SessionRow): AgentSession {
  return {
    id: row.id,
    taskId: row.task_id,
    runtime: row.runtime as RuntimeName,
    model: row.model,
    nativeSessionId: row.native_session_id,
    nativeThreadId: row.native_thread_id,
    state: row.state as AgentSessionState,
    createdAt: row.created_at,
    closedAt: row.closed_at,
    lastActivityAt: row.last_activity_at,
  };
}

export function mapMessage(row: MessageRow): TaskMessage {
  return {
    seq: row.seq,
    id: row.id,
    taskId: row.task_id,
    sessionId: row.session_id,
    attemptId: row.attempt_id,
    role: row.role as TaskMessageRole,
    kind: row.kind as TaskMessageKind,
    agentId: row.agent_id,
    agentName: row.agent_name,
    text: row.text,
    reasoning: row.reasoning ?? "",
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    status: row.status as TaskMessageStatus,
    dedupeKey: row.dedupe_key,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

export class ConversationRepository {
  constructor(private readonly database: Database) {}

  private get db() {
    return this.database.raw;
  }

  createSession(input: {
    taskId: string;
    runtime: RuntimeName;
    model: string | null;
    nativeSessionId: string | null;
    nativeThreadId: string | null;
    state?: AgentSessionState;
  }): AgentSession {
    const id = newId("ses");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO agent_sessions (id, task_id, runtime, model, native_session_id, native_thread_id,
          state, created_at, last_activity_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.taskId,
        input.runtime,
        input.model,
        input.nativeSessionId,
        input.nativeThreadId,
        input.state ?? "active",
        now,
        now,
      );
    return this.getSession(id)!;
  }

  getSession(id: string): AgentSession | null {
    const row = this.db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id) as
      | SessionRow
      | undefined;
    return row ? mapSession(row) : null;
  }

  listSessions(taskId: string): AgentSession[] {
    return (
      this.db
        .prepare("SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY created_at")
        .all(taskId) as unknown as SessionRow[]
    ).map(mapSession);
  }

  updateSession(
    id: string,
    patch: Partial<{
      nativeSessionId: string | null;
      nativeThreadId: string | null;
      state: AgentSessionState;
      closedAt: string | null;
    }>,
  ): AgentSession {
    const current = this.getSession(id);
    if (!current) throw new Error(`Session ${id} not found`);
    const next = { ...current, ...patch, lastActivityAt: nowIso() };
    this.db
      .prepare(
        `UPDATE agent_sessions SET native_session_id = ?, native_thread_id = ?, state = ?,
          closed_at = ?, last_activity_at = ? WHERE id = ?`,
      )
      .run(
        next.nativeSessionId,
        next.nativeThreadId,
        next.state,
        next.closedAt,
        next.lastActivityAt,
        id,
      );
    return this.getSession(id)!;
  }

  createMessage(input: {
    taskId: string;
    sessionId?: string | null;
    attemptId?: string | null;
    role: TaskMessageRole;
    kind: TaskMessageKind;
    agentId?: string | null;
    agentName?: string | null;
    text?: string;
    reasoning?: string;
    payload?: Record<string, unknown>;
    status?: TaskMessageStatus;
    dedupeKey?: string | null;
  }): TaskMessage {
    if (input.dedupeKey) {
      const existing = this.findMessageByDedupe(input.taskId, input.dedupeKey);
      if (existing) return existing;
    }
    const id = newId("msg");
    try {
      this.db
        .prepare(
          `INSERT INTO task_messages (id, task_id, session_id, attempt_id, role, kind, agent_id,
            agent_name, text, reasoning, payload_json, status, dedupe_key, created_at, change_seq)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, ${NEXT_CHANGE.replace("{t}", "?")})`,
        )
        .run(
          id,
          input.taskId,
          input.sessionId ?? null,
          input.attemptId ?? null,
          input.role,
          input.kind,
          input.agentId ?? null,
          input.agentName ?? null,
          input.text ?? "",
          input.reasoning ?? "",
          JSON.stringify(input.payload ?? {}),
          input.status ?? "delivered",
          input.dedupeKey ?? null,
          nowIso(),
          input.taskId,
        );
    } catch (error) {
      if (input.dedupeKey) {
        const existing = this.findMessageByDedupe(input.taskId, input.dedupeKey);
        if (existing) return existing;
      }
      throw error;
    }
    return this.getMessage(id)!;
  }

  getMessage(id: string): TaskMessage | null {
    const row = this.db.prepare("SELECT * FROM task_messages WHERE id = ?").get(id) as
      | MessageRow
      | undefined;
    return row ? mapMessage(row) : null;
  }

  findMessageByDedupe(taskId: string, dedupeKey: string): TaskMessage | null {
    const row = this.db
      .prepare("SELECT * FROM task_messages WHERE task_id = ? AND dedupe_key = ?")
      .get(taskId, dedupeKey) as MessageRow | undefined;
    return row ? mapMessage(row) : null;
  }

  /**
   * Messages oldest first. With no cursor (`afterSeq` 0): the newest `limit` (it used to return
   * the oldest `limit`, so a long task never showed its newest messages). With a cursor: the next
   * `limit` after it, so reading forward skips nothing. Paged reads use TaskHistoryService.
   */
  listMessages(taskId: string, afterSeq = 0, limit = 1000): TaskMessage[] {
    const sql =
      afterSeq > 0
        ? "SELECT * FROM task_messages WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?"
        : "SELECT * FROM (SELECT * FROM task_messages WHERE task_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?) ORDER BY seq";
    return (this.db.prepare(sql).all(taskId, afterSeq, limit) as unknown as MessageRow[]).map(
      mapMessage,
    );
  }

  /** Every message of the task still streaming (startup recovery finishes them), by status index. */
  listStreaming(taskId: string): TaskMessage[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM task_messages WHERE task_id = ? AND status = 'streaming' ORDER BY seq",
        )
        .all(taskId) as unknown as MessageRow[]
    ).map(mapMessage);
  }

  /**
   * Gives the task's opening prompt (the `task-prompt` transcript row) its durable
   * `message_posted` fact, once the task has a run. Reads first, so a repeat call writes nothing.
   */
  recordOpeningFact(taskId: string): void {
    const row = this.db
      .prepare(
        `SELECT m.id, m.created_at, r.generation, r.revision FROM task_messages m
         JOIN orchestration_runs r ON r.task_id = m.task_id
         WHERE m.task_id = ? AND m.dedupe_key = 'task-prompt'
           AND NOT EXISTS (SELECT 1 FROM orchestration_journal j WHERE j.task_id = m.task_id
             AND j.kind = 'message_posted' AND j.source_id = m.id)`,
      )
      .get(taskId) as
      | { id: string; created_at: string; generation: number; revision: number }
      | undefined;
    if (!row) return;
    this.database.transaction(() =>
      new TaskJournal(this.database).appendOnce(
        taskId,
        Number(row.generation),
        Number(row.revision),
        { kind: "message_posted", v: 1, messageId: row.id, transcriptId: row.id },
        row.created_at,
      ),
    );
  }

  hasMessages(taskId: string): boolean {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM task_messages WHERE task_id = ?")
      .get(taskId) as { count: number };
    return row.count > 0;
  }

  appendMessageReasoning(id: string, delta: string): void {
    this.db
      .prepare(
        `UPDATE task_messages SET reasoning = reasoning || ?, change_seq = ${NEXT_CHANGE.replace("{t}", "task_messages.task_id")} WHERE id = ?`,
      )
      .run(delta, id);
  }

  appendMessageText(id: string, delta: string): TaskMessage | null {
    this.db
      .prepare(
        `UPDATE task_messages SET text = text || ?, change_seq = ${NEXT_CHANGE.replace("{t}", "task_messages.task_id")} WHERE id = ?`,
      )
      .run(delta, id);
    return this.getMessage(id);
  }

  updateMessage(
    id: string,
    patch: Partial<{
      text: string;
      payload: Record<string, unknown>;
      status: TaskMessageStatus;
      sessionId: string | null;
      deliveredAt: string | null;
    }>,
  ): TaskMessage | null {
    const current = this.getMessage(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE task_messages SET text = ?, payload_json = ?, status = ?, session_id = ?, delivered_at = ?,
          change_seq = ${NEXT_CHANGE.replace("{t}", "task_messages.task_id")} WHERE id = ?`,
      )
      .run(
        next.text,
        JSON.stringify(next.payload),
        next.status,
        next.sessionId,
        next.deliveredAt,
        id,
      );
    return this.getMessage(id);
  }

  markDelivered(id: string): TaskMessage | null {
    return this.updateMessage(id, { status: "delivered", deliveredAt: nowIso() });
  }
}
