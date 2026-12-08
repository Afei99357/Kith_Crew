import type {
  Project,
  Webhook,
  WebhookDelivery,
  WebhookKind,
  WebhookPreset,
  WebhookProfile,
  WebhookTaskEventType,
} from "@kith/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { EmptyState, ErrorText, Field, formatTime, Modal, Panel } from "../ui.js";

const TASK_EVENTS: WebhookTaskEventType[] = [
  "task.needs_attention",
  "task.awaiting_review",
  "task.merged",
  "task.completed_no_changes",
  "task.changes_kept",
  "task.failed",
  "task.cancelled",
];

const EVENT_LABELS: Record<WebhookTaskEventType | "webhook.test", string> = {
  "task.needs_attention": "Needs your input",
  "task.awaiting_review": "Ready for review",
  "task.merged": "Task finished",
  "task.completed_no_changes": "Closed with no changes",
  "task.changes_kept": "Changes kept",
  "task.failed": "Task failed",
  "task.cancelled": "Task cancelled",
  "webhook.test": "Test message",
};

const PRESET_LABELS: Record<WebhookPreset, string> = {
  attention: "Attention, review and results",
  all: "All results",
  custom: "Custom",
};

const PROFILE_LABELS: Record<WebhookProfile, string> = {
  minimal: "Minimal — IDs, status and your own title",
  standard: "Standard — task titles, questions and errors",
};

const GRACE_LABELS: Record<number, string> = {
  0: "Immediately",
  60: "1 minute",
  180: "3 minutes",
  600: "10 minutes",
};

const DELIVERY_STATUS: Record<WebhookDelivery["status"], string> = {
  pending: "Queued",
  delivering: "Sending",
  retrying: "Retrying",
  delivered: "Delivered",
  failed: "Failed",
  paused: "Paused",
};

const LAST_TEST: Record<Webhook["lastTest"], string> = {
  none: "Not tested",
  success: "Test passed",
  transient_failure: "Test failed — temporary error",
  permanent_failure: "Test failed",
};

function detectKind(value: string): WebhookKind | null {
  try {
    const host = new URL(value).hostname.toLowerCase();
    if (host === "hooks.slack.com") return "slack.v1";
    if (["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"].includes(host)) {
      return "discord.v1";
    }
  } catch {
    return null;
  }
  return null;
}

function webhookState(webhook: Webhook): { label: string; className: string } {
  if (webhook.paused) return { label: "Paused", className: "badge-warn" };
  if (!webhook.enabled) return { label: "Inactive", className: "badge-muted" };
  return { label: "Active", className: "badge-ok" };
}

export function WebhookSettings({
  project,
  onChanged,
}: {
  project: Project;
  onChanged: () => void;
}) {
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [editing, setEditing] = useState<Webhook | "new" | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const nextWebhooks = await api.webhooks(project.id);
      setWebhooks(nextWebhooks);
      setSelected((current) =>
        nextWebhooks.some((webhook) => webhook.id === current)
          ? current
          : (nextWebhooks[0]?.id ?? null),
      );
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadDeliveries = useCallback(
    async (webhookId: string) => {
      try {
        setDeliveries(await api.webhookDeliveries(project.id, webhookId));
      } catch (caught) {
        setError(errorMessage(caught));
      }
    },
    [project.id],
  );

  useEffect(() => {
    if (selected) void loadDeliveries(selected);
  }, [selected, loadDeliveries]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      if (selected) await loadDeliveries(selected);
      onChanged();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const test = async (webhook: Webhook) => {
    setBusy(true);
    setError(null);
    setNotice(`Sending a test to ${webhook.name}…`);
    try {
      const delivery = await api.testWebhook(project.id, webhook.id);
      setSelected(webhook.id);
      await load();
      await loadDeliveries(webhook.id);
      onChanged();
      if (delivery.status === "delivered") {
        setNotice("Test passed. You can activate this receiver now.");
      } else if (delivery.status === "retrying" || delivery.status === "pending") {
        setNotice(`Test is retrying: ${delivery.lastError ?? "temporary delivery error"}`);
      } else {
        setNotice(`Test failed: ${delivery.lastError ?? `HTTP ${delivery.responseStatus ?? ""}`}`);
      }
    } catch (caught) {
      setError(errorMessage(caught));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <ErrorText error={error} />
      {notice ? <p className="muted small">{notice}</p> : null}
      <Panel
        title="Receivers"
        actions={
          <button type="button" className="primary" onClick={() => setEditing("new")}>
            Add receiver
          </button>
        }
      >
        <p className="muted small">
          Each receiver gets the task updates you choose while Kith is running. New receivers stay
          inactive until you test and activate them.
        </p>
        {webhooks.length === 0 ? (
          <EmptyState>No receivers yet. Add a Slack or Discord channel.</EmptyState>
        ) : (
          <div className="stack">
            {webhooks.map((webhook) => {
              const state = webhookState(webhook);
              return (
                <div
                  className={`webhook-card ${selected === webhook.id ? "selected" : ""}`}
                  key={webhook.id}
                >
                  <div className="row spread">
                    <button type="button" className="link" onClick={() => setSelected(webhook.id)}>
                      <strong>{webhook.name}</strong>
                    </button>
                    <div className="row wrap">
                      <span className={`badge ${state.className}`}>{state.label}</span>
                      <span className="badge badge-muted">
                        {webhook.kind === "slack.v1" ? "Slack" : "Discord"}
                      </span>
                    </div>
                  </div>
                  <div className="muted small">
                    {webhook.urlHost ?? "URL hidden"} ·{" "}
                    {PROFILE_LABELS[webhook.profile].split(" — ")[0]} ·{" "}
                    {PRESET_LABELS[webhook.preset]}
                    {webhook.preset === "custom" ? ` (${webhook.events.length})` : ""} ·{" "}
                    {GRACE_LABELS[webhook.graceSeconds]}
                  </div>
                  <div className="muted small">{LAST_TEST[webhook.lastTest]}</div>
                  <div className="row wrap">
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() => void test(webhook)}
                    >
                      Test
                    </button>
                    {!webhook.enabled && webhook.lastTest === "success" ? (
                      <button
                        type="button"
                        className="primary small"
                        disabled={busy}
                        onClick={() =>
                          act(() => api.updateWebhook(project.id, webhook.id, { enabled: true }))
                        }
                      >
                        Activate
                      </button>
                    ) : null}
                    {webhook.enabled ? (
                      <button
                        type="button"
                        className="ghost small"
                        disabled={busy}
                        onClick={() =>
                          act(() =>
                            api.updateWebhook(project.id, webhook.id, {
                              paused: !webhook.paused,
                            }),
                          )
                        }
                      >
                        {webhook.paused ? "Resume" : "Pause"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() => setEditing(webhook)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="danger ghost small"
                      disabled={busy}
                      onClick={() => {
                        if (!window.confirm(`Delete receiver "${webhook.name}"?`)) return;
                        void act(async () => {
                          await api.deleteWebhook(project.id, webhook.id);
                          setSelected(null);
                          setDeliveries([]);
                          setNotice(null);
                        });
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      <Panel title="Delivery history">
        {selected && deliveries.length > 0 ? (
          <table className="table">
            <thead>
              <tr>
                <th>Event</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Response</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((delivery) => (
                <tr key={delivery.id}>
                  <td>{EVENT_LABELS[delivery.eventType]}</td>
                  <td>
                    <span
                      className={`badge ${delivery.status === "delivered" ? "badge-ok" : delivery.status === "failed" ? "badge-danger" : "badge-muted"}`}
                    >
                      {DELIVERY_STATUS[delivery.status]}
                    </span>
                  </td>
                  <td>{delivery.attempts}</td>
                  <td className="muted small">
                    {delivery.responseStatus ?? "—"}{" "}
                    {delivery.lastError ?? delivery.responseExcerpt ?? ""}
                  </td>
                  <td className="muted small">{formatTime(delivery.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <EmptyState>
            No deliveries yet. Send a test, then activate the receiver to receive task updates.
          </EmptyState>
        )}
      </Panel>

      {editing ? (
        <WebhookEditor
          initial={editing === "new" ? null : editing}
          onSave={async (value) => {
            if (editing === "new") await api.createWebhook(project.id, value);
            else await api.updateWebhook(project.id, editing.id, value);
            setEditing(null);
            await load();
            onChanged();
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

function WebhookEditor({
  initial,
  onSave,
  onClose,
}: {
  initial: Webhook | null;
  onSave: (value: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<WebhookKind>(initial?.kind ?? "slack.v1");
  const [name, setName] = useState(initial?.name ?? "");
  const [url, setUrl] = useState("");
  const [profile, setProfile] = useState<WebhookProfile>(initial?.profile ?? "minimal");
  const [preset, setPreset] = useState<WebhookPreset>(initial?.preset ?? "attention");
  const [events, setEvents] = useState<WebhookTaskEventType[]>(initial?.events ?? []);
  const [graceSeconds, setGraceSeconds] = useState<Webhook["graceSeconds"]>(
    initial?.graceSeconds ?? 180,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const detected = detectKind(url);
  const mismatch = detected !== null && detected !== kind;
  const kindLabel = kind === "slack.v1" ? "Slack" : "Discord";

  return (
    <Modal title={initial ? "Edit receiver" : "Add receiver"} onClose={onClose} wide>
      <div className="stack">
        <Field label="Destination">
          <select
            value={kind}
            disabled={Boolean(initial)}
            onChange={(event) => setKind(event.target.value as WebhookKind)}
          >
            <option value="slack.v1">Slack channel (Incoming Webhook)</option>
            <option value="discord.v1">Discord channel (Webhook URL)</option>
          </select>
        </Field>
        <Field label="Name">
          <input
            value={name}
            maxLength={100}
            onChange={(event) => setName(event.target.value)}
            placeholder="Team updates"
            autoComplete="off"
          />
        </Field>
        <Field
          label="Webhook URL"
          hint={
            kind === "slack.v1"
              ? "Paste the Incoming Webhook URL from your Slack app."
              : "Paste the webhook URL from Discord server settings."
          }
        >
          <input
            type="url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            required={!initial}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              initial
                ? "Leave blank to keep the current URL"
                : kind === "slack.v1"
                  ? "https://hooks.slack.com/services/…"
                  : "https://discord.com/api/webhooks/…"
            }
          />
        </Field>
        {mismatch ? (
          <div className="row wrap small warn-text">
            <span>
              This is a {detected === "slack.v1" ? "Slack" : "Discord"} webhook. Switch the
              destination to post channel messages.
            </span>
            <button type="button" className="ghost small" onClick={() => setKind(detected)}>
              Use {detected === "slack.v1" ? "Slack" : "Discord"}
            </button>
          </div>
        ) : null}
        {kind === "slack.v1" ? (
          <p className="muted small">
            In Slack, create an app with an Incoming Webhook, install it in your channel and paste
            its URL.{" "}
            <a
              className="link"
              href="https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/"
              target="_blank"
              rel="noreferrer"
            >
              Slack setup guide
            </a>
          </p>
        ) : (
          <p className="muted small">
            In Discord, open Server Settings → Integrations → Webhooks, create one and paste its
            URL.{" "}
            <a
              className="link"
              href="https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks"
              target="_blank"
              rel="noreferrer"
            >
              Discord setup guide
            </a>
          </p>
        )}
        <p className="muted small">
          Keep this URL secret — anyone who has it can post to the channel. {kindLabel} receivers
          need no signing key.
        </p>
        <Field label="Message content">
          <select
            value={profile}
            onChange={(event) => setProfile(event.target.value as WebhookProfile)}
          >
            <option value="minimal">Minimal — IDs, status and your own title</option>
            <option value="standard">Standard — task titles, questions and errors</option>
          </select>
        </Field>
        <p className="muted small">
          Prompts, transcripts and diffs are never sent. Only task identity, status and the details
          needed to act are included.
        </p>
        <Field label="Send">
          <select
            value={preset}
            onChange={(event) => setPreset(event.target.value as WebhookPreset)}
          >
            <option value="attention">Attention, review and results</option>
            <option value="all">All results</option>
            <option value="custom">Custom</option>
          </select>
        </Field>
        {preset === "custom" ? (
          <Field group label="Choose events">
            <div className="event-check-grid">
              {TASK_EVENTS.map((event) => (
                <label className="checkbox" key={event}>
                  <input
                    type="checkbox"
                    checked={events.includes(event)}
                    onChange={(change) => {
                      setEvents((current) =>
                        change.target.checked
                          ? [...current, event]
                          : current.filter((value) => value !== event),
                      );
                    }}
                  />
                  {EVENT_LABELS[event]}
                </label>
              ))}
            </div>
          </Field>
        ) : null}
        <Field
          group
          label="Notification delay"
          hint="Wait briefly before sending attention and review updates."
        >
          <select
            value={graceSeconds}
            onChange={(event) =>
              setGraceSeconds(Number(event.target.value) as Webhook["graceSeconds"])
            }
          >
            {Object.entries(GRACE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <WebhookPreview kind={kind} profile={profile} />
        <ErrorText error={error} />
        <div className="row end">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !name.trim() || (!initial && !url.trim())}
            onClick={async () => {
              if (preset === "custom" && events.length === 0) {
                setError("Choose at least one event for a custom receiver.");
                return;
              }
              setBusy(true);
              setError(null);
              try {
                await onSave({
                  ...(initial ? {} : { kind }),
                  name: name.trim(),
                  ...(url.trim() ? { url: url.trim() } : {}),
                  profile,
                  preset,
                  events: preset === "custom" ? events : [],
                  graceSeconds,
                  ...(initial ? {} : { enabled: false }),
                });
              } catch (caught) {
                setError(errorMessage(caught));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Saving…" : initial ? "Save changes" : "Save receiver"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function WebhookPreview({ kind, profile }: { kind: WebhookKind; profile: WebhookProfile }) {
  const label = kind === "slack.v1" ? "Slack" : "Discord";
  return (
    <details>
      <summary className="link small">
        Preview {label} message · {profile === "minimal" ? "Minimal" : "Standard"}
      </summary>
      <p className="muted small">Example data only — nothing is sent.</p>
      <div className={`webhook-preview ${kind === "discord.v1" ? "discord" : ""}`}>
        <strong>
          Needs your input · {profile === "standard" ? "Example task title" : "a1b2c3d4"}
        </strong>
        <div className="muted small">running → needs_attention</div>
        <div className="muted small">Kith Crew · tsk_example · just now</div>
        {profile === "standard" ? (
          <div className="muted small">Example failure or attention detail.</div>
        ) : null}
      </div>
    </details>
  );
}
