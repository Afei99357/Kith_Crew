/**
 * TEST FIXTURE, NOT PRODUCTION CODE. A frozen copy of the pre-Phase-2 web timeline builder, used
 * only as the parity oracle in tests; do not edit it to match new behaviour or import it from apps.
 *
 * Frozen copy of the web's Phase 1 `timelineEntries` (apps/web/src/components/TaskTimeline.tsx
 * before Task 8 replaced it with the server projection). Kept only as the golden oracle for
 * tests/task-history-api.test.ts: the server's rows must keep saying what the page said.
 */
import {
  type LeadInboxMessage,
  type PermissionLevel,
  type ProjectAgent,
  permissionLabel,
  type TaskMessage,
  type VerificationRun,
} from "@kith/contracts";
import type { ReactNode } from "react";
import type { LeadContext } from "../../apps/web/src/api.js";
import { checkRunPurpose } from "../../apps/web/src/checkRunLabel.js";
import { plainCommand } from "../../apps/web/src/commandDisplay.js";
import { groupTitle, helperGroups } from "../../apps/web/src/components/HelperList.js";
import { withCode } from "../../apps/web/src/components/StepDetails.js";
import { criteriaSummary } from "../../apps/web/src/criteriaSummary.js";
import { addedSteps } from "../../apps/web/src/leadInbox.js";
import {
  duration,
  firstSentence,
  hasMore,
  outputTail,
  paragraphs,
} from "../../apps/web/src/readable.js";

type Workflow = NonNullable<LeadContext["workflow"]>;
type Decision = LeadContext["decisions"][number];
type Tone = "plan" | "ok" | "fail" | "warn" | "live" | "wait" | "you";

export type TimelineEntry = {
  key: string;
  at: string | null;
  tone: Tone;
  title: ReactNode;
  who?: string;
  short?: string;
  full?: string;
  fullLabel?: string;
  tags?: string[];
  extra?: ReactNode;
};

const OUTCOME_MARK: Record<string, { mark: string; tone: string; label: string }> = {
  met: { mark: "✓", tone: "ok", label: "Met" },
  unmet: { mark: "✗", tone: "fail", label: "Not met" },
  unverified: {
    mark: "✓",
    tone: "judged",
    label: "The lead judged this met; Kith had no checks to confirm it",
  },
  not_assessed: { mark: "–", tone: "warn", label: "Not assessed" },
};

/** Titles for the workflow's own record of the newest decision, which has no verdict. */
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
  propose_complete: () => "Lead said the task is complete",
};

const FINISHED_PHASES = ["awaiting_review", "cancelled", "failed"];

export function Readable({ text }: { text: string }) {
  return (
    <>
      {paragraphs(text).map((paragraph, index) => (
        <p key={index}>{withCode(paragraph)}</p>
      ))}
    </>
  );
}

function Criteria({ workflow }: { workflow: Workflow }) {
  return (
    <div className="tl-criteria">
      {workflow.criteria.map((entry) => {
        const outcome = OUTCOME_MARK[entry.outcome] ?? { mark: "○", tone: "wait", label: "" };
        return (
          <div className="tl-criterion" key={entry.criterion}>
            <span className={`tl-mark tl-mark-${outcome.tone}`} title={outcome.label}>
              {outcome.mark}
            </span>
            <div>
              <div className="tl-criterion-name">{withCode(entry.criterion)}</div>
              {entry.warning ? <p className="criterion-warning">⚠ {entry.warning}</p> : null}
              {entry.reason ? <Readable text={entry.reason} /> : null}
              {entry.note ? <p className="criterion-note">{entry.note}</p> : null}
              {entry.evidence.length ? (
                <details>
                  <summary className="link">Evidence</summary>
                  <ul>
                    {entry.evidence.map((reference) => (
                      <li key={reference}>
                        <code>{reference}</code>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          </div>
        );
      })}
      {workflow.verification.status === "skipped" &&
      workflow.criteria.some((entry) => entry.outcome === "unverified") ? (
        <p className="criteria-hint">
          <strong>Why “not checked by Kith”?</strong> This project has no verification command, so
          Kith only has the lead's word. Add one in the project's Settings → Verification commands
          to have Kith confirm the work.
        </p>
      ) : null}
    </div>
  );
}

/** "Done · …" headline for the lead's final answer, tagged when only the lead judged it. */
function FinishTitle({ workflow }: { workflow: Workflow }) {
  const summary = criteriaSummary(workflow);
  if (!summary) return null;
  return (
    <>
      {summary.title}
      {summary.notCheckedByKith ? <span className="tl-tag">not checked by Kith</span> : null}
    </>
  );
}

/** A turn's title, tagged with the level it ran under when that is not the task's starting level. */
function withLevel(title: string, level: PermissionLevel | undefined, starting: PermissionLevel) {
  if (!level || level === starting) return title;
  return (
    <>
      {title}
      <span className="tl-tag tl-level">{permissionLabel[level]}</span>
    </>
  );
}

/** Everything that happened in a workflow task, as one list of dated entries. */
export function timelineEntries({
  lead,
  agents,
  runs,
  messages,
  onOpenChat,
}: {
  lead: LeadContext;
  agents: ProjectAgent[];
  runs: VerificationRun[];
  messages: TaskMessage[];
  onOpenChat?: (id: string) => void;
}): TimelineEntry[] {
  const workflow = lead.workflow;
  if (!workflow) return [];
  const plan = workflow.plan;
  const numberOf = new Map(plan.map((step, index) => [step.id, index + 1]));
  const name = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id;
  const stepOf = (id?: string | null) => (id ? numberOf.get(id) : undefined);
  const stepLabel = (id?: string | null) => {
    const number = stepOf(id);
    return number ? `step ${number}` : "a step";
  };
  const assignmentById = new Map(lead.assignments.map((entry) => [entry.input.id, entry]));
  const entries: TimelineEntry[] = [];
  // The level the task started with: before its first change, or now when it never changed.
  const startingLevel = lead.permissionChanges[0]?.from ?? lead.run.policy.permissionLevel;
  const attemptLevel = new Map(lead.turnLevels.map((turn) => [turn.attemptId, turn.level]));
  /** The lead's own latest writing session: the step it is working on now. */
  const leadLevel = lead.turnLevels.findLast((turn) => turn.workerId === null)?.level;
  for (const change of lead.permissionChanges)
    entries.push({
      key: `permission:${change.at}`,
      at: change.at,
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

  // The lead's decisions. The newest may only exist as the workflow's own record.
  const decisions: Array<Decision & { at: string | null }> = lead.decisions.map((entry) => ({
    ...entry,
    at: entry.createdAt ?? null,
  }));
  const last = (workflow as { lastDecision?: { action: string; reason: string; at: string } })
    .lastDecision;
  const recordedLast = last && decisions.some((entry) => entry.decision.reason === last.reason);
  const completes = decisions.filter((entry) => entry.decision.action === "propose_complete");
  const finalComplete = completes.at(-1)?.decision.id;
  const helper = lead.helpers ?? [];
  /** "Based on N helper answers" under a plan the lead made with helper answers in hand. */
  const basedOn = (decision: Decision["decision"]) => {
    const count = decision.helperIds?.length ?? 0;
    return count ? (
      <div className="tl-short muted small">
        Based on {count} helper {count === 1 ? "answer" : "answers"}
      </div>
    ) : undefined;
  };
  for (const { decision, at } of decisions) {
    const assignment = decision.assignmentId ? assignmentById.get(decision.assignmentId) : null;
    const step = decision.stepId ?? assignment?.input.stepIds?.[0];
    const base = {
      key: `decision:${decision.id}`,
      at: at ?? (last && decision.reason === last.reason ? last.at : null),
      full: decision.reason,
      short: firstSentence(decision.reason),
      fullLabel: "Full reasoning",
    };
    const reply = messages.find(
      ({ payload }) =>
        payload.leadDecisionId === decision.id &&
        Array.isArray(payload.answersMessageIds) &&
        payload.answersMessageIds.length,
    );
    const openChat =
      reply && onOpenChat ? (
        <button type="button" className="link small" onClick={() => onOpenChat(reply.id)}>
          Open in Chat ›
        </button>
      ) : undefined;
    if (reply && typeof reply.payload.planRevision === "number") {
      const revision = reply.payload.planRevision;
      const steps = addedSteps(workflow, revision).map(
        ({ number, title }) => `+ ${number}. ${title}`,
      );
      const kept = workflow.planRevisions[revision - 1]?.steps.flatMap(({ status }, index) =>
        status === "running" ? [index + 1] : [],
      );
      if (kept?.length) steps.push(`steps ${kept.join(" and ")} kept running`);
      entries.push({
        ...base,
        tone: "ok",
        title: (
          <>
            Lead updated the plan · because you asked{" "}
            <span className="tl-tag">Revision {revision}</span>
          </>
        ),
        short: steps.join(" · ") || firstSentence(reply.text),
        extra: openChat,
      });
      continue;
    }
    if (reply)
      entries.push({
        ...base,
        key: `reply:${decision.id}`,
        tone: "ok",
        title: "Lead replied · no plan change",
        short: reply.text.split("\n")[0],
        extra: openChat,
      });
    if (decision.action === "reply") continue;
    switch (decision.action) {
      case "propose_work":
        entries.push({
          ...base,
          tone: "plan",
          title: decision.plan?.length
            ? `Lead proposed a ${decision.plan.length}-step plan`
            : "Lead looked at the project",
          short: decision.plan?.length
            ? decision.plan.map((entry, index) => `${index + 1}. ${entry.title}`).join(" · ")
            : base.short,
          extra: basedOn(decision),
        });
        break;
      case "update_plan":
        entries.push({
          ...base,
          tone: "plan",
          title: "Lead changed the plan",
          extra: basedOn(decision),
        });
        break;
      case "implement_step":
        entries.push({ ...base, tone: "plan", title: `Lead started ${stepLabel(step)} itself` });
        break;
      // Two different decisions: review_result judges the worker's diff,
      // assess_step judges the integrated step. Say which one this is.
      case "review_result": {
        const rejected = decision.verdict === "reject";
        entries.push({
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
        entries.push({
          ...base,
          tone: rejected ? "warn" : "ok",
          title: rejected
            ? `Lead found ${stepLabel(step)} not done yet`
            : `Lead confirmed ${stepLabel(step)} is done`,
        });
        break;
      }
      case "repair":
        entries.push({
          ...base,
          tone: "warn",
          title: `Lead asked for a retry of ${stepLabel(step)}`,
          fullLabel: "Full instructions",
        });
        break;
      case "request_assignments":
        entries.push({
          ...base,
          tone: "plan",
          title: `Lead handed ${decision.assignments.length} ${decision.assignments.length === 1 ? "step" : "steps"} to workers`,
        });
        break;
      case "request_integration":
        entries.push({ ...base, tone: "plan", title: "Lead combined a worker's result" });
        break;
      case "request_verification":
        entries.push({ ...base, tone: "plan", title: "Lead asked Kith to run the checks" });
        break;
      case "request_human":
        entries.push({ ...base, tone: "warn", title: "Lead asked for your help" });
        break;
      case "propose_complete": {
        const summary = decision.id === finalComplete ? criteriaSummary(workflow) : null;
        const final = summary !== null;
        entries.push({
          ...base,
          tone: summary?.tone === "warn" ? "warn" : "ok",
          title: summary ? <FinishTitle workflow={workflow} /> : "Lead said the task is complete",
          extra: final ? <Criteria workflow={workflow} /> : undefined,
        });
        break;
      }
      default:
        entries.push({ ...base, tone: "plan", title: decision.action });
    }
  }
  if (last && !recordedLast)
    entries.push({
      key: "decision:last",
      at: last.at,
      tone:
        last.action !== "propose_complete"
          ? "plan"
          : criteriaSummary(workflow)?.tone === "warn"
            ? "warn"
            : "ok",
      title:
        last.action === "propose_complete" && criteriaSummary(workflow) ? (
          <FinishTitle workflow={workflow} />
        ) : (
          (LAST_TITLE[last.action]?.(stepLabel(workflow.stepId)) ?? "Lead decided")
        ),
      short: firstSentence(last.reason),
      full: last.reason,
      fullLabel: "Full reasoning",
      extra:
        last.action === "propose_complete" && workflow.criteria.length ? (
          <Criteria workflow={workflow} />
        ) : undefined,
    });

  // Worker attempts, numbered per step.
  const attemptsPerStep = new Map<string, number>();
  for (const assignment of lead.assignments) {
    const step = assignment.input.stepIds?.[0] ?? assignment.input.id;
    const attempt = (attemptsPerStep.get(step) ?? 0) + 1;
    attemptsPerStep.set(step, attempt);
    const label = stepOf(step) ? `Step ${stepOf(step)}` : "Worker task";
    const agent = name(assignment.input.agentId);
    const who = `${agent} (worker)`;
    const starter = /\bworker\b/i.test(agent) ? agent : `${agent} worker`;
    for (const failure of assignment.attemptFailures)
      entries.push({
        key: `start-failure:${assignment.input.id}:${failure.at}`,
        at: failure.at,
        tone: "fail",
        title: `${label} · couldn't start on ${name(failure.agentId)}`,
        short: firstSentence(failure.error),
        full: failure.error,
        fullLabel: "Full error",
      });
    if (!assignment.startedAt) continue;
    const report = assignment.report;
    const running = !assignment.finishedAt && assignment.dispatchState === "running";
    const failed = report?.status === "failed" || assignment.dispatchState === "failed";
    const accepted = assignment.reviewState === "accepted";
    const numbered = attempt > 1 ? ` · attempt ${attempt}` : "";
    entries.push({
      key: `assignment-start:${assignment.input.id}`,
      at: assignment.startedAt,
      tone: "plan",
      title: withLevel(
        `${label}${numbered} · ${starter} started`,
        assignment.attemptId ? attemptLevel.get(assignment.attemptId) : undefined,
        startingLevel,
      ),
      short: assignment.input.objective.split("\n")[0],
    });
    entries.push({
      key: `assignment:${assignment.input.id}`,
      at: running ? null : (assignment.finishedAt ?? assignment.startedAt),
      tone: running ? "live" : failed ? "fail" : accepted ? "ok" : "plan",
      title: withLevel(
        `${label}${numbered} · ${running ? "working" : failed ? "failed" : "finished"}`,
        assignment.attemptId ? attemptLevel.get(assignment.attemptId) : undefined,
        startingLevel,
      ),
      who: running
        ? `${who} · started ${new Date(assignment.startedAt).toLocaleTimeString()}`
        : who,
      short: report ? firstSentence(report.failure ?? report.summary) : undefined,
      full: report ? [report.failure, report.summary].filter(Boolean).join("\n\n") : undefined,
      fullLabel: "Worker's report",
      tags: assignment.snapshot?.paths.slice(0, 8),
    });
  }

  // Steps the lead does itself have no assignment; show the one it is on.
  for (const step of plan)
    if (
      step.status === "running" &&
      !lead.assignments.some((entry) => entry.input.stepIds?.includes(step.id))
    )
      entries.push({
        key: `lead-step:${step.id}`,
        at: null,
        tone: "live",
        title: withLevel(`Step ${numberOf.get(step.id)} · lead working`, leadLevel, startingLevel),
        short: step.title,
      });

  // Helper questions: who asked what, and each answer as it came back.
  for (const group of helperGroups(helper, (id) => numberOf.get(id)))
    entries.push({
      key: `helper:${group.key}`,
      at: group.at,
      tone: "plan",
      title: groupTitle(group),
      short: group.questions
        .map((question) => `“${firstSentence(question.question, 80)}”`)
        .join(" · "),
    });
  for (const question of helper) {
    if (!question.endedAt || !["answered", "partial", "failed"].includes(question.status)) continue;
    const topic = firstSentence(question.question, 60);
    const failed = question.status === "failed" || !question.answer;
    entries.push({
      key: `helper-answer:${question.id}`,
      at: question.endedAt,
      tone: failed ? "fail" : "ok",
      title: failed
        ? `Helper agent failed: ${topic}`
        : `Helper agent answered: ${topic} (${question.answer!.confidence} confidence)`,
      short: question.answer ? firstSentence(question.answer.answer) : undefined,
      full: question.answer?.answer,
      fullLabel: "Answer",
    });
  }

  // Kith's own checks.
  for (const run of runs) {
    const ms = Date.parse(run.endedAt) - Date.parse(run.startedAt);
    const purpose = checkRunPurpose(run, lead);
    const tail = run.result === "passed" ? "" : outputTail(run.stdoutExcerpt, run.stderrExcerpt);
    entries.push({
      key: `run:${run.id}`,
      at: run.endedAt,
      tone: run.result === "passed" ? "ok" : "fail",
      title: purpose.final
        ? `Kith ran the final check · ${run.result}`
        : `Kith ran the checks · ${run.result}${run.assignmentId ? ` · ${purpose.label}` : ""}`,
      extra: (
        <>
          <div className="tl-short">
            <code>{plainCommand(run.commandDisplay)}</code> · exit {run.exitCode ?? "—"}
            {Number.isFinite(ms) ? ` · ${duration(ms)}` : ""}
          </div>
          {tail ? <pre className="tl-output">{tail}</pre> : null}
        </>
      ),
    });
  }

  // What you told the lead.
  // The summary's `workflow.inbox` was retired with migration 45; this frozen copy still reads it.
  const legacyInbox = (workflow as { inbox?: LeadInboxMessage[] }).inbox;
  const reading = legacyInbox?.filter(({ status }) => status === "reading") ?? [];
  if (reading.length)
    entries.push({
      key: `reading:${reading[0]!.id}`,
      at: null,
      tone: "live",
      title: "Lead is reading your message",
      short: reading.map(({ text }) => `“${text}”`).join(" · "),
    });
  const yours = messages.filter((message) => message.role === "user" && message.text.trim());
  for (const message of yours)
    entries.push({
      key: `message:${message.id}`,
      at: message.createdAt,
      tone: "you",
      title: message === yours[0] ? "You started the task" : "You sent a message",
      short: `“${firstSentence(message.text, 200)}”`,
      full: hasMore(message.text) ? message.text : undefined,
      fullLabel: "Full message",
    });

  const timed = entries
    .filter((entry) => entry.at)
    .sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!));
  const live = entries.filter((entry) => !entry.at);

  // What is still to come, while the task is open.
  const upcoming: TimelineEntry[] = [];
  if (!FINISHED_PHASES.includes(lead.run.phase) && lead.run.phase !== "paused") {
    for (const step of plan)
      if (step.status === "pending") {
        const after = step.dependsOn
          .map((id) => numberOf.get(id))
          .filter((entry) => entry !== undefined);
        upcoming.push({
          key: `upcoming:${step.id}`,
          at: null,
          tone: "wait",
          title: `Step ${numberOf.get(step.id)} · ${after.length ? `waiting for step ${after.join(", ")}` : "waiting to start"}`,
          short: step.title,
        });
      }
    if (workflow.verification.status === "not_run" || !workflow.criteria.length)
      upcoming.push({
        key: "upcoming:finish",
        at: null,
        tone: "wait",
        title: "Then: Kith runs the checks, and the lead marks each acceptance criterion",
      });
  }
  return [...timed, ...live, ...upcoming];
}
