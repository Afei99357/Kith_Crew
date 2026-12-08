import type { LeadContext } from "./api.js";

type Workflow = NonNullable<LeadContext["workflow"]>;

/** Texts Kith uses for the single criterion of a task that had none of its own. */
const OVERALL = new Set(["Overall result", "The task objective"]);

export interface CriteriaSummary {
  /** Headline after the lead finishes, e.g. "Done · the lead judged both criteria met". */
  title: string;
  /** Short badge text for the progress card. */
  badge: string;
  tone: "ok" | "warn" | "neutral";
  /** True when some "met" verdicts are only the lead's word (Kith ran no checks). */
  notCheckedByKith: boolean;
}

const countWord = (n: number) => (n === 2 ? "both" : `all ${n}`);

/**
 * How a finished task's criteria read. A criterion the lead judged met while Kith had no checks
 * to run is "unverified": that is the normal outcome without a test command, not a failure, so it
 * reads as done and "not checked by Kith". Only "not met" or "not assessed" read as a problem.
 */
export function criteriaSummary(workflow: Workflow): CriteriaSummary | null {
  const list = workflow.criteria;
  if (!list.length) return null;
  const count = (outcome: string) => list.filter((entry) => entry.outcome === outcome).length;
  const met = count("met");
  const judged = count("unverified");
  const problems = list.length - met - judged;
  if (problems > 0)
    return {
      title: `Lead finished · ${met + judged} of ${list.length} criteria met`,
      badge: `${met + judged} of ${list.length} criteria met`,
      tone: "warn",
      notCheckedByKith: judged > 0,
    };
  const overall = list.length === 1 && OVERALL.has(list[0]!.criterion);
  if (judged === 0)
    return {
      title: overall
        ? "Done · the task is complete"
        : `Done · ${list.length === 1 ? "the acceptance criterion" : `${countWord(list.length)} acceptance criteria`} met`,
      badge: overall ? "Complete" : `${met} of ${list.length} criteria met`,
      tone: "ok",
      notCheckedByKith: false,
    };
  return {
    title: overall
      ? "Done · the lead judged the task complete"
      : met === 0
        ? `Done · the lead judged ${list.length === 1 ? "the criterion" : `${countWord(list.length)} criteria`} met`
        : `Done · ${met} met, ${judged} judged met by the lead`,
    badge: "Not checked by Kith",
    tone: "neutral",
    notCheckedByKith: true,
  };
}
