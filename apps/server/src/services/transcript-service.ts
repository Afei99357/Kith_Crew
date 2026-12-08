import type {
  EventEnvelope,
  TaskAttachmentPages,
  TaskMessage,
  TaskMessageKind,
  TaskMessageStatus,
  TaskPageCard,
  TaskPageComments,
} from "@kith/contracts";
import type { ConversationRepository } from "../db/conversation-repository.js";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import type { Logger } from "../logger.js";
import type { TaskAttachments } from "./task-attachments.js";

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export type TranscriptActivity = { id: string | null; text: string };

export function recordActivity(
  activity: TranscriptActivity[],
  callId: string | null,
  text: string,
): TranscriptActivity[] {
  const index = callId ? activity.findIndex(({ id }) => id === callId) : -1;
  if (index >= 0 && activity[index]!.text === text) return activity;
  const next = [...activity];
  if (index >= 0) next[index] = { id: callId, text };
  else next.push({ id: callId, text });
  return next.slice(-40);
}

export class TranscriptService {
  constructor(
    private readonly conversations: ConversationRepository,
    private readonly repos: Repositories,
    private readonly events: EventStore,
    private readonly logger: Logger,
    private readonly attachments?: TaskAttachments,
  ) {
    // Journal-like rows are written with the event, in its transaction (`projectFact`); only
    // runtime state (a question's pending/resolved card) follows the live stream.
    this.events.project((event) => this.guard(event, () => this.projectFact(event)));
    this.events.subscribe((event) => this.guard(event, () => this.projectRuntime(event)));
  }

  private guard(event: EventEnvelope, project: () => void): void {
    try {
      project();
    } catch (error) {
      this.logger.warn("Transcript projection failed", {
        eventId: event.id,
        error: String(error),
      });
    }
  }

  /** Writes the opening prompt once, and its `message_posted` fact once the task has a run. */
  ensureInitial(taskId: string): void {
    this.createInitial(taskId);
    this.conversations.recordOpeningFact(taskId);
  }

  private createInitial(taskId: string): void {
    if (this.conversations.hasMessages(taskId)) return;
    const task = this.repos.getTask(taskId);
    if (!task) return;
    this.conversations.createMessage({
      taskId,
      role: "user",
      kind: "message",
      text: task.prompt,
      status: "delivered",
      dedupeKey: "task-prompt",
      payload: { initialPrompt: true, acceptanceCriteria: task.acceptanceCriteria },
    });
  }

  list(taskId: string, afterSeq = 0): TaskMessage[] {
    this.ensureInitial(taskId);
    return this.conversations.listMessages(taskId, afterSeq);
  }

  addUserMessage(
    taskId: string,
    text: string,
    options: {
      sessionId?: string | null;
      attemptId?: string | null;
      status?: TaskMessageStatus;
      dedupeKey?: string | null;
      attachmentIds?: readonly string[];
      attachmentPages?: TaskAttachmentPages;
      /** Comments on one of the task's pages, kept with the message for the Chat and the lead. */
      pageComments?: TaskPageComments;
    } = {},
  ): TaskMessage {
    const message = this.conversations.createMessage({
      taskId,
      sessionId: options.sessionId ?? null,
      attemptId: options.attemptId ?? null,
      role: "user",
      kind: "message",
      text,
      status: options.status ?? "delivered",
      dedupeKey: options.dedupeKey ?? null,
      ...(options.pageComments ? { payload: { pageComments: options.pageComments } } : {}),
    });
    return this.attachToMessage(message, options.attachmentIds ?? [], options.attachmentPages);
  }

  updateOpeningDraft(task: {
    id: string;
    prompt: string;
    acceptanceCriteria: string | null;
  }): void {
    this.createInitial(task.id);
    const message = this.conversations.findMessageByDedupe(task.id, "task-prompt");
    if (!message) return;
    this.conversations.updateMessage(message.id, {
      text: task.prompt,
      payload: {
        ...message.payload,
        initialPrompt: true,
        acceptanceCriteria: task.acceptanceCriteria,
      },
    });
  }

  attachToOpening(taskId: string, ids: readonly string[], pages?: TaskAttachmentPages): void {
    if (!ids.length) return;
    this.ensureInitial(taskId);
    this.attachToMessage(
      this.conversations.findMessageByDedupe(taskId, "task-prompt")!,
      ids,
      pages,
    );
  }

  replaceDraftAttachments(
    taskId: string,
    ids: readonly string[],
    pages?: TaskAttachmentPages,
  ): void {
    this.ensureInitial(taskId);
    const message = this.conversations.findMessageByDedupe(taskId, "task-prompt")!;
    this.attachments?.releaseDraft(taskId);
    if (ids.length) this.attachToMessage(message, ids, pages);
    else if (message.payload.attachments) {
      const { attachments: _, ...payload } = message.payload;
      this.conversations.updateMessage(message.id, { payload });
    }
  }

  private attachToMessage(
    message: TaskMessage,
    ids: readonly string[],
    pages?: TaskAttachmentPages,
  ): TaskMessage {
    if (ids.length === 0) return message;
    if (!this.attachments) throw new Error("Attachment storage is unavailable.");
    const attachments = this.attachments.bind(message.taskId, message.id, ids, pages);
    return this.conversations.updateMessage(message.id, {
      payload: { ...message.payload, attachments },
    })!;
  }

  startAssistant(
    taskId: string,
    sessionId: string | null,
    attemptId: string | null,
    dedupeKey: string,
    agentId: string | null = null,
    agentName: string | null = null,
  ): TaskMessage {
    return this.conversations.createMessage({
      taskId,
      sessionId,
      attemptId,
      role: "assistant",
      kind: "message",
      agentId,
      agentName,
      text: "",
      status: "streaming",
      dedupeKey,
    });
  }

  /**
   * Note what the agent is doing (one line per tool call) on its message. A repeated call id
   * updates its line instead of adding one; only the latest lines are kept.
   */
  noteActivity(messageId: string, callId: string | null, line: string): void {
    const message = this.conversations.getMessage(messageId);
    if (!message) return;
    const activity = Array.isArray(message.payload.activity)
      ? (message.payload.activity as TranscriptActivity[])
      : [];
    const next = recordActivity(activity, callId, line);
    if (next === activity) return;
    this.conversations.updateMessage(messageId, {
      payload: { ...message.payload, activity: next },
    });
  }

  appendReasoning(messageId: string, delta: string): void {
    if (!delta) return;
    this.conversations.appendMessageReasoning(messageId, delta);
  }

  appendAssistant(messageId: string, delta: string): void {
    if (!delta) return;
    this.conversations.appendMessageText(messageId, delta);
  }

  finishAssistant(
    messageId: string,
    status: TaskMessageStatus = "delivered",
    fallbackText = "",
  ): void {
    const message = this.conversations.getMessage(messageId);
    if (message?.status !== "streaming") return;
    if (!message.text.trim() && fallbackText.trim()) {
      this.conversations.updateMessage(messageId, { text: fallbackText, status });
      return;
    }
    this.conversations.updateMessage(messageId, { status });
  }

  markDelivered(messageId: string): void {
    this.conversations.markDelivered(messageId);
  }

  addSystem(
    taskId: string,
    kind: TaskMessageKind,
    text: string,
    payload: Record<string, unknown> = {},
    dedupeKey = `sys:${crypto.randomUUID()}`,
    status: TaskMessageStatus = "delivered",
  ): TaskMessage {
    return this.conversations.createMessage({
      taskId,
      role: "system",
      kind,
      text,
      payload,
      status,
      dedupeKey,
    });
  }

  /**
   * The transcript row of a journal-like event, keyed `evt:<eventId>` so a replay or a row an
   * earlier version wrote from the live stream is never duplicated. Runs inside the event's
   * transaction (EventStore.record), so the row commits with the event.
   */
  projectFact(event: EventEnvelope): void {
    const taskId = event.taskId;
    if (!taskId) return;
    const payload = event.payload;
    const dedupe = `evt:${event.id}`;
    const add = (kind: TaskMessageKind, text: string, status: TaskMessageStatus = "delivered") => {
      this.conversations.createMessage({
        taskId,
        attemptId: event.attemptId,
        role: "system",
        kind,
        text,
        payload,
        status,
        dedupeKey: dedupe,
      });
    };
    switch (event.type) {
      case "plan.proposed":
        add(
          "plan",
          `Plan proposed with ${str(payload.subtasks, "?")} subtasks (revision ${str(payload.revision, "1")}).`,
        );
        break;
      case "plan.started":
        add("plan", "Plan execution started.");
        break;
      case "plan.invalid":
        add("error", `Plan generation failed: ${str(payload.error, "invalid plan")}`);
        break;
      case "plan.cancelled":
        add("plan", "Plan cancelled.");
        break;
      case "subtask.started":
      case "subtask.ready":
      case "subtask.verified":
      case "subtask.blocked":
      case "subtask.repair_started":
        add(
          "subtask",
          `${payload.title ? `${str(payload.title)} (${str(payload.key)})` : str(payload.key, str(payload.subtaskId, "Subtask"))}: ${event.type.split(".")[1]?.replaceAll("_", " ") ?? ""}${payload.reason ? ` — ${str(payload.reason)}` : ""}`,
        );
        break;
      case "verification.started":
        add("verification", `Running check ${str(payload.command, "verification")}…`);
        break;
      case "verification.passed":
        add(
          "verification",
          payload.skipped
            ? "Verification skipped: no verification commands configured."
            : `Check passed${payload.command ? `: ${str(payload.command)}` : ""}.`,
        );
        break;
      case "verification.failed":
        add("error", `Check failed${payload.command ? `: ${str(payload.command)}` : ""}.`);
        break;
      case "agent.turn.failed":
        add("error", `Agent turn failed: ${str(payload.message, "unknown error")}`);
        break;
      case "error":
      case "warning":
        add(
          "error",
          `${event.type === "warning" ? "Warning" : "Error"}: ${str(payload.message, "")}`,
        );
        break;
      case "task.failed":
        add("error", `Task failed: ${str(payload.message, "unknown error")}`);
        break;
      case "task.interrupted":
        add("session", `Task interrupted${payload.reason ? ` (${str(payload.reason)})` : ""}.`);
        break;
      case "task.stopped":
        add("session", "Execution stopped. Send a message to continue.");
        break;
      case "task.cancelled":
        add("session", "Task cancelled.");
        break;
      case "session.started":
        add(
          "session",
          `Agent session started${payload.sessionId ? ` (${str(payload.sessionId)})` : ""}.`,
        );
        break;
      case "session.stopped":
        add("session", "Session stopped; conversation and worktree preserved.");
        break;
      case "session.closed":
        add("session", "Session closed. Send a message to start a new session in this task.");
        break;
      case "parent.ready_for_review":
        add(
          "plan",
          payload.skipped
            ? "Ready for review (no automated checks configured)."
            : "All checks passed. Ready for review.",
        );
        break;
      case "page.version": {
        // A new version of a page the task's agents made: a card in the task's Chat. A page
        // session's page has no task and no card. Title and what changed are agent text, capped.
        if (payload.taskId !== taskId || typeof payload.pageId !== "string") break;
        const card: TaskPageCard = {
          pageId: payload.pageId,
          version: Number(payload.n),
          title: str(payload.title).slice(0, 120),
          whatChanged: str(payload.whatChanged).slice(0, 200),
          stepId: typeof payload.stepId === "string" ? payload.stepId : null,
        };
        this.conversations.createMessage({
          taskId,
          role: "system",
          kind: "page_card",
          // Agent text as JSON: the lead reads this line in its conversation history.
          // The pageId lets the lead route a typed change ("add a column to the results page")
          // to the same page as a new version.
          text: `Page ${JSON.stringify(card.title)} (pageId ${card.pageId}) v${card.version}: ${JSON.stringify(card.whatChanged)}`,
          payload: card,
          status: "delivered",
          dedupeKey: dedupe,
        });
        break;
      }
      case "graph.reconciled":
        add("session", `Recovery: ${str(payload.reason, str(payload.state, "state reconciled"))}.`);
        break;
      default:
        break;
    }
  }

  /** Runtime cards that follow the live stream: a question waiting for the user, then its answer. */
  private projectRuntime(event: EventEnvelope): void {
    const taskId = event.taskId;
    if (!taskId) return;
    const payload = event.payload;
    const dedupe = `evt:${event.id}`;
    switch (event.type) {
      case "interaction.requested": {
        const interactionId = str(payload.interactionId);
        this.conversations.createMessage({
          taskId,
          attemptId: event.attemptId,
          role: "system",
          kind: "permission",
          text: str(payload.displaySummary, "Agent needs your approval."),
          payload: {
            interactionId,
            operation: payload.operation,
            resource: payload.resource,
          },
          status: "pending",
          dedupeKey: interactionId ? `interaction:${interactionId}` : dedupe,
        });
        break;
      }
      case "interaction.responded":
      case "interaction.expired": {
        const interactionId = str(payload.interactionId);
        const message = interactionId
          ? this.conversations.findMessageByDedupe(taskId, `interaction:${interactionId}`)
          : null;
        if (message) {
          this.conversations.updateMessage(message.id, {
            status: "resolved",
            payload: { ...message.payload, response: payload.response ?? "expired" },
          });
        }
        break;
      }
      default:
        break;
    }
  }
}
