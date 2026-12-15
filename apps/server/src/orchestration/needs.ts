/**
 * Everything that waits on the user for one task, decided once: the task page, the lists, the
 * Dashboard and the chat bridge render these items and send their answers to one route
 * (phase 1 of the foundations roadmap, docs/superpowers/specs/2026-11-22-needs-you-design.md).
 */
import type { BlockerAction, Interaction, NeedAction, NeedItem, TaskStatus } from "@kith/contracts";
import { PermissionCommandSchema, siteLabel } from "@kith/contracts";
import { openQuestions } from "./lead-questions.js";
import type { LeadRun } from "./store.js";
import { isPlain, type WorkflowState } from "./workflow-store.js";

export interface NeedsInput {
  state: WorkflowState;
  run: LeadRun;
  taskStatus: TaskStatus;
  /** The task's open questions (pending or being answered), oldest first. */
  interactions: Interaction[];
  /** The plan proposal of this run waiting for approval, if any. */
  pendingPlan: { decisionId: string; at: string } | null;
  /** The task's workspace exists (approving or reviewing needs it). */
  workspaceAvailable: boolean;
  /** When the current stop began, if known. */
  stopSince?: string | null;
  /** When the task became ready for review (or conflicted), if known. */
  reviewSince?: string | null;
  /** Pages the task's agents made that wait for the user's answer about a secret. */
  pageSecrets?: NeedItem[];
}

const primary = (id: string, label: string, extra: Partial<NeedAction> = {}): NeedAction => ({
  id,
  label,
  tone: "primary",
  ...extra,
});
const plain = (id: string, label: string, extra: Partial<NeedAction> = {}): NeedAction => ({
  id,
  label,
  tone: "plain",
  ...extra,
});
const danger = (id: string, label: string): NeedAction => ({ id, label, tone: "danger" });

function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function stepNumber(state: WorkflowState, stepId: string | null | undefined): number | null {
  if (!stepId) return null;
  const index = state.plan.findIndex((step) => step.id === stepId);
  return index < 0 ? null : index + 1;
}

/** Who asks, by the question's attempt: a helper, a worker (by its step), a check, or the lead. */
function asker(state: WorkflowState, interaction: Interaction): string {
  if (interaction.details.source === "checks") return "A check";
  if (state.helpers.some((q) => q.attemptId !== null && q.attemptId === interaction.attemptId))
    return "A helper";
  const worker = state.workers.find((entry) => entry.attemptId === interaction.attemptId);
  if (worker) {
    const step = stepNumber(state, worker.input.stepIds?.[0] ?? null);
    return step ? `Step ${step}'s worker` : "A worker";
  }
  return "The lead";
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

/** A question or permission request, with the one set of answer labels every screen shows. */
function interactionItem(state: WorkflowState, interaction: Interaction): NeedItem {
  const who = asker(state, interaction);
  const allowed = interaction.allowedResponses;
  const details = interaction.details;
  const base = { id: interaction.id, who, since: interaction.createdAt };
  if (interaction.kind === "question" || allowed.includes("answer"))
    return {
      ...base,
      kind: "question",
      title: "A question for you",
      detail: interaction.displaySummary,
      actions: [
        primary("answer", "Answer", { needsText: true }),
        ...(allowed.includes("reject") ? [danger("reject", "Deny")] : []),
      ],
    };
  const pick = (choices: NeedAction[]) => choices.filter((choice) => allowed.includes(choice.id));
  if (details.sandboxQuestion === "site") {
    const host = typeof details.host === "string" ? details.host : (interaction.resource ?? "");
    const port = typeof details.port === "number" ? details.port : null;
    const site = siteLabel(host, port);
    const who2 = details.source === "checks" ? "A check command" : "The agent";
    if (details.internet === true)
      return {
        ...base,
        kind: "permission",
        topic: "internet",
        title: "Allow this task to use the internet?",
        detail: `${who2} wants to reach ${site}`,
        // No single-connection allow: a download opens many. The task-wide answer comes last.
        actions: pick([
          plain("always", "Always allow this site"),
          danger("deny", "Deny"),
          primary("task", "Allow all sites for this task"),
        ]),
      };
    const local = details.internet !== true && !allowed.includes("task");
    return {
      ...base,
      kind: "permission",
      topic: "site",
      title: `Allow ${site}?`,
      detail: local
        ? `${who2} wants to reach the local service ${site}`
        : `${who2} wants to reach ${site}`,
      actions: pick([
        primary("once", "Allow once"),
        plain("task", "For this task"),
        plain("always", "Always for this project"),
        danger("deny", "Deny"),
        danger("always_deny", "Always deny"),
      ]),
    };
  }
  if (details.sandboxQuestion === "folder") {
    const folders = strings(details.grantFolders);
    if (!folders.length && interaction.resource) folders.push(interaction.resource);
    const secret = strings(details.secretFiles);
    const files = folders.length > 0 && folders.every((entry) => secret.includes(entry));
    const read = details.access === "read";
    const noun = files
      ? folders.length === 1
        ? "the secret file"
        : "the secret files"
      : folders.length === 1
        ? "the folder"
        : "the folders";
    return {
      ...base,
      kind: "permission",
      topic: files ? "file" : "folder",
      title: `Allow ${read ? "reading" : "writing to"} ${noun} ${joinList(folders)}?`,
      detail: `The agent wants to ${read ? "read" : "write to"} ${noun} ${joinList(folders)}`,
      actions: pick([
        primary("once", "Allow once"),
        plain("task", "For this task"),
        plain("always", "Always for this project"),
        danger("deny", "Deny"),
        danger("always_deny", "Always deny"),
      ]),
    };
  }
  const permissionCommand = PermissionCommandSchema.safeParse(details.permissionCommand).data;
  const isCommand = ["command", "bash"].includes(interaction.operation);
  return {
    ...base,
    kind: "permission",
    topic: isCommand ? "command" : "other",
    title: isCommand ? "Allow this command?" : "Allow this action?",
    detail: interaction.displaySummary,
    ...(permissionCommand ? { permissionCommand } : {}),
    actions: pick([
      primary("once", "Allow once"),
      plain("always", "Allow for this task"),
      danger("reject", "Deny"),
    ]),
  };
}

/** A stop's answers, the same everywhere; a stop with nothing to choose is resumed. */
export function stopAnswers(action: BlockerAction | null): NeedAction[] {
  const checkAgain = action?.permissionCommand ? [plain("check_again", "Check again")] : [];
  if (action?.kind === "permission" && action.access?.length) {
    if (action.access.every((entry) => entry.kind === "file"))
      return [
        primary("allow_once", "Allow once"),
        plain("allow_task", "For this task"),
        plain("allow_always", "Always for this project"),
        plain("continue_without", "Continue without it"),
        ...checkAgain,
      ];
    return [
      primary("allow_task", "Allow for this task"),
      plain("allow_always", "Always for this project"),
      plain("continue_without", "Continue without it"),
      ...checkAgain,
    ];
  }
  if (action?.kind === "missing_tool" || action?.permissionCommand)
    return [primary("check_again", "Check again")];
  if (action?.kind === "protected_files_changed")
    return [
      primary("approve_protected_files", "Approve"),
      danger("discard_protected_files", "Discard"),
    ];
  if (action?.kind === "workspace_changed")
    return [
      primary("untrack_files", "Stop tracking", { needsFiles: true }),
      plain("restore_files", "Undo changes", { needsFiles: true }),
      plain("check_again", "Resume"),
    ];
  // Nothing to choose (a missing login, a service, an answer only you can give): resume after
  // telling the lead in Chat if needed.
  return [primary("resume", "Resume")];
}

function stopItem(input: NeedsInput): NeedItem | null {
  const { state, run } = input;
  // An answered stop that waits for running agents is not waiting on the user.
  if (!state.blocker || state.resumeWhenIdle) return null;
  // A stop counts while the task is stopped for it, or paused with it kept (after a restart).
  if (!["needs_attention", "paused"].includes(run.phase)) return null;
  const action = state.blockerAction ?? null;
  const step = stepNumber(state, action?.stepId);
  const who = action?.stepId
    ? step
      ? `Step ${step}`
      : `Step "${action.stepId}"`
    : action
      ? "The lead"
      : "The task";
  const title =
    action?.kind === "protected_files_changed"
      ? `Approve or discard ${joinList(action.files ?? [])} before Kith commits the task's work`
      : action?.kind === "workspace_changed"
        ? `Files changed outside any step: ${joinList(action.files ?? [])}`
        : `${who} stopped and needs you`;
  return {
    id: `stop:${run.generation}:${run.revision}`,
    kind: "stop",
    who,
    title,
    detail: state.blocker,
    actions: stopAnswers(action),
    since: input.stopSince ?? new Date(0).toISOString(),
  };
}

function planItem(input: NeedsInput): NeedItem | null {
  if (input.run.phase !== "awaiting_approval" || !input.pendingPlan) return null;
  const unavailable = input.workspaceAvailable
    ? undefined
    : "The task's workspace isn't available.";
  return {
    id: `plan:${input.pendingPlan.decisionId}`,
    kind: "plan",
    who: "The lead",
    title: "The lead's plan is waiting for your approval",
    detail: `${input.state.plan.length} step${input.state.plan.length === 1 ? "" : "s"}${
      openQuestions(input.state).some((question) => question.suggested !== null)
        ? " · Approving takes the suggested answers"
        : ""
    }`,
    actions: [
      primary("approve", "Approve plan", unavailable ? { unavailable } : {}),
      plain("revise", "Request a revision", { needsText: true }),
    ],
    since: input.pendingPlan.at,
  };
}

function reviewItem(input: NeedsInput): NeedItem | null {
  const unavailable = input.workspaceAvailable
    ? {}
    : { unavailable: "The task's workspace isn't available." };
  if (input.taskStatus === "merge_conflict")
    return {
      id: `review:${input.run.taskId}`,
      kind: "review",
      who: "The task",
      title: "The result conflicts with your project",
      detail: "Resolve the conflicts to merge it",
      actions: [primary("open_review", "Resolve conflicts", unavailable)],
      since: input.reviewSince ?? new Date(0).toISOString(),
    };
  if (input.taskStatus === "awaiting_review")
    return {
      id: `review:${input.run.taskId}`,
      kind: "review",
      who: "The task",
      title: "Ready for your review",
      detail:
        input.state.blocker ??
        (isPlain(input.state.workspace)
          ? "Review the changes in your folder, then mark the task done or ask for changes"
          : "Review the result and merge it, or ask for changes"),
      actions: [primary("open_review", "Open review", unavailable)],
      since: input.reviewSince ?? new Date(0).toISOString(),
    };
  return null;
}

/**
 * A site a job needs and may not reach yet (its host asked; a job has no agent session to ask
 * through). The same wording and choices as an agent's site question; the answer goes to the
 * job while it runs. Shown while the job runs or its step is still being worked on.
 */
function jobAskItems(state: WorkflowState): NeedItem[] {
  return (state.jobs ?? []).flatMap((job) => {
    const owner = state.workers.find((worker) => worker.input.id === job.workerId);
    const active =
      job.state === "running" ||
      (owner ? ["queued", "running"].includes(owner.dispatchState) : state.stepId === job.stepId);
    if (!active) return [];
    const step = stepNumber(state, job.stepId);
    const who = step ? `Step ${step}'s job` : "A job";
    return (job.asks ?? [])
      .filter((ask) => !ask.answer)
      .map((ask): NeedItem => {
        const base = { id: `jobask:${job.id}:${ask.id}`, who, since: ask.at };
        return ask.local
          ? {
              ...base,
              kind: "permission",
              topic: "site",
              title: `Allow ${ask.site}?`,
              detail: `The job "${job.name}" wants to reach the local service ${ask.site}`,
              actions: [primary("once", "Allow for this job"), danger("deny", "Deny")],
            }
          : {
              ...base,
              kind: "permission",
              topic: "internet",
              title: "Allow this task to use the internet?",
              detail: `The job "${job.name}" wants to reach ${ask.site}`,
              actions: [
                plain("always", "Always allow this site"),
                danger("deny", "Deny"),
                primary("task", "Allow all sites for this task"),
              ],
            };
      });
  });
}

/** The task ended: nothing it asked can be answered any more. */
const ENDED = new Set(["cancelled", "done", "failed"]);

/**
 * The lead's open questions to the user, each answered from its card in the task's Chat. None
 * once the task ended (its questions are closed then; this covers a task that ended before).
 */
export function leadQuestionItems(state: WorkflowState, phase?: string): NeedItem[] {
  if (phase && ENDED.has(phase)) return [];
  return openQuestions(state).map(
    (question): NeedItem => ({
      id: `leadq:${question.id}`,
      kind: "question",
      who: "The lead",
      title: "The lead asks",
      detail: question.text,
      actions: [primary("answer", "Answer", { needsText: true })],
      since: question.askedAt,
      leadQuestion: { questionId: question.id },
    }),
  );
}

/**
 * Everything waiting on the user, in order: questions and stops by when they started, then the
 * plan, then review. Login waits are not here: Kith continues by itself when the login resets.
 */
export function buildNeeds(input: NeedsInput): NeedItem[] {
  const open = input.interactions
    .filter((entry) => entry.status === "pending" || entry.status === "responding")
    .map((entry) => interactionItem(input.state, entry));
  const stop = stopItem(input);
  const first = [
    ...open,
    ...jobAskItems(input.state),
    ...leadQuestionItems(input.state, input.run.phase),
    ...(input.pageSecrets ?? []),
    ...(stop ? [stop] : []),
  ].sort((a, b) => a.since.localeCompare(b.since));
  const plan = planItem(input);
  const review = reviewItem(input);
  return [...first, ...(plan ? [plan] : []), ...(review ? [review] : [])];
}
