import type { Project, RuntimeInventory } from "@kith/contracts";
import {
  type KeyboardEvent,
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { api } from "../api.js";
import { type TaskDraft, taskDraftTitle } from "../taskDraft.js";
import type { View } from "../types.js";
import { ErrorText, Modal } from "../ui.js";
import { DescribeStep } from "./DescribeStep.js";
import { HowItRunsStep } from "./HowItRunsStep.js";
import { LinearIssuePicker } from "./LinearIssuePicker.js";
import { PageTextChanged } from "./PageFields.js";
import { PagePicker } from "./PagePicker.js";
import { ProjectProblem } from "./ProjectProblem.js";
import { ReviewStep } from "./ReviewStep.js";
import { StepBar } from "./StepBar.js";
import { keyTarget, type NewTaskStep, newTaskHeading, stepKeyAction } from "./steps.js";
import {
  type CreatedTasks,
  formLocked,
  type NewTaskState,
  type TaskSettingsEdit,
  useNewTaskState,
} from "./useNewTaskState.js";

/** Start what Create made when Start right away is ticked: a workflow starts as one, else each task. */
export async function startCreated(
  created: CreatedTasks,
  start: boolean,
  client: Pick<typeof api, "startLead" | "startWorkflow">,
): Promise<void> {
  if (!start) return;
  if (created.workflow) {
    await client.startWorkflow(created.workflow.id);
    return;
  }
  for (const task of created.tasks) await client.startLead(task.id);
}

/** Create's label: what it will make. */
function createLabel(state: NewTaskState): string {
  if (!state.several) return "Create";
  return state.runAs === "workflow" ? "Create workflow" : `Create ${state.imported.length} tasks`;
}

export type LeaveNewTask = (leave: () => void) => void;

/** Creating a task in three steps (Describe, How it runs, Review), or editing one's settings. */
export function NewTaskForm({
  projects,
  inventory,
  defaultProjectId,
  onCreated = () => {},
  onNavigate,
  onCancel = () => {},
  edit,
  initialDraft,
  initialStep,
  initialPage,
  showHeading = true,
  leaveRef,
  onDiscard,
}: {
  projects: Project[];
  inventory: RuntimeInventory | null;
  defaultProjectId?: string;
  /** Where to go once created: the task, the task list, or the new workflow. */
  onCreated?: (next: View) => void;
  /** Leave the form for another page, e.g. the project's Skills tab. */
  onNavigate: (next: View) => void;
  onCancel?: () => void;
  edit?: TaskSettingsEdit;
  /** Start a new task from these values, e.g. a copy of an existing task. */
  initialDraft?: TaskDraft;
  initialStep?: NewTaskStep;
  /** Open with this page version imported ("Work on this →" on a page). */
  initialPage?: { pageId: string; version: number };
  /** Off when a window around the form already names it, e.g. "Duplicate task". */
  showHeading?: boolean;
  leaveRef?: Ref<LeaveNewTask>;
  onDiscard?: (projectId: string) => void;
}) {
  const state = useNewTaskState({
    projects,
    inventory,
    defaultProjectId,
    edit,
    initialDraft,
    initialStep,
    initialPage,
    trackDraft: Boolean(leaveRef),
    onCreated,
  });
  const { step, setStep, gate, autosave } = state;
  const [confirmation, setConfirmation] = useState<
    { kind: "discard" } | { kind: "replace"; previous: TaskDraft; leave: () => void } | null
  >(null);
  useImperativeHandle(leaveRef, () => (leave) => {
    if (state.busy || confirmation) return;
    const previous = state.draftSession.conflictingDraft();
    if (previous) setConfirmation({ kind: "replace", previous, leave });
    else leave();
  });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const prevStep = useRef(step);
  useEffect(() => {
    if (leaveRef) headingRef.current?.focus();
  }, [leaveRef]);
  // Focus follows the step so keyboard and screen-reader users land at its top.
  useEffect(() => {
    if (prevStep.current === step) return;
    prevStep.current = step;
    // Without a visible heading (a window or read-only page names the form) the step's own section takes focus.
    (
      headingRef.current ?? rootRef.current?.querySelector<HTMLElement>("[data-step-section]")
    )?.focus();
  }, [step]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // The import picker is a window of its own: its Enter and Esc don't move the steps.
    if (edit || state.picking || state.pagePicking || confirmation) return;
    const el = event.target as HTMLInputElement;
    const action = stepKeyAction({
      key: event.key,
      target: keyTarget(el),
      step,
      ok: state.canLeaveDescribe,
    });
    if (action === "close") onCancel();
    if (action === "next" && step < 3) {
      event.preventDefault();
      setStep((step + 1) as NewTaskStep);
    }
  };
  const locked = formLocked({
    readOnly: edit?.readOnly ?? false,
    busy: state.busy,
    created: state.created !== null,
  });
  const live = Boolean(edit?.readOnly && (edit.livePermissions || edit.liveFallback));
  const gateMessage = gate.ok ? null : (
    <p className="muted small" role="status">
      {gate.message}
    </p>
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Enter and Esc move between steps
    <div
      className="stack new-task-form"
      ref={rootRef}
      onKeyDown={onKeyDown}
      onChangeCapture={state.markDraftEdited}
      // A click marks the draft edited (a tick, a chip, Allow writing: not every edit is a change
      // event). Not onClickCapture: a state change in the capture phase re-renders before the
      // click's change is read, so a controlled checkbox's first click would be lost. So it hears
      // a click only as it bubbles: a control inside the form must not stop its propagation.
      onClick={state.markDraftEdited}
    >
      {edit ? (
        edit.readOnly ? null : (
          <div className="row autosave-heading">
            <h3>Settings</h3>
            <span className="small muted autosave-status" role="status" aria-live="polite">
              {autosave.status === "saving" ? "Saving…" : null}
              {autosave.status === "saved" ? "Saved ✓" : null}
            </span>
          </div>
        )
      ) : showHeading ? (
        <h2 className="new-task-heading" tabIndex={-1} ref={headingRef}>
          {newTaskHeading(state.several ? state.imported.length : 1)}
        </h2>
      ) : null}
      <StepBar
        step={step}
        ok={state.canLeaveDescribe}
        done={(s) => s < step && gate.ok}
        onGo={(next) => {
          if (state.uploads === 0) setStep(next);
        }}
      />
      {state.created ? (
        <p className="muted small" role="status">
          Created — only starting is left.
        </p>
      ) : null}
      <fieldset
        className="task-form-fields"
        // How it runs disables its own settings so help stays available on finished tasks.
        disabled={locked && !live && !(edit?.readOnly && step === 2)}
      >
        {step === 1 ? (
          <DescribeStep
            state={state}
            onImport={() => state.setPicking(true)}
            onImportPage={() => state.setPagePicking(true)}
          />
        ) : null}
        {step === 2 ? (
          // How it runs locks its own fields: the worker-fallback switch stays live.
          <HowItRunsStep state={state} onNavigate={onNavigate} />
        ) : null}
        {step === 3 ? (
          <fieldset className="task-form-fields" disabled={live}>
            <ReviewStep state={state} onEdit={setStep} />
          </fieldset>
        ) : null}
      </fieldset>
      {state.picking ? (
        <LinearIssuePicker
          projectId={state.projectId}
          exclude={[
            ...(state.linkedIssue ? [state.linkedIssue.id] : []),
            ...state.imported.map((row) => row.id),
          ]}
          onCancel={() => state.setPicking(false)}
          onAdd={(issues) => void state.addIssues(issues)}
        />
      ) : null}
      {state.pagePicking ? (
        <PagePicker
          projectId={state.projectId}
          projectName={state.project?.name ?? null}
          onCancel={() => state.setPagePicking(false)}
          onImport={(pageId, version) => void state.importPage(pageId, version)}
        />
      ) : null}
      {!state.agentId && step !== 1 ? (
        <p className="warn-text">
          {step === 2 ? "Choose a lead agent above." : "Choose a lead agent in How it runs."}
        </p>
      ) : null}
      {state.multipleEnabled && state.selectedWorkerIds.length === 0 ? (
        <p className="warn-text">Select at least one allowed worker in How it runs.</p>
      ) : null}
      {state.projectProblem.ok || step === 1 ? null : (
        <ProjectProblem problem={state.projectProblem} />
      )}
      {state.gitMissing === "repository" || state.gitMissing === "commit" ? (
        <div className="warn-text project-problem" role="status">
          <span className="error-message">
            <strong>In the folder only: </strong>
            {state.gitMissing === "repository"
              ? "This project's folder is not a Git repository"
              : "This project's Git repository has no commits yet"}
            , so tasks work in the folder, where Kith keeps no copy. An isolated workspace needs Git
            and a first commit; initializing makes them, and your files stay as they are.
          </span>
          <button
            type="button"
            className="ghost small"
            disabled={state.gitBusy}
            onClick={() => void state.initializeGit()}
          >
            Initialize Git
          </button>
        </div>
      ) : null}
      {state.leadNeedsModel && !edit ? (
        <p className="warn-text" role="status">
          This lead agent has no model of its own, and its provider has an allowed model list but no
          default model. Pick a model for the lead in How it runs, or choose a default model in
          Settings → Providers.
        </p>
      ) : null}
      <ErrorText error={state.error ?? autosave.error} />
      {edit ? (
        edit.readOnly ? (
          <p className="muted small">
            {live
              ? "Greyed-out settings are fixed once a task starts."
              : "Settings are fixed once a task starts."}
          </p>
        ) : (
          <p className="muted small">
            Changes save automatically until the task starts.
            {!state.editValid && !gate.ok ? " Add a title and a description to save." : null}
          </p>
        )
      ) : (
        <div className="stack">
          <div className="row spread step-footer">
            <div className="row">
              {step === 1 ? (
                <button type="button" className="ghost" onClick={onCancel}>
                  Cancel
                </button>
              ) : (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => setStep((step - 1) as NewTaskStep)}
                >
                  ← Back
                </button>
              )}
              {onDiscard && state.draftSession.hasDraft && !state.created ? (
                <button
                  type="button"
                  className="ghost danger"
                  disabled={state.busy || state.uploads > 0}
                  onClick={() => setConfirmation({ kind: "discard" })}
                >
                  Discard draft
                </button>
              ) : null}
            </div>
            <div className="row">
              {step === 1 ? (
                <>
                  {gate.ok &&
                  !state.projectProblem.ok &&
                  state.projectProblem.kind !== "checking" ? (
                    <span className="warn-inline small">Fix the project above to continue.</span>
                  ) : null}
                  <button
                    type="button"
                    className="ghost"
                    disabled={!state.canLeaveDescribe || state.uploads > 0}
                    onClick={() => setStep(3)}
                  >
                    Skip to Review
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={!state.canLeaveDescribe || state.uploads > 0}
                    onClick={() => setStep(2)}
                  >
                    Next: How it runs →
                  </button>
                </>
              ) : null}
              {step === 2 ? (
                <button type="button" className="primary" onClick={() => setStep(3)}>
                  Next: Review →
                </button>
              ) : null}
              {step === 3 ? (
                <div className="create-action">
                  <button
                    type="button"
                    className="primary"
                    disabled={!state.canCreate}
                    onClick={() =>
                      void state.submit((created) => startCreated(created, state.startNow, api))
                    }
                  >
                    {state.busy ? "Creating…" : createLabel(state)}
                  </button>
                  {/* Starting agents is a deliberate second choice; it is never remembered. */}
                  <label className="start-now small muted">
                    <input
                      type="checkbox"
                      checked={state.startNow}
                      onChange={(event) => state.setStartNow(event.target.checked)}
                    />
                    Start right away
                  </label>
                </div>
              ) : null}
            </div>
          </div>
          {gateMessage}
          {step === 3 && state.pageTextProblem !== null ? (
            <PageTextChanged
              busy={state.ticking}
              issue={state.pageTextProblem}
              onPutBack={() => void state.restorePageText()}
            />
          ) : null}
        </div>
      )}
      {confirmation
        ? createPortal(
            <div
              className={
                confirmation.kind === "discard"
                  ? "task-draft-confirmation task-draft-discard"
                  : "task-draft-confirmation"
              }
            >
              <Modal
                title={
                  confirmation.kind === "discard"
                    ? "Discard this draft?"
                    : "Which draft do you want to keep?"
                }
                onClose={() => setConfirmation(null)}
                dismissible
              >
                {confirmation.kind === "discard" ? (
                  <div className="stack">
                    <strong>{state.draftSession.title}</strong>
                    <p className="muted">
                      This clears the draft and opens a blank task for{" "}
                      {state.project?.name ?? "this project"}. You can’t undo this.
                    </p>
                    <div className="row wrap end">
                      <button type="button" className="ghost" onClick={() => setConfirmation(null)}>
                        Keep editing
                      </button>
                      <button
                        type="button"
                        className="danger-fill"
                        onClick={() => {
                          state.draftSession.clearDraft();
                          onDiscard?.(state.projectId);
                        }}
                      >
                        Discard draft
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="stack">
                    <p className="muted">
                      This project already has a saved draft,{" "}
                      <strong>{taskDraftTitle(confirmation.previous)}</strong>. Keeping this draft
                      replaces it.
                    </p>
                    <div className="row wrap end">
                      <button type="button" className="ghost" onClick={() => setConfirmation(null)}>
                        Keep editing
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => {
                          setConfirmation(null);
                          confirmation.leave();
                        }}
                      >
                        Keep previous draft
                      </button>
                      <button
                        type="button"
                        className="primary"
                        onClick={() => {
                          state.draftSession.keepCurrentDraft();
                          setConfirmation(null);
                          confirmation.leave();
                        }}
                      >
                        Keep this draft
                      </button>
                    </div>
                  </div>
                )}
              </Modal>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
