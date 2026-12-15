import type { ProjectAgent } from "@kith/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api.js";
import { HelperInfo, HelperSwitch } from "../components/HelperAgentRows.js";
import { InfoPopover } from "../components/InfoPopover.js";
import { SkillPicker } from "../components/SkillPicker.js";
import {
  AgentFallbackSwitch,
  WorkerFallbackSetting,
  type WorkerFallbackValue,
} from "../components/WorkerFallbackSetting.js";
import { TaskAdvancedSettings, TaskHelperCard } from "../forms.js";
import { keepReasoning, reasoningLabel } from "../reasoning.js";
import type { View } from "../types.js";
import { useHeldAgents } from "../useHeldAgents.js";
import { leadInfo, leadOptionLabel } from "./lead.js";
import { SourceTag } from "./SourceTag.js";
import {
  advancedSummary,
  agentFullLabel,
  helperRowSummary,
  helperShortLabel,
  skillsSummary,
  workersSummary,
} from "./summaries.js";
import { type NewTaskState, taskWorkerModels } from "./useNewTaskState.js";
import { taskModelOf, WorkerModelRows } from "./WorkerModelRows.js";

/** A folded "More options" section with a label and summary. */
function OptionRow({
  title,
  description,
  info,
  control,
  summary,
  changed,
  expandWhen,
  defaultOpen = false,
  children,
}: {
  title: string;
  description?: ReactNode;
  info?: ReactNode;
  control?: ReactNode;
  summary: ReactNode;
  changed: boolean;
  /** Opens the fold when this turns true (its switch was turned on). */
  expandWhen?: boolean;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const fold = useRef<HTMLDetailsElement>(null);
  const was = useRef(expandWhen);
  useEffect(() => {
    if (expandWhen && !was.current && fold.current) fold.current.open = true;
    was.current = expandWhen;
  }, [expandWhen]);
  return (
    <details className="exec-card option-row" ref={fold} open={defaultOpen || undefined}>
      <summary>
        <span>
          <span className="row wrap">
            <strong className="option-name">{title}</strong>
            {info}
            {changed ? <em className="source-tag changed">Changed</em> : null}
          </span>
          {description ? <small className="option-description muted">{description}</small> : null}
        </span>
        <span className="option-summary muted small">{summary}</span>
        {control}
      </summary>
      {children}
    </details>
  );
}

/** Step 2: the lead agent, the plan check, and the optional settings folded under More options. */
export function HowItRunsStep({
  state,
  onNavigate,
}: {
  state: NewTaskState;
  onNavigate: (next: View) => void;
}) {
  const {
    inventory,
    selection,
    setSelection,
    effortChosen,
    setEffortChosen,
    agents,
    agentId,
    setAgentId,
    setWorkerAgentIds,
    workerAgentIds,
    selectedWorkerIds,
    agentFallback,
    setAgentFallback,
    multipleEnabled,
    setAllowMultipleAgents,
    helpersEnabled,
    setHelpersEnabled,
    helperRows,
    setHelperRows,
    enabledRuntimes,
    continueAutomatically,
    setContinueAutomatically,
    project,
    advanced,
    setAdvanced,
    availableSkills,
    selectedSkillIds,
    setSelectedSkillIds,
    changed,
    edit,
  } = state;
  const heldAgents = useHeldAgents(agents);
  const modelContext = {
    leadId: agentId,
    leadSelection: selection,
    inventory,
    profiles: state.profiles,
    modelAccess: state.modelAccess,
    globalDefaults: state.globalDefaults,
    // Workers run with their choice in the table; any other agent (one only in the fallback
    // list) with its own model, whatever an older draft saved for it.
    value: taskWorkerModels(state.workerModels, multipleEnabled ? selectedWorkerIds : []),
  };
  // A started task: everything is shown as set and greyed out, except the live controls.
  const locked = Boolean(edit?.readOnly);
  const directFolder = state.workspace === "project";
  const liveFallback = edit?.readOnly ? edit.liveFallback : undefined;
  const focusFallback = Boolean(edit?.focusFallback);
  useEffect(() => {
    if (!focusFallback) return;
    const target = document.querySelector<HTMLElement>(
      'input[aria-label="Switch agents when a login runs out"]',
    );
    target?.scrollIntoView({ block: "center" });
    target?.focus({ preventScroll: true });
  }, [focusFallback]);
  const { models, levels, leadAgent, agentDefault, modelName } = leadInfo(state);
  const defaultAgent = state.defaults.agent;
  const applyAgent = (next: ProjectAgent) => {
    setAgentId(next.id);
    setWorkerAgentIds((current) => current.filter((id) => id !== next.id));
    setSelection({
      runtime: next.runtime,
      profileId: next.profileId,
      provider: next.provider,
      model: next.model,
      // The task's effort, kept when the user chose it and the new model offers it; otherwise the
      // model-based default fills it in.
      reasoningEffort: effortChosen ? selection.reasoningEffort : null,
    });
  };
  const agentModel = {
    provider: leadAgent?.provider ?? null,
    model: leadAgent?.model ?? null,
    reasoningEffort: selection.reasoningEffort,
  };
  const modelChanged =
    !!leadAgent &&
    ((selection.model ?? null) !== agentModel.model ||
      (selection.model !== null && (selection.provider ?? null) !== agentModel.provider));
  const advancedTag = (_key: unknown, isChanged: boolean, reset: () => void) => (
    <SourceTag changed={isChanged} onReset={reset} source="default" />
  );
  return (
    <section
      className="stack how-it-runs"
      data-step-section=""
      tabIndex={-1}
      aria-label="How it runs"
    >
      {locked ? null : (
        <p className="muted small">All optional — the project's defaults are already filled in.</p>
      )}
      <fieldset className="task-form-fields stack" disabled={locked}>
        <div className="exec-card">
          <span>
            <strong>Lead agent</strong>
            <SourceTag
              changed={changed.lead}
              onReset={() => {
                if (!defaultAgent) return;
                setEffortChosen(false);
                applyAgent(defaultAgent);
              }}
            />
          </span>
          <small className="muted">
            Plans the task, answers you in Chat, and reviews the work. It can also make changes.
          </small>
          {!edit && state.noGlobalProviders ? (
            <div className="warn-text row spread wrap">
              <div>
                <strong>No providers enabled</strong>
                <div>Enable a provider to choose a lead agent.</div>
              </div>
              <button
                type="button"
                className="primary small"
                onClick={() => onNavigate({ name: "settings" })}
              >
                Open provider settings <span aria-hidden="true">→</span>
              </button>
            </div>
          ) : (
            <div className="grid-3">
              {agents.length > 0 ? (
                <select
                  aria-label="Lead agent"
                  title="Owns the task and decides whether to delegate."
                  value={agentId ?? ""}
                  onChange={(event) => {
                    const next = agents.find((agent) => agent.id === event.target.value);
                    if (next) applyAgent(next);
                  }}
                >
                  {agentId ? null : <option value="">Select a lead agent</option>}
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {leadOptionLabel(agent, agents, state.profiles, state.inventory)}
                    </option>
                  ))}
                </select>
              ) : (
                <p className="warn-text">No enabled project agents are available.</p>
              )}
              <select
                aria-label="Model"
                title="Change the default in the project's Agents tab."
                value={
                  modelChanged && selection.model
                    ? `${selection.provider ?? ""}/${selection.model}`
                    : ""
                }
                disabled={!leadAgent}
                onChange={(event) => {
                  const picked = models.find(
                    (entry) => `${entry.provider}/${entry.id}` === event.target.value,
                  );
                  if (!picked) setSelection({ ...selection, ...agentModel });
                  else
                    setSelection({
                      ...selection,
                      provider: picked.provider,
                      model: picked.id,
                      reasoningEffort: keepReasoning(
                        selection.reasoningEffort,
                        picked.reasoningEfforts ?? [],
                      ),
                    });
                }}
              >
                <optgroup label="Project default">
                  <option value="">{modelName(agentDefault.provider, agentDefault.model)}</option>
                </optgroup>
                <optgroup label="For this task only">
                  {models.map((entry) => (
                    <option
                      key={`${entry.provider}/${entry.id}`}
                      value={`${entry.provider}/${entry.id}`}
                    >
                      {entry.displayName}
                    </option>
                  ))}
                </optgroup>
              </select>
              <select
                aria-label="Reasoning"
                title="How much the model thinks first."
                value={selection.reasoningEffort ?? ""}
                disabled={levels.length === 0}
                onChange={(event) => {
                  setEffortChosen(true);
                  setSelection({ ...selection, reasoningEffort: event.target.value || null });
                }}
              >
                {levels.length === 0 ? (
                  <option value="">Not adjustable</option>
                ) : (
                  <>
                    <option value="">Model default</option>
                    {levels.map((level) => (
                      <option key={level} value={level}>
                        {reasoningLabel(level)}
                      </option>
                    ))}
                  </>
                )}
              </select>
            </div>
          )}
          <div className="exec-toggle plan-check">
            <span>
              <strong>Ask me to approve any proposed work plan</strong>
              <SourceTag
                changed={changed.planCheck}
                onReset={() => setContinueAutomatically(false)}
              />
            </span>
            <label className="switch" title="Ask me to approve any proposed work plan">
              <input
                type="checkbox"
                aria-label="Ask me to approve any proposed work plan"
                checked={!continueAutomatically}
                onChange={(event) => setContinueAutomatically(!event.target.checked)}
              />
              <span className="switch-track" aria-hidden="true">
                <span className="switch-thumb" />
              </span>
            </label>
          </div>
        </div>

        <p className="more-options">MORE OPTIONS · all optional</p>
      </fieldset>
      <OptionRow
        title="Delegate to worker agents"
        description={
          <>
            Lets the lead assign steps to workers who edit files in separate worktrees.
            {directFolder ? (
              <span className="muted small">
                {" "}
                {state.gitMissing === "repository"
                  ? "Without Git, workers run one at a time in your project folder."
                  : "In your project folder, each worker's changes come back into the folder when the lead accepts them."}
              </span>
            ) : null}
          </>
        }
        info={
          <InfoPopover label="About delegating to workers">
            <ul>
              <li>Workers can edit files in their own worktrees within the task’s permissions.</li>
              <li>Independent steps can run in parallel.</li>
              <li>The lead reviews each result before Kith integrates it.</li>
            </ul>
          </InfoPopover>
        }
        control={
          <label className="switch" title="Delegate to worker agents">
            <input
              type="checkbox"
              aria-label="Delegate to worker agents"
              checked={multipleEnabled}
              disabled={locked || agents.length === 0}
              onChange={(event) => {
                const checked = event.target.checked;
                setAllowMultipleAgents(checked);
                if (checked && selectedWorkerIds.length === 0)
                  setWorkerAgentIds(agents.map((agent) => agent.id));
              }}
            />
            <span className="switch-track" aria-hidden="true">
              <span className="switch-thumb" />
            </span>
          </label>
        }
        changed={changed.workers}
        expandWhen={multipleEnabled}
        defaultOpen={multipleEnabled}
        summary={workersSummary(multipleEnabled, selectedWorkerIds.length)}
      >
        <fieldset className="task-form-fields stack" disabled={locked}>
          <small className="muted">
            {agents.length === 0
              ? "Needs an enabled agent in this project."
              : "Choose which agents the lead can assign work to, including its own agent."}
          </small>
          {multipleEnabled ? (
            <div className="exec-workers">
              <fieldset className="field field-group" aria-label="Worker agents">
                <span>Worker agents</span>
                <div className="chip-row">
                  {agents.map((agent) => {
                    const on = workerAgentIds.includes(agent.id);
                    return (
                      <button
                        type="button"
                        key={agent.id}
                        className={`chip ${on ? "chip-on" : ""}`}
                        aria-pressed={on}
                        onClick={() =>
                          setWorkerAgentIds((current) =>
                            on
                              ? current.filter((id) => id !== agent.id)
                              : [...new Set([...current, agent.id])],
                          )
                        }
                      >
                        {on ? "✓ " : ""}
                        {agent.runtime === "opencode"
                          ? leadOptionLabel(agent, agents, state.profiles, state.inventory)
                          : agent.name}
                        {agent.id === agentId ? " (lead)" : ""}
                      </button>
                    );
                  })}
                </div>
              </fieldset>
              <WorkerModelRows
                profiles={state.profiles}
                modelAccess={state.modelAccess}
                workers={agents.filter((agent) => selectedWorkerIds.includes(agent.id))}
                leadId={agentId}
                leadSelection={selection}
                inventory={inventory}
                globalDefaults={state.globalDefaults}
                value={state.workerModels}
                onChange={state.setWorkerModels}
                disabled={locked}
              />
            </div>
          ) : null}
        </fieldset>
      </OptionRow>
      {liveFallback ? (
        <LiveAgentFallback
          live={liveFallback}
          agents={agents}
          modelOf={(agent) => taskModelOf(agent, modelContext).label}
        />
      ) : (
        <AgentFallbackOption
          value={agentFallback}
          agents={agents}
          heldAgentIds={heldAgents}
          onChange={setAgentFallback}
          disabled={locked}
          modelOf={(agent) => taskModelOf(agent, modelContext).label}
        />
      )}
      <OptionRow
        title="Helper agents"
        description="Look things up and report back. Their access is read-only."
        info={<HelperInfo maxAtOnce={advanced.maxHelperAgents} />}
        control={
          <HelperSwitch
            enabled={helpersEnabled}
            disabled={locked}
            onChange={(on) => {
              setHelpersEnabled(on);
              if (on && !helperRows.length) setHelperRows([selection]);
            }}
          />
        }
        changed={changed.helpers}
        defaultOpen={helpersEnabled}
        summary={helperRowSummary(helpersEnabled, helperRows, (row) =>
          helperShortLabel(row, helperRows),
        )}
      >
        <fieldset className="task-form-fields" disabled={locked}>
          <TaskHelperCard
            enabled={helpersEnabled}
            rows={helperRows}
            onChange={setHelperRows}
            inventory={inventory}
            enabledRuntimes={enabledRuntimes}
            newRow={selection}
            onReset={() => {
              setHelperRows(project?.helperAgents ?? []);
              setHelpersEnabled(project?.helpersEnabled ?? false);
            }}
          />
        </fieldset>
      </OptionRow>
      <fieldset className="task-form-fields stack" disabled={locked}>
        <OptionRow
          title="Skills"
          changed={changed.skills}
          summary={skillsSummary(selectedSkillIds.length)}
        >
          <p className="muted small">
            Add reusable instructions and tools for the agent. Project defaults are preselected.
          </p>
          {availableSkills.length === 0 ? (
            <p className="empty">
              This project has no skills yet.{" "}
              {project ? (
                <button
                  type="button"
                  className="link"
                  onClick={() => onNavigate({ name: "project", id: project.id, tab: "skills" })}
                >
                  Create one in the project's Skills tab →
                </button>
              ) : null}
            </p>
          ) : (
            <SkillPicker
              skills={availableSkills}
              chosen={selectedSkillIds}
              onChange={setSelectedSkillIds}
              className="skill-list"
              row={(skill, checked, toggle) => (
                <label className="skill-row" key={skill.id}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(event) => toggle(event.target.checked)}
                  />
                  <span>
                    <strong>{skill.name}</strong>{" "}
                    <span
                      className={`badge ${skill.scope === "project" ? "badge-info" : "badge-muted"}`}
                    >
                      {skill.scope}
                    </span>
                    <span className="muted"> — {skill.description}</span>
                  </span>
                </label>
              )}
            />
          )}
          {edit?.skillsDetails}
        </OptionRow>
        <OptionRow
          title="Advanced settings"
          changed={changed.advanced}
          summary={advancedSummary(advanced)}
        >
          <TaskAdvancedSettings values={advanced} onChange={setAdvanced} tag={advancedTag} />
        </OptionRow>
      </fieldset>
    </section>
  );
}

function AgentFallbackOption({
  value,
  agents,
  heldAgentIds,
  disabled,
  onChange,
  modelOf,
}: {
  value: WorkerFallbackValue;
  agents: NewTaskState["agents"];
  heldAgentIds: Map<string, string>;
  disabled: boolean;
  onChange: (value: WorkerFallbackValue) => void;
  /** The model and thinking this task runs the agent with ("GPT-6-Luna · Medium"). */
  modelOf: (agent: NewTaskState["agents"][number]) => string;
}) {
  // Each agent named with what it would run as, so you know what you fall back to.
  const labels = agents.map((agent) => ({
    id: agent.id,
    label: `${agentFullLabel(agent)} · ${modelOf(agent)}`,
  }));
  return (
    <OptionRow
      title="Agent fallback"
      description="Switch the lead or worker when its login runs out."
      summary={value.enabled ? "On" : "Off"}
      changed={false}
      expandWhen={value.enabled}
      defaultOpen={value.enabled}
      control={
        <AgentFallbackSwitch
          checked={value.enabled}
          disabled={disabled}
          onChange={(enabled) =>
            onChange({
              enabled,
              order: value.order.filter((id) => labels.some((agent) => agent.id === id)),
            })
          }
        />
      }
    >
      {value.enabled ? (
        <WorkerFallbackSetting
          value={value}
          workers={labels}
          heldAgentIds={heldAgentIds}
          onChange={onChange}
          disabled={disabled}
          showToggle={false}
        />
      ) : null}
    </OptionRow>
  );
}

/** Save the live fallback preference and show agents whose logins are held. */
function LiveAgentFallback({
  live,
  agents,
  modelOf,
}: {
  live: NonNullable<NonNullable<NewTaskState["edit"]>["liveFallback"]>;
  agents: NewTaskState["agents"];
  modelOf: (agent: NewTaskState["agents"][number]) => string;
}) {
  const [value, setValue] = useState(live.value);
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<string | null>(null);
  const held = useHeldAgents(agents);
  const change = async (next: { enabled: boolean; order: string[] }) => {
    const before = value;
    setValue(next);
    setStatus("saving");
    setError(null);
    try {
      await api.changeAgentFallback(live.taskId, next);
      setStatus("saved");
      await live.onChanged();
    } catch (cause) {
      setValue(before);
      setStatus("idle");
      setError(errorMessage(cause));
    }
  };
  return (
    <div className="stack">
      <AgentFallbackOption
        value={value}
        agents={agents}
        heldAgentIds={held}
        onChange={(next) => void change(next)}
        disabled={status === "saving"}
        modelOf={modelOf}
      />
      <span className="small muted" role="status" aria-live="polite">
        {status === "saved" ? "✓ Saved" : null}
      </span>
      {error ? <small className="warn-text">{error}</small> : null}
    </div>
  );
}
