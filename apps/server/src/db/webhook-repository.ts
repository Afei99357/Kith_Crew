import type {
  WebhookDelivery,
  WebhookKind,
  WebhookLastTest,
  WebhookPreset,
  WebhookProfile,
  WebhookTaskEventType,
} from "@kith/contracts";
import type { Database } from "./database.js";
import { nowIso } from "./database.js";
import { newId } from "./repositories.js";

export interface WebhookRecord {
  id: string;
  projectId: string;
  name: string;
  kind: WebhookKind;
  profile: WebhookProfile;
  preset: WebhookPreset;
  graceSeconds: number;
  urlEncrypted: string;
  secretEncrypted: string | null;
  enabled: boolean;
  paused: boolean;
  events: WebhookTaskEventType[];
  lastTest: WebhookLastTest;
  createdAt: string;
  updatedAt: string;
}

interface WebhookRow {
  id: string;
  project_id: string;
  name: string;
  kind: string;
  profile: string;
  preset: string;
  grace_seconds: number;
  url_encrypted: string;
  secret_encrypted: string | null;
  enabled: number;
  paused: number;
  events_json: string;
  last_test: string;
  created_at: string;
  updated_at: string;
}

interface DeliveryRow {
  id: string;
  webhook_id: string;
  event_id: number;
  event_type: string;
  task_id: string | null;
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  response_status: number | null;
  response_excerpt: string | null;
  last_error: string | null;
  created_at: string;
  finished_at: string | null;
}

function mapWebhook(row: WebhookRow): WebhookRecord {
  let events: WebhookTaskEventType[] = [];
  try {
    events = JSON.parse(row.events_json) as WebhookTaskEventType[];
  } catch {
    events = [];
  }
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    kind: row.kind as WebhookKind,
    profile: row.profile as WebhookProfile,
    preset: row.preset as WebhookPreset,
    graceSeconds: row.grace_seconds,
    urlEncrypted: row.url_encrypted,
    secretEncrypted: row.secret_encrypted,
    enabled: row.enabled === 1,
    paused: row.paused === 1,
    events,
    lastTest: row.last_test as WebhookLastTest,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDelivery(row: DeliveryRow): WebhookDelivery {
  return {
    id: row.id,
    webhookId: row.webhook_id,
    eventId: row.event_id,
    eventType: row.event_type as WebhookDelivery["eventType"],
    taskId: row.task_id,
    status: row.status as WebhookDelivery["status"],
    attempts: row.attempts,
    responseStatus: row.response_status,
    responseExcerpt: row.response_excerpt,
    lastError: row.last_error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

export class WebhookRepository {
  constructor(private readonly database: Database) {}

  private get db() {
    return this.database.raw;
  }

  list(projectId?: string): WebhookRecord[] {
    const rows = projectId
      ? (this.db
          .prepare("SELECT * FROM project_webhooks WHERE project_id = ? ORDER BY created_at")
          .all(projectId) as unknown as WebhookRow[])
      : (this.db
          .prepare("SELECT * FROM project_webhooks ORDER BY created_at")
          .all() as unknown as WebhookRow[]);
    return rows.map(mapWebhook);
  }

  get(id: string): WebhookRecord | null {
    const row = this.db.prepare("SELECT * FROM project_webhooks WHERE id = ?").get(id) as
      | WebhookRow
      | undefined;
    return row ? mapWebhook(row) : null;
  }

  create(input: {
    projectId: string;
    name: string;
    kind: WebhookKind;
    profile: WebhookProfile;
    preset: WebhookPreset;
    graceSeconds: number;
    urlEncrypted: string;
    secretEncrypted: string | null;
    enabled: boolean;
    events: WebhookTaskEventType[];
  }): WebhookRecord {
    const id = newId("whk");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO project_webhooks (id, project_id, name, kind, profile, preset, grace_seconds,
          url_encrypted, secret_encrypted, enabled, paused, events_json, last_test, created_at,
          updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,'none',?,?)`,
      )
      .run(
        id,
        input.projectId,
        input.name,
        input.kind,
        input.profile,
        input.preset,
        input.graceSeconds,
        input.urlEncrypted,
        input.secretEncrypted,
        input.enabled ? 1 : 0,
        JSON.stringify(input.events),
        now,
        now,
      );
    return this.get(id)!;
  }

  update(
    id: string,
    patch: Partial<{
      name: string;
      profile: WebhookProfile;
      preset: WebhookPreset;
      graceSeconds: number;
      urlEncrypted: string;
      secretEncrypted: string | null;
      enabled: boolean;
      paused: boolean;
      events: WebhookTaskEventType[];
      lastTest: WebhookLastTest;
    }>,
  ): WebhookRecord {
    const current = this.get(id);
    if (!current) throw new Error(`Webhook ${id} not found`);
    const next = { ...current, ...patch, updatedAt: nowIso() };
    this.db
      .prepare(
        `UPDATE project_webhooks SET name=?, profile=?, preset=?, grace_seconds=?, url_encrypted=?,
          secret_encrypted=?, enabled=?, paused=?, events_json=?, last_test=?, updated_at=? WHERE id=?`,
      )
      .run(
        next.name,
        next.profile,
        next.preset,
        next.graceSeconds,
        next.urlEncrypted,
        next.secretEncrypted,
        next.enabled ? 1 : 0,
        next.paused ? 1 : 0,
        JSON.stringify(next.events),
        next.lastTest,
        next.updatedAt,
        id,
      );
    return this.get(id)!;
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM project_webhooks WHERE id = ?").run(id);
  }

  enqueue(input: {
    webhookId: string;
    eventId: number;
    eventType: string;
    taskId: string | null;
    nextAttemptAt?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_deliveries (id, webhook_id, event_id, event_type, task_id,
          status, attempts, next_attempt_at, created_at) VALUES (?,?,?,?,?,'pending',0,?,?)`,
      )
      .run(
        newId("whd"),
        input.webhookId,
        input.eventId,
        input.eventType,
        input.taskId,
        input.nextAttemptAt ?? null,
        nowIso(),
      );
  }

  nextDue(limit: number): WebhookDelivery[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM webhook_deliveries
           WHERE status IN ('pending','retrying')
             AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
           ORDER BY created_at LIMIT ?`,
        )
        .all(nowIso(), limit) as unknown as DeliveryRow[]
    ).map(mapDelivery);
  }

  resetDelivering(): void {
    this.db
      .prepare(
        "UPDATE webhook_deliveries SET status='retrying', next_attempt_at=?, last_error=COALESCE(last_error, 'Delivery interrupted') WHERE status='delivering'",
      )
      .run(nowIso());
  }

  markDelivering(id: string): void {
    this.db
      .prepare(
        "UPDATE webhook_deliveries SET status = 'delivering', attempts = attempts + 1 WHERE id = ?",
      )
      .run(id);
  }

  markDelivered(id: string, responseStatus: number, excerpt: string): void {
    this.db
      .prepare(
        "UPDATE webhook_deliveries SET status='delivered', response_status=?, response_excerpt=?, last_error=NULL, finished_at=? WHERE id=?",
      )
      .run(responseStatus, excerpt, nowIso(), id);
  }

  markRetry(id: string, responseStatus: number | null, error: string, nextAttemptAt: string): void {
    this.db
      .prepare(
        "UPDATE webhook_deliveries SET status='retrying', response_status=?, last_error=?, next_attempt_at=? WHERE id=?",
      )
      .run(responseStatus, error, nextAttemptAt, id);
  }

  markFailed(id: string, responseStatus: number | null, error: string): void {
    this.db
      .prepare(
        "UPDATE webhook_deliveries SET status='failed', response_status=?, last_error=?, finished_at=? WHERE id=?",
      )
      .run(responseStatus, error, nowIso(), id);
  }

  setLastTest(id: string, lastTest: WebhookLastTest): void {
    this.db
      .prepare("UPDATE project_webhooks SET last_test = ?, updated_at = ? WHERE id = ?")
      .run(lastTest, nowIso(), id);
  }

  pausePending(webhookId: string): void {
    this.db
      .prepare(
        "UPDATE webhook_deliveries SET status='paused' WHERE webhook_id = ? AND status IN ('pending','retrying')",
      )
      .run(webhookId);
  }

  resumePaused(webhookId: string): void {
    this.db
      .prepare(
        "UPDATE webhook_deliveries SET status='pending', next_attempt_at=NULL WHERE webhook_id = ? AND status='paused'",
      )
      .run(webhookId);
  }

  listDeliveries(webhookId: string, limit = 50): WebhookDelivery[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(webhookId, limit) as unknown as DeliveryRow[]
    ).map(mapDelivery);
  }
}
