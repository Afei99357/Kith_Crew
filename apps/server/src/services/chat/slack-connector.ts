import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import type { ChatConnector, ChatHandlers, ChatPost, ChatUser } from "./connector.js";

/** Slack writes bold as *text*; the bridge writes **text**. */
const mrkdwn = (text: string) => text.replace(/\*\*(.+?)\*\*/g, "*$1*").slice(0, 2900);

/**
 * Slack through an app in Socket Mode. Kith opens the connection itself (app-level token), so
 * no public address is needed. A thread is "<channel>/<parent ts>"; a message "<channel>/<ts>".
 */
export class SlackConnector implements ChatConnector {
  readonly platform = "slack" as const;
  private socket: SocketModeClient | null = null;
  private readonly web: WebClient;

  constructor(
    botToken: string,
    private readonly appToken: string,
  ) {
    this.web = new WebClient(botToken);
  }

  async start(handlers: ChatHandlers): Promise<void> {
    const socket = new SocketModeClient({ appToken: this.appToken });
    this.socket = socket;
    handlers.onStatus("connecting");
    socket.on("connected", () => handlers.onStatus("connected"));
    socket.on("error", (error: Error) => handlers.onStatus("error", error.message));
    socket.on("interactive", async ({ body, ack }) => {
      await ack();
      if (body?.type !== "block_actions") return;
      const action = body.actions?.[0];
      if (!action) return;
      handlers.onClick({
        user: { id: body.user.id, name: body.user.username ?? body.user.name ?? body.user.id },
        actionId: action.action_id,
        messageRef: `${body.channel.id}/${body.message.ts}`,
        channelId: body.channel.id,
      });
    });
    socket.on("message", async ({ event, ack }) => {
      await ack();
      // Only people's replies inside a thread.
      if (!event?.thread_ts || event.bot_id || event.subtype || event.thread_ts === event.ts)
        return;
      handlers.onReply({
        user: { id: event.user, name: event.user },
        threadRef: `${event.channel}/${event.thread_ts}`,
        text: event.text ?? "",
        channelId: event.channel,
      });
    });
    await socket.start();
  }

  async stop(): Promise<void> {
    await this.socket?.disconnect().catch(() => {});
    this.socket = null;
  }

  async createThread(channelId: string, title: string): Promise<string> {
    const result = await this.web.chat.postMessage({ channel: channelId, text: mrkdwn(title) });
    return `${channelId}/${result.ts}`;
  }

  async setThreadTitle(threadRef: string, title: string): Promise<void> {
    const [channel, ts] = threadRef.split("/");
    await this.web.chat.update({ channel: channel!, ts: ts!, text: mrkdwn(title) });
  }

  /** Slack people are listed by member ID (U…); usernames are matched against the workspace. */
  async lookupUsers(_channelId: string, names: string[]): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    if (!names.length) return found;
    const result = await this.web.users.list({ limit: 1000 }).catch(() => null);
    for (const member of result?.members ?? []) {
      const handles = [member.name, member.profile?.display_name, member.real_name]
        .filter((value): value is string => Boolean(value))
        .map((value) => value.toLowerCase());
      for (const name of names) if (member.id && handles.includes(name)) found[name] = member.id;
    }
    return found;
  }

  private text(post: ChatPost) {
    const prefix = (post.mentions ?? []).map((id) => `<@${id}>`).join(" ");
    return mrkdwn(`${prefix ? `${prefix} ` : ""}${post.text}`);
  }

  private blocks(post: ChatPost) {
    return [
      { type: "section", text: { type: "mrkdwn", text: this.text(post) } },
      ...(post.buttons.length
        ? [
            {
              type: "actions",
              elements: post.buttons.map((button) => ({
                type: "button",
                action_id: button.id.slice(0, 255),
                text: { type: "plain_text", text: button.label },
                ...(button.style && button.style !== "secondary" ? { style: button.style } : {}),
              })),
            },
          ]
        : []),
    ];
  }

  async post(threadRef: string, post: ChatPost): Promise<string> {
    const [channel, threadTs] = threadRef.split("/");
    const result = await this.web.chat.postMessage({
      channel: channel!,
      thread_ts: threadTs!,
      text: this.text(post),
      blocks: this.blocks(post),
    });
    return `${channel}/${result.ts}`;
  }

  async update(messageRef: string, post: ChatPost): Promise<void> {
    const [channel, ts] = messageRef.split("/");
    await this.web.chat.update({
      channel: channel!,
      ts: ts!,
      text: this.text(post),
      blocks: this.blocks(post),
    });
  }

  async notice(threadRef: string, user: ChatUser, text: string): Promise<void> {
    const [channel, threadTs] = threadRef.split("/");
    await this.web.chat.postEphemeral({
      channel: channel!,
      user: user.id,
      thread_ts: threadTs!,
      text,
    });
  }
}
