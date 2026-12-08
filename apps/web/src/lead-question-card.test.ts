/** The lead's question as a card in the task Chat: open, answered, taken at approval, closed. */
import type { LeadQuestion } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  answeredLine,
  answerOnCardOnly,
  approvalNote,
  composerHint,
  LeadQuestionCard,
} from "./components/LeadQuestionCard.js";

const plan = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"].map((id) => ({
  id,
  title: `Step ${id}`,
  status: "pending" as const,
  dependsOn: [],
  outcome: null,
}));

const question = (over: Partial<LeadQuestion> = {}): LeadQuestion => ({
  id: "d1:q1",
  ref: "q1",
  text: "What should make the game distinctive?",
  options: [
    { label: "Bridge-building challenge", detail: "Two fixed islands." },
    { label: "Exploration goal", detail: "Hidden places to find." },
  ],
  suggested: 0,
  waits: ["s6"],
  decisionId: "d1",
  askedAt: "2026-11-27T21:39:00.000Z",
  status: "open",
  ...over,
});

const answered = (answer: Partial<NonNullable<LeadQuestion["answer"]>>) =>
  question({
    status: "answered",
    answer: {
      option: null,
      text: null,
      at: "2026-11-27T21:41:00.000Z",
      messageId: "m1",
      ...answer,
    },
  });

/** The card's markup, with React's escapes undone so the copy reads as the user sees it. */
const render = (q: LeadQuestion, more: { index?: number; total?: number } = {}) =>
  renderToStaticMarkup(
    createElement(LeadQuestionCard, {
      question: q,
      index: more.index ?? 1,
      total: more.total ?? 1,
      plan,
      busy: false,
      onAnswer: () => {},
    }),
  )
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");

/** Every `<input …>` tag in the markup. */
const inputs = (html: string) => html.match(/<input[^>]*>/g) ?? [];

describe("the lead's question card", () => {
  it("open: the question, its options with the suggested one picked, Something else, what waits", () => {
    const html = render(question());
    expect(html).toContain('id="lead-question-d1:q1"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Question from the lead"');
    expect(html).toContain("The lead asks");
    expect(html).toMatch(/<[^>]*class="lead-question-text"[^>]*>What should make the game/);
    expect(html).toContain('role="radiogroup"');
    const radios = inputs(html).filter((tag) => tag.includes('type="radio"'));
    expect(radios).toHaveLength(3);
    expect(radios[0]).toContain("checked");
    expect(radios[1]).not.toContain("checked");
    expect(radios[2]).not.toContain("checked");
    expect(html).toContain(">suggested<");
    expect(html).toContain("Something else");
    expect(html).toContain('placeholder="Type your own answer…"');
    expect(html).toContain("Waiting for this: <b>step 6 only</b>");
    expect(html).toContain(">Answer</button>");
    // One of one: no number.
    expect(html).not.toContain("1 of 1");
  });

  it("several questions are numbered", () => {
    expect(render(question(), { index: 2, total: 2 })).toContain("2 of 2");
  });

  it("a page's open question says so", () => {
    const html = render(question({ pageQuestion: "pq1" }), { index: 1, total: 2 });
    expect(html).toContain("1 of 2 · from the page's open questions");
    expect(render(question({ pageQuestion: "pq1" }))).toContain("from the page's open questions");
  });

  it("no suggestion: nothing is picked and Answer waits for a choice", () => {
    const html = render(question({ suggested: null }));
    expect(inputs(html).some((tag) => tag.includes("checked"))).toBe(false);
    expect(html).not.toContain(">suggested<");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Answer<\/button>/);
  });

  it("answered with an option", () => {
    const html = render(answered({ option: 1 }));
    expect(html).toContain("✓ Answered");
    expect(html).toContain("You: <b>Exploration goal</b>");
    expect(html).toContain("lead-question answered");
    expect(inputs(html)).toHaveLength(0);
    expect(html).not.toContain(">Answer</button>");
  });

  it("answered with your own words; handled reads the same", () => {
    const html = render(answered({ text: "A timed tower" }));
    expect(html).toContain('You: <b>Something else</b> — "A timed tower"');
    const handled = render({ ...answered({ text: "A timed tower" }), status: "handled" });
    expect(handled).toContain("✓ Answered");
    expect(handled).toContain('You: <b>Something else</b> — "A timed tower"');
  });

  it("taken at approval", () => {
    const html = render({ ...answered({ option: 0, suggestedTaken: true }), status: "handled" });
    expect(html).toContain(
      "Taken: <b>Bridge-building challenge</b> — the suggested answer, when you approved the plan",
    );
  });

  it("closed when the task ended", () => {
    const html = render(question({ status: "closed" }));
    expect(html).toContain(">Closed<");
    expect(html).toContain("Not answered: the task ended.");
    expect(inputs(html)).toHaveLength(0);
  });

  it("the answered line, as parts", () => {
    const labelOf = (option: number) => ["One", "Two"][option] ?? "?";
    expect(answeredLine(answered({ option: 1 }), labelOf)).toEqual({
      lead: "You: ",
      label: "Two",
      tail: "",
    });
    expect(answeredLine(answered({ text: "Mine" }), labelOf)).toEqual({
      lead: "You: ",
      label: "Something else",
      tail: ' — "Mine"',
    });
    expect(answeredLine(answered({ option: 0, suggestedTaken: true }), labelOf)).toEqual({
      lead: "Taken: ",
      label: "One",
      tail: " — the suggested answer, when you approved the plan",
    });
    expect(answeredLine(question(), labelOf)).toBeNull();
  });

  it("an option's radio is named by its label and hint together (no aria-label of its own)", () => {
    const html = render(question());
    const radios = inputs(html).filter((tag) => tag.includes('type="radio"'));
    expect(radios[0]).not.toContain("aria-label");
    expect(radios[1]).not.toContain("aria-label");
    // The label element wraps the radio, its label and its hint.
    expect(html).toMatch(
      /<label[^>]*><input[^>]*type="radio"[^>]*>.*Exploration goal.*Hidden places to find\.<\/span><\/span><\/label>/,
    );
  });

  it("a message that answered a question shows only on the card, unless it carries files", () => {
    const answers = new Set(["m1"]);
    const message = (over: { id?: string; role?: string; payload?: Record<string, unknown> }) => ({
      id: "m1",
      role: "user",
      payload: {},
      ...over,
    });
    expect(answerOnCardOnly(message({}), answers)).toBe(true);
    expect(answerOnCardOnly(message({ id: "m2" }), answers)).toBe(false);
    expect(answerOnCardOnly(message({ role: "assistant" }), answers)).toBe(false);
    const file = {
      id: "6f1c2d3e-4a5b-4c6d-8e7f-8091a2b3c4d5",
      name: "sketch.png",
      mediaType: "image/png",
      bytes: 12,
    };
    expect(answerOnCardOnly(message({ payload: { attachments: [file] } }), answers)).toBe(false);
  });

  it("the composer's hint while questions are open", () => {
    expect(composerHint(1)).toBe("While a question is open, a message you send here answers it.");
    expect(composerHint(2)).toBe(
      "While questions are open, a message you send here answers the oldest one.",
    );
    expect(composerHint(0)).toBeNull();
  });

  it("the plan's approval says approving takes the suggested answers", () => {
    expect(approvalNote([question()])).toBe(
      "Approving takes the suggested answers to the lead's open questions.",
    );
    expect(approvalNote([question({ suggested: null })])).toBeNull();
    expect(approvalNote([answered({ option: 1 })])).toBeNull();
    expect(approvalNote([])).toBeNull();
  });
});
