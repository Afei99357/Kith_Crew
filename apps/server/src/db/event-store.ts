import type { EventEnvelope, EventType } from "@kith/contracts";
import type { Database } from "./database.js";
import { nowIso, parseJson } from "./database.js";

interface EventRow {
  id: number;
  timestamp: string;
  type: string;
  task_id: string | null;
  attempt_id: string | null;
  project_id: string | null;
  payload_json: string;
}

function mapEvent(row: EventRow): EventEnvelope {
  return {
    id: row.id,
    timestamp: row.timestamp,
    type: row.type as EventType,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    projectId: row.project_id,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
  };
}

export interface EventFilters {
  taskId?: string | null;
  projectId?: string | null;
  attemptId?: string | null;
}

export class EventStore {
  private subscribers = new Set<(event: EventEnvelope) => void>();
  /** Writes the durable projections of an event (transcript rows) in the event's own transaction. */
  private projectors = new Set<(event: EventEnvelope) => void>();

  constructor(private readonly database: Database) {}

  /**
   * Register an in-transaction projection: it runs inside `record`, so its rows commit or roll
   * back with the event row. A projector must not throw: the transcript projector logs its error
   * and skips the row, and the business write (and event row) still commits.
   */
  project(projector: (event: EventEnvelope) => void): () => void {
    this.projectors.add(projector);
    return () => this.projectors.delete(projector);
  }

  append(
    type: EventType,
    data: {
      taskId?: string | null;
      attemptId?: string | null;
      projectId?: string | null;
      payload?: Record<string, unknown>;
    } = {},
  ): EventEnvelope {
    // Joins the caller's transaction, if any, and is published only after its outermost COMMIT
    // (nothing on rollback); otherwise the event and its projections commit together, then publish.
    const event = this.database.transaction(() => this.record(type, data));
    this.database.afterCommit(() => this.publish(event));
    return event;
  }

  /** Persist inside the caller's transaction and publish after it commits. */
  record(type: EventType, data: Parameters<EventStore["append"]>[1] = {}): EventEnvelope {
    const timestamp = nowIso();
    const payload = data.payload ?? {};
    const result = this.database.raw
      .prepare(
        "INSERT INTO events (timestamp, type, task_id, attempt_id, project_id, payload_json) VALUES (?,?,?,?,?,?)",
      )
      .run(
        timestamp,
        type,
        data.taskId ?? null,
        data.attemptId ?? null,
        data.projectId ?? null,
        JSON.stringify(payload),
      );
    const event: EventEnvelope = {
      id: Number(result.lastInsertRowid),
      timestamp,
      type,
      taskId: data.taskId ?? null,
      attemptId: data.attemptId ?? null,
      projectId: data.projectId ?? null,
      payload,
    };
    for (const projector of this.projectors) projector(event);
    return event;
  }

  publish(event: EventEnvelope): void {
    for (const subscriber of this.subscribers) {
      try {
        subscriber(event);
      } catch (error) {
        // A broken subscriber must not break event persistence or the other subscribers.
        this.database.log.error("Event subscriber failed", {
          type: event.type,
          taskId: event.taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  listSince(sinceId: number, filters: EventFilters = {}, limit = 1000): EventEnvelope[] {
    const conditions = ["id > ?"];
    const values: any[] = [sinceId];
    if (filters.taskId) {
      conditions.push("task_id = ?");
      values.push(filters.taskId);
    }
    if (filters.projectId) {
      conditions.push("project_id = ?");
      values.push(filters.projectId);
    }
    if (filters.attemptId) {
      conditions.push("attempt_id = ?");
      values.push(filters.attemptId);
    }
    values.push(limit);
    const rows = this.database.raw
      .prepare(`SELECT * FROM events WHERE ${conditions.join(" AND ")} ORDER BY id ASC LIMIT ?`)
      .all(...values) as unknown as EventRow[];
    return rows.map(mapEvent);
  }

  /** A task's newest event of one type, or null. */
  latest(type: EventType, taskId: string): EventEnvelope | null {
    const row = this.database.raw
      .prepare("SELECT * FROM events WHERE type = ? AND task_id = ? ORDER BY id DESC LIMIT 1")
      .get(type, taskId) as unknown as EventRow | undefined;
    return row ? mapEvent(row) : null;
  }

  subscribe(listener: (event: EventEnvelope) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  count(): number {
    return (
      this.database.raw.prepare("SELECT COUNT(*) AS count FROM events").get() as { count: number }
    ).count;
  }

  /** Stored events by kind: agent output, questions and answers, task updates, and the rest. */
  countByKind(): { agentOutput: number; questions: number; tasks: number; other: number } {
    const row = this.database.raw
      .prepare(
        `SELECT
           SUM(type = 'process.output') AS agentOutput,
           SUM(type LIKE 'interaction.%') AS questions,
           SUM(type LIKE 'task.%') AS tasks,
           COUNT(*) AS total
         FROM events`,
      )
      .get() as {
      agentOutput: number | null;
      questions: number | null;
      tasks: number | null;
      total: number;
    };
    const agentOutput = row.agentOutput ?? 0;
    const questions = row.questions ?? 0;
    const tasks = row.tasks ?? 0;
    return { agentOutput, questions, tasks, other: row.total - agentOutput - questions - tasks };
  }

  trim(retain: number): void {
    const row = this.database.raw
      .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events")
      .get() as { id: number };
    const cutoff = row.id - retain;
    if (cutoff <= 0) return;
    this.database.raw.prepare("DELETE FROM events WHERE id <= ?").run(cutoff);
  }
}

export class BoundedEventQueue {
  private queue: EventEnvelope[] = [];
  private dropped = 0;

  constructor(
    private readonly maxSize: number,
    private readonly onDrop: (count: number) => void = () => {},
  ) {}

  push(event: EventEnvelope): void {
    if (this.queue.length >= this.maxSize) {
      this.queue.shift();
      this.dropped += 1;
      if (this.dropped === 1) this.onDrop(1);
    }
    this.queue.push(event);
  }

  drain(): EventEnvelope[] {
    const events = this.queue;
    this.queue = [];
    return events;
  }

  get size(): number {
    return this.queue.length;
  }
}
