import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  type Message,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import type { ChatConnector, ChatHandlers, ChatPost, ChatUser } from "./connector.js";

const LIMIT = 1900;

/**
 * Discord through a bot. Kith opens the Gateway connection itself, so no public address is
 * needed. Message references are "<threadId>/<messageId>"; a thread reference is its id.
 */
export class DiscordConnector implements ChatConnector {
  readonly platform = "discord" as const;
  private client: Client | null = null;

  constructor(private readonly token: string) {}

  async start(handlers: ChatHandlers): Promise<void> {
    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        // Needed to read replies in task threads (enable "Message Content" for the bot).
        GatewayIntentBits.MessageContent,
      ],
    });
    this.client = client;
    handlers.onStatus("connecting");
    client.once(Events.ClientReady, () => handlers.onStatus("connected"));
    client.on(Events.Error, (error) => handlers.onStatus("error", error.message));
    client.on(Events.InteractionCreate, async (interaction) => {
      if (!interaction.isButton()) return;
      await interaction.deferUpdate().catch(() => {});
      // Discord does not always include the thread with a click; look it up to find its channel.
      const channel =
        interaction.channel ??
        (await client.channels.fetch(interaction.channelId).catch(() => null));
      const parent = channel?.isThread() ? channel.parentId : channel?.id;
      handlers.onClick({
        user: { id: interaction.user.id, name: interaction.user.username },
        actionId: interaction.customId,
        messageRef: `${interaction.channelId}/${interaction.message.id}`,
        channelId: parent ?? "",
      });
    });
    client.on(Events.MessageCreate, (message: Message) => {
      if (message.author.bot || !message.channel.isThread()) return;
      handlers.onReply({
        user: { id: message.author.id, name: message.author.username },
        threadRef: message.channel.id,
        text: message.content,
        channelId: message.channel.parentId ?? "",
      });
    });
    await client.login(this.token);
  }

  async stop(): Promise<void> {
    await this.client?.destroy();
    this.client = null;
  }

  private async channel<T>(id: string): Promise<T> {
    if (!this.client) throw new Error("Discord is not connected.");
    const channel = await this.client.channels.fetch(id);
    if (!channel) throw new Error(`Discord channel ${id} not found or not visible to the bot.`);
    return channel as T;
  }

  async createThread(channelId: string, title: string): Promise<string> {
    const channel = await this.channel<TextChannel>(channelId);
    const starter = await channel.send(title.slice(0, LIMIT));
    const thread = await starter.startThread({ name: title.slice(0, 100) || "Kith task" });
    return thread.id;
  }

  async setThreadTitle(threadRef: string, title: string): Promise<void> {
    const thread = await this.channel<ThreadChannel>(threadRef);
    const starter = await thread.fetchStarterMessage();
    if (starter && starter.content !== title.slice(0, LIMIT))
      await starter.edit({ content: title.slice(0, LIMIT) });
  }

  async lookupUsers(channelId: string, names: string[]): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    if (!names.length) return found;
    const channel = await this.channel<TextChannel>(channelId);
    for (const name of names) {
      const members = await channel.guild.members
        .search({ query: name, limit: 10 })
        .catch(() => null);
      const member = members?.find((entry) => entry.user.username.toLowerCase() === name);
      if (member) found[name] = member.user.id;
    }
    return found;
  }

  private body(post: ChatPost) {
    const components = post.buttons.length
      ? [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            post.buttons.slice(0, 5).map((button) =>
              new ButtonBuilder()
                .setCustomId(button.id.slice(0, 100))
                .setLabel(button.label)
                .setStyle(
                  button.style === "danger"
                    ? ButtonStyle.Danger
                    : button.style === "primary"
                      ? ButtonStyle.Primary
                      : ButtonStyle.Secondary,
                ),
            ),
          ),
        ]
      : [];
    const mentions = post.mentions ?? [];
    const prefix = mentions.map((id) => `<@${id}>`).join(" ");
    return {
      content: `${prefix ? `${prefix} ` : ""}${post.text}`.slice(0, LIMIT),
      components,
      // Notify exactly the people this needs, nobody else.
      allowedMentions: { users: mentions, parse: [] as never[] },
    };
  }

  async post(threadRef: string, post: ChatPost): Promise<string> {
    const thread = await this.channel<ThreadChannel>(threadRef);
    const message = await thread.send(this.body(post));
    return `${threadRef}/${message.id}`;
  }

  async update(messageRef: string, post: ChatPost): Promise<void> {
    const [threadId, messageId] = messageRef.split("/");
    const thread = await this.channel<ThreadChannel>(threadId!);
    const message = await thread.messages.fetch(messageId!);
    await message.edit(this.body(post));
  }

  async notice(threadRef: string, user: ChatUser, text: string): Promise<void> {
    const thread = await this.channel<ThreadChannel>(threadRef.split("/")[0]!);
    await thread.send({ content: `<@${user.id}> ${text}`.slice(0, LIMIT), components: [] });
  }
}
