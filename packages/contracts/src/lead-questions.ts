import { z } from "zod";
import type { LeadStep } from "./orchestration.js";

const PAGE_QUESTION = /^pq\d{1,3}$/;

export const QuestionOptionSchema = z.strictObject({
  label: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(500).optional(),
});
export type QuestionOption = z.infer<typeof QuestionOptionSchema>;

/** A question the lead asks the user in its plan (propose_work / update_plan). */
export const LeadQuestionInputSchema = z
  .strictObject({
    id: z.string().min(1).max(64),
    text: z.string().trim().min(1).max(1000),
    options: z.array(QuestionOptionSchema).max(4),
    suggested: z.number().int().min(0).nullable(),
    /** What waits for the answer: the whole plan, nothing, or the named steps. */
    waits: z.union([
      z.enum(["plan", "nothing"]),
      z.array(z.string().min(1).max(128)).min(1).max(50),
    ]),
    pageQuestion: z.string().regex(PAGE_QUESTION).optional(),
  })
  .superRefine((question, ctx) => {
    if (question.suggested !== null && question.suggested >= question.options.length)
      ctx.addIssue({
        code: "custom",
        path: ["suggested"],
        message: "suggested must name one of the options.",
      });
    if (question.waits === "nothing" && question.suggested === null)
      ctx.addIssue({
        code: "custom",
        path: ["suggested"],
        message: "A question that waits for nothing needs a suggested answer.",
      });
  });
export type LeadQuestionInput = z.infer<typeof LeadQuestionInputSchema>;

/** The lead's answer to a question the page left open, settled with its reason. */
export const SettledPageQuestionSchema = z.strictObject({
  pageQuestion: z.string().regex(PAGE_QUESTION),
  answer: z.string().min(1).max(1000),
  because: z.string().min(1).max(1000),
});
export type SettledPageQuestion = z.infer<typeof SettledPageQuestionSchema>;

/** An open question from a task's page, as the task's prompt carries it: `- [pq1] <text>`. */
export interface PageOpenQuestion {
  /** `pq1`, `pq2`, … in the hand-off's order. */
  id: string;
  text: string;
}

export interface LeadQuestion {
  /** Kith's id: `${decisionId}:${ref}`. */
  id: string;
  /** The lead's id for it. */
  ref: string;
  text: string;
  options: QuestionOption[];
  suggested: number | null;
  waits: "plan" | "nothing" | string[];
  pageQuestion?: string;
  decisionId: string;
  askedAt: string;
  status: "open" | "answered" | "handled" | "closed";
  answer?: {
    option: number | null;
    text: string | null;
    at: string;
    messageId: string | null;
    suggestedTaken?: true;
  };
}

/** A question holds its steps until the lead has handled the answer. */
export function questionHolds(question: LeadQuestion): boolean {
  return question.status === "open" || question.status === "answered";
}

/** The steps held by open questions. Dependents wait through `dependsOn`. */
export function heldStepIds(
  questions: LeadQuestion[] | undefined,
  plan: Array<Pick<LeadStep, "id" | "status">>,
): Set<string> {
  const held = new Set<string>();
  for (const question of questions ?? []) {
    if (!questionHolds(question) || question.waits === "nothing") continue;
    if (question.waits === "plan") {
      for (const step of plan)
        if (["pending", "failed", "blocked"].includes(step.status)) held.add(step.id);
    } else {
      const ids = new Set(plan.map((step) => step.id));
      for (const id of question.waits) if (ids.has(id)) held.add(id);
    }
  }
  return held;
}

/** What waits for a question, in words, numbering steps as the plan does. */
export function waitsLabel(
  question: Pick<LeadQuestion, "waits">,
  plan: Array<Pick<LeadStep, "id">>,
): string {
  if (question.waits === "plan") return "the whole plan";
  // In plan order, each step once.
  const numbers = Array.isArray(question.waits)
    ? [
        ...new Set(
          question.waits
            .map((id) => plan.findIndex((step) => step.id === id) + 1)
            .filter((number) => number > 0),
        ),
      ].sort((a, b) => a - b)
    : [];
  if (!numbers.length) return "nothing (the lead goes on with the suggested answer)";
  if (numbers.length === 1) return `step ${numbers[0]} only`;
  return `steps ${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
}
