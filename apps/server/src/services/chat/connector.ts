import type { ChatPlatform } from "@kith/contracts";

/** A button on a chat message. Its id says what it does: "<action>:<target>". */
export interface ChatButton {
  id: string;
  label: string;
  style?: "primary" | "danger" | "secondary";
}

export interface ChatPost {
  text: string;
  buttons: ChatButton[];
  /** Platform user IDs to @-mention: this needs them, so they get a notification. */
  mentions?: string[];
}

export interface ChatUser {
  id: string;
  name: string;
}

export interface ChatHandlers {
  onClick(click: { user: ChatUser; actionId: string; messageRef: string; channelId: string }): void;
  onReply(reply: { user: ChatUser; threadRef: string; text: string; channelId: string }): void;
  onStatus(status: "connecting" | "connected" | "error", error?: string): void;
}

/**
 * One chat platform. Kith opens the connection outwards (Discord Gateway, Slack Socket Mode),
 * so no public address is needed. Everything Kith-specific lives in ChatBridge; a connector
 * only moves messages, buttons and replies.
 */
export interface ChatConnector {
  readonly platform: ChatPlatform;
  start(handlers: ChatHandlers): Promise<void>;
  stop(): Promise<void>;
  /** A thread for a task in the channel, started by a message showing `title`; returns its reference. */
  createThread(channelId: string, title: string): Promise<string>;
  /** Change the thread's starting message in the channel (the task's status at a glance). */
  setThreadTitle(threadRef: string, title: string): Promise<void>;
  /** Find user IDs for usernames in the channel's server or workspace; unknown names are left out. */
  lookupUsers(channelId: string, names: string[]): Promise<Record<string, string>>;
  post(threadRef: string, post: ChatPost): Promise<string>;
  update(messageRef: string, post: ChatPost): Promise<void>;
  /** Reply privately (or quietly) to someone who may not act. */
  notice(threadRef: string, user: ChatUser, text: string): Promise<void>;
}
