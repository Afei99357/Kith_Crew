import type { ChatConnection, ChatPlatform } from "@kith/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { ErrorText, Field, Panel } from "../ui.js";
import { CodeSnippet } from "./CodeSnippet.js";

const SLACK_MANIFEST = JSON.stringify(
  {
    display_information: { name: "Kith" },
    features: { bot_user: { display_name: "Kith", always_online: true } },
    oauth_config: {
      scopes: {
        bot: ["chat:write", "channels:history", "groups:history", "users:read"],
      },
    },
    settings: {
      event_subscriptions: { bot_events: ["message.channels", "message.groups"] },
      interactivity: { is_enabled: true },
      socket_mode_enabled: true,
    },
  },
  null,
  2,
);

const LABEL: Record<ChatPlatform, string> = { discord: "Discord", slack: "Slack" };

/** Settings → Integrations: answer Kith from Slack or Discord. */
export function ChatSettings() {
  return (
    <Panel title="Chat: answer Kith from Slack or Discord">
      <div className="stack">
        <p className="muted small">
          When a task needs you (approve a plan, allow a command, answer a question, review and
          merge), Kith posts it in a thread per task and you act with buttons or by replying. Kith
          connects out to Slack or Discord, so nothing needs to be reachable from the internet. Only
          the people you list can act.
        </p>
        <ChatCard platform="discord" />
        <ChatCard platform="slack" />
      </div>
    </Panel>
  );
}

function ChatCard({ platform }: { platform: ChatPlatform }) {
  const [connection, setConnection] = useState<ChatConnection | null>(null);
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [channelId, setChannelId] = useState("");
  const [people, setPeople] = useState("");
  const [linkBase, setLinkBase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** Fill the form from what is saved: on opening and after saving, never while typing. */
  const fill = useCallback((next: ChatConnection) => {
    setConnection(next);
    setChannelId(next.channelId ?? "");
    setPeople(next.allowedUserIds.join(", "));
    setLinkBase(next.linkBase ?? "");
  }, []);
  useEffect(() => {
    void api
      .chat(platform)
      .then(fill)
      .catch(() => {});
    // The connection status changes in the background; refresh only the status.
    const timer = window.setInterval(
      () =>
        void api
          .chat(platform)
          .then((next) =>
            setConnection((current) =>
              current ? { ...current, status: next.status, error: next.error } : next,
            ),
          )
          .catch(() => {}),
      5000,
    );
    return () => window.clearInterval(timer);
  }, [platform, fill]);

  const save = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.configureChat(platform, {
        enabled,
        ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
        ...(appToken.trim() ? { appToken: appToken.trim() } : {}),
        channelId: channelId.trim(),
        allowedUserIds: people
          .split(/[,\s]+/)
          .map((id) => id.trim())
          .filter(Boolean),
        linkBase: linkBase.trim() || null,
      });
      fill(next);
      setBotToken("");
      setAppToken("");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  if (!connection) return null;
  const status = {
    off: { label: "Off", tone: "muted" },
    connecting: { label: "Connecting…", tone: "info" },
    connected: { label: "Connected", tone: "ok" },
    error: { label: "Error", tone: "danger" },
  }[connection.status];

  return (
    <section className="chat-card stack">
      <div className="row spread wrap">
        <strong>{LABEL[platform]}</strong>
        <span className={`badge badge-${status.tone}`}>{status.label}</span>
      </div>
      {connection.error ? <p className="small danger-text">{connection.error}</p> : null}
      <ErrorText error={error} onDismiss={() => setError(null)} />
      {notice ? <p className="notice small">{notice}</p> : null}

      <details>
        <summary className="small">How to set up {LABEL[platform]}</summary>
        {platform === "discord" ? (
          <ol className="small setup-steps">
            <li>
              Open the Discord Developer Portal (discord.com/developers/applications) and create a
              New Application named Kith.
            </li>
            <li>
              In <b>Bot</b>: click Reset Token and copy the <b>bot token</b>. Under Privileged
              Gateway Intents, turn on <b>Message Content Intent</b> (needed to read your replies).
            </li>
            <li>
              In <b>OAuth2 → URL Generator</b>: tick <b>bot</b>, then the permissions Send Messages,
              Create Public Threads, Send Messages in Threads, Read Message History. Open the
              generated link and add the bot to your server.
            </li>
            <li>
              In Discord, turn on Developer Mode (User Settings → Advanced). Right-click the channel
              → <b>Copy Channel ID</b>; right-click yourself → <b>Copy User ID</b>.
            </li>
            <li>Paste them below, then Save &amp; connect and Send a test message.</li>
          </ol>
        ) : (
          <ol className="small setup-steps">
            <li>
              Open api.slack.com/apps → <b>Create New App → From an app manifest</b>, pick your
              workspace, and paste the manifest.
              <CodeSnippet
                title="Slack app manifest"
                text={SLACK_MANIFEST}
                copyLabel="Copy manifest"
              />
            </li>
            <li>
              <b>Install to Workspace</b>, then copy the <b>Bot User OAuth Token</b> (xoxb-…) from
              OAuth &amp; Permissions.
            </li>
            <li>
              In <b>Basic Information → App-Level Tokens</b>, generate a token with the{" "}
              <b>connections:write</b> scope and copy it (xapp-…).
            </li>
            <li>
              Invite the app to your channel. The channel ID is at the bottom of the channel's
              details; your member ID is in your profile → ⋮ → Copy member ID.
              <CodeSnippet title="Slack invite command" text="/invite @Kith" />
            </li>
            <li>Paste them below, then Save &amp; connect and Send a test message.</li>
          </ol>
        )}
      </details>

      <div className="grid-2">
        <Field label={platform === "slack" ? "Bot token (xoxb-…)" : "Bot token"}>
          <input
            type="password"
            autoComplete="off"
            placeholder={connection.configured ? "Saved; paste to replace" : ""}
            value={botToken}
            onChange={(event) => setBotToken(event.target.value)}
          />
        </Field>
        {platform === "slack" ? (
          <Field label="App-level token (xapp-…)">
            <input
              type="password"
              autoComplete="off"
              placeholder={connection.configured ? "Saved; paste to replace" : ""}
              value={appToken}
              onChange={(event) => setAppToken(event.target.value)}
            />
          </Field>
        ) : null}
        <Field label="Channel ID">
          <input value={channelId} onChange={(event) => setChannelId(event.target.value)} />
        </Field>
        <Field
          label="People who may act"
          hint="Discord usernames or user IDs (Slack: member IDs), separated by commas."
        >
          <input value={people} onChange={(event) => setPeople(event.target.value)} />
        </Field>
        <Field
          label="Kith address for links (optional)"
          hint="For example your Tailscale address. Without one, messages have no Open in Kith link."
        >
          <input
            placeholder="http://my-computer:8787"
            value={linkBase}
            onChange={(event) => setLinkBase(event.target.value)}
          />
        </Field>
      </div>
      <label className="checkbox small">
        <input
          type="checkbox"
          checked={connection.showCommands}
          disabled={busy}
          onChange={(event) =>
            void api
              .configureChat(platform, { showCommands: event.target.checked })
              .then(setConnection)
              .catch((caught) => setError(String(caught)))
          }
        />
        <span>Show the command in permission messages</span>
      </label>
      <div className="row wrap">
        <button type="button" className="primary" disabled={busy} onClick={() => void save(true)}>
          {connection.enabled ? "Save" : "Save & connect"}
        </button>
        {connection.enabled ? (
          <>
            <button
              type="button"
              disabled={busy || connection.status !== "connected"}
              onClick={async () => {
                setError(null);
                try {
                  await api.testChat(platform);
                  setNotice("Test message sent. Check the channel.");
                } catch (caught) {
                  setError(errorMessage(caught));
                }
              }}
            >
              Send a test message
            </button>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => void save(false)}
            >
              Turn off
            </button>
          </>
        ) : null}
      </div>
    </section>
  );
}
