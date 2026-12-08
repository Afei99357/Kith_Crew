/**
 * Scope by evidence: the lead plans what the user asked for. Every plan lists the parts of the
 * request and how it covers each; only the user's message takes a part out, and a part stays across
 * plan revisions. Kith checks the grounds, never whether something is feasible.
 */
import type { LeadStep, RequestPart } from "@kith/contracts";
import { CommandError } from "./command-bridge.js";
import { SCOPE_RULE } from "./planning-rules.js";

/** How a plan lists the request (propose_work and update_plan). */
export const REQUEST_FORMAT =
  'request:[{id:"r1",part:"<one part of the user\'s request, in your words>",steps:["step-id"]}] listing every part of what the user asked, in the task\'s request and in Chat, and the steps that deliver it; every step delivers some part. Mark a part not done only with notDoneMessageId: the user\'s message that took it out; otherwise every part needs steps. Keep every part recorded before (same id).';

/**
 * Check a plan's request parts against the plan, the user's messages and the parts recorded
 * before; returns the parts to keep. Throws a CommandError the lead can correct.
 */
export function checkRequest(
  previous: RequestPart[] | undefined,
  parts: RequestPart[],
  plan: LeadStep[],
  userMessageIds: ReadonlySet<string>,
): RequestPart[] {
  const invalid = (message: string): never => {
    throw new CommandError("INVALID_COMMAND", `request: ${message}`);
  };
  const ids = new Set<string>();
  const steps = new Set(plan.map((step) => step.id));
  for (const part of parts) {
    if (ids.has(part.id)) invalid(`part ${part.id} is listed twice.`);
    ids.add(part.id);
    if (part.notDoneMessageId) {
      if (!userMessageIds.has(part.notDoneMessageId))
        invalid(
          `part ${part.id} is marked not done, but ${part.notDoneMessageId} isn't the user's message in this task. ${SCOPE_RULE}`,
        );
      if (part.steps.length) invalid(`part ${part.id} can't be both not done and in steps.`);
      continue;
    }
    if (!part.steps.length)
      invalid(
        `part ${part.id} ("${part.part}") has no steps. Give it the steps that deliver it. ${SCOPE_RULE}`,
      );
    const unknown = part.steps.filter((id) => !steps.has(id));
    if (unknown.length)
      invalid(`part ${part.id} names steps not in the plan: ${unknown.join(", ")}.`);
  }
  // The other direction: a step that hasn't started must deliver some part (a leftover or a
  // placeholder step doesn't). Started steps stay as they are, so they aren't checked.
  const listed = new Set(parts.flatMap((part) => part.steps));
  const extra = plan.filter((step) => step.status === "pending" && !listed.has(step.id));
  if (extra.length)
    invalid(
      `steps ${extra.map((step) => `${step.id} ("${step.title}")`).join(", ")} deliver no part of the request. List each step under the part it delivers, or remove it.`,
    );
  const missing = (previous ?? []).filter((part) => !ids.has(part.id));
  if (missing.length)
    invalid(
      `parts recorded before are missing: ${missing.map((part) => `${part.id} ("${part.part}")`).join(", ")}. Keep every part; mark one not done only with the user's message that asked for it.`,
    );
  return parts;
}

export type PartState = "planned" | "running" | "done" | "blocked" | "not_done";

/** How far a part is, from its steps (blocked: a step failed or is blocked). */
export function partState(part: RequestPart, plan: LeadStep[]): PartState {
  if (part.notDoneMessageId) return "not_done";
  const steps = plan.filter((step) => part.steps.includes(step.id));
  if (steps.some((step) => step.status === "failed" || step.status === "blocked")) return "blocked";
  if (steps.length && steps.every((step) => step.status === "completed")) return "done";
  if (steps.some((step) => step.status !== "pending")) return "running";
  return "planned";
}
