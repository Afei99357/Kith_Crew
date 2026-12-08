import { type LeadQuestion, type LeadStep, waitsLabel } from "@kith/contracts";
import { useState } from "react";
import { messageAttachments } from "../TaskAttachments.js";

/** The answer the card sends: an option's index, or your own words for "Something else". */
export type LeadQuestionAnswer = { option: number } | { text: string };

const SOMETHING_ELSE = "Something else";

/**
 * How an answered question reads on its card, in parts (`lead` then `label` in bold then `tail`):
 * the option you picked, your own words, or the suggestion taken when you approved the plan.
 * Null while the question has no answer.
 */
export function answeredLine(
  question: LeadQuestion,
  labelOf: (option: number) => string,
): { lead: string; label: string; tail: string } | null {
  const answer = question.answer;
  if (!answer) return null;
  if (answer.suggestedTaken && answer.option !== null)
    return {
      lead: "Taken: ",
      label: labelOf(answer.option),
      tail: " — the suggested answer, when you approved the plan",
    };
  const words = answer.text ? ` — "${answer.text}"` : "";
  if (answer.option !== null) return { lead: "You: ", label: labelOf(answer.option), tail: words };
  return { lead: "You: ", label: SOMETHING_ELSE, tail: words };
}

/**
 * What the plan's approval says while open questions have suggestions: approving takes them
 * (null when no open question has one).
 */
export function approvalNote(questions: ReadonlyArray<LeadQuestion>): string | null {
  return questions.some((question) => question.status === "open" && question.suggested !== null)
    ? "Approving takes the suggested answers to the lead's open questions."
    : null;
}

/** The Chat box's hint while questions are open (null when none is). */
export function composerHint(openCount: number): string | null {
  if (openCount <= 0) return null;
  return openCount === 1
    ? "While a question is open, a message you send here answers it."
    : "While questions are open, a message you send here answers the oldest one.";
}

/**
 * Whether a Chat message is shown only by the question card it answered: a user message that
 * answered a question and carries nothing else. One with files keeps its bubble, for the files.
 */
export function answerOnCardOnly(
  message: { id: string; role: string; payload: Record<string, unknown> },
  answerMessageIds: ReadonlySet<string>,
): boolean {
  return (
    message.role === "user" &&
    answerMessageIds.has(message.id) &&
    messageAttachments(message.payload).length === 0
  );
}

/** The element id of a question's card, which Needs you jumps to. */
export const leadQuestionElementId = (questionId: string) => `lead-question-${questionId}`;

/**
 * Show a question's card: scroll it into view and put the focus on its chosen option (the
 * first one when none is chosen). `openChat`
 * first shows the Chat when the card is on a hidden tab; the card is looked for until it shows.
 */
export function jumpToLeadQuestion(questionId: string, openChat?: () => void) {
  openChat?.();
  const show = (tries: number) => {
    const card = document.getElementById(leadQuestionElementId(questionId));
    if (!card || card.offsetParent === null) {
      if (tries > 0) window.setTimeout(() => show(tries - 1), 50);
      return;
    }
    card.scrollIntoView({ block: "center", behavior: "smooth" });
    (
      card.querySelector<HTMLInputElement>('input[type="radio"]:checked') ??
      card.querySelector<HTMLInputElement>('input[type="radio"]')
    )?.focus({ preventScroll: true });
  };
  show(20);
}

const timeOf = (at: string) =>
  new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/**
 * The lead's question as a card in the task's Chat. Open, it offers the options (the suggested
 * one picked and tagged) and "Something else" with a text box; Answer sends the choice. Answered,
 * it turns green and says what you answered; closed, that the task ended (stopped or finished).
 */
export function LeadQuestionCard({
  question,
  index,
  total,
  plan,
  busy,
  onAnswer,
}: {
  question: LeadQuestion;
  /** Its place among the questions asked with it (1-based), and how many there were. */
  index: number;
  total: number;
  plan: ReadonlyArray<Pick<LeadStep, "id">>;
  busy: boolean;
  onAnswer: (answer: LeadQuestionAnswer) => void;
}) {
  const [chosen, setChosen] = useState<number | "other" | null>(question.suggested);
  const [text, setText] = useState("");
  const open = question.status === "open";
  const number = [
    total > 1 ? `${index} of ${total}` : null,
    question.pageQuestion ? "from the page's open questions" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const labelOf = (option: number) => question.options[option]?.label ?? `Option ${option + 1}`;
  const line = answeredLine(question, labelOf);
  const name = leadQuestionElementId(question.id);
  const ready = chosen === "other" ? Boolean(text.trim()) : chosen !== null;
  const tag = open ? "The lead asks" : question.status === "closed" ? "Closed" : "✓ Answered";
  return (
    // A section named as a group (the brief's landmark), not a fieldset: the card is not a form.
    // biome-ignore lint/a11y/useSemanticElements: the card's markup is fixed by its design
    <section
      id={name}
      className={`lead-question ${open ? "" : question.status === "closed" ? "closed" : "answered"}`.trim()}
      role="group"
      aria-label="Question from the lead"
    >
      <div className="lead-question-head">
        <span className="lead-question-tag">{tag}</span>
        <span className="lead-question-number">
          {open ? number : question.answer ? timeOf(question.answer.at) : number}
        </span>
      </div>
      <div className="lead-question-text">{question.text}</div>
      {open ? (
        <>
          <div className="lead-question-options" role="radiogroup" aria-label={question.text}>
            {question.options.map((option, at) => (
              <label
                // biome-ignore lint/suspicious/noArrayIndexKey: options are fixed once asked; labels may repeat
                key={`${at}:${option.label}`}
                className={`lead-question-option ${chosen === at ? "on" : ""}`.trim()}
              >
                <input
                  type="radio"
                  name={name}
                  checked={chosen === at}
                  disabled={busy}
                  onChange={() => setChosen(at)}
                />
                <span className="lead-question-option-body">
                  <span className="lead-question-option-label">
                    {option.label}
                    {question.suggested === at ? (
                      <span className="lead-question-suggested">suggested</span>
                    ) : null}
                  </span>
                  {option.detail ? (
                    <span className="lead-question-option-detail">{option.detail}</span>
                  ) : null}
                </span>
              </label>
            ))}
            <label className={`lead-question-option ${chosen === "other" ? "on" : ""}`.trim()}>
              <input
                type="radio"
                name={name}
                aria-label={SOMETHING_ELSE}
                checked={chosen === "other"}
                disabled={busy}
                onChange={() => setChosen("other")}
              />
              <span className="lead-question-option-body">
                <span className="lead-question-option-label">{SOMETHING_ELSE}</span>
                <input
                  type="text"
                  className="lead-question-own"
                  aria-label="Your own answer"
                  placeholder="Type your own answer…"
                  value={text}
                  disabled={busy}
                  onFocus={() => setChosen("other")}
                  onChange={(event) => {
                    setText(event.target.value);
                    setChosen("other");
                  }}
                />
              </span>
            </label>
          </div>
          <div className="lead-question-foot">
            <span className="lead-question-waits">
              Waiting for this: <b>{waitsLabel(question, [...plan])}</b>
            </span>
            <button
              type="button"
              className="primary small"
              disabled={busy || !ready}
              onClick={() => {
                if (chosen === "other") onAnswer({ text: text.trim() });
                else if (chosen !== null) onAnswer({ option: chosen });
              }}
            >
              Answer
            </button>
          </div>
        </>
      ) : question.status === "closed" ? (
        <div className="lead-question-answer muted">Not answered: the task ended.</div>
      ) : line ? (
        <div className="lead-question-answer">
          {line.lead}
          <b>{line.label}</b>
          {line.tail}
        </div>
      ) : null}
    </section>
  );
}
