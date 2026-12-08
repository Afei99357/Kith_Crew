import type { BlockerAction, BlockerAnswer, NeedAction, NeedItem } from "@kith/contracts";
import { useState } from "react";
import { api, errorMessage, type LeadContext } from "../api.js";
import { accessLabel } from "../permissions.js";
import { WorkspaceChanges } from "./BlockerActions.js";
import { CommandSuggestion } from "./CommandSuggestion.js";
import { InstructionText } from "./InstructionText.js";
import { jumpToLeadQuestion } from "./LeadQuestionCard.js";

const KIND_LABEL: Record<NeedItem["kind"], string> = {
  question: "Question",
  permission: "Permission",
  plan: "Plan",
  stop: "Stopped",
  review: "Review",
};
const TOPIC_LABEL: Record<NonNullable<NeedItem["topic"]>, string> = {
  command: "Command",
  internet: "Internet",
  site: "Local service",
  folder: "Folder",
  file: "Secret file",
  other: "Permission",
};

const buttonClass = (action: NeedAction) =>
  action.tone === "primary"
    ? "primary small"
    : action.tone === "danger"
      ? "danger ghost small"
      : "small";

/**
 * Everything waiting on the user for one task, as the server decided it: the same items and
 * answers in the Chat, the Plan & progress tab and the lead panel. Answering sends the item's
 * answer to the one route; the list updates everywhere with the task's live updates.
 */
export function NeedsList({
  taskId,
  lead,
  busy,
  onAnswered,
  onError,
  onOpenReview,
  onShowQuestion,
}: {
  taskId: string;
  lead: LeadContext;
  busy: boolean;
  onAnswered: () => void;
  onError: (message: string) => void;
  onOpenReview: () => void;
  /** Shows a lead question's card in the Chat (it is answered there). */
  onShowQuestion?: (questionId: string) => void;
}) {
  const items = lead.needs ?? [];
  const [sending, setSending] = useState<string | null>(null);
  if (!items.length) return null;
  const answer = async (
    item: NeedItem,
    action: string,
    extra: { text?: string; files?: string[] } = {},
  ) => {
    if (action === "open_review") return onOpenReview();
    setSending(item.id);
    try {
      await api.answerNeed(taskId, item.id, { action, ...extra });
      onAnswered();
    } catch (error) {
      onError(errorMessage(error));
      onAnswered();
    } finally {
      setSending(null);
    }
  };
  return (
    <section className="needs-list" aria-label="Needs you">
      <strong className="needs-list-title">
        Needs you{items.length > 1 ? ` (${items.length})` : ""}
      </strong>
      {items.map((item, index) => (
        <NeedRow
          key={item.id}
          number={items.length > 1 ? index + 1 : null}
          item={item}
          lead={lead}
          busy={busy || sending === item.id}
          onAnswer={(action, extra) => void answer(item, action, extra)}
          onShowQuestion={onShowQuestion}
        />
      ))}
    </section>
  );
}

function NeedRow({
  number,
  item,
  lead,
  busy,
  onAnswer,
  onShowQuestion,
}: {
  number: number | null;
  item: NeedItem;
  lead: LeadContext;
  busy: boolean;
  onAnswer: (action: string, extra?: { text?: string; files?: string[] }) => void;
  onShowQuestion?: (questionId: string) => void;
}) {
  const [writing, setWriting] = useState<NeedAction | null>(null);
  const [text, setText] = useState("");
  // A stop's details (what to allow, the install command, the files) come with the task's stop.
  const stop: BlockerAction | null =
    item.kind === "stop" ? (lead.workflow?.blockerAction ?? null) : null;
  const files = item.actions.some((action) => action.needsFiles);
  const unavailable = item.actions.filter((action) => action.unavailable);
  return (
    <div className="need-row">
      <div className="muted small need-row-who">
        {number !== null ? <b className="need-row-number">{number}.</b> : null} {item.who} ·{" "}
        <span className="badge badge-info">
          {item.topic ? TOPIC_LABEL[item.topic] : KIND_LABEL[item.kind]}
        </span>
      </div>
      <strong className="need-row-title">{item.title}</strong>
      {item.detail ? (
        <div className="need-row-detail">
          <InstructionText text={item.detail} />
        </div>
      ) : null}
      {item.kind === "plan" && lead.workflow?.plan.length ? (
        <ol className="small need-row-plan">
          {lead.workflow.plan.map((step) => (
            <li key={step.id}>
              <strong>{step.title}</strong>
              {step.details ? <p className="muted plan-card-details">{step.details}</p> : null}
            </li>
          ))}
        </ol>
      ) : null}
      {stop?.kind === "permission" && stop.access?.length ? (
        <span className="small">
          Access to <code>{accessLabel(stop.access)}</code>
        </span>
      ) : null}
      {stop?.kind === "protected_files_changed" && stop.files?.length ? (
        <span className="small">
          Files: <code>{stop.files.join(", ")}</code>
        </span>
      ) : null}
      {stop?.kind === "missing_tool" && stop.install ? (
        <CommandSuggestion
          command={stop.install.command}
          workspace={stop.permissionCommand?.workspace}
        />
      ) : stop?.permissionCommand ? (
        <CommandSuggestion {...stop.permissionCommand} />
      ) : item.permissionCommand ? (
        <CommandSuggestion {...item.permissionCommand} />
      ) : null}
      {item.leadQuestion ? (
        // The lead's question is answered on its card in the Chat: this only goes there.
        <span className="row wrap need-row-actions">
          <button
            type="button"
            className="primary small"
            onClick={() => {
              const questionId = item.leadQuestion!.questionId;
              if (onShowQuestion) onShowQuestion(questionId);
              else jumpToLeadQuestion(questionId);
            }}
          >
            Answer ↓
          </button>
        </span>
      ) : files && stop ? (
        <WorkspaceChanges
          action={stop}
          busy={busy}
          onAnswer={(answer: BlockerAnswer, chosen?: string[]) =>
            onAnswer(answer, chosen ? { files: chosen } : {})
          }
        />
      ) : writing ? (
        <div className="stack need-row-answer">
          <textarea
            rows={3}
            value={text}
            disabled={busy}
            onChange={(event) => setText(event.target.value)}
            placeholder={item.kind === "question" ? "Your answer…" : "What should change…"}
          />
          <span className="row wrap">
            <button
              type="button"
              className="primary small"
              disabled={busy || !text.trim()}
              onClick={() => onAnswer(writing.id, { text })}
            >
              Send
            </button>
            <button type="button" className="ghost small" onClick={() => setWriting(null)}>
              Cancel
            </button>
          </span>
        </div>
      ) : (
        <span className="row wrap need-row-actions">
          {item.actions.map((action) => (
            <button
              key={action.id}
              type="button"
              className={buttonClass(action)}
              disabled={busy || Boolean(action.unavailable)}
              title={action.unavailable}
              onClick={() => (action.needsText ? setWriting(action) : onAnswer(action.id))}
            >
              {action.label}
            </button>
          ))}
        </span>
      )}
      {unavailable.map((action) => (
        <small key={action.id} className="warn-text">
          {action.label}: {action.unavailable}
        </small>
      ))}
      {stop?.output ? <pre className="small">{stop.output}</pre> : null}
    </div>
  );
}
