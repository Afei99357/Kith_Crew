import { SECTION_ID } from "@kith/contracts";
import type { LeadAction } from "./lead-stage.js";

/**
 * A strict JSON schema for the lead's answer in one turn, offering only the actions valid
 * in the current stage. Providers that enforce output schemas (Codex `outputSchema`)
 * cannot produce any other action. Strict mode requires every key, so optional fields are
 * nullable; `normalizeLeadAnswer` turns the nulls back into absent fields.
 */
const text = { type: "string" };
const texts = { type: "array", items: text };
const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });
const object = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const stepFields = {
  id: text,
  title: text,
  details: nullable(text),
  dependsOn: texts,
  status: {
    type: "string",
    enum: ["pending", "running", "reported", "completed", "failed", "blocked"],
  },
  outcome: nullable(text),
  scope: texts,
  agent: nullable(text),
};
const assignment = object({
  id: text,
  objective: text,
  agentId: text,
  scope: texts,
  stepIds: texts,
  supersedesAssignmentId: nullable(text),
  successCriteria: texts,
  attachmentIds: nullable(texts),
});
const criterion = object({
  criterion: text,
  outcome: { type: "string", enum: ["met", "unmet", "unverified"] },
  evidence: texts,
  reason: text,
});

const blocker = object({
  kind: {
    type: "string",
    enum: ["permission", "missing_tool", "credentials", "service", "input", "resources"],
  },
  detail: text,
  install: nullable(object({ command: text, needsAdmin: { type: "boolean" } })),
  access: nullable({
    type: "array",
    items: object({ kind: { type: "string", enum: ["site", "folder", "file"] }, value: text }),
  }),
});

const questionOption = object({ label: text, detail: nullable(text) });
const waits = {
  anyOf: [{ type: "string", enum: ["plan", "nothing"] }, texts],
};

export function leadAnswerSchema(
  actions: LeadAction[],
  handlingMessages = false,
  /** The task started from a page: a step may name the page section it comes from. */
  pageLinked = false,
): Record<string, unknown> {
  const step = object(pageLinked ? { ...stepFields, pageSection: nullable(text) } : stepFields);
  return object({
    id: text,
    action: { type: "string", enum: actions },
    reason: text,
    message: nullable(text),
    ...(handlingMessages
      ? {
          messageOutcomes: nullable({
            type: "array",
            items: object({
              messageId: text,
              kind: {
                type: "string",
                enum: ["answered", "satisfied", "scheduled", "clarification", "declined"],
              },
              stepIds: nullable(texts),
              note: nullable(text),
            }),
          }),
        }
      : {}),
    plan: nullable({ type: "array", items: step }),
    request: nullable({
      type: "array",
      items: object({
        id: text,
        part: text,
        steps: texts,
        notDoneMessageId: nullable(text),
      }),
    }),
    questions: nullable({
      type: "array",
      items: object({
        id: text,
        text,
        options: { type: "array", items: questionOption },
        suggested: nullable({ type: "integer" }),
        waits,
        ...(pageLinked ? { pageQuestion: nullable(text) } : {}),
      }),
    }),
    ...(pageLinked
      ? {
          settled: nullable({
            type: "array",
            items: object({ pageQuestion: text, answer: text, because: text }),
          }),
        }
      : {}),
    assignments: nullable({ type: "array", items: assignment }),
    stepId: nullable(text),
    assignmentId: nullable(text),
    verdict: nullable({ type: "string", enum: ["accept", "reject"] }),
    startOver: nullable({ type: "boolean" }),
    include: nullable({ type: "array", items: text }),
    criteria: nullable({ type: "array", items: criterion }),
    ...(actions.includes("confirm_no_changes") ? { confirmationMessageId: nullable(text) } : {}),
    blocker: nullable(blocker),
  });
}

/**
 * A step's page section is a label for the screen: one that is not a section id, or (when
 * `given` is known) names a section the task was not given, is dropped, so it never fails the
 * lead's whole answer.
 */
function dropInvalidPageSections(
  answer: Record<string, unknown>,
  given: readonly string[] | null = null,
): Record<string, unknown> {
  if (!Array.isArray(answer.plan)) return answer;
  return {
    ...answer,
    plan: answer.plan.map((step: unknown) => {
      if (!step || typeof step !== "object" || !("pageSection" in step)) return step;
      const { pageSection, ...rest } = step as Record<string, unknown>;
      return typeof pageSection === "string" &&
        SECTION_ID.test(pageSection) &&
        (given === null || given.includes(pageSection))
        ? { ...rest, pageSection }
        : rest;
    }),
  };
}

/** Strip the nulls strict mode requires, so the answer matches Kith's command contract. */
export function normalizeLeadAnswer(answer: unknown): unknown {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer;
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === null && !["outcome", "agent", "suggested"].includes(key)) continue;
      out[key] = clean(entry);
    }
    return out;
  };
  const result = dropInvalidPageSections(clean(answer) as Record<string, unknown>);
  if (!result.assignments) result.assignments = [];
  for (const entry of result.assignments as Array<Record<string, unknown>>)
    if (Array.isArray(entry.stepIds) && entry.stepIds.length === 0) delete entry.stepIds;
  return result;
}

/** Which optional fields belong to which actions (mirrors LeadCommandSchema). */
const APPLICABLE: Record<string, string[]> = {
  plan: ["propose_work", "update_plan"],
  request: ["propose_work", "update_plan"],
  questions: ["propose_work", "update_plan"],
  settled: ["propose_work", "update_plan"],
  stepId: ["implement_step", "assess_step"],
  assignmentId: ["review_result", "request_integration"],
  verdict: ["review_result", "assess_step"],
  startOver: ["review_result", "repair"],
  include: ["review_result"],
  criteria: ["propose_complete", "propose_already_satisfied"],
  confirmationMessageId: ["confirm_no_changes"],
  assignments: ["propose_work", "request_assignments"],
  blocker: ["request_human"],
};

/**
 * Drop fields that do not belong to the chosen action. Kith offers every field in one
 * schema, so a model filling an unrelated one must not fail an otherwise valid answer.
 * `pageSections`: the page sections the task was given (none without a page link; null: not
 * known, only the id's form is checked).
 */
export function dropInapplicable(
  answer: unknown,
  pageSections: readonly string[] | null = null,
): unknown {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer;
  const result = dropInvalidPageSections({ ...(answer as Record<string, unknown>) }, pageSections);
  const action = String(result.action ?? "");
  for (const [field, actions] of Object.entries(APPLICABLE))
    if (!actions.includes(action)) delete result[field];
  return result;
}

/** Parse a final message that should be the JSON answer (tolerates a fenced block). */
export function parseLeadAnswer(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
  try {
    return dropInapplicable(normalizeLeadAnswer(JSON.parse(trimmed)));
  } catch {
    return null;
  }
}

const ACTION_TEXT: Record<string, string> = {
  implement_step: "Next: work on a step.",
  assess_step: "Checking a finished step.",
  request_assignments: "Handing work to workers.",
  review_result: "Reviewing a worker's result.",
  request_integration: "Merging a worker's result.",
  request_verification: "Running the project's checks.",
  request_human: "Needs your input.",
  propose_complete: "The task looks complete.",
  propose_already_satisfied: "Checking the existing result.",
  repair: "Fixing a problem.",
  keep_waiting: "Letting the step wait for its login.",
};
const OUTCOME_TEXT: Record<string, string> = {
  met: "✓",
  unmet: "✗",
  unverified: "?",
  not_assessed: "–",
};

/**
 * The lead's answer to Kith, written for people. The raw answer is a JSON object meant for
 * Kith; the chat shows this instead, built from the fields Kith accepted.
 */
export function describeLeadAnswer(answer: unknown): string {
  if (!answer || typeof answer !== "object") return "";
  const value = answer as Record<string, unknown>;
  const lines: string[] = [];
  if (typeof value.message === "string" && value.message.trim()) return value.message.trim();
  if (typeof value.reason === "string" && value.reason.trim()) lines.push(value.reason.trim());
  const action = String(value.action ?? "");
  if (ACTION_TEXT[action]) lines.push(ACTION_TEXT[action]!);
  const plan = Array.isArray(value.plan) ? (value.plan as Record<string, unknown>[]) : [];
  if (plan.length) {
    const number = new Map(plan.map((step, index) => [String(step.id), index + 1]));
    lines.push(
      "",
      action === "update_plan" ? "Updated plan:" : "Plan:",
      ...plan.map((step, index) => {
        const after = (Array.isArray(step.dependsOn) ? step.dependsOn : [])
          .map((id) => number.get(String(id)))
          .filter((entry) => entry !== undefined);
        const done = step.status === "completed" ? " ✓" : "";
        return `${index + 1}. ${String(step.title ?? step.id)}${after.length ? ` (after step ${after.join(", ")})` : ""}${done}`;
      }),
    );
  }
  const assignments = Array.isArray(value.assignments)
    ? (value.assignments as Record<string, unknown>[])
    : [];
  if (assignments.length)
    lines.push(
      "",
      "Assignments:",
      ...assignments.map((entry) => `- ${String(entry.objective ?? entry.id).split("\n")[0]}`),
    );
  if (value.verdict === "accept" || value.verdict === "reject")
    lines.push(value.verdict === "accept" ? "Verdict: accepted." : "Verdict: needs more work.");
  const criteria = Array.isArray(value.criteria)
    ? (value.criteria as Record<string, unknown>[])
    : [];
  if (criteria.length)
    lines.push(
      "",
      "Acceptance criteria:",
      ...criteria.map(
        (entry) =>
          `${OUTCOME_TEXT[String(entry.outcome)] ?? "–"} ${String(entry.criterion)}${entry.reason ? ` — ${String(entry.reason)}` : ""}`,
      ),
    );
  return lines.join("\n").trim();
}
