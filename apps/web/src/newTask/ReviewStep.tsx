import { MAX_WORK_SESSIONS_LABEL, permissionLabel } from "@kith/contracts";
import type { ReactNode } from "react";
import { runtimeLabel } from "../components/HelperList.js";
import { ADVANCED_DEFAULTS, advancedChanges } from "../forms.js";
import { reasoningLabel } from "../reasoning.js";
import { AttachmentCapability, AttachmentList } from "../TaskAttachments.js";
import { recommendWorkflow, rowKey } from "./importOrder.js";
import { leadInfo, leadOptionLabel } from "./lead.js";
import { RunsAfterEditor } from "./RunsAfterEditor.js";
import type { NewTaskStep } from "./steps.js";
import { agentFullLabel, ordinal, permissionDetail, workerFallbackLine } from "./summaries.js";
import type { NewTaskState } from "./useNewTaskState.js";

type OnEdit = (step: NewTaskStep) => void;

/** One Review card: a small uppercase header with its own Edit link, then the card's lines. */
function ReviewCard({
  title,
  step,
  onEdit,
  readOnly,
  className,
  children,
}: {
  title: string;
  /** The step that holds this setting. */
  step: NewTaskStep;
  onEdit: OnEdit;
  readOnly: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`review-card${className ? ` ${className}` : ""}`} aria-label={title}>
      <header className="review-card-head">
        <h4>{title}</h4>
        {readOnly ? null : (
          <button
            type="button"
            className="link review-edit"
            aria-label={`Edit ${title.toLowerCase()}`}
            onClick={() => onEdit(step)}
          >
            Edit
          </button>
        )}
      </header>
      <div className="review-card-body">{children}</div>
    </section>
  );
}

const Detail = ({ children }: { children: ReactNode }) => <div className="muted">{children}</div>;

/** The settings every task shares, one card each, two to a row. Used by both Reviews. */
export function SettingsCards({ state, onEdit }: { state: NewTaskState; onEdit: OnEdit }) {
  const { leadAgent, effectiveModel, effectiveEffort } = leadInfo(state);
  const readOnly = state.edit?.readOnly ?? false;
  const card = (title: string, step: NewTaskStep, children: ReactNode) => (
    <ReviewCard title={title} step={step} onEdit={onEdit} readOnly={readOnly}>
      {children}
    </ReviewCard>
  );
  const leadDetail = [effectiveModel, effectiveEffort ? reasoningLabel(effectiveEffort) : null]
    .filter(Boolean)
    .join(" · ");
  const workers = state.agents.filter((agent) => state.selectedWorkerIds.includes(agent.id));
  const skills = state.selectedSkillIds.map(
    (id) => state.availableSkills.find((skill) => skill.id === id)?.name ?? id,
  );
  const changes = advancedChanges(state.advanced);
  const full = state.permissionLevel === "full";
  // The page's folders the task opens (gone ones are skipped), and the ones it may write to.
  const page = state.several ? null : state.linkedPage;
  const opened = (page?.folders ?? []).filter(
    (folder) => state.folderPlaces[folder]?.kind !== "missing",
  );
  const reads = opened.filter((folder) => !page?.allowWrite.includes(folder));
  const writes = opened.filter((folder) => page?.allowWrite.includes(folder));
  const folderDetails = (
    <>
      {reads.length ? <Detail>Reads {reads.join(", ")}</Detail> : null}
      {writes.length ? <Detail>May write to {writes.join(", ")}</Detail> : null}
    </>
  );
  return (
    <div className="review-grid">
      {card(
        "Lead agent",
        2,
        <>
          <div>
            {leadAgent
              ? leadAgent.runtime === "opencode"
                ? leadOptionLabel(leadAgent, state.agents, state.profiles, state.inventory)
                : runtimeLabel(leadAgent.runtime)
              : "No lead agent"}
          </div>
          {leadDetail ? <Detail>{leadDetail}</Detail> : null}
        </>,
      )}
      {card(
        "Works in",
        1,
        state.workspace === "isolated" ? (
          <>
            <div>
              Worktree, from <b>{state.baseRef || state.branches?.current || "HEAD"}</b> branch
            </div>
            <Detail>Your folder changes only when you merge</Detail>
            {folderDetails}
          </>
        ) : (
          <>
            <div>Your project folder</div>
            <Detail>Your files change as it works</Detail>
            {state.gitMissing === "repository" ? (
              <Detail>
                Not a Git repository: Kith records no changes, merges nothing and cannot undo
              </Detail>
            ) : null}
            {folderDetails}
          </>
        ),
      )}
      {card(
        "Permissions",
        1,
        <>
          <div className={full ? "danger-text" : undefined}>
            {permissionLabel[state.permissionLevel]}
          </div>
          <Detail>{permissionDetail(state.permissionLevel)}</Detail>
          {state.localSockets && !full ? <Detail>Local sockets allowed</Detail> : null}
        </>,
      )}
      {card(
        "Plan approval",
        2,
        state.continueAutomatically ? (
          <>
            <div>Starts right away</div>
            <Detail>You still review and merge the result</Detail>
          </>
        ) : (
          <>
            <div>You approve the plan first</div>
            <Detail>It waits for your OK before changing files</Detail>
          </>
        ),
      )}
      {card(
        "Agent fallback",
        2,
        <div>
          {workerFallbackLine(
            state.agentFallback,
            new Map(state.agents.map((agent) => [agent.id, agentFullLabel(agent)])),
          )}
        </div>,
      )}
      {card(
        "Delegate to worker agents",
        2,
        state.multipleEnabled ? (
          <>
            <div>
              On · {workers.length} worker{workers.length === 1 ? "" : "s"}
            </div>
            {workers.map((agent) => (
              <div key={agent.id}>{agentFullLabel(agent)}</div>
            ))}
          </>
        ) : (
          <>
            <div>Off</div>
            <Detail>The lead does all the work itself</Detail>
          </>
        ),
      )}
      {card(
        "Helper agents",
        2,
        !state.helpersEnabled ? (
          <div>Off</div>
        ) : state.helperRows.length === 0 ? (
          <div>On, none chosen</div>
        ) : (
          state.helperRows.map((row, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a row's place is its identity
            <div key={index}>
              {ordinal(index + 1)} {agentFullLabel(row)}
            </div>
          ))
        ),
      )}
      {card(
        "Skills",
        2,
        skills.length === 0 ? <div>None</div> : skills.map((name) => <div key={name}>{name}</div>),
      )}
      {card(
        "Advanced settings",
        2,
        changes.length === 0 ? (
          <div>Project defaults</div>
        ) : (
          <>
            {changes.map((change) => (
              <div key={change.key}>
                {change.label}: {change.value}{" "}
                <span className="muted">(default {change.defaultValue})</span>
              </div>
            ))}
            {changes.length < Object.keys(ADVANCED_DEFAULTS).length ? (
              <Detail>Everything else: project defaults</Detail>
            ) : null}
          </>
        ),
      )}
    </div>
  );
}

/** Step 3: the task, then one card per setting, each with an Edit link back to the step holding it. */
export function ReviewStep({ state, onEdit }: { state: NewTaskState; onEdit: OnEdit }) {
  if (state.several) return <SeveralReview state={state} onEdit={onEdit} />;
  const { title, prompt, acceptance, linkedIssue, linkedPage, project } = state;
  const criteria = acceptance.split("\n").filter((line) => line.trim() !== "").length;
  return (
    <section className="stack review-step" data-step-section="" tabIndex={-1} aria-label="Review">
      <ReviewCard title="Task" step={1} onEdit={onEdit} readOnly={state.edit?.readOnly ?? false}>
        <div>
          <strong>{title}</strong>
          {project ? <span className="muted"> · {project.name}</span> : null}
        </div>
        {linkedPage ? null : <div className="review-description">{prompt}</div>}
        <AttachmentList
          items={state.attachments}
          projectId={state.projectId}
          taskId={state.edit?.attachmentTaskId}
        />
        <AttachmentCapability
          items={state.attachments}
          selection={state.selection}
          inventory={state.inventory}
        />
        <div>
          <span className="muted">Acceptance criteria:</span>{" "}
          {criteria === 0 ? "none" : `${criteria} item${criteria === 1 ? "" : "s"}`}
        </div>
        {linkedIssue ? (
          <div>
            <span className="muted">Linked issue:</span>{" "}
            <span className="issue-key">{linkedIssue.identifier}</span> · Kith posts progress there
          </div>
        ) : null}
        {linkedPage ? (
          <>
            <div className="review-page-line">
              <strong>{`Linked page · ${linkedPage.title} · v${linkedPage.version}`}</strong>{" "}
              <span className="muted">
                ·{" "}
                {linkedPage.ticked.length === linkedPage.sections.length
                  ? `all ${linkedPage.sections.length} sections`
                  : `${linkedPage.ticked.length} of ${linkedPage.sections.length} sections`}{" "}
                · the task keeps v{linkedPage.version} even if the page changes
              </span>{" "}
              <span className="chip">Page v{linkedPage.version}</span>
            </div>
            {linkedPage.cut ? (
              <Detail>
                Long page: some text was cut (see page v{linkedPage.version}, section{" "}
                {linkedPage.cut}).
              </Detail>
            ) : null}
            {/* Plain text, never Markdown or HTML: exactly what the lead reads. */}
            <details className="review-request">
              <summary>The request as the lead gets it</summary>
              <pre>{prompt}</pre>
            </details>
          </>
        ) : null}
      </ReviewCard>
      <SettingsCards state={state} onEdit={onEdit} />
    </section>
  );
}

/** Review for several tasks: the tasks, their shared settings, and how they should run. */
function SeveralReview({ state, onEdit }: { state: NewTaskState; onEdit: OnEdit }) {
  const { imported, project, runAs } = state;
  return (
    <section className="stack review-step" data-step-section="" tabIndex={-1} aria-label="Review">
      <section className="review-card" aria-label="Tasks">
        <header className="review-card-head">
          <h4>
            {state.allLinear
              ? `${imported.length} tasks · ${project?.name ?? ""} · each linked to its Linear issue`
              : `${imported.length} tasks · ${project?.name ?? ""}`}
          </h4>
        </header>
        <div className="review-card-body">
          {imported.map((task, index) => (
            <div key={task.id} className="review-line">
              <div>
                <span className="issue-key">{rowKey(task, index)}</span>{" "}
                <strong>{task.title}</strong>
                <AttachmentList items={task.attachments ?? []} projectId={state.projectId} />
                <AttachmentCapability
                  items={task.attachments ?? []}
                  selection={state.selection}
                  inventory={state.inventory}
                />
              </div>
              <button
                type="button"
                className="link review-edit"
                aria-label={`Edit ${rowKey(task, index)}`}
                onClick={() => {
                  state.setOpenRow(task.id);
                  onEdit(1);
                }}
              >
                Edit
              </button>
            </div>
          ))}
        </div>
      </section>
      <SettingsCards state={state} onEdit={onEdit} />
      <fieldset className="stack run-as" aria-label="How should they run?">
        <strong>How should they run?</strong>
        <div className={`run-as-choice${runAs === "workflow" ? " active" : ""}`}>
          <label className="row">
            <input
              type="radio"
              name="run-as"
              checked={runAs === "workflow"}
              onChange={() => state.setRunAs("workflow")}
            />
            <strong>As a workflow</strong>
            {recommendWorkflow(state.runsAfter) ? (
              <span className="muted small">recommended — these issues depend on each other</span>
            ) : null}
          </label>
          {runAs === "workflow" ? (
            <div className="stack run-as-body">
              <label className="row workflow-name">
                <span className="muted small">Workflow name</span>
                <input
                  value={state.workflowName}
                  onChange={(event) => state.setWorkflowName(event.target.value)}
                />
              </label>
              <RunsAfterEditor
                tasks={imported}
                runsAfter={state.runsAfter}
                notes={state.orderNotes}
                onChange={state.setRunsAfter}
              />
            </div>
          ) : null}
        </div>
        <div className={`run-as-choice${runAs === "separate" ? " active" : ""}`}>
          <label className="row">
            <input
              type="radio"
              name="run-as"
              checked={runAs === "separate"}
              onChange={() => state.setRunAs("separate")}
            />
            <strong>As separate tasks</strong>
          </label>
          <p className="muted small">
            Each runs on its own, as soon as there's room ({MAX_WORK_SESSIONS_LABEL}).
          </p>
        </div>
      </fieldset>
    </section>
  );
}
