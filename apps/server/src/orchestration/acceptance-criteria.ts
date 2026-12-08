import type { CriterionAssessment } from "@kith/contracts";

/**
 * Acceptance criteria as a numbered list Kith owns. The lead answers by number (AC1, AC2…),
 * so checking that every criterion is covered never depends on the model copying text exactly.
 */
export interface Criterion {
  id: string;
  text: string;
}

const MARKER = /^\s*(?:[-*•+]|\d+[.)]|\[[ xX]?\])\s+/;

/** One criterion per bullet or line; markers are dropped and wrapped lines are joined. */
export function parseCriteria(text: string | null | undefined): Criterion[] {
  const items: string[] = [];
  for (const raw of (text ?? "").split("\n")) {
    if (!raw.trim()) continue;
    const marked = MARKER.test(raw);
    const line = raw.replace(MARKER, "").replace(MARKER, "").trim();
    if (!line) continue;
    // An indented line without its own marker continues the previous bullet.
    if (!marked && /^\s+/.test(raw) && items.length) items[items.length - 1] += ` ${line}`;
    else items.push(line);
  }
  return items.map((item, index) => ({ id: `AC${index + 1}`, text: item }));
}

/** How the lead sees the criteria. */
export function criteriaPrompt(criteria: Criterion[]): string {
  return criteria.length
    ? criteria.map((criterion) => `${criterion.id}: ${criterion.text}`).join("\n")
    : 'None given. Assess the original objective explicitly as one entry with criterion "objective".';
}

const normalize = (value: string) =>
  value
    .replace(MARKER, "")
    .replace(/[`*_"']/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Which criterion an answer entry refers to: its id (AC2), or its text, ignoring formatting. */
export function resolveCriterion(answer: string, criteria: Criterion[]): Criterion | null {
  const id = /^\s*(AC\d+)\b/i.exec(answer)?.[1]?.toUpperCase();
  if (id) return criteria.find((criterion) => criterion.id === id) ?? null;
  const wanted = normalize(answer);
  return criteria.find((criterion) => normalize(criterion.text) === wanted) ?? null;
}

/** Check that answers cover each criterion exactly once; explain precisely what is wrong if not. */
export function checkCoverage(
  answers: string[],
  criteria: Criterion[],
): { ok: true; resolved: Criterion[] } | { ok: false; problem: string } {
  if (!criteria.length)
    return answers.length
      ? { ok: true, resolved: answers.map((answer) => ({ id: "objective", text: answer })) }
      : { ok: false, problem: "Assess the objective as one criteria entry." };
  const resolved: Criterion[] = [];
  const unknown: string[] = [];
  for (const answer of answers) {
    const match = resolveCriterion(answer, criteria);
    if (match) resolved.push(match);
    else unknown.push(answer);
  }
  const seen = resolved.map((criterion) => criterion.id);
  const missing = criteria.filter((criterion) => !seen.includes(criterion.id)).map((c) => c.id);
  const repeated = [...new Set(seen.filter((id, index) => seen.indexOf(id) !== index))];
  if (!unknown.length && !missing.length && !repeated.length) return { ok: true, resolved };
  const parts = [
    missing.length ? `missing ${missing.join(", ")}` : "",
    repeated.length ? `repeated ${repeated.join(", ")}` : "",
    unknown.length
      ? `not a criterion id: ${unknown.map((value) => JSON.stringify(value)).join(", ")}`
      : "",
  ].filter(Boolean);
  return {
    ok: false,
    problem: `Assess each acceptance criterion exactly once, by id (${criteria.map((c) => c.id).join(", ")}): ${parts.join("; ")}.`,
  };
}

/** Normalize a cited path while keeping the original reference for review. */
export const evidencePath = (value: string) =>
  value
    .trim()
    .replace(/^`(.*)`$/, "$1")
    .replace(/^\.\//, "")
    .replace(/:\d+(?::\d+|-\d+)?$|#[A-Za-z_][\w.]*$/, "");

/** The single criterion assessed when the task has no acceptance criteria of its own. */
export const OVERALL_RESULT = "Overall result";

/** Why Kith could not match the lead's evidence to anything it can see. */
export const UNCONFIRMED_EVIDENCE =
  "The cited files or checks aren't among this task's tracked changes or Kith's check runs (for example files outside Git), so Kith couldn't confirm them.";

/**
 * Record the lead's assessment against the task's criteria. Nothing here rejects: criteria the
 * lead skipped become "not_assessed", entries that match no criterion are dropped, a repeated
 * criterion keeps its last answer, and "met" without evidence Kith can confirm keeps the lead's
 * verdict but carries a warning (or becomes "unverified" when Kith ran no checks at all).
 */
export function assessCriteria(
  answers: CriterionAssessment[],
  criteria: Criterion[],
  knownEvidence: Set<string>,
  noChecks: boolean,
): CriterionAssessment[] {
  const list = criteria.length ? criteria : [{ id: "objective", text: OVERALL_RESULT }];
  const byId = new Map<string, CriterionAssessment>();
  for (const answer of answers) {
    const match = criteria.length ? resolveCriterion(answer.criterion, criteria) : list[0]!;
    if (match) byId.set(match.id, answer);
  }
  const known = new Set([...knownEvidence].map(evidencePath));
  return list.map((criterion) => {
    const answer = byId.get(criterion.id);
    if (!answer)
      return {
        criterion: criterion.text,
        outcome: "not_assessed",
        evidence: [],
        reason: "",
        warning: "The lead did not assess this criterion.",
      };
    const confirmed = answer.evidence.some((reference) => known.has(evidencePath(reference)));
    const warning = answer.outcome === "unmet" ? "The lead says this criterion is not met." : null;
    const note =
      answer.outcome === "met" && !confirmed && answer.evidence.length
        ? UNCONFIRMED_EVIDENCE
        : null;
    return {
      ...answer,
      criterion: criterion.text,
      outcome: answer.outcome === "met" && noChecks ? "unverified" : answer.outcome,
      warning,
      note,
    };
  });
}
