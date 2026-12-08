import type {
  BlockerAnswer,
  ChatConnection,
  ChatConnectionInput,
  ChatPlatform,
  EventEnvelope,
  Interaction,
  LeadQuestion,
  LeadStep,
  NeedItem,
  Task,
} from "@kith/contracts";
import { HarnessError, waitsLabel } from "@kith/contracts";
import type { Database } from "../../db/database.js";
import type { EventStore } from "../../db/event-store.js";
import type { Repositories } from "../../db/repositories.js";
import { answerSaid } from "../../orchestration/lead-questions.js";
import { permissionChoices } from "../../orchestration/right-now.js";
import type { SecretBox } from "../secret-box.js";
import type { ChatButton, ChatConnector, ChatPost, ChatUser } from "./connector.js";

/** Answers that refuse, shown as red buttons. */
const DENY_ANSWERS = new Set(["reject", "deny", "always_deny"]);
/** How a permission message reads once answered, by the button's label. */
const ANSWERED: Record<string, string> = {
  "Approve plan": "Plan approved",
  "Allow all sites for this task": "Allowed all sites for this task",
  "Always allow this site": "Always allowed this site",
  Resume: "Resumed",
  "Allow once": "Allowed once",
  "Allow for this task": "Allowed for this task",
  "For this task": "Allowed for this task",
  "Always for this project": "Always allowed for this project",
  "Continue without it": "Continuing without it",
  "Check again": "Checking again",
  Approve: "Approved",
  Discard: "Discarded",
  Deny: "Denied",
  "Always deny": "Always denied",
};

/** What the bridge may do in Kith: exactly the actions of the matching buttons in the app. */
export interface KithActions {
  pendingPlan(taskId: string): { decisionId: string; steps: string[] } | null;
  isActive(taskId: string): boolean;
  phase(taskId: string): string | null;
  approve(taskId: string, decisionId: string): Promise<unknown>;
  revise(taskId: string, text: string): Promise<unknown>;
  resume(taskId: string, text: string): Promise<unknown>;
  respond(interactionId: string, reply: { response: string; answers?: string[][] }): unknown;
  merge(taskId: string): Promise<unknown>;
  resolve(taskId: string): Promise<unknown>;
  canMerge(taskId: string): Promise<{ ok: boolean; reason: string | null; conflict: boolean }>;
  reviewLine(taskId: string): string;
  /** A stopped task's answers, as on its stop panel (none when only a message helps). */
  stopChoices(taskId: string): { response: BlockerAnswer; label: string }[];
  answerStop(taskId: string, answer: BlockerAnswer): Promise<unknown>;
  /** The task's "needs you" items: the same answers, labels and checks as every screen. */
  needs(taskId: string): NeedItem[];
  answerNeed(taskId: string, itemId: string, action: string): Promise<unknown>;
  /** The lead's questions (every status) and the plan they wait on, as the task's Chat shows them. */
  leadQuestions(taskId: string): { questions: LeadQuestion[]; plan: Array<Pick<LeadStep, "id">> };
}

/** The lead's questions still open, oldest first: a reply in the thread answers the first. */
const openOf = (questions: LeadQuestion[]) =>
  questions
    .filter((question) => question.status === "open")
    .sort((a, b) => a.askedAt.localeCompare(b.askedAt));

/** How a question's message reads once it is no longer open. */
function questionOutcome(question: LeadQuestion | undefined): string {
  if (!question || question.status === "closed") return "Closed: the task ended.";
  const answer = question.answer;
  if (!answer) return "✓ Answered.";
  const said = answerSaid(question, answer);
  return answer.suggestedTaken
    ? `✓ Took the suggested answer when the plan was approved: ${said}`
    : `✓ Answered: ${said}`;
}

/** A button for one answer of one item: `need:<task>:<item, encoded>:<answer>`. */
const needButtonId = (taskId: string, itemId: string, action: string) =>
  `need:${taskId}:${encodeURIComponent(itemId)}:${action}`;

/** The answers a chat button can give (text, files and the review need Kith or a reply). */
function needButtons(taskId: string, item: NeedItem): ChatButton[] {
  return item.actions
    .filter((action) => !action.needsText && !action.needsFiles && action.id !== "open_review")
    .filter((action) => !action.unavailable)
    .map((action) => ({
      id: needButtonId(taskId, item.id, action.id),
      label: action.label,
      style:
        action.tone === "danger" ? "danger" : action.tone === "primary" ? "primary" : "secondary",
    }));
}

interface StoredConnection {
  enabled: boolean;
  botToken: string | null; // encrypted
  appToken: string | null; // encrypted (Slack)
  channelId: string | null;
  allowedUserIds: string[];
  linkBase: string | null;
  showCommands: boolean;
  /** Usernames from allowedUserIds → platform user ID, looked up or learned from a click. */
  knownIds: Record<string, string>;
}

const EMPTY: StoredConnection = {
  enabled: false,
  botToken: null,
  appToken: null,
  channelId: null,
  allowedUserIds: [],
  linkBase: null,
  showCommands: true,
  knownIds: {},
};

/** A listed entry that already is a platform user ID (Discord snowflake, Slack member ID). */
const isUserId = (platform: ChatPlatform, entry: string) =>
  platform === "discord" ? /^\d{15,22}$/.test(entry) : /^[UW][A-Z0-9]{6,}$/.test(entry);
const handle = (entry: string) => entry.trim().replace(/^@/, "").toLowerCase();

export type ConnectorFactory = (
  platform: ChatPlatform,
  tokens: { botToken: string; appToken: string | null },
) => ChatConnector;

/**
 * Two-way chat: posts what needs you into a thread per task, and turns allowed people's
 * clicks and replies into Kith actions. All rules live here; connectors only move messages.
 */
export class ChatBridge {
  private connectors = new Map<ChatPlatform, ChatConnector>();
  private status = new Map<
    ChatPlatform,
    { status: ChatConnection["status"]; error: string | null }
  >();
  private unsubscribe: (() => void) | null = null;
  /** Posting is serialised per platform so one event never produces two messages. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly database: Database,
    private readonly repos: Repositories,
    private readonly events: EventStore,
    private readonly secrets: SecretBox,
    private readonly kith: KithActions,
    private readonly makeConnector: ConnectorFactory,
  ) {}

  private get db() {
    return this.database.raw;
  }

  private stored(platform: ChatPlatform): StoredConnection {
    return {
      ...EMPTY,
      ...this.repos.getSetting<Partial<StoredConnection>>(`chat:${platform}`, {}),
    };
  }

  connection(platform: ChatPlatform): ChatConnection {
    const stored = this.stored(platform);
    const live = this.status.get(platform);
    return {
      platform,
      enabled: stored.enabled,
      configured: Boolean(stored.botToken && (platform !== "slack" || stored.appToken)),
      channelId: stored.channelId,
      allowedUserIds: stored.allowedUserIds,
      linkBase: stored.linkBase,
      showCommands: stored.showCommands,
      status: stored.enabled ? (live?.status ?? "connecting") : "off",
      error: stored.enabled ? (live?.error ?? null) : null,
    };
  }

  async configure(platform: ChatPlatform, input: ChatConnectionInput): Promise<ChatConnection> {
    const current = this.stored(platform);
    const next: StoredConnection = {
      ...current,
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.botToken ? { botToken: this.secrets.encrypt(input.botToken.trim()) } : {}),
      ...(input.appToken ? { appToken: this.secrets.encrypt(input.appToken.trim()) } : {}),
      ...(input.channelId !== undefined ? { channelId: input.channelId.trim() } : {}),
      ...(input.allowedUserIds !== undefined
        ? { allowedUserIds: input.allowedUserIds.map((id) => id.trim()).filter(Boolean) }
        : {}),
      ...(input.linkBase !== undefined ? { linkBase: input.linkBase?.trim() || null } : {}),
      ...(input.showCommands !== undefined ? { showCommands: input.showCommands } : {}),
    };
    if (next.enabled && !(next.botToken && (platform !== "slack" || next.appToken)))
      throw new HarnessError("VALIDATION_ERROR", "Add the token(s) before turning this on.");
    if (next.enabled && !next.channelId)
      throw new HarnessError("VALIDATION_ERROR", "Choose a channel before turning this on.");
    this.repos.setSetting(`chat:${platform}`, next);
    await this.restart(platform);
    return this.connection(platform);
  }

  /** Post a test message in the channel. */
  async test(platform: ChatPlatform): Promise<void> {
    const connector = this.connectors.get(platform);
    const channel = this.stored(platform).channelId;
    if (!connector || !channel)
      throw new HarnessError("VALIDATION_ERROR", "Turn the connection on first.");
    const thread = await connector.createThread(channel, "Kith test");
    await connector.post(thread, {
      text: "✓ Kith is connected. Tasks that need you will appear here, one thread per task.",
      buttons: [],
    });
  }

  async start(): Promise<void> {
    this.unsubscribe ??= this.events.subscribe((event) => {
      this.queue = this.queue.then(() => this.onEvent(event)).catch(() => {});
    });
    for (const platform of ["discord", "slack"] as const) await this.restart(platform);
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const connector of this.connectors.values()) await connector.stop().catch(() => {});
    this.connectors.clear();
  }

  private async restart(platform: ChatPlatform): Promise<void> {
    await this.connectors
      .get(platform)
      ?.stop()
      .catch(() => {});
    this.connectors.delete(platform);
    const stored = this.stored(platform);
    if (!stored.enabled || !stored.botToken) {
      this.status.set(platform, { status: "off", error: null });
      return;
    }
    const connector = this.makeConnector(platform, {
      botToken: this.secrets.decrypt(stored.botToken),
      appToken: stored.appToken ? this.secrets.decrypt(stored.appToken) : null,
    });
    this.connectors.set(platform, connector);
    this.status.set(platform, { status: "connecting", error: null });
    await connector
      .start({
        onClick: (click) => {
          this.queue = this.queue.then(() => this.onClick(platform, click)).catch(() => {});
        },
        onReply: (reply) => {
          this.queue = this.queue.then(() => this.onReply(platform, reply)).catch(() => {});
        },
        onStatus: (status, error) => this.status.set(platform, { status, error: error ?? null }),
      })
      .catch((error) =>
        this.status.set(platform, {
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    this.queue = this.queue.then(() => this.lookupUsers(platform)).catch(() => {});
    // Anything that waited for you while Kith was off is posted now.
    this.queue = this.queue.then(() => this.catchUp(platform)).catch(() => {});
  }

  // ---------------------------------------------------------------- people

  /** Turn listed usernames into user IDs so Kith can @-mention them. */
  private async lookupUsers(platform: ChatPlatform) {
    const connector = this.connectors.get(platform);
    const config = this.stored(platform);
    if (!connector || !config.channelId) return;
    const names = config.allowedUserIds
      .filter((entry) => !isUserId(platform, entry.trim()))
      .map(handle)
      .filter((name) => !config.knownIds[name]);
    if (!names.length) return;
    const found = await connector.lookupUsers(config.channelId, names).catch(() => ({}));
    if (Object.keys(found).length) this.remember(platform, found);
  }

  private remember(platform: ChatPlatform, ids: Record<string, string>) {
    const config = this.stored(platform);
    this.repos.setSetting(`chat:${platform}`, {
      ...config,
      knownIds: { ...config.knownIds, ...ids },
    });
  }

  /** The people to notify when a task needs someone: every allowed person with a known ID. */
  private mentions(platform: ChatPlatform): string[] {
    const config = this.stored(platform);
    const ids = config.allowedUserIds.flatMap((entry) => {
      const trimmed = entry.trim();
      if (isUserId(platform, trimmed)) return [trimmed];
      const known = config.knownIds[handle(trimmed)];
      return known ? [known] : [];
    });
    return [...new Set(ids)];
  }

  // ---------------------------------------------------------------- posting

  private active(): {
    platform: ChatPlatform;
    connector: ChatConnector;
    config: StoredConnection;
  }[] {
    return [...this.connectors.entries()]
      .map(([platform, connector]) => ({ platform, connector, config: this.stored(platform) }))
      .filter((entry) => entry.config.enabled && entry.config.channelId);
  }

  private link(config: StoredConnection, taskId: string): string {
    return config.linkBase ? `\n<${config.linkBase.replace(/\/$/, "")}/#task/${taskId}>` : "";
  }

  private header(task: Task): string {
    const project = this.repos.getProject(task.projectId);
    return `**${task.title}**${project ? ` · ${project.name}` : ""}`;
  }

  private async thread(
    platform: ChatPlatform,
    connector: ChatConnector,
    channel: string,
    task: Task,
  ) {
    const row = this.db
      .prepare("SELECT thread_ref FROM chat_threads WHERE platform = ? AND task_id = ?")
      .get(platform, task.id) as { thread_ref: string } | undefined;
    if (row) return row.thread_ref;
    const ref = await connector.createThread(channel, this.statusTitle(task));
    this.titles.set(`${platform}:${task.id}`, this.statusTitle(task));
    this.db
      .prepare(
        "INSERT OR REPLACE INTO chat_threads (platform, task_id, thread_ref) VALUES (?, ?, ?)",
      )
      .run(platform, task.id, ref);
    return ref;
  }

  /**
   * The task's line in the channel: what it needs from you, or what it is doing. Kith keeps it
   * current, so the channel shows at a glance which tasks wait for you.
   */
  private statusTitle(task: Task): string {
    const open = (prefix: string) => this.openKeys(task.id, prefix);
    const interaction = open("interaction:")
      .map((key) => this.repos.getInteraction(key.slice("interaction:".length)))
      .find((entry) => entry?.status === "pending");
    const needs = interaction
      ? interaction.kind === "question"
        ? "answer a question"
        : `permission: ${interaction.displaySummary.slice(0, 80)}`
      : open("plan:").length
        ? "approve the plan"
        : open("leadq:").length
          ? "answer the lead's question"
          : open("stop:").length
            ? "it stopped; reply with a message"
            : open("review:").length
              ? "review and merge"
              : null;
    if (needs) return `🟡 **Needs you: ${needs}** · ${task.title}`;
    const state: Partial<Record<Task["status"], string>> = {
      done: "✅ Done",
      cancelled: "⚪ Cancelled",
      failed: "🔴 Failed",
      awaiting_review: "🟣 Ready for review",
      merge_conflict: "🟠 Merge conflict",
      draft: "⚪ Not started",
    };
    return `${state[task.status] ?? "🔵 Working"} · ${task.title}`;
  }

  private titles = new Map<string, string>();

  /** Bring every connected thread's channel line up to date with the task. */
  private async refreshTitle(taskId: string) {
    const task = this.repos.getTask(taskId);
    if (!task) return;
    const title = this.statusTitle(task);
    for (const { platform, connector } of this.active()) {
      const thread = this.threadOf(platform, taskId);
      const key = `${platform}:${taskId}`;
      if (!thread || this.titles.get(key) === title) continue;
      this.titles.set(key, title);
      await connector.setThreadTitle(thread, title).catch(() => this.titles.delete(key));
    }
  }

  /** Post once per key: a restart or a repeated event never posts the same thing twice. */
  private async post(
    taskId: string,
    key: string,
    build: (config: StoredConnection) => ChatPost,
    needsYou = true,
  ) {
    const task = this.repos.getTask(taskId);
    if (!task) return;
    for (const { platform, connector, config } of this.active()) {
      const claimed = this.db
        .prepare(
          "INSERT OR IGNORE INTO chat_messages (platform, message_key, task_id, message_ref, state, created_at) VALUES (?, ?, ?, NULL, 'open', ?)",
        )
        .run(platform, key, taskId, new Date().toISOString());
      if (Number(claimed.changes) !== 1) continue;
      try {
        const thread = await this.thread(platform, connector, config.channelId!, task);
        const content = build(config);
        const ref = await connector.post(thread, {
          ...content,
          text: `${content.text}${this.link(config, taskId)}`,
          ...(needsYou ? { mentions: this.mentions(platform) } : {}),
        });
        this.db
          .prepare(
            "UPDATE chat_messages SET message_ref = ? WHERE platform = ? AND message_key = ?",
          )
          .run(ref, platform, key);
      } catch {
        // Let a later event or restart try again.
        this.db
          .prepare("DELETE FROM chat_messages WHERE platform = ? AND message_key = ?")
          .run(platform, key);
      }
    }
  }

  /** Close an open message: replace its buttons with what happened. */
  private async close(key: string, outcome: string) {
    for (const { platform, connector } of this.active()) {
      const row = this.db
        .prepare(
          "SELECT message_ref, state FROM chat_messages WHERE platform = ? AND message_key = ?",
        )
        .get(platform, key) as { message_ref: string | null; state: string } | undefined;
      if (row?.state !== "open") continue;
      this.db
        .prepare("UPDATE chat_messages SET state = 'closed' WHERE platform = ? AND message_key = ?")
        .run(platform, key);
      if (row.message_ref)
        await connector.update(row.message_ref, { text: outcome, buttons: [] }).catch(() => {});
    }
  }

  private openKeys(taskId: string, prefix: string): string[] {
    return (
      this.db
        .prepare(
          "SELECT DISTINCT message_key FROM chat_messages WHERE task_id = ? AND state = 'open' AND message_key LIKE ?",
        )
        .all(taskId, `${prefix}%`) as { message_key: string }[]
    ).map((row) => row.message_key);
  }

  private async onEvent(event: EventEnvelope): Promise<void> {
    if (!this.active().length || !event.taskId) return;
    await this.handleEvent(event);
    if (
      event.type === "interaction.requested" ||
      event.type === "interaction.responded" ||
      event.type === "task.updated" ||
      event.type === "task.awaiting_review" ||
      event.type === "task.merged" ||
      event.type === "task.completed_no_changes" ||
      event.type === "task.changes_kept"
    )
      await this.refreshTitle(event.taskId);
  }

  private async handleEvent(event: EventEnvelope): Promise<void> {
    if (!event.taskId) return;
    const taskId = event.taskId;
    const task = this.repos.getTask(taskId);
    if (!task) return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.type === "interaction.requested") {
      const interaction = this.repos.getInteraction(String(payload.interactionId ?? ""));
      if (interaction?.status === "pending") await this.postInteraction(task, interaction);
    } else if (event.type === "interaction.responded") {
      await this.close(`interaction:${payload.interactionId}`, "✓ Answered in Kith.");
    } else if (
      event.type === "task.updated" ||
      (event.type === "process.output" && payload.workflowChanged === true)
    ) {
      if (
        event.type === "task.updated" ||
        (payload.kind === "supervisor_decision" && this.kith.pendingPlan(taskId))
      )
        await this.onTaskUpdated(task, payload);
      // The lead's questions: each posted once when asked, closed once answered.
      await this.syncQuestions(task);
    } else if (event.type === "task.awaiting_review") {
      for (const key of this.openKeys(taskId, "stop:")) await this.close(key, "✓ Resumed.");
      if (payload.resultKind === "already_satisfied" || payload.workspaceKind === "project") {
        await this.post(taskId, `review:${event.id}`, () => ({
          text: `**Needs you: review the result**\n${this.header(task)} is ready for review.\n${this.kith.reviewLine(taskId)}`,
          buttons: [],
        }));
        return;
      }
      const check = await this.kith.canMerge(taskId).catch(() => null);
      await this.post(taskId, `review:${event.id}`, () => ({
        text: `${check?.conflict ? "**Needs you: resolve conflicts**" : "**Needs you: review and merge**"}\n✅ ${this.header(task)} is ready for review.\n${this.kith.reviewLine(taskId)}${check && !check.ok ? `\n⚠ ${check.reason}` : ""}`,
        buttons: check?.conflict
          ? [{ id: `resolve:${taskId}`, label: "Resolve conflicts", style: "primary" }]
          : [{ id: `merge:${taskId}`, label: "Merge", style: "primary" }],
      }));
    } else if (event.type === "task.merged") {
      for (const key of this.openKeys(taskId, "review:")) await this.close(key, "✓ Merged.");
    } else if (event.type === "task.changes_kept") {
      for (const key of this.openKeys(taskId, "review:")) await this.close(key, "✓ Changes kept.");
    } else if (event.type === "task.completed_no_changes") {
      for (const key of this.openKeys(taskId, "review:"))
        await this.close(key, "✓ Closed with no changes.");
    } else if (event.type === "workflow.done") {
      // Workflow events carry no task; nothing to post per task.
    }
  }

  private async onTaskUpdated(task: Task, payload: Record<string, unknown>) {
    const plan = this.kith.pendingPlan(task.id);
    if (plan) {
      const planKey = `plan:${plan.decisionId}`;
      for (const key of this.openKeys(task.id, "plan:"))
        if (key !== planKey) await this.close(key, "✓ Plan revised.");
      const open = openOf(this.kith.leadQuestions(task.id).questions);
      // Open questions: a reply answers the oldest; approving takes the suggested answers.
      const questions = open.length
        ? `\nOpen questions:\n${open.map((question) => `• ${question.text.slice(0, 300)}`).join("\n")}${open.some((question) => question.suggested !== null) ? "\nApproving takes the suggested answers." : ""}\nReply in this thread to answer the oldest open question; the lead revises the plan with your answer.`
        : "\nReply in this thread to ask for changes.";
      await this.post(task.id, planKey, () => ({
        text: `**Needs you: approve the plan**\n📋 ${this.header(task)}: the lead proposed a plan.\n${plan.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}${questions}`,
        buttons: (() => {
          const item = this.kith.needs(task.id).find((entry) => entry.kind === "plan");
          return item ? needButtons(task.id, item) : [];
        })(),
      }));
      return;
    }
    // A plan that was approved or revised elsewhere: close its message.
    for (const key of this.openKeys(task.id, "plan:")) await this.close(key, "✓ Plan handled.");
    if (payload.status === "needs_attention" && !this.openKeys(task.id, "stop:").length) {
      const reason = String(payload.summary ?? task.lastResultSummary ?? "It needs you.");
      // The same answers as the task's stop panel; a reply still resumes it with a message.
      const stop = this.kith.needs(task.id).find((entry) => entry.kind === "stop");
      // An answered stop that waits for running agents is not waiting on you: nothing to post.
      if (stop) {
        const buttons = needButtons(task.id, stop);
        await this.post(task.id, `stop:${Date.now()}`, () => ({
          text: `**Needs you: ${buttons.length ? "choose or send a message" : "send a message"}**\n⏸ ${this.header(task)} stopped: ${reason.slice(0, 1500)}\n${buttons.length ? "Pick an answer, or reply" : "Reply"} in this thread with a message to resume it.`,
          buttons,
        }));
      }
    } else if (payload.status === "running")
      for (const key of this.openKeys(task.id, "stop:")) await this.close(key, "✓ Resumed.");
  }

  private async postInteraction(task: Task, interaction: Interaction) {
    await this.post(task.id, `interaction:${interaction.id}`, (config) => {
      if (interaction.kind === "question")
        return {
          text: `**Needs you: answer a question**\n❓ ${this.header(task)} asks: ${interaction.displaySummary.slice(0, 1500)}\nReply in this thread with your answer.`,
          buttons: [],
        };
      const what = config.showCommands
        ? `: ${interaction.displaySummary.slice(0, 1000)}${interaction.resource ? ` (${interaction.resource})` : ""}`
        : " (details in Kith)";
      // The same item and answers as the Kith screens; each button carries its answer.
      const item = this.kith.needs(task.id).find((entry) => entry.id === interaction.id);
      const buttons: ChatButton[] = item ? needButtons(task.id, item) : [];
      return {
        text: `**Needs you: permission**\n🔐 ${this.header(task)} asks permission${what}`,
        buttons,
      };
    });
  }

  /**
   * Post each open lead question to the task's thread once (its options, the suggested one
   * marked, and what waits for it), and close the message of one no longer open with its answer.
   */
  private async syncQuestions(task: Task) {
    const { questions, plan } = this.kith.leadQuestions(task.id);
    for (const question of openOf(questions))
      await this.post(task.id, `leadq:${question.id}`, () => ({
        text: [
          "**Needs you: answer the lead's question**",
          `❓ The lead asks: ${question.text.slice(0, 1500)}`,
          ...question.options.map(
            (option, index) =>
              `${index + 1}. ${option.label}${index === question.suggested ? " (suggested)" : ""}${option.detail ? ` — ${option.detail.slice(0, 300)}` : ""}`,
          ),
          `Waits: ${waitsLabel(question, plan)}`,
          "Reply in this thread to answer; a reply answers the oldest open question.",
        ].join("\n"),
        buttons: [],
      }));
    for (const key of this.openKeys(task.id, "leadq:")) {
      const question = questions.find((entry) => entry.id === key.slice("leadq:".length));
      if (question?.status !== "open") await this.close(key, questionOutcome(question));
    }
  }

  /** Re-post what still waits for you (after a restart or turning the connection on). */
  private async catchUp(_platform: ChatPlatform) {
    for (const interaction of this.repos.listInteractions({ status: "pending" }) as Interaction[]) {
      const task = this.repos.getTask(interaction.taskId);
      if (task) await this.postInteraction(task, interaction);
    }
    for (const task of this.repos.listTasks(undefined, false)) {
      const plan = this.kith.pendingPlan(task.id);
      if (plan) await this.onTaskUpdated(task, {});
      await this.syncQuestions(task);
    }
  }

  // ---------------------------------------------------------------- acting

  /** Allowed people are listed by user ID or by username (Discord usernames are unique). */
  private allowed(platform: ChatPlatform, user: ChatUser, channelId: string): boolean {
    const config = this.stored(platform);
    const listed = config.allowedUserIds.map((entry) => entry.replace(/^@/, "").toLowerCase());
    const byName = listed.includes(user.name.toLowerCase());
    const person = listed.includes(user.id.toLowerCase()) || byName;
    // Listed by username: remember the ID so later posts can mention them.
    if (person && byName && config.knownIds[user.name.toLowerCase()] !== user.id)
      this.remember(platform, { [user.name.toLowerCase()]: user.id });
    return person && channelId === config.channelId;
  }

  private async refuse(platform: ChatPlatform, threadRef: string, user: ChatUser) {
    await this.connectors
      .get(platform)
      ?.notice(threadRef, user, "You are not allowed to act on Kith tasks here.")
      .catch(() => {});
  }

  private record(taskId: string, platform: ChatPlatform, user: ChatUser, action: string) {
    this.repos.appendAudit("user", `chat.${action}`, taskId, {
      platform,
      user: user.name,
      userId: user.id,
    });
  }

  private async onClick(
    platform: ChatPlatform,
    click: { user: ChatUser; actionId: string; messageRef: string; channelId: string },
  ) {
    const [action, target, extra] = click.actionId.split(":");
    const row = this.db
      .prepare(
        "SELECT message_key, task_id, state FROM chat_messages WHERE platform = ? AND message_ref = ?",
      )
      .get(platform, click.messageRef) as
      | { message_key: string; task_id: string; state: string }
      | undefined;
    const connector = this.connectors.get(platform);
    if (!row || !connector) return;
    if (!this.allowed(platform, click.user, click.channelId)) {
      await this.refuse(platform, click.messageRef, click.user);
      return;
    }
    const done = (text: string) => this.close(row.message_key, text);
    // Approving, merging and resolving act on a settled task; one that has just asked for you
    // may still be finishing its turn for a moment. (Permission answers are mid-turn: no wait.)
    if (
      action === "approve" ||
      action === "need" ||
      action === "merge" ||
      action === "resolve" ||
      action === "stopanswer"
    )
      for (let waited = 0; this.kith.isActive(row.task_id) && waited < 10_000; waited += 200)
        await new Promise((resolve) => setTimeout(resolve, 200));
    const via = `by ${click.user.name} in ${platform === "discord" ? "Discord" : "Slack"}`;
    try {
      if (row.state !== "open")
        throw new HarnessError("INVALID_STATE_TRANSITION", "Already handled.");
      if (action === "need") {
        const [, , encoded, answer] = click.actionId.split(":");
        const itemId = decodeURIComponent(encoded ?? "");
        const item = this.kith.needs(target!).find((entry) => entry.id === itemId);
        const chosen = item?.actions.find((entry) => entry.id === answer);
        if (!item || !chosen)
          throw new HarnessError("INVALID_STATE_TRANSITION", "Already handled.");
        await this.kith.answerNeed(target!, itemId, answer!);
        const denied = chosen.tone === "danger";
        // Kith's history names chat actions as before: approve, allow, deny, stop.<answer>.
        this.record(
          row.task_id,
          platform,
          click.user,
          item.kind === "plan"
            ? answer!
            : item.kind === "stop"
              ? `stop.${answer}`
              : denied
                ? "deny"
                : "allow",
        );
        await done(`${denied ? "✗" : "✓"} ${ANSWERED[chosen.label] ?? chosen.label} ${via}.`);
      } else if (action === "approve") {
        const plan = this.kith.pendingPlan(target!);
        if (!plan || plan.decisionId !== extra)
          throw new HarnessError("INVALID_STATE_TRANSITION", "Already handled.");
        await this.kith.approve(target!, extra!);
        this.record(row.task_id, platform, click.user, "approve");
        await done(`✓ Plan approved ${via}.`);
      } else if (action === "answer" || action === "allow" || action === "deny") {
        const interaction = this.repos.getInteraction(target!);
        if (interaction?.status !== "pending")
          throw new HarnessError("INVALID_STATE_TRANSITION", "Already handled.");
        // Buttons posted before answers were carried: allow = once, deny = reject.
        const response = action === "answer" ? extra! : action === "allow" ? "once" : "reject";
        const choice = permissionChoices(interaction).find((entry) => entry.response === response);
        if (!choice) throw new HarnessError("INVALID_STATE_TRANSITION", "Already handled.");
        await this.kith.respond(target!, { response });
        const denied = DENY_ANSWERS.has(response);
        this.record(row.task_id, platform, click.user, denied ? "deny" : "allow");
        await done(`${denied ? "✗" : "✓"} ${ANSWERED[choice.label] ?? choice.label} ${via}.`);
      } else if (action === "stopanswer") {
        const choice = this.kith.stopChoices(target!).find((entry) => entry.response === extra);
        if (!choice) throw new HarnessError("INVALID_STATE_TRANSITION", "Already handled.");
        await this.kith.answerStop(target!, choice.response);
        this.record(row.task_id, platform, click.user, `stop.${choice.response}`);
        await done(`✓ ${ANSWERED[choice.label] ?? choice.label} ${via}.`);
      } else if (action === "merge") {
        await this.kith.merge(target!);
        this.record(row.task_id, platform, click.user, "merge");
        await done(`✓ Merged ${via}.`);
      } else if (action === "resolve") {
        await this.kith.resolve(target!);
        this.record(row.task_id, platform, click.user, "resolve");
        await done(`↻ Resolving conflicts (asked ${via}). You will be asked to review again.`);
      }
      await this.refreshTitle(row.task_id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "Already handled.") await done("✓ Already handled.");
      else {
        const thread = this.threadOf(platform, row.task_id);
        if (thread)
          await connector.post(thread, { text: `⚠ Could not do that: ${message}`, buttons: [] });
      }
    }
  }

  private threadOf(platform: ChatPlatform, taskId: string): string | null {
    return (
      (
        this.db
          .prepare("SELECT thread_ref FROM chat_threads WHERE platform = ? AND task_id = ?")
          .get(platform, taskId) as { thread_ref: string } | undefined
      )?.thread_ref ?? null
    );
  }

  private async onReply(
    platform: ChatPlatform,
    reply: { user: ChatUser; threadRef: string; text: string; channelId: string },
  ) {
    const row = this.db
      .prepare("SELECT task_id FROM chat_threads WHERE platform = ? AND thread_ref = ?")
      .get(platform, reply.threadRef) as { task_id: string } | undefined;
    const connector = this.connectors.get(platform);
    if (!row || !connector || !reply.text.trim()) return;
    if (!this.allowed(platform, reply.user, reply.channelId)) {
      await this.refuse(platform, reply.threadRef, reply.user);
      return;
    }
    const taskId = row.task_id;
    const say = (text: string) => connector.post(reply.threadRef, { text, buttons: [] });
    // A task that has just asked for you may still be wrapping up its turn for a moment.
    for (let waited = 0; this.kith.isActive(taskId) && waited < 10_000; waited += 200)
      await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      const question = (
        this.repos.listInteractions({ taskId, status: "pending" }) as Interaction[]
      ).find((entry) => entry.kind === "question");
      if (question) {
        await this.kith.respond(question.id, {
          response: "answer",
          answers: [[reply.text.trim()]],
        });
        this.record(taskId, platform, reply.user, "answer");
        await this.close(
          `interaction:${question.id}`,
          `✓ Answered: ${reply.text.trim().slice(0, 200)}`,
        );
      } else {
        // A reply answers the lead's oldest open question (Kith's Chat box does the same).
        const [asked] = openOf(this.kith.leadQuestions(taskId).questions);
        if (this.kith.pendingPlan(taskId)) {
          await this.kith.revise(taskId, reply.text.trim());
          this.record(taskId, platform, reply.user, "revise");
          await say(
            asked
              ? `↻ Sent to the lead as your answer to “${asked.text.slice(0, 200)}”; it revises the plan.`
              : "↻ Sent to the lead to revise the plan.",
          );
        } else if (this.kith.isActive(taskId) && !asked) {
          await say("The task is working right now. Reply again when it asks for you.");
        } else {
          await this.kith.resume(taskId, reply.text.trim());
          this.record(taskId, platform, reply.user, asked ? "answer" : "message");
          await say(
            asked
              ? `↻ Sent to the lead as your answer to “${asked.text.slice(0, 200)}”.`
              : "↻ Message sent; the task is resuming.",
          );
        }
        if (asked) await this.syncQuestions(this.repos.getTask(taskId)!);
      }
    } catch (error) {
      await say(`⚠ Could not do that: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
