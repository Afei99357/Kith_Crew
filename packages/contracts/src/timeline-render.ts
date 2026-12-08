/**
 * Step references in "What happened" titles. The server never bakes a step's number into a
 * title (numbers change when the plan is revised): it writes a token naming the step by its
 * stable id, and lists the ids in `TimelineItem.stepRefs`. `renderTimelineTitle` resolves the
 * tokens against the current plan, producing the text the page shows.
 *
 * Tokens (`{{form:id[,id…]}}`), each with the text used when no named step is in the plan:
 * - `step`   → "step N"                 | "a step"
 * - `Step`   → "Step N"                 | "Worker task"
 * - `worker` → "Step N's worker"        | "A worker"
 * - `merge`  → "after merging step N"   | "after merging a worker's result"
 * - `lead`   → "Lead (step N, M)"       | "Lead"
 */
export type StepTokenForm = "step" | "Step" | "worker" | "merge" | "lead";

const TOKEN = /\{\{(step|Step|worker|merge|lead):([^}]*)\}\}/g;

/** The token for `ids` in `form`. */
export function stepToken(form: StepTokenForm, ...ids: string[]): string {
  return `{{${form}:${ids.join(",")}}}`;
}

/** The step ids a text's tokens name, in order, without repeats. */
export function stepRefsOf(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(TOKEN))
    for (const id of match[2]!.split(",")) if (id && !ids.includes(id)) ids.push(id);
  return ids;
}

/** A title with its step tokens resolved against `plan` (the current plan, in order). */
export function renderTimelineTitle(title: string, plan: ReadonlyArray<{ id: string }>): string {
  const numberOf = (id: string) => {
    const index = plan.findIndex((step) => step.id === id);
    return index >= 0 ? index + 1 : undefined;
  };
  return title.replace(TOKEN, (_all, form: StepTokenForm, list: string) => {
    const numbers = list
      .split(",")
      .map((id) => (id ? numberOf(id) : undefined))
      .filter((number): number is number => number !== undefined);
    const first = numbers[0];
    switch (form) {
      case "step":
        return first ? `step ${first}` : "a step";
      case "Step":
        return first ? `Step ${first}` : "Worker task";
      case "worker":
        return first ? `Step ${first}'s worker` : "A worker";
      case "merge":
        return first ? `after merging step ${first}` : "after merging a worker's result";
      case "lead":
        return numbers.length ? `Lead (step ${numbers.join(", ")})` : "Lead";
    }
  });
}

/** An item with its title rendered for `plan`. */
export function renderTimelineItem<T extends { title: string }>(
  item: T,
  plan: ReadonlyArray<{ id: string }>,
): T {
  return { ...item, title: renderTimelineTitle(item.title, plan) };
}
