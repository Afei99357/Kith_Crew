import { assignmentDependencies, type EventEnvelope, type ProjectAgent } from "@kith/contracts";
import { useEffect, useMemo, useState } from "react";
import { api, type LeadContext } from "../api.js";
import { Panel } from "../ui.js";
import {
  actionDetail,
  actionLabel,
  mergeRuntimeActivity,
  terminalTail,
  workerActions,
} from "../workerActions.js";

type Assignment = LeadContext["assignments"][number];

function assignmentStatus(
  assignment: Assignment,
  waitsFor: string[],
): {
  label: string;
  tone: "ok" | "warn" | "danger" | "info" | "muted";
} {
  if (assignment.reviewState === "superseded")
    return { label: "Superseded by rework", tone: "muted" };
  if ((assignment as { waitingJob?: string | null }).waitingJob)
    return { label: "Waiting for its job", tone: "info" };
  if (assignment.dispatchState === "blocked")
    return { label: "Interrupted · resume needed", tone: "warn" };
  if (assignment.dispatchState === "failed") return { label: "Failed", tone: "danger" };
  if (assignment.dispatchState === "cancelled") return { label: "Cancelled", tone: "muted" };
  if (assignment.integrationState === "checks_failed")
    return { label: "Checks failed", tone: "danger" };
  if (assignment.reviewState === "reported")
    return { label: "Awaiting supervisor review", tone: "warn" };
  if (assignment.integrationState === "failed") return { label: "Merge conflict", tone: "danger" };
  if (assignment.integrationState === "verified") return { label: "Completed", tone: "ok" };
  if (assignment.dispatchState === "running") return { label: "Running", tone: "info" };
  if (assignment.dispatchState === "completed") return { label: "Integrating", tone: "warn" };
  if (assignment.dispatchState === "queued")
    return {
      label: waitsFor.length > 0 ? "Waiting dependency" : "Queued",
      tone: "muted",
    };
  return { label: "Proposed", tone: "muted" };
}

function leadSummary(lead: LeadContext): string {
  if (lead.workflow) {
    if (lead.workflow.blocker) return lead.workflow.blocker;
    if (lead.workflow.reviewReady) return "Ready for your review.";
    if (lead.workflow.next === "verification") return "Running independent checks.";
    if (lead.workflow.next === "supervisor")
      return "The lead is assessing results and deciding what happens next.";
    return "Executing ready work from the approved plan.";
  }
  switch (lead.run.phase) {
    case "waiting_workers":
      return "Executing the approved worker plan.";
    case "working":
      return "Preparing the approved work.";
    case "integrating":
      return "Combining completed worker changes.";
    case "reviewing":
      return "Worker subtasks finished. The lead turn is complete and your review is next.";
    case "awaiting_review":
      return "Ready for your review.";
    case "needs_attention":
      return "A worker or integration needs your attention.";
    case "queued":
      return "Ready to start.";
    case "inspecting":
      return "Planning the next step.";
    case "awaiting_approval":
      return "Waiting for approval of the proposed approach.";
    case "paused":
      return "Paused. The conversation and workspace are preserved.";
    case "cancelled":
      return "Cancelled.";
    case "failed":
      return "Failed.";
    case "verifying":
      return "Checking the integrated result.";
    default:
      return "";
  }
}

export function LeadSubtasks({
  lead,
  agents,
  events,
  onCleanupWorker,
  onWorkerActivity,
}: {
  lead: LeadContext;
  agents: ProjectAgent[];
  events: EventEnvelope[];
  onWorkerActivity?: ((attemptId: string) => void) | undefined;
  onCleanupWorker?: (workerId: string) => void;
}) {
  // Stored worker events (so finished work is visible after a reload), plus live ones.
  const [stored, setStored] = useState<EventEnvelope[]>([]);
  const attemptKey = lead.assignments.map((assignment) => assignment.attemptId).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when workers change
  useEffect(() => {
    let active = true;
    api
      .workerEvents(lead.run.taskId)
      .then((list) => {
        if (active) setStored(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [lead.run.taskId, attemptKey]);
  const allEvents = useMemo(() => mergeRuntimeActivity(stored, events), [stored, events]);
  const completed = lead.assignments.filter(
    (assignment) => assignment.integrationState === "verified",
  ).length;
  const running = lead.assignments.filter(
    (assignment) => assignment.dispatchState === "running",
  ).length;
  const failed = lead.assignments.filter(
    (assignment) => assignment.dispatchState === "failed",
  ).length;
  const agentName = (id: string | null) => {
    if (!id) return "No worker assigned";
    return agents.find((agent) => agent.id === id)?.name ?? id;
  };

  // Kith derives the order from the plan: an assignment waits for the owners of the
  // unfinished steps its steps depend on.
  const dependencies = assignmentDependencies(lead.workflow?.plan ?? [], lead.assignments);
  const waitsFor = (assignment: Assignment) => dependencies.get(assignment.input.id) ?? [];
  const ready = (assignment: Assignment) => waitsFor(assignment).length === 0;
  const current = lead.assignments.find((assignment) => assignment.dispatchState === "running");
  const next = lead.assignments.find(
    (assignment) => ["queued", "blocked"].includes(assignment.dispatchState) && ready(assignment),
  );
  const waiting = lead.assignments.find(
    (assignment) => assignment.dispatchState === "queued" && !ready(assignment),
  );
  const integrating = lead.assignments.find(
    (assignment) =>
      assignment.dispatchState === "completed" && assignment.integrationState === "pending",
  );
  // Workers in plan order, each step's attempts together (oldest first), so a rework sits
  // with the attempt it replaced. Titles come from the plan; the full brief stays in the card.
  const plan = lead.workflow?.plan ?? [];
  const stepIndex = new Map(plan.map((step, index) => [step.id, index]));
  const stepsOf = (assignment: Assignment) => assignment.input.stepIds ?? [];
  const position = (assignment: Assignment) =>
    Math.min(
      Number.MAX_SAFE_INTEGER,
      ...stepsOf(assignment).map((id) => stepIndex.get(id) ?? Number.MAX_SAFE_INTEGER),
    );
  const groupOf = (assignment: Assignment) => stepsOf(assignment).join(",") || assignment.input.id;
  const groups = new Map<string, Assignment[]>();
  for (const assignment of lead.assignments)
    groups.set(groupOf(assignment), [...(groups.get(groupOf(assignment)) ?? []), assignment]);
  const ordered = lead.assignments
    .map((assignment, index) => ({ assignment, index }))
    .sort((a, b) => position(a.assignment) - position(b.assignment) || a.index - b.index)
    .map(({ assignment }) => {
      const group = groups.get(groupOf(assignment))!;
      const at = position(assignment);
      const titles = stepsOf(assignment)
        .map((id) => plan.find((step) => step.id === id)?.title)
        .filter(Boolean);
      return {
        assignment,
        stepNumber: at < Number.MAX_SAFE_INTEGER ? at + 1 : null,
        stepTitle: titles.length
          ? titles.join(" + ")
          : (assignment.input.objective.split("\n")[0] ?? assignment.input.objective),
        attempt: group.indexOf(assignment) + 1,
        attempts: group.length,
      };
    });
  const label = (id: string) =>
    lead.assignments.find((assignment) => assignment.input.id === id)?.input.objective ?? id;
  return (
    <Panel
      title="Execution progress"
      actions={
        <span className="muted small">
          {running > 0 ? `${running} running · ` : ""}
          {completed}/{lead.assignments.length} completed
          {failed > 0 ? ` · ${failed} failed` : ""}
        </span>
      }
    >
      <div className="lead-progress-summary">
        <div>
          <span className="muted small">Now</span>
          <p>
            {current
              ? current.input.objective
              : integrating && lead.active
                ? `Integrating: ${integrating.input.objective}`
                : leadSummary(lead)}
          </p>
        </div>
        <div>
          <span className="muted small">Next</span>
          <p>
            {next
              ? `${lead.run.phase === "paused" ? "After resume: " : ""}${next.input.objective}`
              : waiting
                ? `${waiting.input.objective} — waiting for ${waitsFor(waiting).map(label).join("; ")}`
                : lead.run.phase === "awaiting_approval"
                  ? "Approve the proposed approach to begin."
                  : completed === lead.assignments.length && completed > 0
                    ? "Human review. Final verification has not been recorded."
                    : "The lead must propose work or resolve the current blocker."}
          </p>
        </div>
      </div>
      {lead.assignments.length > 0 ? (
        <progress
          className="lead-progress-meter"
          value={completed}
          max={lead.assignments.length}
          aria-label="Integrated assignments"
        />
      ) : null}
      <p className="muted small">
        {lead.workflow
          ? "The supervisor reviews worker results before integration. Independent work may run in parallel; dependent work waits for integration and its checks."
          : "The lead chooses the work, workers, and dependencies in its proposal. The scheduler runs ready work serially and integrates each result before starting dependent work. Afterward it stops for your review; no automatic lead reassessment runs yet."}
      </p>
      <div className="subtask-tree">
        {lead.assignments.length === 0 ? (
          <div className="subtask-node">
            <p className="muted small">
              No worker subtasks yet. The lead has not delegated any work in this task.
            </p>
          </div>
        ) : (
          ordered.map(({ assignment, stepNumber, stepTitle, attempt, attempts }) => {
            // A later attempt adopted this folder: it is cleaned up through that attempt.
            const continuedIn = assignment.worktreePath
              ? lead.assignments
                  .slice(lead.assignments.indexOf(assignment) + 1)
                  .findLast((entry) => entry.worktreePath === assignment.worktreePath)
              : undefined;
            const status =
              assignment.dispatchState === "queued" && ready(assignment)
                ? { label: "Ready", tone: "muted" }
                : assignmentStatus(assignment, waitsFor(assignment));
            const attempted = assignment.attemptedAgentIds;
            const currentAgentId = attempted[attempted.length - 1] ?? assignment.input.agentId;
            const activity = assignment.attemptId
              ? workerActions(allEvents, assignment.attemptId)
              : [];
            const runs = activity.filter((action) => action.kind === "run");
            const failedRuns = runs.filter((action) => action.status === "failed").length;
            const edits = new Set(
              activity.filter((action) => action.kind === "edit").map((action) => action.target),
            ).size;
            const looks = activity.filter((action) =>
              ["read", "search", "list", "web", "fetch"].includes(action.kind),
            ).length;
            const activitySummary = [
              runs.length
                ? `${runs.length} command${runs.length === 1 ? "" : "s"}${failedRuns ? ` (${failedRuns} failed)` : ""}`
                : null,
              edits ? `${edits} file${edits === 1 ? "" : "s"} edited` : null,
              looks
                ? `${looks} read${looks === 1 ? "" : "s"}/search${looks === 1 ? "" : "es"}`
                : null,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <div
                className={`subtask-node worker-card ${status.tone === "danger" ? "subtask-attention" : ""} ${assignment.dispatchState === "running" ? "subtask-current" : ""}`}
                key={assignment.input.id}
              >
                <div className="worker-card-head">
                  <div className="worker-card-title">
                    <span className="muted small">
                      {stepNumber ? `Step ${stepNumber}` : "Worker"}
                      {attempts > 1 ? ` · attempt ${attempt}` : ""}
                    </span>
                    <strong>{stepTitle}</strong>
                  </div>
                  <span className={`subtask-status subtask-status-${status.tone}`}>
                    {status.label}
                  </span>
                </div>
                <div className="worker-card-meta muted small">
                  <span>
                    {agentName(currentAgentId)}
                    {attempted.length > 1
                      ? ` · fallback from ${agentName(attempted[0] ?? null)}`
                      : ""}
                    {waitsFor(assignment).length > 0
                      ? ` · depends on ${waitsFor(assignment).map(label).join("; ")}`
                      : ""}
                  </span>
                  {assignment.selection ? (
                    <span>
                      {assignment.selection.runtime} /{" "}
                      {assignment.selection.model ?? "runtime default"}
                      {assignment.selection.profileId
                        ? ` · account ${assignment.selection.profileId}`
                        : ""}
                    </span>
                  ) : null}
                  {assignment.inputSha ? (
                    <span>
                      Input: <code>{assignment.inputSha.slice(0, 8)}</code>
                      {assignment.sourceSha ? (
                        <>
                          {" "}
                          · Result: <code>{assignment.sourceSha.slice(0, 8)}</code>
                        </>
                      ) : null}
                    </span>
                  ) : null}
                  {onWorkerActivity && assignment.attemptId ? (
                    <button
                      type="button"
                      className="link small"
                      onClick={() => onWorkerActivity(assignment.attemptId!)}
                    >
                      View activity
                    </button>
                  ) : null}
                </div>
                {assignment.report?.failure ? (
                  <p className="warn-text small">{assignment.report.failure}</p>
                ) : null}
                <div className="worker-sections">
                  {activity.length > 0 ? (
                    <details
                      className="worker-sec worker-activity"
                      open={assignment.dispatchState === "running"}
                    >
                      <summary>
                        <span className="worker-sec-name">What the worker did</span>
                        <span className="muted">{activitySummary}</span>
                      </summary>
                      <ul className="worker-actions">
                        {activity.map((action) => (
                          <li
                            key={action.id}
                            className={`worker-action worker-action-${action.status}`}
                          >
                            <span className="worker-action-line" title={action.target ?? undefined}>
                              <span className="muted">
                                {actionLabel(action)}
                                {action.target ? ":" : ""}
                              </span>{" "}
                              {action.target ? <code>{actionDetail(action)}</code> : null}
                              <span className="muted small">
                                {action.status === "running"
                                  ? " · running…"
                                  : action.status === "failed"
                                    ? ` · failed${action.exitCode !== null ? ` (exit ${action.exitCode})` : ""}`
                                    : action.kind === "run"
                                      ? " · ok"
                                      : ""}
                              </span>
                            </span>
                            {action.status === "running" && action.output?.trim() ? (
                              <pre className="console compact worker-live-output">
                                {terminalTail(action.output)}
                              </pre>
                            ) : action.output?.trim() &&
                              (action.kind === "run" || action.status === "failed") ? (
                              <details className="small">
                                <summary>Output</summary>
                                <pre className="console compact">{action.output.slice(-2000)}</pre>
                              </details>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : assignment.dispatchState === "running" ? (
                    <p className="muted small worker-sec-note">
                      Worker is running. Waiting for its first action…
                    </p>
                  ) : null}
                  {assignment.report ? (
                    <details className="worker-sec">
                      <summary>
                        <span className="worker-sec-name">Worker report</span>
                        <span className="muted">
                          {assignment.report.changedFiles === null
                            ? "not measured"
                            : `${assignment.report.changedFiles} changed`}
                          {assignment.report.headSha
                            ? ` · ${assignment.report.headSha.slice(0, 8)}`
                            : ""}
                        </span>
                      </summary>
                      {assignment.report.summary ? (
                        <p>{assignment.report.summary}</p>
                      ) : (
                        <p className="muted small">The worker gave no summary.</p>
                      )}
                      {assignment.left?.paths.length ? (
                        <p className="muted small">
                          Not committed, so not part of its result:{" "}
                          {assignment.left.paths.slice(0, 20).join(", ")}
                          {assignment.left.paths.length > 20 || assignment.left.truncated
                            ? " and more"
                            : ""}
                        </p>
                      ) : null}
                    </details>
                  ) : null}
                  {assignment.snapshot ? (
                    <details className="worker-sec">
                      <summary>
                        <span className="worker-sec-name">Saved worker changes</span>
                        <span className="muted">
                          {assignment.snapshot.paths.length} file
                          {assignment.snapshot.paths.length === 1 ? "" : "s"}
                          {assignment.snapshot.truncated ? " (truncated)" : ""}
                        </span>
                      </summary>
                      <p>{assignment.snapshot.paths.join(", ")}</p>
                      <pre className="console compact">
                        {assignment.snapshot.patch || "No tracked patch captured."}
                      </pre>
                    </details>
                  ) : null}
                  {assignment.integration ? (
                    <details className="worker-sec">
                      <summary>
                        <span className="worker-sec-name">Integration evidence</span>
                        <span className="muted">{assignment.integration.state}</span>
                      </summary>
                      <p>
                        <code>{assignment.integration.beforeSha.slice(0, 8)}</code> →{" "}
                        <code>{assignment.integration.afterSha?.slice(0, 8) ?? "pending"}</code>
                      </p>
                      <p className="muted small">
                        {assignment.integration.verificationIds.length
                          ? `${assignment.integration.verificationIds.length} saved check results under Check runs in Plan & progress.`
                          : "No independent checks were configured for this integration. The worker report remains agent-reported evidence."}
                      </p>
                    </details>
                  ) : null}
                  <details className="worker-sec">
                    <summary>
                      <span className="worker-sec-name">
                        Assignment, scope and success criteria
                      </span>
                    </summary>
                    <p className="worker-brief">{assignment.input.objective}</p>
                    <div className="worker-sec-label">Scope</div>
                    <p>{assignment.input.scope.join(", ")}</p>
                    <div className="worker-sec-label">Success criteria</div>
                    <ul>
                      {assignment.input.successCriteria.map((criterion) => (
                        <li key={criterion}>{criterion}</li>
                      ))}
                    </ul>
                  </details>
                  {assignment.attemptFailures.length > 0 ? (
                    <details className="worker-sec">
                      <summary>
                        <span className="worker-sec-name">Previous worker failures</span>
                        <span className="muted">{assignment.attemptFailures.length}</span>
                      </summary>
                      <ul>
                        {assignment.attemptFailures.map((failure) => (
                          <li key={`${failure.agentId}-${failure.at}`}>
                            {agentName(failure.agentId)}: {failure.error}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                  {assignment.branch || assignment.worktreePath ? (
                    <details className="worker-sec">
                      <summary>
                        <span className="worker-sec-name">Worker workspace</span>
                      </summary>
                      {assignment.branch ? <div>Branch: {assignment.branch}</div> : null}
                      {assignment.worktreePath ? <code>{assignment.worktreePath}</code> : null}
                    </details>
                  ) : null}
                </div>
                {continuedIn ? (
                  <p className="muted small">Folder continues in {continuedIn.input.id}.</p>
                ) : onCleanupWorker &&
                  !lead.active &&
                  ["awaiting_review", "cancelled", "failed"].includes(lead.run.phase) &&
                  assignment.worktreePath ? (
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => onCleanupWorker(assignment.input.id)}
                  >
                    Clean up worker workspace
                  </button>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      {lead.run.phase === "reviewing" ? (
        <p className="muted small">
          Worker execution is serial in this milestone. After integrating the workers, the lead
          stops for review; send a follow-up in Chat if you want it to plan more work.
        </p>
      ) : null}
    </Panel>
  );
}
