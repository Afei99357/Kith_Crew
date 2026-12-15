import { PERMISSION_LEVELS, type PermissionLevel, permissionLabel } from "@kith/contracts";
import { InfoPopover } from "../components/InfoPopover.js";
import { LivePermissions } from "../components/LivePermissions.js";
import { PageLink } from "../components/PageLink.js";
import { permissionHint, permissionNote, workspaceLabel } from "../permissions.js";
import { AttachmentPicker } from "../TaskAttachments.js";
import { Field } from "../ui.js";
import { ImportedTaskRows } from "./ImportedTaskRows.js";
import {
  AlsoOpens,
  LinkedPageSections,
  PageTextChanged,
  ProjectSuggestionNotes,
  UnlinkPageConfirm,
} from "./PageFields.js";
import { ProjectProblem } from "./ProjectProblem.js";
import { SourceTag } from "./SourceTag.js";
import type { NewTaskState } from "./useNewTaskState.js";

const WORKSPACE_CHOICES: { value: "isolated" | "project"; label: string }[] = [
  { value: "isolated", label: `${workspaceLabel.isolated} (recommended)` },
  { value: "project", label: workspaceLabel.project },
];

/** Step 1: the project, what to do, where it works and how much it asks. */
export function DescribeStep({
  state,
  onImport,
  onImportPage,
}: {
  state: NewTaskState;
  onImport: () => void;
  onImportPage: () => void;
}) {
  const { edit, project, changed, workspace, permissionLevel, several, linkedPage } = state;
  // A task takes one source: a page, or Linear issues (one or several).
  const pageTitle = linkedPage
    ? "A page is already linked: unlink it to import another."
    : several || state.linkedIssue
      ? "A page can be imported into a single task without a Linear issue."
      : state.pagesReady
        ? "Fill this form from a page: its plan, report or comparison goes to the lead as text."
        : "No pages to import yet: make one in Pages.";
  const importMenu = edit ? null : (
    <details className="import-menu">
      <summary>Import from ▾</summary>
      <div className="import-menu-items">
        <button
          type="button"
          className="ghost"
          disabled={!state.linearReady || linkedPage !== null}
          title={
            linkedPage
              ? "Unlink the page to import Linear issues."
              : state.linearReady
                ? "Fill this form from a Linear issue. Kith comments on the issue as the work moves along."
                : "Connect Linear in the project's settings to import issues."
          }
          onClick={(event) => {
            event.currentTarget.closest("details")?.removeAttribute("open");
            onImport();
          }}
        >
          Linear issue…
        </button>
        <button
          type="button"
          className="ghost"
          disabled={
            !state.pagesReady || linkedPage !== null || several || state.linkedIssue !== null
          }
          title={pageTitle}
          onClick={(event) => {
            event.currentTarget.closest("details")?.removeAttribute("open");
            onImportPage();
          }}
        >
          Page…
        </button>
      </div>
    </details>
  );
  // With several tasks, where they work and how much they ask apply to every one of them.
  const live = edit?.readOnly ? edit.livePermissions : undefined;
  const whereLabel = "Working directory";
  const problem = state.projectProblem;
  const projectInvalid = !problem.ok && problem.kind !== "checking";
  const source = several ? "project default · applies to all" : "project default";
  return (
    <section className="stack" data-step-section="" tabIndex={-1} aria-label="Describe">
      <fieldset className="task-form-fields stack" disabled={Boolean(live)}>
        <div className="row spread describe-head">
          <Field
            label="Project"
            tag={
              <InfoPopover label="About Project">
                The repository the agents work in. Each task works in its own Git worktree unless
                you choose otherwise below.
              </InfoPopover>
            }
          >
            <select
              value={state.projectId}
              disabled={Boolean(edit)}
              aria-invalid={projectInvalid || undefined}
              className={projectInvalid ? "invalid" : undefined}
              onChange={(event) => state.chooseProject(event.target.value)}
            >
              {state.projectId ? null : (
                <option value="" disabled>
                  Choose a project
                </option>
              )}
              {state.projects.map((entry) => (
                <option key={entry.id} value={entry.id} disabled={entry.folderMissing}>
                  {entry.folderMissing ? `${entry.name} (folder missing)` : entry.name}
                </option>
              ))}
            </select>
          </Field>
          {several ? null : importMenu}
        </div>
        {problem.ok || edit ? null : (
          <ProjectProblem
            problem={problem}
            busy={state.gitBusy}
            onInitializeGit={() => void state.initializeGit()}
          />
        )}
        {linkedPage && !edit ? (
          <ProjectSuggestionNotes
            notes={state.suggestions}
            inProject={state.foldersInProject}
            projectName={project?.name ?? "this project"}
            busy={state.addingProject}
            onAdd={(repoRoot) => void state.addProjectFrom(repoRoot)}
            onSwitch={state.switchProject}
            onKeep={state.keepProject}
          />
        ) : null}
        {state.pageLoading ? (
          <p className="muted small" role="status">
            Importing the page…
          </p>
        ) : null}
        {several ? (
          <ImportedTaskRows
            tasks={state.imported}
            runsAfter={state.runsAfter}
            open={state.openRow}
            onOpen={state.setOpenRow}
            onChange={state.updateRow}
            onRemove={state.removeRow}
            importMenu={importMenu}
            allLinear={state.allLinear}
            wrapDescription={(task, description) => (
              <AttachmentPicker
                projectId={state.projectId}
                items={task.attachments ?? []}
                onChange={(update) => state.changeRowAttachments(task.id, update)}
                onUpload={state.countUpload}
              >
                {description}
              </AttachmentPicker>
            )}
          />
        ) : (
          <SingleTaskFields state={state} />
        )}
      </fieldset>
      <div className="exec-card describe-where">
        <h4>Execution environment</h4>
        <fieldset className="task-form-fields stack" disabled={Boolean(live)}>
          <fieldset className="field field-group" aria-label={whereLabel}>
            <span>
              <strong>{whereLabel}</strong>
              <SourceTag
                changed={changed.workspace}
                onReset={() => state.setWorkspace("isolated")}
                source={source}
              />
            </span>
            <div className="segmented">
              {WORKSPACE_CHOICES.map((choice) => (
                <button
                  key={choice.value}
                  type="button"
                  aria-pressed={workspace === choice.value}
                  className={workspace === choice.value ? "active" : ""}
                  disabled={choice.value === "isolated" && state.gitMissing === "repository"}
                  title={
                    choice.value === "isolated" && state.gitMissing === "repository"
                      ? "An isolated workspace needs Git: initialize Git for the project to use one"
                      : undefined
                  }
                  onClick={() => state.setWorkspace(choice.value)}
                >
                  {choice.label}
                </button>
              ))}
            </div>
            <small className="muted">
              {workspace === "isolated"
                ? "The agent works in its own Git worktree of the project. Your folder isn't changed until you merge."
                : state.gitMissing === "repository"
                  ? `The agent edits your real files in ${project?.canonicalPath ?? "the project folder"}. This folder is not a Git repository: Kith records no changes, so there is no diff, merge or undo — the files as they are when the task ends are the result.`
                  : `The agent edits your real files in ${project?.canonicalPath ?? "the project folder"}. Your own uncommitted changes stay as they are and are left out of the review; don't edit the folder while it runs. Kith never commits; you commit the result yourself or discard it.`}
            </small>
            {workspace === "project" && state.gitMissing !== "repository" ? (
              <small className="muted">
                Workers that run at the same time get a short-lived copy of the folder; their
                changes come back into it when the lead accepts them.
              </small>
            ) : null}
            {workspace === "project" && state.gitMissing === "repository" ? (
              <small className="muted">
                Without Git, workers run one at a time in your project folder.
              </small>
            ) : null}
          </fieldset>
          {workspace === "isolated" ? (
            <label className="row starting-from">
              <span>Starting from</span>
              <input
                list={`task-base-refs-${state.projectId}`}
                value={state.baseRef}
                onChange={(event) => state.setBaseRef(event.target.value)}
                placeholder={state.branches?.current ?? "HEAD"}
                spellCheck={false}
              />
              <datalist id={`task-base-refs-${state.projectId}`}>
                {(state.branches?.branches ?? []).map((branch) => (
                  <option key={branch.name} value={branch.name}>
                    {branch.name} ({branch.sha.slice(0, 8)})
                  </option>
                ))}
              </datalist>
              <span className="muted small">branch or commit the worktree starts from</span>
              <SourceTag
                changed={changed.baseRef}
                onReset={() => state.setBaseRef(state.defaults.baseRef)}
              />
            </label>
          ) : null}
          {linkedPage && !several ? (
            <AlsoOpens
              folders={linkedPage.folders}
              allowWrite={linkedPage.allowWrite}
              places={state.folderPlaces}
              full={permissionLevel === "full"}
              onAllowWrite={state.setAllowWrite}
            />
          ) : null}
        </fieldset>
        {live ? (
          <LivePermissions variant="field" {...live} />
        ) : (
          <fieldset
            className={`field field-group exec-permission${permissionLevel === "full" ? " danger" : ""}`}
            aria-label="Permissions"
          >
            <span>
              <strong>Permissions</strong>
              <SourceTag
                changed={changed.permission}
                onReset={() => state.setPermissionOverride(null)}
                source={source}
              />
            </span>
            <div className="segmented">
              {PERMISSION_LEVELS.map((level) => (
                <button
                  key={level}
                  type="button"
                  aria-pressed={permissionLevel === level}
                  className={permissionLevel === level ? "active" : ""}
                  onClick={() =>
                    state.setPermissionOverride(
                      level === state.defaults.permissionLevel ? null : level,
                    )
                  }
                >
                  {permissionLabel[level]}
                </button>
              ))}
            </div>
            <small className="muted">{permissionHint[permissionLevel]}</small>
            <small className={permissionLevel === "full" ? "warn-text" : "muted"}>
              {permissionNote(permissionLevel)}
            </small>
          </fieldset>
        )}
        <LocalSocketsRow
          state={state}
          level={live?.level ?? permissionLevel}
          locked={Boolean(edit?.readOnly)}
          source={source}
        />
      </div>
    </section>
  );
}

/** One task's text: its link to a Linear issue, title, description and criteria. */
function SingleTaskFields({ state }: { state: NewTaskState }) {
  const { linkedIssue, linkedPage } = state;
  return (
    <>
      {linkedPage ? (
        <PageLink
          pageId={linkedPage.pageId}
          title={linkedPage.title}
          version={linkedPage.version}
          onUnlink={state.edit ? undefined : state.unlinkPage}
        />
      ) : null}
      {linkedPage && state.unlinkAsk ? (
        <UnlinkPageConfirm onConfirm={state.confirmUnlink} onCancel={state.cancelUnlink} />
      ) : null}
      {linkedIssue ? (
        <div className="linked-issue small row spread">
          <a href={linkedIssue.url} target="_blank" rel="noreferrer">
            {`Linked to ${linkedIssue.identifier} · ${linkedIssue.title}`}
          </a>
          <button type="button" className="link" onClick={() => state.setLinkedIssue(null)}>
            Unlink ✕
          </button>
        </div>
      ) : null}
      <Field
        label="Title ✱"
        tag={
          <InfoPopover label="About Title">
            A short name for the task list and notifications. Agents work from the Description, not
            the title.
          </InfoPopover>
        }
      >
        <input
          value={state.title}
          onChange={(event) => state.setTitle(event.target.value)}
          placeholder="A short name for this task, e.g. Add a dark mode setting"
        />
      </Field>
      <Field
        label="Description ✱"
        group
        tag={
          <InfoPopover label="About Description">
            <strong>What you want done, in your own words.</strong> The lead plans the work from
            this, so it helps to include what should change and why, the files, commands or examples
            that matter, and anything to leave alone.
          </InfoPopover>
        }
      >
        <AttachmentPicker
          projectId={state.projectId}
          taskId={state.edit?.attachmentTaskId}
          disabled={state.edit?.readOnly}
          items={state.attachments}
          onChange={state.setAttachments}
          onUpload={state.countUpload}
        >
          <textarea
            aria-label="Description"
            rows={7}
            value={state.prompt}
            onChange={(event) => state.setPrompt(event.target.value)}
            placeholder={
              "What you want done, with the details: what should change and why, files or commands that matter, and anything to leave alone.\n\ne.g. Add a dark mode switch to the Settings page and remember the choice after a restart. Keep the current colours as the default."
            }
          />
        </AttachmentPicker>
      </Field>
      {linkedIssue ? <p className="muted small">Filled from the issue — edit freely.</p> : null}
      {linkedPage ? (
        <>
          <p className="muted small">Filled from the page — edit freely.</p>
          <LinkedPageSections
            linked={linkedPage}
            hint={state.pageHint}
            blockKept={state.blockKept}
            busy={state.ticking}
            onToggle={(id, on) => void state.tickSection(id, on)}
          />
          {state.pageTextProblem === null ? null : (
            <PageTextChanged
              busy={state.ticking}
              issue={state.pageTextProblem}
              onPutBack={() => void state.restorePageText()}
            />
          )}
        </>
      ) : null}
      {state.showCriteria ? (
        <Field
          label="Acceptance criteria (optional)"
          hint="One per line."
          tag={
            <InfoPopover label="About Acceptance criteria">
              What must be true when the task is done, one per line. The lead checks each one and
              marks it met, not met or unverified. Kith also runs your project's test command.
            </InfoPopover>
          }
        >
          <textarea
            rows={3}
            // biome-ignore lint/a11y/noAutofocus: opened on request by "+ Acceptance criteria"
            autoFocus={state.criteriaOpen && state.acceptance === ""}
            value={state.acceptance}
            onChange={(event) => state.setAcceptance(event.target.value)}
            placeholder={
              "What must be true when it is done, one per line.\n\ne.g. The choice is still set after a restart"
            }
          />
        </Field>
      ) : (
        <div className="row">
          <button type="button" className="link" onClick={() => state.setCriteriaOpen(true)}>
            + Acceptance criteria
          </button>
          <span className="muted small">
            {linkedPage?.filled.acceptance === ""
              ? "The page doesn’t say what “done” means. Add your own, e.g. “responds in under 100 ms”."
              : "optional · what must be true when it's done"}
          </span>
        </div>
      )}
    </>
  );
}

/**
 * "Allow local sockets", under the permission level: programs may use local (Unix) sockets, which
 * multiprocessing needs. Fixed when the task starts; always allowed at Full access (no sandbox).
 */
function LocalSocketsRow({
  state,
  level,
  locked,
  source,
}: {
  state: NewTaskState;
  level: PermissionLevel;
  locked: boolean;
  source: string;
}) {
  const full = level === "full";
  const on = full || state.localSockets;
  return (
    <div className="exec-toggle local-sockets">
      <div>
        <span className="row local-sockets-head">
          <strong>Allow local sockets</strong>
          <InfoPopover label="About Allow local sockets">
            Some programs run several processes that talk through local (Unix) sockets: PyTorch data
            loading with num_workers, the datasets library with num_proc, Python's multiprocessing
            Manager. Kith's sandbox blocks these sockets, so such programs fail or hang. On also
            lets agents connect to services on this computer through their socket files; Docker's
            stays blocked. Applies to agents, jobs and checks, and is fixed when the task starts.
          </InfoPopover>
          {full ? null : (
            <SourceTag
              changed={state.changed.localSockets}
              onReset={() => state.setLocalSockets(state.defaults.localSockets)}
              source={source}
            />
          )}
        </span>
        <small className="muted">
          {full
            ? "Always allowed at Full access (no sandbox)."
            : "Allow multiprocessing and access to local services."}
        </small>
        {on && !full ? (
          <small className="warn-text">
            Agents can reach services on this computer through their sockets.
          </small>
        ) : null}
      </div>
      <label className="switch">
        <input
          type="checkbox"
          aria-label="Allow local sockets"
          checked={on}
          disabled={locked || full}
          onChange={(event) => state.setLocalSockets(event.target.checked)}
        />
        <span className="switch-track" aria-hidden="true">
          <span className="switch-thumb" />
        </span>
      </label>
    </div>
  );
}
