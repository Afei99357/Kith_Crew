/**
 * The one home of what a good plan looks like. The lead reads these rules wherever it plans or
 * revises a plan (propose_work, update_plan); the action formats only list fields. The rules are
 * Kith's defaults for every task: a skill the user chose may refine them for its kind of work.
 */

/** How the work runs, which decides the order rule the lead sees. */
export interface PlanningContext {
  /** Steps go to worker agents (delegation on), or the lead does them one by one. */
  delegation: boolean;
  /** The task started from a page (its request carries the page's text). */
  pageLinked?: boolean;
  /** The task works in the project folder, where one agent writes at a time. */
  inFolder?: boolean;
}

/**
 * Rule 7, for every task: a step's agent can make a Kith page. Without it a lead asked for "a
 * results page" plans a Markdown file (both live M4 runs did), since only the agents doing steps
 * hear about pages. The page rules themselves stay with page_instructions.
 */
export const PAGES_RULE =
  'Pages: the agent doing a step can make a Kith page (a self-contained HTML report, table, plan or chart, shown in the task\'s Pages tab and Chat) by sending {"kind":"page_instructions"}. When the user asks for a page, report or chart to look at, plan the step that makes it to make a Kith page and say so in its details, not a Markdown or HTML file in the repository unless the user asks for a file. A step that revises a page the task made gives its pageId in its details.';

/**
 * Part of rule 8, and the hand-off's open-questions line: one wording for both. Kith checks it on
 * the lead's first plan (checkPageQuestions).
 */
export const PAGE_QUESTIONS_RULE =
  "Each open question from the page has an id ([pq1]). Your first plan asks it (a question with pageQuestion: its id) or settles it (settled, with because quoting the user's own words in the task form, not the page). Don't decide it yourself.";

/** Rule 8, only for a task that started from a page. */
export const PAGE_RULE = `This task started from a page. The request is the form fields plus the page text given; where they differ, the form wins. Plan only from the parts of the page that were included; left-out parts are named in the request. ${PAGE_QUESTIONS_RULE} A step that comes from one page section may name it in \`pageSection\`.`;

/** Rule 1, also quoted when Kith refuses a plan that leaves part of the request out. */
export const SCOPE_RULE =
  "Plan the whole request: every part of what the user asked gets steps. If you doubt something can be done (a long run, a missing tool, access), put it in a step and let it be tried: the attempt shows what really blocks it, and the user decides. Only the user takes part of the request out.";

function orderRule(context: PlanningContext): string {
  if (context.inFolder) return "Order: Steps run one at a time in this folder; plan them in order.";
  if (!context.delegation)
    return "Order: you do the steps yourself, one at a time, in dependency order.";
  return "Order: steps that don't depend on each other can run at the same time, on different agents, when there is room to start them. Only dependencies order steps: when two steps change the same files, make one depend on the other.";
}

/** The planning rules for this task, numbered so other text can point to them. */
export function planningRules(context: PlanningContext): string {
  return [
    "Planning rules (for propose_work and update_plan):",
    `1. ${SCOPE_RULE}`,
    "2. Steps end at results: a step ends where there is a result worth checking on its own, changed files or an output (a report, a dataset, a trained model, findings the user asked for). Where one result feeds the next, make each its own step and link them with dependsOn. Looking around to make the plan is your work, not a step, and Kith runs the project's checks itself. Delivering a result usually belongs to the step that makes it: its details say where the result goes and how that is shown.",
    `3. ${orderRule(context)}`,
    "4. Details: say what the step produces, the approach, the code or data it uses where that matters, and the evidence it reports, so whoever does it needn't guess. If you are unsure something will run, give a quick check to try first and what to do with each outcome. A small step needs a line.",
    "5. Scope: list the files or folders each step changes or creates, relative to the repository (for example src/cli.py or tests/). The agent doing the step is told them, and changes outside them are pointed out when you review. Scope does not order steps (rule 3).",
    "6. Reason: state the approach in brief and any assumption that could change the plan.",
    `7. ${PAGES_RULE}`,
    ...(context.pageLinked ? [`8. ${PAGE_RULE}`] : []),
  ].join("\n");
}
