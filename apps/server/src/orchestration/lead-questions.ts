import {
  HarnessError,
  heldStepIds,
  type LeadDecision,
  type LeadQuestion,
  type PageOpenQuestion,
  questionHolds,
} from "@kith/contracts";
import { normalizedWords } from "../pages/page-handoff.js";
import { CommandError } from "./command-bridge.js";
import type { WorkflowState } from "./workflow-store.js";

/** How the lead asks the user, appended to the propose_work and update_plan formats. */
export const QUESTIONS_FORMAT = `Optional questions:[{id:"q1",text:"<one question for the user>",options:[{label,detail}],suggested:<option index or null>,waits:"plan"|["step-id"]|"nothing"}] (at most 5). Ask only what changes what you build; Kith shows each as a card with your options and "Something else". waits: the steps that can't start without the answer ("plan": nothing starts), or "nothing" to go on with suggested (required then). The answer arrives as the user's message; answer it with update_plan (or no change). This is how you ask the user; request_human is only for a blocker.`;

/** How the lead of a page task settles a page question; appended to the plan formats. */
export const SETTLED_FORMAT = `For a page question ([pq1]): ask it with pageQuestion:"pq1" on the question, or settle it in your first plan with settled:[{pageQuestion:"pq1",answer:"<the answer>",because:"<the user's own words from the task form>"}]. Page questions don't count toward the 5.`;

export const MAX_OPEN_QUESTIONS = 5;

/** The shortest because that counts as quoting the user (normalized). */
const MIN_QUOTE = 12;

/**
 * The lead's first plan for a page task asks each of the page's open questions (a question with
 * pageQuestion) or settles it (settled, with because quoting `userWords`: the user's own words in
 * the task form). A because that is also in `pageWords` (what the draft took from the page or
 * Kith wrote, recorded with the link) quotes the page, not the user. Refuses the plan otherwise.
 */
export function checkPageQuestions(
  pageQuestions: PageOpenQuestion[],
  decision: LeadDecision,
  userWords: string,
  pageWords = "",
): void {
  const invalid = (message: string): never => {
    throw new CommandError("INVALID_COMMAND", message);
  };
  const ids = new Set(pageQuestions.map((question) => question.id));
  const asked = new Set(
    (decision.questions ?? []).flatMap((question) =>
      question.pageQuestion ? [question.pageQuestion] : [],
    ),
  );
  const settled = decision.settled ?? [];
  for (const id of [...asked, ...settled.map((entry) => entry.pageQuestion)])
    if (!ids.has(id)) invalid(`${id} isn't one of this task's page questions.`);
  for (const entry of settled)
    if (asked.has(entry.pageQuestion))
      invalid(`${entry.pageQuestion} is both asked and settled; do one.`);
  const words = normalizedWords(userWords);
  const page = normalizedWords(pageWords);
  for (const entry of settled) {
    const because = normalizedWords(entry.because);
    if (because.length < MIN_QUOTE || !words.includes(because) || page.includes(because))
      invalid(
        `${entry.pageQuestion} is settled, but its because isn't the user's own words in the task form (not the page). Quote them, or ask it.`,
      );
  }
  const done = new Set([...asked, ...settled.map((entry) => entry.pageQuestion)]);
  const missing = pageQuestions.filter((question) => !done.has(question.id));
  if (missing.length)
    invalid(
      `The page's open questions must each be asked or settled in your first plan. Missing: ${missing
        .map((question) => `${question.id} ("${question.text}")`)
        .join(
          ", ",
        )}. Ask each (a question with pageQuestion) or settle it (settled, quoting the user's words in because).`,
    );
}

/**
 * A plan after the first (or the first of a task with no page questions) settles nothing, and
 * may ask again only the task's own page questions.
 */
export function checkLaterPageQuestions(
  pageQuestions: PageOpenQuestion[] | null,
  decision: LeadDecision,
): void {
  if (decision.settled?.length && pageQuestions?.length)
    throw new CommandError(
      "INVALID_COMMAND",
      "settled is only for your first plan. Ask the user with a question instead.",
    );
  const ids = new Set((pageQuestions ?? []).map((question) => question.id));
  const named = [
    ...(decision.questions ?? []).flatMap((question) =>
      question.pageQuestion ? [question.pageQuestion] : [],
    ),
    ...(decision.settled ?? []).map((entry) => entry.pageQuestion),
  ];
  const unknown = named.find((id) => !ids.has(id));
  if (unknown)
    throw new CommandError(
      "INVALID_COMMAND",
      `${unknown} isn't one of this task's page questions.`,
    );
}

/** Save the page questions a plan settled (already checked), with when. */
export function recordSettled(state: WorkflowState, decision: LeadDecision, at: string): void {
  if (!decision.settled?.length) return;
  state.settled = [
    ...(state.settled ?? []),
    ...decision.settled.map((entry) => ({ ...entry, at })),
  ];
}

/** The questions still waiting for the user's answer, oldest first. */
export function openQuestions(state: Pick<WorkflowState, "questions">): LeadQuestion[] {
  return (state.questions ?? [])
    .filter((question) => question.status === "open")
    .sort((a, b) => a.askedAt.localeCompare(b.askedAt));
}

/**
 * Record the questions a plan decision asks, against the plan it made (`state.plan`, already
 * merged). A question waits only on steps that haven't started; ids are unique among the open
 * questions, and at most `MAX_OPEN_QUESTIONS` are open at once. Page questions (pageQuestion)
 * don't count toward that limit: a page may leave up to 50 open, and the first plan must ask or
 * settle every one. Each is asked once: not twice in one plan, nor again while it still holds.
 */
export function recordQuestions(state: WorkflowState, decision: LeadDecision, at: string): void {
  const asked = decision.questions ?? [];
  if (!asked.length) return;
  const invalid = (message: string): never => {
    throw new CommandError("INVALID_COMMAND", message);
  };
  const open = openQuestions(state);
  // A page question is asked once: the 5-limit doesn't count it, so a repeat would bypass it.
  const pageAsked = new Set<string>();
  for (const question of asked) {
    if (!question.pageQuestion) continue;
    if (pageAsked.has(question.pageQuestion))
      invalid(
        `Page question ${question.pageQuestion} is asked more than once; ask each page question once.`,
      );
    pageAsked.add(question.pageQuestion);
    const holding = (state.questions ?? []).find(
      (entry) => entry.pageQuestion === question.pageQuestion && questionHolds(entry),
    );
    if (holding)
      invalid(
        `Page question ${question.pageQuestion} is already asked (${holding.ref}) and waits for the user's answer.`,
      );
  }
  const counted = (list: Array<{ pageQuestion?: string }>) =>
    list.filter((question) => !question.pageQuestion).length;
  if (counted(open) + counted(asked) > MAX_OPEN_QUESTIONS)
    invalid(
      `At most ${MAX_OPEN_QUESTIONS} questions can be open; wait for answers before asking more.`,
    );
  const refs = new Set(open.map((question) => question.ref));
  const duplicates = new Set<string>();
  for (const question of asked) {
    if (refs.has(question.id)) duplicates.add(question.id);
    refs.add(question.id);
  }
  if (duplicates.size)
    invalid(
      `Question ids must be unique among your open questions: ${[...duplicates].join(", ")}.`,
    );
  const pending = new Set(
    state.plan.filter((step) => step.status === "pending").map((step) => step.id),
  );
  for (const question of asked) {
    if (!Array.isArray(question.waits)) continue;
    const unknown = question.waits.find((id) => !pending.has(id));
    if (unknown !== undefined)
      invalid(
        `Question ${question.id} waits on ${unknown}, which isn't a step of this plan that hasn't started.`,
      );
  }
  state.questions = [
    ...(state.questions ?? []),
    ...asked.map(
      (question): LeadQuestion => ({
        id: `${decision.id}:${question.id}`,
        ref: question.id,
        text: question.text,
        options: question.options,
        suggested: question.suggested,
        waits: question.waits,
        ...(question.pageQuestion ? { pageQuestion: question.pageQuestion } : {}),
        decisionId: decision.id,
        askedAt: at,
        status: "open",
      }),
    ),
  ];
}

/** The questions a decision asked date from `at`: after the lead's message that asks them. */
export function stampAsked(state: WorkflowState, decisionId: string, at: string): void {
  for (const question of state.questions ?? [])
    if (question.decisionId === decisionId) question.askedAt = at;
}

/** The lead can't start a step an open question holds. A safeguard: no stage offers implement_step today. */
export function assertStepNotHeld(state: WorkflowState, stepId: string): void {
  const holding = (state.questions ?? []).find((question) =>
    heldStepIds([question], state.plan).has(stepId),
  );
  if (holding)
    throw new CommandError(
      "NOT_READY",
      `Step ${stepId} waits for the user's answer to your question ${holding.ref}.`,
    );
}

/** A user message that answers this question (the card): its option, if one was picked. */
export interface LeadQuestionReply {
  questionId: string;
  option: number | null;
}

/** The user's answer to one question: an option, their own text ("Something else"), or both. */
export interface QuestionAnswer {
  option: number | null;
  text: string | null;
}

/** Refuses an answer that names no option and says nothing, or names an option the question lacks. */
export function checkAnswer(question: LeadQuestion, answer: QuestionAnswer): void {
  if (question.status !== "open")
    throw new HarnessError("INTERACTION_ALREADY_RESOLVED", "This question was already answered.");
  if (answer.option === null && !answer.text?.trim())
    throw new HarnessError("VALIDATION_ERROR", "Pick an option or write your answer.");
  if (
    answer.option !== null &&
    (!Number.isInteger(answer.option) ||
      answer.option < 0 ||
      answer.option >= question.options.length)
  )
    throw new HarnessError("VALIDATION_ERROR", "That option isn't one of the question's.");
}

/** What an answer says: the option's label, the user's own text, or both ("label (text)"). */
export function answerSaid(question: LeadQuestion, answer: QuestionAnswer): string {
  const label = answer.option === null ? null : question.options[answer.option]?.label;
  const text = answer.text?.trim() || null;
  return label && text ? `${label} (${text})` : (label ?? text ?? "");
}

/** The user's message that carries an answer: it names the question, so the lead sees which. */
export function answerText(question: LeadQuestion, answer: QuestionAnswer): string {
  return `Answer to your question “${question.text}”: ${answerSaid(question, answer)}`;
}

/**
 * What the lead was told so far, kept in its prompt (a handled answer's message can fall out of
 * the recent conversation; a suggestion taken at approval never was a message): each handled
 * question with its answer (taken: the suggestion taken when the user approved the plan), then
 * the page questions the lead settled itself. Compact: no options.
 */
export function answersSoFar(
  state: Pick<WorkflowState, "questions" | "settled">,
): Array<
  | { id: string; text: string; answer: string; taken?: true }
  | { pageQuestion: string; answer: string }
> {
  return [
    ...(state.questions ?? []).flatMap((question) =>
      question.status === "handled" && question.answer
        ? [
            {
              id: question.ref,
              text: question.text,
              answer: answerSaid(question, question.answer),
              ...(question.answer.suggestedTaken ? { taken: true as const } : {}),
            },
          ]
        : [],
    ),
    ...(state.settled ?? []).map(({ pageQuestion, answer }) => ({ pageQuestion, answer })),
  ];
}

/**
 * Record the user's answer to an open question, carried by the user message `messageId`. The
 * question keeps holding its steps until the lead has handled that message (`markHandled`).
 */
export function answerQuestion(
  state: WorkflowState,
  questionId: string,
  answer: QuestionAnswer,
  messageId: string,
  at: string,
): void {
  const question = state.questions?.find((entry) => entry.id === questionId);
  if (!question)
    throw new HarnessError("INTERACTION_ALREADY_RESOLVED", "This question was already answered.");
  checkAnswer(question, answer);
  question.status = "answered";
  question.answer = { option: answer.option, text: answer.text?.trim() || null, at, messageId };
}

/** The lead gave an outcome to these user messages: the questions they answered are handled. */
export function markHandled(state: WorkflowState, messageIds: string[]): void {
  const handled = new Set(messageIds);
  for (const question of state.questions ?? [])
    if (
      question.status === "answered" &&
      question.answer?.messageId &&
      handled.has(question.answer.messageId)
    )
      question.status = "handled";
}

/**
 * Approving a plan takes the suggested answer of each open question that has one. A question
 * without a suggestion stays open and keeps holding its steps.
 */
export function takeSuggested(state: WorkflowState, at: string): void {
  for (const question of state.questions ?? [])
    if (question.status === "open" && question.suggested !== null) {
      question.status = "handled";
      question.answer = {
        option: question.suggested,
        text: null,
        at,
        messageId: null,
        suggestedTaken: true,
      };
    }
}

/** A task that ended (cancelled or done) closes the questions still waiting: nothing will read their answers. */
export function closeQuestions(state: WorkflowState, _at: string): void {
  for (const question of state.questions ?? [])
    if (question.status === "open" || question.status === "answered") question.status = "closed";
}
