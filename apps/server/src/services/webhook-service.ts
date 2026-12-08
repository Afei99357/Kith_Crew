import type {
  EventType,
  Webhook,
  WebhookDelivery,
  WebhookEventType,
  WebhookInput,
  WebhookPatch,
  WebhookPreset,
  WebhookTaskEventType,
} from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import type { WebhookRecord, WebhookRepository } from "../db/webhook-repository.js";
import type { SecretBox } from "./secret-box.js";

const TASK_EVENTS: WebhookTaskEventType[] = [
  "task.needs_attention",
  "task.awaiting_review",
  "task.failed",
  "task.merged",
  "task.completed_no_changes",
  "task.changes_kept",
  "task.cancelled",
];
const ATTENTION_EVENTS: WebhookTaskEventType[] = [
  "task.needs_attention",
  "task.awaiting_review",
  "task.failed",
  "task.merged",
  "task.completed_no_changes",
  "task.changes_kept",
];
const DISCORD_HOSTS = new Set([
  "discord.com",
  "discordapp.com",
  "ptb.discord.com",
  "canary.discord.com",
]);
const LABELS: Record<WebhookEventType, string> = {
  "task.needs_attention": "Needs your input",
  "task.awaiting_review": "Ready for review",
  "task.failed": "Task failed",
  "task.merged": "Task finished",
  "task.completed_no_changes": "Closed with no changes",
  "task.changes_kept": "Changes kept",
  "task.cancelled": "Task cancelled",
  "webhook.test": "Test message",
};
const MAX_ATTEMPTS = 5;
const MAX_EXCERPT = 600;
const FAILURE_DELAY_MS = 30_000;

function truncate(value: string, length: number): string {
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}

function selectedEvents(webhook: WebhookRecord): WebhookTaskEventType[] {
  if (webhook.preset === "custom") return webhook.events;
  return webhook.preset === "all" ? TASK_EVENTS : ATTENTION_EVENTS;
}

function eventSelected(webhook: WebhookRecord, type: WebhookTaskEventType): boolean {
  return selectedEvents(webhook).includes(type);
}

function targetStatus(type: WebhookEventType): string {
  switch (type) {
    case "task.needs_attention":
      return "needs_attention";
    case "task.awaiting_review":
      return "awaiting_review";
    case "task.failed":
      return "failed";
    case "task.merged":
    case "task.completed_no_changes":
    case "task.changes_kept":
      return "done";
    case "task.cancelled":
      return "cancelled";
    default:
      return "connected";
  }
}

function previousStatus(type: WebhookEventType): string {
  switch (type) {
    case "task.merged":
    case "task.completed_no_changes":
    case "task.changes_kept":
      return "awaiting_review";
    case "task.awaiting_review":
      return "running";
    case "task.needs_attention":
      return "running";
    case "task.failed":
      return "running";
    case "task.cancelled":
      return "running";
    default:
      return "test";
  }
}

export class WebhookService {
  private unsubscribe: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private processing = false;

  constructor(
    private readonly webhooks: WebhookRepository,
    private readonly repos: Repositories,
    private readonly events: EventStore,
    private readonly secrets: SecretBox,
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.webhooks.resetDelivering();
    this.unsubscribe = this.events.subscribe((event) => {
      if (!TASK_EVENTS.includes(event.type as WebhookTaskEventType)) return;
      const task = event.taskId ? this.repos.getTask(event.taskId) : null;
      const projectId = event.projectId ?? task?.projectId ?? null;
      if (!projectId) return;
      for (const webhook of this.webhooks.list(projectId)) {
        if (!webhook.enabled || webhook.paused) continue;
        if (!eventSelected(webhook, event.type as WebhookTaskEventType)) continue;
        this.webhooks.enqueue({
          webhookId: webhook.id,
          eventId: event.id,
          eventType: event.type,
          taskId: event.taskId,
          nextAttemptAt: this.notBefore(webhook, event.type),
        });
      }
    });
    this.timer = setInterval(() => void this.processQueue(), 1000);
    this.timer.unref();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(projectId: string): Webhook[] {
    return this.webhooks.list(projectId).map((record) => this.toPublic(record));
  }

  create(projectId: string, input: WebhookInput): Webhook {
    if (!this.repos.getProject(projectId))
      throw new HarnessError("NOT_FOUND", "Project not found.");
    this.validateUrl(input.kind, input.url);
    const preset = (input.preset ?? "attention") as WebhookPreset;
    const events = [...new Set(input.events ?? [])] as WebhookTaskEventType[];
    if (preset === "custom" && events.length === 0) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Choose at least one event for a custom receiver.",
      );
    }
    const record = this.webhooks.create({
      projectId,
      name: input.name.trim(),
      kind: input.kind,
      profile: input.profile ?? "minimal",
      preset,
      graceSeconds: input.graceSeconds ?? 180,
      urlEncrypted: this.secrets.encrypt(input.url),
      secretEncrypted: input.secret ? this.secrets.encrypt(input.secret) : null,
      enabled: input.enabled ?? false,
      events,
    });
    this.events.append("webhook.created", {
      projectId,
      payload: { webhookId: record.id, kind: record.kind },
    });
    return this.toPublic(record);
  }

  update(projectId: string, id: string, patch: WebhookPatch): Webhook {
    const current = this.webhooks.get(id);
    if (!current || current.projectId !== projectId) {
      throw new HarnessError("NOT_FOUND", "Webhook not found.");
    }
    if (patch.url) this.validateUrl(current.kind, patch.url);
    const preset = patch.preset ?? current.preset;
    const events = patch.events ?? current.events;
    if (preset === "custom" && events.length === 0) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Choose at least one event for a custom receiver.",
      );
    }
    const urlChanged = Boolean(
      patch.url && patch.url !== this.secrets.decrypt(current.urlEncrypted),
    );
    if (patch.enabled === true && !current.enabled) {
      const tested = urlChanged ? "none" : current.lastTest;
      if (tested !== "success") {
        throw new HarnessError(
          "VALIDATION_ERROR",
          "Send a successful test before activating this receiver.",
        );
      }
    }
    const record = this.webhooks.update(id, {
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.profile !== undefined ? { profile: patch.profile } : {}),
      ...(patch.preset !== undefined ? { preset: patch.preset } : {}),
      ...(patch.graceSeconds !== undefined ? { graceSeconds: patch.graceSeconds } : {}),
      ...(patch.events !== undefined ? { events } : {}),
      ...(patch.url !== undefined
        ? { urlEncrypted: this.secrets.encrypt(patch.url), lastTest: "none" as const }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.paused !== undefined ? { paused: patch.paused } : {}),
      ...(urlChanged ? { enabled: false } : {}),
      ...(patch.secret !== undefined
        ? { secretEncrypted: patch.secret ? this.secrets.encrypt(patch.secret) : null }
        : {}),
    });
    if (patch.paused === true) this.webhooks.pausePending(id);
    if (patch.paused === false) this.webhooks.resumePaused(id);
    this.events.append("webhook.updated", { projectId, payload: { webhookId: id } });
    return this.toPublic(record);
  }

  delete(projectId: string, id: string): void {
    const current = this.webhooks.get(id);
    if (!current || current.projectId !== projectId) {
      throw new HarnessError("NOT_FOUND", "Webhook not found.");
    }
    this.webhooks.delete(id);
    this.events.append("webhook.deleted", { projectId, payload: { webhookId: id } });
  }

  async test(projectId: string, id: string): Promise<WebhookDelivery> {
    const current = this.webhooks.get(id);
    if (!current || current.projectId !== projectId) {
      throw new HarnessError("NOT_FOUND", "Webhook not found.");
    }
    this.webhooks.enqueue({
      webhookId: id,
      eventId: -Date.now(),
      eventType: "webhook.test",
      taskId: null,
    });
    const delivery = this.webhooks.listDeliveries(id, 1)[0]!;
    await this.deliver(delivery);
    return this.webhooks.listDeliveries(id, 1)[0]!;
  }

  deliveries(projectId: string, id: string): WebhookDelivery[] {
    const current = this.webhooks.get(id);
    if (!current || current.projectId !== projectId) {
      throw new HarnessError("NOT_FOUND", "Webhook not found.");
    }
    return this.webhooks.listDeliveries(id);
  }

  defaultEvents(): WebhookTaskEventType[] {
    return [...TASK_EVENTS];
  }

  private notBefore(webhook: WebhookRecord, type: EventType): string {
    const delay =
      type === "task.failed"
        ? FAILURE_DELAY_MS
        : type === "task.needs_attention" || type === "task.awaiting_review"
          ? webhook.graceSeconds * 1000
          : 0;
    return new Date(Date.now() + delay).toISOString();
  }

  private async processQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      const due = this.webhooks.nextDue(10);
      for (const delivery of due) await this.deliver(delivery);
    } finally {
      this.processing = false;
    }
  }

  private async deliver(delivery: WebhookDelivery): Promise<void> {
    const webhook = this.webhooks.get(delivery.webhookId);
    if (!webhook) return;
    this.webhooks.markDelivering(delivery.id);
    const attempts = delivery.attempts + 1;
    try {
      const url = this.deliveryUrl(webhook);
      const event =
        delivery.eventId > 0
          ? this.events
              .listSince(delivery.eventId - 1, {}, 1)
              .find((item) => item.id === delivery.eventId)
          : null;
      const body = this.buildPayload(webhook, delivery, event?.payload ?? {});
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "kith-webhooks/1" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      const text = (await response.text()).slice(0, MAX_EXCERPT);
      if (response.ok) {
        this.webhooks.markDelivered(delivery.id, response.status, text);
        if (delivery.eventType === "webhook.test") {
          this.webhooks.setLastTest(webhook.id, "success");
        }
        this.events.append("webhook.delivered", {
          projectId: webhook.projectId,
          taskId: delivery.taskId,
          payload: { webhookId: webhook.id, deliveryId: delivery.id, status: response.status },
        });
        return;
      }
      const permanent = response.status >= 400 && response.status < 500 && response.status !== 429;
      if (delivery.eventType === "webhook.test") {
        this.webhooks.setLastTest(
          webhook.id,
          permanent ? "permanent_failure" : "transient_failure",
        );
      }
      if (permanent || delivery.eventType === "webhook.test") {
        this.webhooks.markFailed(
          delivery.id,
          response.status,
          (text || `HTTP ${response.status}`).slice(0, MAX_EXCERPT),
        );
        this.events.append("webhook.delivery_failed", {
          projectId: webhook.projectId,
          taskId: delivery.taskId,
          payload: {
            deliveryId: delivery.id,
            attempts,
            error: (text || `HTTP ${response.status}`).slice(0, 300),
          },
        });
        return;
      }
      this.scheduleRetry(
        delivery.id,
        attempts,
        response.status,
        text || `HTTP ${response.status}`,
        webhook.projectId,
        delivery.taskId,
      );
    } catch (error) {
      if (delivery.eventType === "webhook.test") {
        this.webhooks.setLastTest(webhook.id, "transient_failure");
        const message = error instanceof Error ? error.message : String(error);
        this.webhooks.markFailed(delivery.id, null, message.slice(0, MAX_EXCERPT));
        this.events.append("webhook.delivery_failed", {
          projectId: webhook.projectId,
          taskId: null,
          payload: { deliveryId: delivery.id, attempts, error: message.slice(0, 300) },
        });
        return;
      }
      this.scheduleRetry(
        delivery.id,
        attempts,
        null,
        error instanceof Error ? error.message : String(error),
        webhook.projectId,
        delivery.taskId,
      );
    }
  }

  private scheduleRetry(
    deliveryId: string,
    attempts: number,
    status: number | null,
    error: string,
    projectId: string,
    taskId: string | null,
  ): void {
    if (attempts >= MAX_ATTEMPTS) {
      this.webhooks.markFailed(deliveryId, status, error.slice(0, MAX_EXCERPT));
      this.events.append("webhook.delivery_failed", {
        projectId,
        taskId,
        payload: { deliveryId, attempts, error: error.slice(0, 300) },
      });
      return;
    }
    const delayMs = Math.min(60_000, 2000 * 2 ** (attempts - 1));
    this.webhooks.markRetry(
      deliveryId,
      status,
      error.slice(0, MAX_EXCERPT),
      new Date(Date.now() + delayMs).toISOString(),
    );
  }

  private buildPayload(
    webhook: WebhookRecord,
    delivery: WebhookDelivery,
    eventPayload: Record<string, unknown>,
  ): Record<string, unknown> {
    const task = delivery.taskId ? this.repos.getTask(delivery.taskId) : null;
    const project = this.repos.getProject(webhook.projectId);
    const label = LABELS[delivery.eventType];
    if (delivery.eventType === "webhook.test") {
      const text = `${label} · Kith is connected to this channel${webhook.name ? ` · ${webhook.name}` : ""}`;
      return webhook.kind === "slack.v1"
        ? {
            text,
            blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }],
            link_names: false,
            unfurl_links: false,
            unfurl_media: false,
          }
        : { content: text, allowed_mentions: { parse: [] } };
    }
    const title = task?.title ?? task?.id.slice(0, 8) ?? "Task";
    const previous =
      (typeof eventPayload.previousStatus === "string" && eventPayload.previousStatus) ||
      previousStatus(delivery.eventType);
    const status = targetStatus(delivery.eventType);
    const occurredAt = delivery.createdAt;
    const message =
      delivery.eventType === "task.failed" && typeof eventPayload.message === "string"
        ? eventPayload.message
        : delivery.eventType === "task.needs_attention" && typeof eventPayload.message === "string"
          ? eventPayload.message
          : null;
    if (webhook.kind === "slack.v1") {
      const blocks: Array<Record<string, unknown>> = [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: truncate(
              `*${label}*\n${escapeSlack(title)}\n${humanStatus(previous)} → ${humanStatus(status)}`,
              2900,
            ),
            verbatim: true,
          },
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              verbatim: true,
              text: truncate(
                `${escapeSlack(project?.name ?? webhook.projectId)} · ${task?.id ?? ""} · ${occurredAt}`,
                2900,
              ),
            },
          ],
        },
      ];
      if (message && webhook.profile === "standard") {
        blocks.push({
          type: "section",
          text: { type: "mrkdwn", text: truncate(escapeSlack(message), 2900), verbatim: true },
        });
      }
      return {
        text: truncate(`${label} · ${title} · ${project?.name ?? webhook.projectId}`, 2900),
        blocks,
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      };
    }
    const color =
      delivery.eventType === "task.failed"
        ? 15158332
        : delivery.eventType === "task.needs_attention"
          ? 15105570
          : delivery.eventType === "task.awaiting_review"
            ? 3447003
            : delivery.eventType === "task.merged"
              ? 3066993
              : 9807270;
    const fields = [
      {
        name: "Project",
        value: truncate(escapeDiscord(project?.name ?? webhook.projectId), 1024),
        inline: true,
      },
      {
        name: "Status",
        value: `${escapeDiscord(previous)} → ${escapeDiscord(status)}`,
        inline: true,
      },
      { name: "Task", value: truncate(escapeDiscord(task?.id ?? ""), 1024), inline: true },
    ];
    if (message && webhook.profile === "standard") {
      fields.push({
        name: "Details",
        value: truncate(escapeDiscord(message), 1024),
        inline: false,
      });
    }
    return {
      content: truncate(`${label} · ${title}`, 2000),
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: truncate(`${label} · ${title}`, 256),
          color,
          timestamp: occurredAt,
          fields,
          footer: { text: "Kith" },
        },
      ],
    };
  }

  private validateUrl(kind: WebhookRecord["kind"], value: string): void {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new HarnessError("VALIDATION_ERROR", "Webhook URL is invalid.");
    }
    if (url.protocol !== "https:") {
      throw new HarnessError("VALIDATION_ERROR", "Webhook URL must use HTTPS.");
    }
    if (url.username || url.password || url.hash) {
      throw new HarnessError("VALIDATION_ERROR", "Webhook URL is invalid.");
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const allowed = kind === "slack.v1" ? host === "hooks.slack.com" : DISCORD_HOSTS.has(host);
    if (!allowed) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        kind === "slack.v1"
          ? "Slack webhooks must use https://hooks.slack.com/services/…"
          : "Discord webhooks must use a discord.com or discordapp.com URL.",
      );
    }
  }

  private deliveryUrl(webhook: WebhookRecord): string {
    const url = new URL(this.secrets.decrypt(webhook.urlEncrypted));
    if (webhook.kind === "discord.v1" && DISCORD_HOSTS.has(url.hostname.toLowerCase())) {
      url.searchParams.set("wait", "true");
    }
    return url.toString();
  }

  private toPublic(record: WebhookRecord): Webhook {
    let host: string | null = null;
    try {
      host = new URL(this.secrets.decrypt(record.urlEncrypted)).hostname;
    } catch {
      host = null;
    }
    return {
      id: record.id,
      projectId: record.projectId,
      name: record.name,
      kind: record.kind,
      profile: record.profile,
      preset: record.preset,
      events: record.events,
      graceSeconds: record.graceSeconds as Webhook["graceSeconds"],
      enabled: record.enabled,
      paused: record.paused,
      urlHost: host,
      hasSecret: Boolean(record.secretEncrypted),
      lastTest: record.lastTest,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }
}

function humanStatus(status: string): string {
  return status.replace(/_/g, " ");
}

function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeDiscord(text: string): string {
  return text
    .replace(/@/g, "@\u200b")
    .replace(/[\\*_~`|>[\]()]/g, "\\$&")
    .replace(/^(\s*)([#-])/gm, "$1\\$2");
}
