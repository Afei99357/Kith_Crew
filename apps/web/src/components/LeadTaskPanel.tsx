import {
  type BlockerAnswer,
  type EventEnvelope,
  type ProjectAgent,
  parseAllowanceHold,
  permissionLabel,
} from "@kith/contracts";
import type { ReactNode } from "react";
import type { LeadContext } from "../api.js";
import { useLoadNearEnd } from "../nearEnd.js";
import { FULL_NOTE, permissionHint, sandboxNote, type TaskPlace } from "../permissions.js";
import type { Navigate } from "../types.js";
import { Panel } from "../ui.js";
import { AllowanceHoldNotice } from "./AllowanceHoldNotice.js";
import { ApproachContent } from "./ApproachContent.js";
import { BlockerActions } from "./BlockerActions.js";
import { HelperList } from "./HelperList.js";
import { InfoPopover } from "./InfoPopover.js";
import { InstructionText } from "./InstructionText.js";
import { approvalNote } from "./LeadQuestionCard.js";
import { LeadSubtasks } from "./LeadSubtasks.js";
import { LivePermissions } from "./LivePermissions.js";
import { RequestCoverage } from "./RequestCoverage";
import { RightNow } from "./RightNow.js";
import type { TimelineFeedProps } from "./TaskTimeline.js";
import { TestCommandHint } from "./TestCommandHint.js";
import { UsageWaitBox } from "./UsageWaitBox.js";
import { type TaskWorkspaceInfo, WorkflowProgress } from "./WorkflowProgress.js";

export const leadPhaseLabels: Record<LeadContext["run"]["phase"], string> = {
  queued: "Ready to start",
  inspecting: "Inspecting the request",
  awaiting_approval: "Waiting for your approval",
  working: "Working",
  waiting_workers: "Waiting for workers",
  reviewing: "Ready for review",
  integrating: "Combining changes",
  verifying: "Checking results",
  awaiting_review: "Ready for review",
  done: "Done",
  needs_attention: "Needs your attention",
  paused: "Paused",
  cancelled: "Cancelled",
  failed: "Failed",
};
export function leadPhaseLabel(
  phase: LeadContext["run"]["phase"],
  workflow?: LeadContext["workflow"],
): string {
  if (workflow && phase === "inspecting" && workflow.plan.length) return "Assessing progress";
  if (workflow && phase === "reviewing") return "Assessing results";
  return leadPhaseLabels[phase];
}
/** Where a task works: its own workspace once it has one, else what its settings chose. */
export function taskPlace(lead: LeadContext): TaskPlace {
  const workspace = lead.workflow?.workspace;
  return {
    kind: workspace?.kind ?? lead.run.policy.workspace,
    path: workspace?.path ?? null,
  };
}
/** The wait for the user's "Memory to keep free" (Settings → Resources → Limits). */
export const isMemoryWait = (reason: string) => reason.includes("to keep free (Settings");

export function LeadTaskPanel({
  projectId,
  navigate,
  lead,
  busy,
  workspaceAvailable,
  onApprove,
  onRevise,
  onStart,
  onPause,
  onReview,
  onBlockerAnswer,
  taskStatus,
  attentionReason,
  showApproach = true,
  workflowNote,
  permissionsChangeable = false,
  onPermissionChanged = () => {},
  onSwitchAgents,
  onOpenJob,
  prompt,
}: {
  /** The task's request in the user's words (shown beside the lead's reading of it). */
  prompt?: string;
  /** With navigate, an allowance hold shows its fix: refill or open the allowance settings. */
  projectId?: string;
  navigate?: Navigate;
  lead: LeadContext;
  busy: boolean;
  workspaceAvailable: boolean;
  onApprove: (decisionId: string) => void;
  onRevise?: () => void;
  onStart: () => void;
  onPause: () => void;
  onReview: () => void;
  onBlockerAnswer?: (answer: BlockerAnswer, files?: string[]) => void;
  taskStatus: string;
  attentionReason?: string | null;
  showApproach?: boolean;
  /** Set for a task in a workflow: shown instead of Start (its workflow starts it). */
  workflowNote?: ReactNode;
  /** While the task runs (not finished), its Permissions chip is a menu that changes the level. */
  permissionsChangeable?: boolean;
  onPermissionChanged?: () => void | Promise<void>;
  /** Opens the task's worker-switch setting (shown beside Resume now while a worker waits). */
  onSwitchAgents?: () => void;
  /** Shows a job's row in Plan & progress (null: the Jobs list). */
  onOpenJob?: (jobId: string | null) => void;
}) {
  const allowanceHold = parseAllowanceHold(lead.queueReason);
  // The plan waiting for approval, as the server lists it for every screen.
  const planNeed = lead.needs?.find((item) => item.kind === "plan");
  const approve = planNeed?.actions.find((action) => action.id === "approve");
  const approval =
    planNeed && approve ? { decisionId: planNeed.id.slice("plan:".length), approve } : null;
  const pending = approval
    ? lead.decisions.find((entry) => entry.decision.id === approval.decisionId)
    : undefined;
  // Approving takes the suggested answers of the lead's open questions: said beside the plan.
  const takesSuggested = approvalNote(lead.workflow?.questions ?? []);
  // The stop is answered in the "Needs you" list; this panel only says the task stopped.
  const stopListed = lead.needs?.some((item) => item.kind === "stop") ?? false;
  const canStart = ["queued", "paused", "needs_attention", "working"].includes(lead.run.phase);
  // Kith goes on by itself (an agent runs, or a job, slot or login ends the wait): Pause, never
  // Resume.
  const moving = lead.moving;
  const runningJobs = (lead.workflow?.jobs ?? []).filter((job) => job.state === "running");
  return (
    <Panel
      title={`Lead agent · ${
        taskStatus === "draft"
          ? "Not started"
          : lead.needs?.length
            ? "Waiting for you"
            : lead.usageWaits?.some((wait) => wait.who === "lead") ||
                (lead.queueReason && !lead.active)
              ? "Waiting"
              : leadPhaseLabel(lead.run.phase, lead.workflow)
      }`}
      actions={
        approval ? (
          <div className="row wrap">
            <button
              type="button"
              className="primary"
              disabled={busy || Boolean(approval.approve.unavailable)}
              title={approval.approve.unavailable}
              onClick={() => onApprove(approval.decisionId)}
            >
              {approval.approve.label}
            </button>
            {lead.workflow && onRevise ? (
              <button type="button" disabled={busy} onClick={onRevise}>
                Request a revision
              </button>
            ) : null}
          </div>
        ) : moving ? (
          <button type="button" disabled={busy} onClick={onPause}>
            Pause
          </button>
        ) : ["reviewing", "awaiting_review"].includes(lead.run.phase) &&
          (!lead.workflow || lead.workflow.reviewReady) &&
          taskStatus !== "done" ? (
          <button
            type="button"
            className="primary"
            disabled={busy || !workspaceAvailable}
            onClick={onReview}
          >
            {lead.run.phase === "awaiting_review" ? "Open review" : "Review changes"}
          </button>
        ) : canStart && workflowNote && taskStatus === "draft" ? (
          workflowNote
        ) : canStart && lead.workflow?.blockerAction?.kind !== "workspace_changed" ? (
          // That stop is answered in its own panel (Stop tracking, Undo, Check again).
          <button
            type="button"
            className="primary"
            disabled={busy || !workspaceAvailable}
            onClick={onStart}
          >
            {taskStatus === "draft"
              ? "Start"
              : lead.run.phase === "queued"
                ? "Start lead"
                : "Resume lead"}
          </button>
        ) : null
      }
    >
      <div className="row">
        {permissionsChangeable ? (
          <LivePermissions
            variant="menu"
            taskId={lead.run.taskId}
            level={lead.run.policy.permissionLevel}
            place={taskPlace(lead)}
            onChanged={onPermissionChanged}
          />
        ) : (
          <span
            className={`permission-badge ${lead.run.policy.permissionLevel}`}
            title={permissionHint[lead.run.policy.permissionLevel]}
          >
            Permissions: {permissionLabel[lead.run.policy.permissionLevel]}
          </span>
        )}
        {lead.run.policy.permissionLevel === "full" ? (
          <small className="warn-text">{FULL_NOTE}</small>
        ) : (
          <InfoPopover label="About the sandbox">
            {sandboxNote(lead.run.policy.permissionLevel, taskPlace(lead))}
          </InfoPopover>
        )}
        {lead.run.policy.helpersEnabled ? (
          <span className="permission-badge">Helpers: {lead.run.policy.helperAgents.length}</span>
        ) : null}
      </div>
      {lead.run.phase === "needs_attention" && lead.workflow?.resumeWhenIdle ? (
        <p className="muted" role="status">
          Your answer is saved. The task continues by itself when its running agents finish.
        </p>
      ) : stopListed ? null : lead.run.phase === "needs_attention" &&
        (lead.workflow?.blocker ?? attentionReason) ? (
        <div className="stop-reason" role="alert">
          <strong>Stopped:</strong>{" "}
          <InstructionText text={lead.workflow?.blocker ?? attentionReason ?? ""} />
          {lead.workflow?.blockerAction && onBlockerAnswer ? (
            <BlockerActions
              action={lead.workflow.blockerAction}
              busy={busy}
              onAnswer={onBlockerAnswer}
            />
          ) : null}
          {lead.workflow?.blockerAction?.kind === "workspace_changed" ? null : (
            <small className="muted">
              Send a message in Chat if needed, then use Resume lead to continue.
            </small>
          )}
        </div>
      ) : null}
      {lead.usageWaits?.length ? (
        <UsageWaitBox
          taskId={lead.run.taskId}
          waits={lead.usageWaits}
          onSwitchAgents={onSwitchAgents}
        />
      ) : allowanceHold && lead.queueReason && projectId && navigate ? (
        <AllowanceHoldNotice
          hold={allowanceHold}
          reason={lead.queueReason}
          projectId={projectId}
          navigate={navigate}
        />
      ) : lead.queueReason && isMemoryWait(lead.queueReason) ? (
        <div className="allowance-hold" role="alert">
          <div className="allowance-hold-text">
            <strong>Waiting for free memory</strong>
            <span className="small">
              {lead.queueReason
                .replace(/^Waiting: free/, "Free")
                .replace(/ \(Settings[^)]*\)$/, "")}
              . New agents start by themselves once memory frees up; work already running goes on.
            </span>
          </div>
          {navigate ? (
            <div className="allowance-hold-actions">
              <button
                type="button"
                className="ghost small"
                onClick={() => navigate({ name: "settings", tab: "resources" })}
              >
                Open Limits
              </button>
            </div>
          ) : null}
        </div>
      ) : lead.queueReason ? (
        <p className="muted small">
          {lead.queueReason.replace(/\.$/, "")}. You can pause or cancel while waiting.
        </p>
      ) : null}
      {pending ? (
        <>
          <p>
            The lead proposes this approach. Approving lets it change files in{" "}
            {taskPlace(lead).kind === "project" ? "your project folder" : "the task worktree"}.
          </p>
          {takesSuggested ? <p className="small">{takesSuggested}</p> : null}
          {showApproach ? (
            <ApproachContent text={pending.decision.reason} />
          ) : (
            <p className="muted small">Review the recorded approach below before approving.</p>
          )}
          {lead.workflow ? <RequestCoverage workflow={lead.workflow} prompt={prompt} /> : null}
        </>
      ) : null}
      {lead.run.phase === "reviewing" && !lead.workflow ? (
        <p className="muted">
          {lead.assignments.length > 0
            ? "The worker subtasks are complete. Review the integrated changes and the worker reports before merging."
            : "The lead has finished this turn. Your review is next: inspect the changes, then merge them when ready."}{" "}
          Kith has not independently verified the agent’s reported checks.
        </p>
      ) : null}
      {lead.run.phase === "awaiting_review" && taskStatus !== "done" ? (
        <>
          <p className="muted">
            {!lead.workflow
              ? "Ready for your review. Inspect the changes and the agent’s evidence. This preview handoff has no independent verification."
              : lead.workflow.verification.status === "skipped"
                ? "Ready for your review. Unverified — no test command set, so results rely on the agents’ own checks. Inspect the assessment in Plan & progress."
                : `Ready for your review. Kith’s checks ${lead.workflow.verification.status}. Inspect the assessment and check runs in Plan & progress.`}
          </p>
          {lead.workflow?.verification.status === "skipped" ? (
            <TestCommandHint taskId={lead.run.taskId} />
          ) : null}
        </>
      ) : null}
      {lead.run.phase === "paused" ? (
        <p className="muted">
          {lead.pausedBy === "restart"
            ? "Paused because Kith restarted. Resume to continue; conversation and workspace are preserved."
            : "Conversation and workspace preserved."}
        </p>
      ) : null}
      {lead.active ? (
        <p className="muted small">
          The lead is running. You can pause it or answer requests in Chat.
        </p>
      ) : null}
      {runningJobs.length ? (
        <RunningJobs
          jobs={runningJobs}
          still={!moving}
          note={
            moving
              ? "Kith continues when it ends"
              : lead.run.phase === "paused"
                ? "Unaffected by pause"
                : "Keeps running"
          }
          onOpenJob={onOpenJob}
        />
      ) : null}
    </Panel>
  );
}
/**
 * The task's running jobs, one line under the panel: they run on their own, whatever the lead
 * does (a pause leaves them running). Names link to their rows in Plan & progress.
 */
function RunningJobs({
  jobs,
  still,
  note,
  onOpenJob,
}: {
  jobs: Array<{ id: string; name: string }>;
  still: boolean;
  note: string;
  onOpenJob?: (jobId: string | null) => void;
}) {
  const link = (label: string, jobId: string | null) =>
    onOpenJob ? (
      <button type="button" className="link" onClick={() => onOpenJob(jobId)}>
        {label} ↗
      </button>
    ) : (
      <span>{label}</span>
    );
  return (
    <div className="running-jobs" role="status">
      <span className="small">
        <span className="running-jobs-dot" aria-hidden="true" />
        <span className="running-jobs-count">
          {jobs.length === 1 ? "1 job" : `${jobs.length} jobs`}{" "}
          {still ? "still running" : "running"}
        </span>
        {" · "}
        {jobs.length > 2
          ? link("View jobs", null)
          : jobs.map((job, index) => (
              <span key={job.id}>
                {index ? ", " : ""}
                {link(job.name, job.id)}
              </span>
            ))}
      </span>
      <span className="muted small">{note}</span>
    </div>
  );
}

export function LeadPlanHistory({
  lead,
  agents,
  events,
  onCleanupWorker,
  onWorkerActivity,
  checkRuns,
  workspace,
  timeline,
  needs,
  onOpenChat,
  onOpenPageSection,
  stepPages,
  onOpenTaskPage,
}: {
  lead: LeadContext;
  agents: ProjectAgent[];
  events: EventEnvelope[];
  /** The pages each step made, by step id: "❏ <title>" on the step. */
  stepPages?: ReadonlyMap<string, ReadonlyArray<{ pageId: string; title: string }>>;
  /** Shows a page the task made in its Pages tab. */
  onOpenTaskPage?: (pageId: string) => void;
  onOpenChat?: (id: string) => void;
  /** For a task that started from a page: opens the page at a step's section. */
  onOpenPageSection?: (section: string) => void;
  /** The task's "Needs you" list (the same element the Chat shows). */
  needs?: ReactNode;
  onWorkerActivity?: (attemptId: string) => void;
  onCleanupWorker?: (workerId: string) => void;
  checkRuns?: ReactNode;
  workspace?: TaskWorkspaceInfo;
  timeline?: TimelineFeedProps;
}) {
  const decisions = [...lead.decisions].reverse();
  const latest = decisions[0];
  // Read in pages: the total and each decision's number come from the server.
  const total = lead.totals?.decisions ?? lead.decisions.length;
  const numberOf = (entry: LeadContext["decisions"][number], index: number) =>
    entry.number ?? total - index;
  const earlier = useLoadNearEnd<HTMLDivElement>(
    lead.loadOlder?.decisions,
    "end",
    decisions.length,
  );
  const decision = (entry: LeadContext["decisions"][number], number: number) => (
    <Panel
      key={entry.decision.id}
      title={`Decision ${number} · ${{ pending: "Awaiting approval", approved: "Approved", superseded: "Replaced", invalidated: "Needs a fresh proposal" }[entry.approval] ?? entry.approval}`}
    >
      <ApproachContent text={entry.decision.reason} />
    </Panel>
  );
  if (lead.workflow)
    return (
      <div className="stack">
        <WorkflowProgress
          lead={lead}
          agents={agents}
          checkRuns={checkRuns}
          workers={
            lead.assignments.length > 0 ? (
              <details className="plan-card plan-folds">
                <summary>Worker details ({lead.assignments.length})</summary>
                <LeadSubtasks
                  lead={lead}
                  agents={agents}
                  events={events}
                  onCleanupWorker={onCleanupWorker}
                  onWorkerActivity={onWorkerActivity}
                />
              </details>
            ) : null
          }
          workspace={workspace}
          {...(timeline ? { timeline } : {})}
          needs={needs}
          onOpenChat={onOpenChat}
          onOpenPageSection={onOpenPageSection}
          stepPages={stepPages}
          onOpenTaskPage={onOpenTaskPage}
        />
      </div>
    );
  return (
    <div className="stack">
      <RightNow rightNow={lead.rightNow} />
      {needs}
      <HelperList lead={lead} taskId={lead.run.taskId} />
      <LeadSubtasks lead={lead} agents={agents} events={events} onCleanupWorker={onCleanupWorker} />

      <div>
        <h2>Why this work?</h2>
        <p className="muted small">
          The lead’s latest proposal explains its approach and worker choices. Progress above
          follows the approved dependencies.
        </p>
      </div>
      {latest ? (
        decision(latest, numberOf(latest, 0))
      ) : (
        <p className="muted">The lead has not proposed an approach yet.</p>
      )}
      {total > 1 ? (
        <details>
          <summary>Earlier decisions ({total - 1})</summary>
          <div className="stack" ref={earlier}>
            {decisions.slice(1).map((entry, index) => decision(entry, numberOf(entry, index + 1)))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
