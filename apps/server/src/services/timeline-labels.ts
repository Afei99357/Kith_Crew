import {
  type CriterionAssessment,
  factSourceId,
  formatHoldTime,
  type HelperQuestion,
  type LeadAgentChangedFact,
  type LeadAssignment,
  type LeadDecision,
  type LeadStep,
  type PermissionChange,
  type PermissionLevel,
  permissionLabel,
  RUNTIME_PROVIDERS,
  stepToken,
  type TaskMessage,
  type TimelineItem,
  type VerificationRun,
  type WorkerFallbackExhaustedFact,
  type WorkerSwitchedFact,
} from "@kith/contracts";

/**
 * The "What happened" row texts, ported string for string from the web's `timelineEntries`
 * (apps/web/src/components/TaskTimeline.tsx) and its helpers (readable.ts, criteriaSummary.ts,
 * checkRunLabel.ts, commandDisplay.ts, leadInbox.ts `addedSteps`, HelperList.tsx group titles).
 * A golden test (tests/task-history-api.test.ts) runs both on the same data and asserts equal
 * output. Only durable rows are built here: live and upcoming rows (lead working, lead reading,
 * waiting steps, "Then: Kith runs the checks") stay computed in the web (ruling R5).
 */

const SENTENCE_END = /(?<=[.!?])\s+(?=[A-Z0-9`"“(])/;

export function firstSentence(text: string, max = 220): string {
  const line = text.trim().split(/\n+/)[0] ?? "";
  const sentence = line.split(SENTENCE_END)[0] ?? line;
  const cleaned = sentence.replace(/^#+\s*|^[-*]\s+|^\*\*|\*\*$/g, "").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}…` : cleaned;
}

export function hasMore(text: string): boolean {
  return text.trim().replace(/\s+/g, " ") !== firstSentence(text, 100000).replace(/\s+/g, " ");
}

export function outputTail(stdout: string, stderr: string, lines = 6): string {
  const text = [stdout, stderr]
    .map((part) => part.trimEnd())
    .filter(Boolean)
    .join("\n");
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

export function plainCommand(display: string): string {
  const match = /^\S*\/?(?:ba|z|da)?sh -l?c (.+)$/s.exec(display);
  return match?.[1] ?? display;
}

export interface TimelineWorkflow {
  plan: LeadStep[];
  /** The plan's revisions, oldest first, as read from their `plan_revised` facts. */
  planRevisions: Array<{ decisionId: string; steps: LeadStep[] }>;
  criteria: CriterionAssessment[];
  verification: { status: string; runIds: string[] };
  stepId: string | null;
}

const OVERALL = new Set(["Overall result", "The task objective"]);
const countWord = (n: number) => (n === 2 ? "both" : `all ${n}`);

export function criteriaSummary(
  workflow: Pick<TimelineWorkflow, "criteria">,
): { title: string; tone: "ok" | "warn" | "neutral"; notCheckedByKith: boolean } | null {
  const list = workflow.criteria;
  if (!list.length) return null;
  const count = (outcome: string) => list.filter((entry) => entry.outcome === outcome).length;
  const met = count("met");
  const judged = count("unverified");
  const problems = list.length - met - judged;
  if (problems > 0)
    return {
      title: `Lead finished · ${met + judged} of ${list.length} criteria met`,
      tone: "warn",
      notCheckedByKith: judged > 0,
    };
  const overall = list.length === 1 && OVERALL.has(list[0]!.criterion);
  if (judged === 0)
    return {
      title: overall
        ? "Done · the task is complete"
        : `Done · ${list.length === 1 ? "the acceptance criterion" : `${countWord(list.length)} acceptance criteria`} met`,
      tone: "ok",
      notCheckedByKith: false,
    };
  return {
    title: overall
      ? "Done · the lead judged the task complete"
      : met === 0
        ? `Done · the lead judged ${list.length === 1 ? "the criterion" : `${countWord(list.length)} criteria`} met`
        : `Done · ${met} met, ${judged} judged met by the lead`,
    tone: "neutral",
    notCheckedByKith: true,
  };
}

function addedSteps(workflow: TimelineWorkflow, revision: number) {
  const before = new Set(workflow.planRevisions[revision - 2]?.steps.map(({ id }) => id));
  return (workflow.planRevisions[revision - 1]?.steps ?? []).flatMap((step, index) =>
    before.has(step.id) ? [] : [{ ...step, number: index + 1 }],
  );
}

function runtimeLabel(runtime: string): string {
  return RUNTIME_PROVIDERS.find((entry) => entry.id === runtime)?.label ?? runtime;
}

export interface HelperGroup {
  key: string;
  at: string;
  asker: "lead" | "worker";
  who: string;
  more: boolean;
  questions: HelperQuestion[];
}

/** Question groups; `who` names steps by token (see `renderTimelineTitle`). */
export function helperGroups(helper: HelperQuestion[]): HelperGroup[] {
  const groups = new Map<string, HelperGroup>();
  for (const question of helper) {
    const asker = question.askedBy;
    const key =
      asker.role === "lead" ? `lead:${question.askedInDecisionRound}` : `worker:${asker.workerId}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        at: question.askedAt,
        asker: asker.role,
        who:
          asker.role === "worker"
            ? stepToken("worker", asker.stepIds[0] ?? "")
            : asker.planning
              ? "Lead (planning)"
              : stepToken("lead", ...(asker.stepIds ?? [])),
        more: false,
        questions: [],
      };
      groups.set(key, group);
    }
    group.questions.push(question);
    if (Date.parse(question.askedAt) < Date.parse(group.at)) group.at = question.askedAt;
  }
  const sorted = [...groups.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let leadSeen = false;
  for (const group of sorted)
    if (group.asker === "lead") {
      group.more = leadSeen;
      leadSeen = true;
    }
  return sorted;
}

function helperCount(count: number, more = false): string {
  return `${count}${more ? " more" : ""} helper ${count === 1 ? "question" : "questions"}`;
}

function groupTitle(group: HelperGroup): string {
  const agents = [
    ...new Set(group.questions.map((question) => runtimeLabel(question.selection.runtime))),
  ];
  return `${group.who} asked ${helperCount(group.questions.length, group.more)} → ${agents.join(", ")}`;
}

const WAIT_FOR_LOGIN_TITLE = "Lead chose to wait for the login";

const LAST_TITLE: Record<string, (step: string) => string> = {
  propose_work: () => "Lead proposed the plan",
  update_plan: () => "Lead changed the plan",
  implement_step: (step) => `Lead started ${step} itself`,
  assess_step: (step) => `Lead checked ${step}`,
  review_result: (step) => `Lead reviewed ${step}`,
  repair: (step) => `Lead asked for a retry of ${step}`,
  request_assignments: () => "Lead handed work to workers",
  request_integration: () => "Lead combined a worker's result",
  request_verification: () => "Lead asked Kith to run the checks",
  request_human: () => "Lead asked for your help",
  keep_waiting: () => WAIT_FOR_LOGIN_TITLE,
  propose_complete: () => "Lead said the task is complete",
};

function duration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 100) / 10} s`;
  const minutes = Math.round(ms / 60_000);
  return minutes >= 60 ? `${Math.round((minutes / 60) * 10) / 10} h` : `${minutes} min`;
}

/** Everything a set of durable rows needs. Lists may be a page's subset; see each field. */
export interface TimelineInput {
  workflow: TimelineWorkflow;
  /** Decisions to label (a page's, or all). */
  decisions: Array<{ decision: LeadDecision; createdAt?: string | null }>;
  /** Every assignment of the task, in order (attempt numbers count all of them). */
  assignments: LeadAssignment[];
  /** Helper questions whose answer rows to label (and, without `groups`, to group). */
  helpers: HelperQuestion[];
  /** Question groups to label, when built elsewhere (a page names only some groups). */
  groups?: HelperGroup[];
  /** Each assignment's attempt number at its step, when counted elsewhere (from facts). */
  attemptNumber?: Map<string, number>;
  fallbackFacts?: Array<WorkerSwitchedFact | WorkerFallbackExhaustedFact | LeadAgentChangedFact>;
  /** Permission changes to label. */
  permissionChanges: PermissionChange[];
  /** User messages to label and the lead replies `replies` points at. */
  messages: TaskMessage[];
  /**
   * Lead replies that answered your messages, from `message_answered` facts: the decision the
   * reply delivered, the reply's message id, and the plan revision its answer made, if any.
   */
  replies?: Array<{ decisionId: string; messageId: string; revision?: number }>;
  /** Check runs to label. */
  runs: VerificationRun[];
  /** `runtime` names the agent's provider ("Codex"); an agent without it is named by `name`. */
  agents: Array<{ id: string; name: string; runtime?: string }>;
  /** The level the task started with (the first change's `from`, else the run's policy). */
  startingLevel: PermissionLevel;
  attemptLevel: Map<string, PermissionLevel>;
  /** Id of the task's newest propose_complete decision (the one that carries the criteria). */
  finalComplete?: string;
  /** Id of the task's first non-empty user message ("You started the task"). */
  firstUserMessageId?: string;
  /** A historical decision summary fact, when no decision row has its reason. */
  decisionSummary?: { action: string; reason: string; at: string } | null;
}

type Row = Omit<TimelineItem, "journalId">;

function withLevel(
  title: string,
  level: PermissionLevel | undefined,
  starting: PermissionLevel,
): Pick<Row, "title" | "titleTags"> {
  if (!level || level === starting) return { title };
  return { title, titleTags: [permissionLabel[level]] };
}

/** The durable rows for `input`, keyed (`id`) exactly as the web keys its entries. */
export function timelineRows(input: TimelineInput): Row[] {
  const { workflow } = input;
  const name = (id: string) => input.agents.find((agent) => agent.id === id)?.name ?? id;
  /** An agent by its provider, e.g. "Codex"; its name when its runtime is not known. */
  const provider = (id: string) => {
    const agent = input.agents.find((entry) => entry.id === id);
    return agent?.runtime ? runtimeLabel(agent.runtime) : (agent?.name ?? "Unknown agent");
  };
  /** "step N" / "a step", resolved when rendered against the current plan. */
  const stepLabel = (id?: string | null) => (id ? stepToken("step", id) : "a step");
  const assignmentById = new Map(input.assignments.map((entry) => [entry.input.id, entry]));
  const rows: Row[] = [];
  const startingLevel = input.startingLevel;
  const finish = (): Pick<Row, "title" | "titleTags"> | null => {
    const summary = criteriaSummary(workflow);
    if (!summary) return null;
    return summary.notCheckedByKith
      ? { title: summary.title, titleTags: ["not checked by Kith"] }
      : { title: summary.title };
  };

  for (const change of input.permissionChanges)
    rows.push({
      id: `permission:${change.at}`,
      at: change.at,
      kind: "permission_changed",
      tone: "warn",
      title: `You changed permissions: ${permissionLabel[change.from]} → ${permissionLabel[change.to]}`,
      short: [
        "Applies to the agents' next action · a running agent restarts briefly to pick it up; work so far is kept",
        change.allowed
          ? `${change.allowed} waiting ${change.allowed === 1 ? "question was" : "questions were"} allowed by the new permission`
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
    });

  const last = input.decisionSummary ?? null;
  const recordedLast =
    last && input.decisions.some((entry) => entry.decision.reason === last.reason);
  const basedOn = (decision: LeadDecision): Pick<Row, "extra"> => {
    const count = decision.helperIds?.length ?? 0;
    return count ? { extra: { kind: "helper_count", count } } : {};
  };
  for (const { decision, createdAt } of input.decisions) {
    const assignment = decision.assignmentId ? assignmentById.get(decision.assignmentId) : null;
    const step = decision.stepId ?? assignment?.input.stepIds?.[0];
    const base = {
      id: `decision:${decision.id}`,
      kind: "decision_accepted",
      at: createdAt ?? (last && decision.reason === last.reason ? last.at : null),
      full: decision.reason,
      short: firstSentence(decision.reason),
      fullLabel: "Full reasoning",
    };
    const answered = input.replies?.find((entry) => entry.decisionId === decision.id);
    const reply = answered
      ? input.messages.find((message) => message.id === answered.messageId)
      : undefined;
    const openChat = reply ? { chatMessageId: reply.id } : {};
    if (reply && answered?.revision !== undefined) {
      const revision = answered.revision;
      const steps = addedSteps(workflow, revision).map(
        ({ number, title }) => `+ ${number}. ${title}`,
      );
      const kept = workflow.planRevisions[revision - 1]?.steps.flatMap(({ status }, index) =>
        status === "running" ? [index + 1] : [],
      );
      if (kept?.length) steps.push(`steps ${kept.join(" and ")} kept running`);
      rows.push({
        ...base,
        tone: "ok",
        title: "Lead updated the plan · because you asked",
        titleTags: [`Revision ${revision}`],
        short: steps.join(" · ") || firstSentence(reply.text),
        ...openChat,
      });
      continue;
    }
    if (reply)
      rows.push({
        ...base,
        id: `reply:${decision.id}`,
        tone: "ok",
        title: "Lead replied · no plan change",
        short: reply.text.split("\n")[0],
        ...openChat,
      });
    if (decision.action === "reply") continue;
    switch (decision.action) {
      case "propose_work":
        rows.push({
          ...base,
          tone: "plan",
          title: decision.plan?.length
            ? `Lead proposed a ${decision.plan.length}-step plan`
            : "Lead looked at the project",
          short: decision.plan?.length
            ? decision.plan.map((entry, index) => `${index + 1}. ${entry.title}`).join(" · ")
            : base.short,
          ...basedOn(decision),
        });
        break;
      case "update_plan":
        rows.push({ ...base, tone: "plan", title: "Lead changed the plan", ...basedOn(decision) });
        break;
      case "implement_step":
        rows.push({ ...base, tone: "plan", title: `Lead started ${stepLabel(step)} itself` });
        break;
      case "review_result": {
        const rejected = decision.verdict === "reject";
        rows.push({
          ...base,
          tone: rejected ? "warn" : "ok",
          title: rejected
            ? `Lead asked for changes to ${stepLabel(step)}`
            : `Lead accepted ${stepLabel(step)}'s changes`,
        });
        break;
      }
      case "assess_step": {
        const rejected = decision.verdict === "reject";
        rows.push({
          ...base,
          tone: rejected ? "warn" : "ok",
          title: rejected
            ? `Lead found ${stepLabel(step)} not done yet`
            : `Lead confirmed ${stepLabel(step)} is done`,
        });
        break;
      }
      case "repair":
        rows.push({
          ...base,
          tone: "warn",
          title: `Lead asked for a retry of ${stepLabel(step)}`,
          fullLabel: "Full instructions",
        });
        break;
      case "request_assignments":
        rows.push({
          ...base,
          tone: "plan",
          title: `Lead handed ${decision.assignments.length} ${decision.assignments.length === 1 ? "step" : "steps"} to workers`,
        });
        break;
      case "request_integration":
        rows.push({ ...base, tone: "plan", title: "Lead combined a worker's result" });
        break;
      case "request_verification":
        rows.push({ ...base, tone: "plan", title: "Lead asked Kith to run the checks" });
        break;
      case "keep_waiting":
        rows.push({ ...base, tone: "warn", title: WAIT_FOR_LOGIN_TITLE });
        break;
      case "request_human":
        rows.push({ ...base, tone: "warn", title: "Lead asked for your help" });
        break;
      case "propose_complete": {
        const summary = decision.id === input.finalComplete ? criteriaSummary(workflow) : null;
        rows.push({
          ...base,
          tone: summary?.tone === "warn" ? "warn" : "ok",
          ...(summary ? finish()! : { title: "Lead said the task is complete" }),
          ...(summary ? { extra: { kind: "criteria" as const } } : {}),
        });
        break;
      }
      default:
        rows.push({ ...base, tone: "plan", title: decision.action });
    }
  }
  if (last && !recordedLast) {
    const summary = criteriaSummary(workflow);
    rows.push({
      id: "decision:last",
      kind: "decision_summary",
      at: last.at,
      tone: last.action !== "propose_complete" ? "plan" : summary?.tone === "warn" ? "warn" : "ok",
      ...(last.action === "propose_complete" && summary
        ? finish()!
        : { title: LAST_TITLE[last.action]?.(stepLabel(workflow.stepId)) ?? "Lead decided" }),
      short: firstSentence(last.reason),
      full: last.reason,
      fullLabel: "Full reasoning",
      ...(last.action === "propose_complete" && workflow.criteria.length
        ? { extra: { kind: "criteria" as const } }
        : {}),
    });
  }

  for (const fact of input.fallbackFacts ?? []) {
    if (fact.kind === "lead_agent_changed") {
      rows.push({
        id: factSourceId(fact),
        at: fact.at,
        kind: fact.kind,
        tone: "plan",
        title:
          fact.by === "user"
            ? `${fact.fromLabel}'s login reached its usage limit. You switched the lead to ${fact.toLabel}.`
            : fact.by === "fallback"
              ? `${fact.fromLabel}'s login reached its usage limit. Agent fallback switched the lead to ${fact.toLabel}.`
              : `${fact.fromLabel}'s login reached its usage limit. ${fact.toLabel} continues as lead.`,
        short: "The task keeps its plan, messages, and worktree.",
      });
      continue;
    }
    const step = stepToken("Step", fact.stepId ?? fact.workerId);
    const base = {
      id: factSourceId(fact),
      at: fact.at,
      ...(fact.stepId ? { stepId: fact.stepId } : {}),
    };
    if (fact.kind === "worker_switched") {
      const from = fact.fromLabel ?? provider(fact.from);
      const to =
        fact.toLabel ??
        input.agents.find((agent) => agent.id === fact.to)?.name ??
        "another worker";
      rows.push({
        ...base,
        kind: fact.kind,
        tone: "plan",
        title:
          fact.started === false
            ? `${step} · ${from}'s login is used up — ${to} takes this step`
            : `${step} · ${from} reached its usage limit — ${to} continues this step${
                fact.by === "user"
                  ? " (you switched it)"
                  : fact.by === "fallback"
                    ? " (agent fallback)"
                    : ""
              }`,
        short: `${
          fact.started === false
            ? `${from} was not started.`
            : `The changes ${from} made so far are kept.`
        } Not counted as a failed attempt.${
          fact.resetsAt ? ` The ${from} login resets at ${formatHoldTime(fact.resetsAt)}.` : ""
        }`,
      });
    } else {
      const agent = fact.agentLabel ?? (fact.agentId ? provider(fact.agentId) : null);
      const reason = agent
        ? fact.started === false
          ? `${agent}'s login was used up — `
          : `${agent} reached its usage limit — `
        : "";
      const tried = fact.tried
        .map((entry) => `${entry.label ?? provider(entry.agentId)} (${entry.why})`)
        .join(", ");
      rows.push({
        ...base,
        kind: fact.kind,
        tone: "warn",
        title: `${step} · ${reason}${agent ? "no" : "No"} other worker could start`,
        short: `${tried ? `Tried: ${tried}. ` : ""}The lead was told.`,
      });
    }
  }

  const attemptsPerStep = new Map<string, number>();
  for (const assignment of input.assignments) {
    const step = assignment.input.stepIds?.[0] ?? assignment.input.id;
    const attempt =
      input.attemptNumber?.get(assignment.input.id) ?? (attemptsPerStep.get(step) ?? 0) + 1;
    attemptsPerStep.set(step, attempt);
    const label = stepToken("Step", step);
    const agent = name(assignment.input.agentId);
    const who = `${agent} (worker)`;
    const starter = /\bworker\b/i.test(agent) ? agent : `${agent} worker`;
    const stepId = assignment.input.stepIds?.[0];
    for (const failure of assignment.attemptFailures)
      rows.push({
        id: `start-failure:${assignment.input.id}:${failure.at}`,
        kind: "worker_start_failed",
        at: failure.at,
        tone: "fail",
        title: `${label} · couldn't start on ${name(failure.agentId)}`,
        short: firstSentence(failure.error),
        full: failure.error,
        fullLabel: "Full error",
        ...(stepId ? { stepId } : {}),
      });
    if (!assignment.startedAt) continue;
    const report = assignment.report;
    const running = !assignment.finishedAt && assignment.dispatchState === "running";
    const failed = report?.status === "failed" || assignment.dispatchState === "failed";
    const accepted = assignment.reviewState === "accepted";
    const numbered = attempt > 1 ? ` · attempt ${attempt}` : "";
    const level = assignment.attemptId ? input.attemptLevel.get(assignment.attemptId) : undefined;
    rows.push({
      id: `assignment-start:${assignment.input.id}`,
      kind: "worker_started",
      at: assignment.startedAt,
      tone: "plan",
      ...withLevel(`${label}${numbered} · ${starter} started`, level, startingLevel),
      short: assignment.input.objective.split("\n")[0],
      ...(stepId ? { stepId } : {}),
    });
    const tags = assignment.snapshot?.paths.slice(0, 8);
    rows.push({
      id: `assignment:${assignment.input.id}`,
      kind: "worker_reported",
      at: running ? null : (assignment.finishedAt ?? assignment.startedAt),
      tone: running ? "live" : failed ? "fail" : accepted ? "ok" : "plan",
      ...withLevel(
        `${label}${numbered} · ${running ? "working" : failed ? "failed" : "finished"}`,
        level,
        startingLevel,
      ),
      who: running
        ? `${who} · started ${new Date(assignment.startedAt).toLocaleTimeString()}`
        : who,
      ...(report ? { short: firstSentence(report.failure ?? report.summary) } : {}),
      ...(report ? { full: [report.failure, report.summary].filter(Boolean).join("\n\n") } : {}),
      fullLabel: "Worker's report",
      ...(tags ? { tags } : {}),
      ...(stepId ? { stepId } : {}),
    });
  }

  for (const group of input.groups ?? helperGroups(input.helpers))
    rows.push({
      id: `helper:${group.key}`,
      kind: "helper_asked",
      at: group.at,
      tone: "plan",
      title: groupTitle(group),
      short: group.questions
        .map((question) => `“${firstSentence(question.question, 80)}”`)
        .join(" · "),
    });
  for (const question of input.helpers) {
    if (!question.endedAt || !["answered", "partial", "failed"].includes(question.status)) continue;
    const topic = firstSentence(question.question, 60);
    const failed = question.status === "failed" || !question.answer;
    rows.push({
      id: `helper-answer:${question.id}`,
      kind: "helper_answered",
      at: question.endedAt,
      tone: failed ? "fail" : "ok",
      title: failed
        ? `Helper agent failed: ${topic}`
        : `Helper agent answered: ${topic} (${question.answer!.confidence} confidence)`,
      ...(question.answer ? { short: firstSentence(question.answer.answer) } : {}),
      ...(question.answer ? { full: question.answer.answer } : {}),
      fullLabel: "Answer",
    });
  }

  for (const run of input.runs) {
    const ms = Date.parse(run.endedAt) - Date.parse(run.startedAt);
    const purpose = checkRunPurpose(run, input);
    const tail = run.result === "passed" ? "" : outputTail(run.stdoutExcerpt, run.stderrExcerpt);
    rows.push({
      id: `run:${run.id}`,
      kind: "check_run",
      at: run.endedAt,
      tone: run.result === "passed" ? "ok" : "fail",
      title: purpose.final
        ? `Kith ran the final check · ${run.result}`
        : `Kith ran the checks · ${run.result}${run.assignmentId ? ` · ${purpose.label}` : ""}`,
      extra: {
        kind: "check_output",
        command: plainCommand(run.commandDisplay),
        exitCode: run.exitCode ?? null,
        durationMs: Number.isFinite(ms) ? ms : null,
        outputTail: tail,
      },
    });
  }

  const yours = input.messages.filter((message) => message.role === "user" && message.text.trim());
  for (const message of yours)
    rows.push({
      id: `message:${message.id}`,
      kind: "message_posted",
      at: message.createdAt,
      tone: "you",
      title:
        message.id === input.firstUserMessageId ? "You started the task" : "You sent a message",
      short: `“${firstSentence(message.text, 200)}”`,
      ...(hasMore(message.text) ? { full: message.text } : {}),
      fullLabel: "Full message",
    });
  return rows;
}

/** The text a check row shows under its title ("pnpm test · exit 1 · 2.1 s"). */
export function checkOutputLine(extra: {
  command: string;
  exitCode: number | null;
  durationMs: number | null;
}): string {
  return `${extra.command} · exit ${extra.exitCode ?? "—"}${extra.durationMs !== null ? ` · ${duration(extra.durationMs)}` : ""}`;
}

function checkRunPurpose(
  run: Pick<VerificationRun, "id" | "assignmentId">,
  input: Pick<TimelineInput, "workflow" | "assignments">,
): { final: boolean; label: string } {
  const workflow = input.workflow;
  if (workflow.verification.runIds?.includes(run.id))
    return { final: true, label: "final check before finishing" };
  if (run.assignmentId) {
    const stepId = input.assignments.find((entry) => entry.input.id === run.assignmentId)?.input
      .stepIds?.[0];
    return {
      final: false,
      label: stepId ? stepToken("merge", stepId) : "after merging a worker's result",
    };
  }
  return { final: false, label: "on the task" };
}
