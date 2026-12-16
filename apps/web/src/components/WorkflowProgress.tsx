import {
  heldStepIds,
  type ProjectAgent,
  runtimeProviderInfo,
  type WorkerWait,
} from "@kith/contracts";
import { type ReactNode, useState } from "react";
import type { LeadContext } from "../api.js";
import { criteriaSummary } from "../criteriaSummary.js";
import { useLoadNearEnd } from "../nearEnd.js";
import { duration, firstSentence, looksLikePath } from "../readable.js";
import { HelperList, hasAnswer } from "./HelperList.js";
import { JobsList } from "./JobsList.js";
import { PermissionRecord } from "./PermissionRecord.js";
import { RightNow } from "./RightNow.js";
import { StepDetails, withCode } from "./StepDetails.js";
import { TaskTimeline, type TimelineFeedProps } from "./TaskTimeline.js";

type Workflow = NonNullable<LeadContext["workflow"]>;
type Step = Workflow["plan"][number];
type Assignment = LeadContext["assignments"][number];

type StepStatus = Step["status"];

const STEP_STATUS: Record<StepStatus, { label: string; tone: string }> = {
  pending: { label: "Planned", tone: "badge-muted" },
  running: { label: "Working", tone: "badge-info" },
  reported: { label: "Done · being checked", tone: "badge-warn" },
  completed: { label: "Done", tone: "badge-ok" },
  failed: { label: "Failed", tone: "badge-danger" },
  blocked: { label: "Blocked", tone: "badge-warn" },
};

/** Steps that can run together share a stage: one after the longest chain before it. */
export function stepStages(plan: Step[]): Step[][] {
  const byId = new Map(plan.map((step) => [step.id, step]));
  const depth = new Map<string, number>();
  const visit = (step: Step, seen: Set<string>): number => {
    const known = depth.get(step.id);
    if (known !== undefined) return known;
    if (seen.has(step.id)) return 0;
    seen.add(step.id);
    let value = 0;
    for (const id of step.dependsOn) {
      const before = byId.get(id);
      if (before) value = Math.max(value, visit(before, seen) + 1);
    }
    depth.set(step.id, value);
    return value;
  };
  const stages: Step[][] = [];
  for (const step of plan) {
    const index = visit(step, new Set());
    stages[index] = [...(stages[index] ?? []), step];
  }
  return stages.filter(Boolean);
}

/** The worker owns the intermediate stages until Kith is ready to assess the whole step. */
function stepProgress(
  step: Step,
  assignments: Assignment[],
  loginWaits = new Set<string>(),
  workerWaits: Record<string, WorkerWait> = {},
) {
  const all = assignments.filter((entry) => entry.input.stepIds?.includes(step.id));
  const active = all.filter(
    (entry) => entry.reviewState !== "superseded" && entry.dispatchState !== "cancelled",
  );
  const live = active.at(-1);
  const retries = Math.max(0, all.length - 1);
  let state = step.status;
  let label: string | undefined;
  const queued = active.filter((entry) => entry.dispatchState === "queued");
  const wait = queued.map((entry) => workerWaits[entry.input.id]).find((entry) => !!entry);
  if (state === "running" || state === "pending") {
    if (active.some((entry) => entry.dispatchState === "running")) state = "running";
    else if (
      active.some(
        (entry) => entry.dispatchState === "failed" || entry.integrationState === "failed",
      )
    ) {
      state = "failed";
    } else if (active.some((entry) => entry.integrationState === "checks_failed")) {
      state = "failed";
      label = "Checks failed";
    } else if (active.some((entry) => entry.integrationState === "conflicted")) {
      state = "blocked";
      label = "Merge conflict";
    } else if (active.some((entry) => entry.dispatchState === "blocked")) {
      state = "blocked";
      label = "Interrupted";
    } else if (
      active.some(
        (entry) => entry.dispatchState === "completed" && entry.reviewState === "reported",
      )
    ) {
      state = "reported";
      label = "Awaiting lead review";
    } else if (active.some((entry) => entry.integrationState === "integrated")) {
      state = "reported";
      label = "Checking integrated changes";
    } else if (
      active.some(
        (entry) => entry.reviewState === "accepted" && entry.integrationState === "pending",
      )
    ) {
      state = "reported";
      label = "Waiting to integrate";
    } else if (wait) {
      // This worker's own reason from Kith: a work slot, an account, a used-up login.
      state = wait.kind === "login" ? "blocked" : "pending";
      label = wait.label;
    } else if (
      active.some((entry) => entry.dispatchState === "queued" && loginWaits.has(entry.input.id))
    ) {
      state = "blocked";
      label = "Waiting · login used up";
    } else if (active.some((entry) => entry.dispatchState === "queued")) {
      state = "pending";
      label = "Waiting to start";
    }
  }
  const waiting = wait && label === wait.label ? wait : undefined;
  const status =
    waiting && waiting.kind !== "other"
      ? { label: waiting.label, tone: "badge-warn" }
      : (STEP_STATUS[state] ?? { label: state, tone: "badge-muted" });
  const currentLabel = label ?? status.label;
  return {
    state,
    live,
    label: currentLabel,
    waitDetail: waiting?.detail ?? null,
    badge: { ...status, label: retries ? `${currentLabel} · retried ${retries}×` : currentLabel },
  };
}

/** One step as a single row: number, title, files, agent, status, details. */
function StepRow({
  step,
  index,
  lead,
  agents,
  numberOf,
  stage,
  progress,
  onOpenPageSection,
  pages = [],
  onOpenTaskPage,
}: {
  /** Opens the task's page at a section; without it a step's section shows as text. */
  onOpenPageSection?: (section: string) => void;
  /** The pages this step made (newest first). */
  pages?: ReadonlyArray<{ pageId: string; title: string }>;
  /** Shows a page the task made in its Pages tab; without it the page's title shows as text. */
  onOpenTaskPage?: (pageId: string) => void;
  step: Step;
  index: number;
  lead: LeadContext;
  agents: ProjectAgent[];
  numberOf: Map<string, number>;
  stage: number;
  progress: ReturnType<typeof stepProgress>;
}) {
  const [details, setDetails] = useState(false);
  const { state, live, badge } = progress;
  const name = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id;
  const switchedFrom = live?.agentSwitches?.at(-1)?.from;
  const providerOf = (id: string) => {
    const agent = agents.find((entry) => entry.id === id);
    return agent ? runtimeProviderInfo(agent.runtime).label : id;
  };
  const who = live
    ? switchedFrom
      ? `${name(live.input.agentId)} · switched from ${providerOf(switchedFrom)} (login used up)`
      : `${name(live.input.agentId)} · ${live.selection?.model ?? "default model"}`
    : step.status !== "pending"
      ? `${name(lead.run.policy.leadAgentId)} (lead) · ${lead.run.policy.leadSelection?.model ?? "default model"}`
      : null;
  // Only prerequisites not finished yet; step details list them all.
  const statusOf = new Map(lead.workflow?.plan.map((entry) => [entry.id, entry.status]));
  const after = step.dependsOn
    .filter((id) => statusOf.get(id) !== "completed")
    .map((id) => numberOf.get(id))
    .filter((entry) => entry !== undefined);
  // A step's scope should list files; the lead sometimes writes sentences there instead.
  const scope = (step.scope ?? []).filter(looksLikePath);
  const files = scope.length > 1 ? `${scope[0]}, +${scope.length - 1}` : (scope[0] ?? "");
  return (
    <div
      className={`plan-step ${state === "failed" ? "plan-step-failed" : ""} ${state === "running" ? "plan-step-current" : ""} ${state === "pending" ? "plan-step-waiting" : ""}`}
    >
      <span className="plan-step-number">{index + 1}</span>
      <span className="plan-step-main">
        <strong className="plan-step-title" title={step.title}>
          {step.title}
        </strong>
        {step.details ? (
          <span className="plan-step-details muted small">{step.details}</span>
        ) : null}
        {(
          lead.askedStepIds
            ? lead.askedStepIds.includes(step.id)
            : lead.workflow?.planRevisions.find(({ steps }) =>
                steps.some(({ id }) => id === step.id),
              )?.messageIds?.length
        ) ? (
          <span className="tl-tag">added because you asked</span>
        ) : null}
        {step.pageSection ? (
          onOpenPageSection ? (
            <button
              type="button"
              className="plan-step-section"
              title="Open the page at this section"
              onClick={() => onOpenPageSection(step.pageSection!)}
            >
              ❏ {step.pageSection}
            </button>
          ) : (
            <span className="plan-step-section">❏ {step.pageSection}</span>
          )
        ) : null}
        {pages.map((page) =>
          onOpenTaskPage ? (
            <button
              type="button"
              key={page.pageId}
              className="plan-step-section plan-step-page"
              title={`Open ${page.title} in the task's Pages tab`}
              onClick={() => onOpenTaskPage(page.pageId)}
            >
              ❏ {page.title}
            </button>
          ) : (
            <span key={page.pageId} className="plan-step-section plan-step-page">
              ❏ {page.title}
            </span>
          ),
        )}
        {after.length && state === "pending" ? (
          <span className="muted small"> · waits for {after.join(", ")}</span>
        ) : null}
      </span>
      <span className="plan-step-files" title={scope.join("\n")}>
        {files}
      </span>
      <span className="plan-step-who muted small" title={who ?? undefined}>
        {who ?? ""}
      </span>
      <span className="plan-step-status">
        <span className={`badge ${badge.tone} plan-step-badge`}>{badge.label}</span>
        {progress.waitDetail ? (
          <span className="plan-step-wait small">{progress.waitDetail}</span>
        ) : null}
      </span>
      {step.outcome || live ? (
        <button
          type="button"
          className="link small plan-step-more"
          onClick={() => setDetails(true)}
        >
          What happened ›
        </button>
      ) : (
        <span />
      )}
      {details ? (
        <StepDetails
          step={step}
          number={index + 1}
          stage={stage}
          after={step.dependsOn.map((id) => numberOf.get(id)).filter((n) => n !== undefined)}
          total={numberOf.size}
          lead={lead}
          agents={agents}
          status={badge}
          onClose={() => setDetails(false)}
        />
      ) : null}
    </div>
  );
}

export type TaskWorkspaceInfo = {
  path: string | null;
  branch: string | null;
  baseRef: string;
};

export function WorkflowProgress({
  lead,
  agents = [],
  checkRuns,
  workers,
  workspace,
  timeline,
  needs,
  onOpenChat,
  onOpenPageSection,
  stepPages,
  onOpenTaskPage,
}: {
  lead: LeadContext;
  /** For a task that started from a page: opens the page at a step's section. */
  onOpenPageSection?: (section: string) => void;
  /** The pages each step made, by step id: "❏ <title>" on the step. */
  stepPages?: ReadonlyMap<string, ReadonlyArray<{ pageId: string; title: string }>>;
  /** Shows a page the task made in its Pages tab. */
  onOpenTaskPage?: (pageId: string) => void;
  agents?: ProjectAgent[];
  checkRuns?: ReactNode;
  /** The workers' details, shown right under the steps. */
  workers?: ReactNode;
  workspace?: TaskWorkspaceInfo;
  /** "What happened": the server's rows loaded so far, and the task's inbox rows. */
  timeline?: TimelineFeedProps;
  onOpenChat?: (id: string) => void;
  /** The task's "Needs you" list (the same element the Chat shows). */
  needs?: ReactNode;
}) {
  const workflow = lead.workflow;
  if (!workflow) return null;
  const plan = workflow.plan;
  const loginWaits = new Set(
    (lead.usageWaits ?? []).flatMap((wait) => (wait.workerId ? [wait.workerId] : [])),
  );
  // Steps an open lead question holds wait for the user's answer, not for their turn.
  // (The web app reads a step's status as any string; the contract's helper only compares it.)
  const held = heldStepIds(workflow.questions, plan as Parameters<typeof heldStepIds>[1]);
  const progress = new Map(
    plan.map((step) => {
      const entry = stepProgress(step, lead.assignments, loginWaits, lead.rightNow?.workerWaits);
      return [
        step.id,
        held.has(step.id) && entry.state === "pending"
          ? {
              ...entry,
              label: "Waits for your answer",
              badge: { label: "Waits for your answer", tone: "badge-warn" },
            }
          : entry,
      ];
    }),
  );
  const count = (state: StepStatus) =>
    [...progress.values()].filter((step) => step.state === state).length;
  const done = count("completed");
  const failed = count("failed");
  const working = count("running");
  const reviewing = count("reported");
  const waiting = count("pending");
  const numberOf = new Map(plan.map((step, index) => [step.id, index + 1]));
  const stages = stepStages(plan);
  // In the project folder the steps take turns (one folder, no copies).
  const inFolder = workflow.workspace?.kind === "project";
  const checks =
    workflow.verification.status === "skipped"
      ? "No checks configured"
      : workflow.verification.status === "not_run"
        ? "Checks not run yet"
        : `Checks ${workflow.verification.status.replace("_", " ")}`;
  // Read in pages: totals come from the server's counts, never from what is loaded.
  const dropped =
    lead.totals?.droppedSteps ??
    workflow.planRevisions.reduce((sum, revision) => sum + (revision.dropped?.length ?? 0), 0);
  const summary = criteriaSummary(workflow);
  const answers = lead.totals?.helperAnswers ?? (lead.helpers ?? []).filter(hasAnswer).length;
  const helperAgents = lead.run.policy.helpersEnabled ? lead.run.policy.maxHelperAgents : 0;
  const checksTone =
    workflow.verification.status === "passed"
      ? "badge-ok"
      : workflow.verification.status === "failed"
        ? "badge-danger"
        : "badge-muted";

  return (
    <div className="stack">
      <RightNow rightNow={lead.rightNow} />
      <section className="plan-card">
        <div className="row spread wrap">
          <div className="row wrap">
            <span>
              {workflow.completion?.kind === "already_satisfied" ? (
                workflow.completion.status === "accepted" ? (
                  "Closed with no changes"
                ) : workflow.completion.status === "verifying" ? (
                  "Checking the existing result"
                ) : (
                  "Already satisfied"
                )
              ) : (
                <>
                  <span className="plan-count">{done}</span>
                  <span className="muted"> of {plan.length} steps done</span>
                </>
              )}
              {answers ? (
                <span className="muted small">
                  {" "}
                  · {answers} helper {answers === 1 ? "answer" : "answers"}
                </span>
              ) : null}
            </span>
            {failed ? <span className="badge badge-danger">{failed} failed</span> : null}
            {working ? <span className="badge badge-info">{working} working</span> : null}
            {reviewing ? (
              <span className="badge badge-warn">{reviewing} in review or integration</span>
            ) : null}
            {waiting > 0 ? <span className="badge badge-muted">{waiting} waiting</span> : null}
          </div>
          <div className="row wrap">
            <span className={`badge ${checksTone}`}>{checks}</span>
            {summary ? (
              <span
                className={`badge ${summary.tone === "ok" ? "badge-ok" : summary.tone === "warn" ? "badge-warn" : "badge-muted"}`}
              >
                {summary.badge}
              </span>
            ) : null}
          </div>
        </div>
        {plan.length ? (
          <div className="plan-bar" role="img" aria-label={`${done} of ${plan.length} steps done`}>
            {plan.map((step) => (
              <span key={step.id} className={`plan-bar-${progress.get(step.id)!.state}`} />
            ))}
          </div>
        ) : (
          <p className="muted small">
            The lead will look at the project and save a plan before any work starts.
          </p>
        )}
        {lead.queueReason && !lead.usageWaits?.length ? (
          <p className="muted small">{lead.queueReason}.</p>
        ) : null}
      </section>
      {needs}

      {plan.length ? (
        <section className="plan-card">
          <div className="row spread wrap">
            <span className="plan-label">Steps</span>
            {stages.some((stage) => stage.length > 1) ? (
              <span className="muted small">
                {inFolder
                  ? "Steps take turns in your folder"
                  : "Steps in the same stage run at the same time"}
              </span>
            ) : null}
          </div>
          {stages.map((stage, stageIndex) => {
            const before = [
              ...new Set(
                stage.flatMap((step) =>
                  step.dependsOn.map((id) => numberOf.get(id)).filter((entry) => !!entry),
                ),
              ),
            ].sort((a, b) => a! - b!);
            const state = stage.every((step) => progress.get(step.id)!.state === "completed")
              ? "done"
              : stage.some((step) => progress.get(step.id)!.state !== "pending")
                ? "active"
                : "waiting";
            return (
              <div className="plan-stage" key={stage.map((step) => step.id).join()}>
                <div className="plan-stage-head">
                  <span className={`plan-stage-dot plan-stage-${state}`} />
                  <strong>Stage {stageIndex + 1}</strong>
                  <span className="muted small">
                    {stage.length > 1
                      ? `· ${stage.length} steps${inFolder ? ", one at a time" : " in parallel"}`
                      : ""}
                    {before.length
                      ? ` · after step${before.length > 1 ? "s" : ""} ${before.join(", ")}`
                      : ""}
                  </span>
                </div>
                <div className="plan-steps">
                  {stage.map((step) => (
                    <StepRow
                      key={step.id}
                      step={step}
                      progress={progress.get(step.id)!}
                      index={numberOf.get(step.id)! - 1}
                      lead={lead}
                      agents={agents}
                      numberOf={numberOf}
                      stage={stageIndex + 1}
                      onOpenPageSection={onOpenPageSection}
                      pages={stepPages?.get(step.id)}
                      onOpenTaskPage={onOpenTaskPage}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </section>
      ) : null}

      {workers}

      <HelperList lead={lead} taskId={lead.run.taskId} />

      <JobsList lead={lead} />

      <PermissionRecord taskId={lead.run.taskId} refreshKey={lead} />

      <TaskTimeline
        items={timeline?.items ?? []}
        lead={lead}
        agents={agents}
        {...(timeline?.inbox ? { inbox: timeline.inbox } : {})}
        hasOlder={timeline?.hasOlder ?? false}
        {...(timeline?.onLoadOlder ? { onLoadOlder: timeline.onLoadOlder } : {})}
        {...(onOpenChat ? { onOpenChat } : {})}
      />

      <section className="plan-card plan-folds">
        {checkRuns}
        <details>
          <summary>
            Plan revisions ({lead.totals?.planRevisions ?? workflow.planRevisions.length})
            {dropped ? (
              <span className="muted">
                {" "}
                · {dropped} {dropped === 1 ? "step" : "steps"} dropped
              </span>
            ) : null}
          </summary>
          <PlanRevisions
            workflow={workflow}
            progress={progress}
            total={lead.totals?.planRevisions ?? workflow.planRevisions.length}
            loadOlder={lead.loadOlder?.planRevisions}
          />
        </details>
        <details>
          <summary>
            Workspace &amp; limits{" "}
            <span className="muted">
              ·{" "}
              {workflow.workspace?.kind === "project" ? "your project folder" : "isolated worktree"}{" "}
              · {duration(lead.run.policy.maxWallClockMs)} agent work limit
              {helperAgents ? ` · up to ${helperAgents} helper agents` : ""}
            </span>
          </summary>
          <p className="small">
            {workflow.workspace?.kind === "project"
              ? "Changes are made directly in your project folder."
              : "Changes are made in an isolated worktree and merged only when you choose."}
          </p>
          {workspace ? <WorkspaceFacts info={workspace} /> : null}
          <div className="plan-sec">Limits used</div>
          <div className="plan-limits">
            <Limit
              value={duration(workflow.consumedMs)}
              of={duration(lead.run.policy.maxWallClockMs)}
              label="agent time"
              ratio={workflow.consumedMs / lead.run.policy.maxWallClockMs}
            />
            <Limit
              value={String(workflow.repairs)}
              of={String(lead.run.policy.maxRepairs)}
              label="retries"
              ratio={workflow.repairs / Math.max(1, lead.run.policy.maxRepairs)}
            />
            <Limit
              value={String(workflow.noProgress)}
              of={String(lead.run.policy.maxNoProgress)}
              label="rounds without progress"
              ratio={workflow.noProgress / Math.max(1, lead.run.policy.maxNoProgress)}
            />
          </div>
        </details>
      </section>
    </div>
  );
}

function WorkspaceFacts({ info }: { info: TaskWorkspaceInfo }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <div className="plan-sec">Where the work is</div>
      <div className="kv plan-workspace">
        <span>Folder</span>
        <span className="row">
          <code>{info.path ?? "not created yet"}</code>
          {info.path ? (
            <button
              type="button"
              className="ghost small"
              onClick={() => {
                void navigator.clipboard?.writeText(info.path ?? "").then(() => setCopied(true));
              }}
            >
              {copied ? "Copied" : "Copy full path"}
            </button>
          ) : null}
        </span>
        {info.branch ? (
          <>
            <span>Branch</span>
            <code>{info.branch}</code>
          </>
        ) : null}
        <span>Started from</span>
        <code>{info.baseRef}</code>
      </div>
    </>
  );
}

function Limit({
  value,
  of,
  label,
  ratio,
}: {
  value: string;
  of: string;
  label: string;
  ratio: number;
}) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const tone = clamped >= 0.9 ? "danger" : clamped >= 0.5 ? "warn" : "ok";
  return (
    <div className="plan-limit">
      <b>
        {value} <span className="muted">of {of}</span>
      </b>
      <span className="muted small">{label}</span>
      <div className="plan-meter">
        <i className={`plan-meter-${tone}`} style={{ width: `${clamped * 100}%` }} />
      </div>
    </div>
  );
}

/** Each plan revision, newest first, with what changed and why. */
function PlanRevisions({
  workflow,
  progress,
  total,
  loadOlder,
}: {
  workflow: Workflow;
  progress: Map<string, ReturnType<typeof stepProgress>>;
  /** All revisions (the server's count; the list may be loaded in part). */
  total: number;
  loadOlder?: (() => void) | undefined;
}) {
  // A paged revision carries its index and the steps it added (its predecessor may not be loaded).
  const revisions = workflow.planRevisions.map((revision, index) => ({
    revision,
    index: revision.n ?? index,
    added: revision.addedStepIds
      ? new Set(revision.addedStepIds)
      : index > 0
        ? (() => {
            const before = new Set(workflow.planRevisions[index - 1]!.steps.map((step) => step.id));
            return new Set(revision.steps.map((step) => step.id).filter((id) => !before.has(id)));
          })()
        : null,
  }));
  const list = useLoadNearEnd<HTMLDivElement>(loadOlder, "end", revisions.length);
  return (
    <div className="plan-revisions" ref={list}>
      {[...revisions].reverse().map(({ revision, index, added }) => {
        const latest = index === total - 1;
        // The server sends the asking message's text with the revision.
        const asked = revision.askedText;
        return (
          <div className="plan-revision" key={revision.decisionId}>
            <span className="tl-rail">
              <span className={`tl-dot ${latest ? "" : "tl-dot-old"}`} />
            </span>
            <div>
              <div className="plan-revision-title">
                Revision {index + 1}
                {index === 0 ? " · first plan" : ""}
                <span className="muted small">
                  {" "}
                  {new Date(revision.createdAt).toLocaleString([], {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </span>
              </div>
              {index > 0 && asked ? (
                <div className="plan-revision-why">because you asked: "{asked}"</div>
              ) : index > 0 && revision.reason ? (
                <div className="plan-revision-why">Why: {firstSentence(revision.reason, 400)}</div>
              ) : null}
              <ol>
                {revision.steps.map((step) => {
                  const label =
                    (latest ? progress.get(step.id)?.label : undefined) ??
                    STEP_STATUS[step.status]?.label ??
                    step.status;
                  return (
                    <li key={step.id}>
                      {index > 0 && added?.has(step.id) ? (
                        <span className="plan-added" title="Added in this revision">
                          +{" "}
                        </span>
                      ) : null}
                      {withCode(step.title)}
                      <span className="muted small"> {label}</span>
                    </li>
                  );
                })}
                {revision.dropped?.map((step) => (
                  <li key={`dropped:${step.id}`} className="plan-dropped">
                    <s>{step.title}</s> <span className="muted small">Dropped</span>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        );
      })}
    </div>
  );
}
