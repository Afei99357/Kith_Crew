import {
  type CreatePageInput,
  formatContextTokens,
  PAGE_RUNTIMES,
  type PageRuntime,
  type Project,
  runtimeProviderInfo,
  type Skill,
  SMALL_CONTEXT_TOKENS,
} from "@kith/contracts";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, type PageOptions } from "../api.js";
import { SkillPicker } from "../components/SkillPicker.js";
import { DirectoryPicker } from "../DirectoryPicker.js";
import {
  createPageDraftSession,
  hasPageDraftContent,
  type PageDraft,
  type PageDraftSession,
  pageDraftTitle,
  readPageDraft,
} from "../pageDraft.js";
import { reasoningLabel } from "../reasoning.js";
import type { PageProps } from "../types.js";
import { ErrorText, Modal } from "../ui.js";
import { droppedFiles, isImage, PageAttachmentDrop, usePageUploads } from "./PageAttachments.js";
import { offeredChoice } from "./pageAgent.js";
import { pageDefaultIds } from "./Skills.js";

/** "Codex, Claude Code, OpenCode or pi": the agents that can make pages. */
const PAGE_AGENT_NAMES = (() => {
  const labels = PAGE_RUNTIMES.map((runtime) => runtimeProviderInfo(runtime).label);
  return `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}`;
})();

/** How many folders, and how many "Point it at" paths, a page may have. */
const MAX_PATHS = 20;
/** The longest request and "Point it at" path the server accepts. */
export const MAX_REQUEST_LENGTH = 20000;
export const MAX_PATH_LENGTH = 4096;

/** Adds a typed path once (trimmed), up to 20 paths of at most 4096 characters each. */
export function addPath(list: string[], raw: string): { list: string[]; problem: string | null } {
  const path = raw.trim();
  if (!path || list.includes(path)) return { list, problem: null };
  if (path.length > MAX_PATH_LENGTH)
    return { list, problem: `A path can be at most ${MAX_PATH_LENGTH} characters.` };
  if (list.length >= MAX_PATHS) return { list, problem: `At most ${MAX_PATHS} paths.` };
  return { list: [...list, path], problem: null };
}

/** A request can be sent: something typed, within the server's limit. */
export function requestReady(request: string): boolean {
  const text = request.trim();
  return text.length > 0 && text.length <= MAX_REQUEST_LENGTH;
}

/** The ideas under the request box; choosing one fills the request. */
const EXAMPLES: string[] = [
  "Plan a migration from SQLite to Postgres with rollback steps",
  "Compare 3 ways to deploy this model, weighted by cost and latency",
  "Chart runs/metrics.jsonl: loss per trial, with a table I can sort",
  "Draw how a request flows through the server, click a box for details",
  "Summarise what last week’s tasks changed and what’s still open",
  "Explain QLoRA to my teammate with one interactive example",
];

/** What the page agent may read on this machine: the project folder, then each added folder. */
export function readableLine(project: Project | null | undefined, folders: string[]): string {
  const paths = [...(project ? [project.canonicalPath] : []), ...folders];
  return `Kith can read: ${paths.length ? paths.join(", ") : "nothing on this machine"}`;
}

/** Makes the page, then drops the draft; a page that could not be made keeps its draft. */
export async function submitNewPage(
  onCreate: (input: CreatePageInput) => Promise<void>,
  input: CreatePageInput,
  session: Pick<PageDraftSession, "clear">,
): Promise<void> {
  await onCreate(input);
  session.clear();
}

export function PageNewForm({
  projects,
  options: givenOptions,
  projectId,
  request: initialRequest = "",
  initialFolders = [],
  skills: initialSkills = null,
  loadSkills,
  loadOptions,
  onCreate,
  onBack,
  draft,
  onDiscardDraft,
}: {
  projects: Project[];
  /** Null while the agents load. */
  options: PageOptions | null;
  /** Preselects this project; otherwise No project. */
  projectId?: string;
  request?: string;
  initialFolders?: string[];
  /** The skills offered before `loadSkills` answers. */
  skills?: Skill[] | null;
  /** The skills a page of this project (or of no project) may use. Must be a stable function. */
  loadSkills?: (projectId: string | null) => Promise<Skill[]>;
  /**
   * The agents a page of this project (or of no project) may use, in place of `options`. Must be a
   * stable function.
   */
  loadOptions?: (projectId: string | null) => Promise<PageOptions>;
  onCreate: (input: CreatePageInput) => Promise<void>;
  /** Back to the Pages list. */
  onBack: () => void;
  /** The unfinished draft this form resumes: its fields replace the others above. */
  draft?: PageDraft | undefined;
  /** Shows Discard draft while the form holds a draft; called once it is cleared. */
  onDiscardDraft?: () => void;
}) {
  const [request, setRequest] = useState(draft?.request ?? initialRequest);
  const [selectedProject, setSelectedProject] = useState(draft?.projectId ?? projectId ?? "");
  const [folders, setFolders] = useState<string[]>(draft?.folders ?? initialFolders);
  const [pointAt, setPointAt] = useState<string[]>(draft?.pointAt ?? []);
  const [pointInput, setPointInput] = useState(draft?.pointInput ?? "");
  const [pointProblem, setPointProblem] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [runtime, setRuntime] = useState<PageRuntime | null>(draft?.runtime ?? null);
  const [model, setModel] = useState<string | null>(draft?.model ?? null);
  // Undefined until the user picks a level: the level a new task gets (see agentDefaults).
  const [reasoning, setReasoning] = useState<string | null | undefined>(draft?.reasoning);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [skillList, setSkillList] = useState<Skill[] | null>(initialSkills);
  // Null: the defaults (the project's page skills, else the built-in ones) until the user ticks.
  const [tickedSkills, setTickedSkills] = useState<string[] | null>(draft?.tickedSkills ?? null);
  const [skillsFailed, setSkillsFailed] = useState(false);
  // Files for the request, uploaded before the page exists.
  const uploads = usePageUploads(null, draft?.attachments);
  const [discarding, setDiscarding] = useState(false);

  // Everything on the form is kept as the page draft, as the New task form keeps its draft.
  const [session] = useState(() => createPageDraftSession(Boolean(draft)));
  const current: PageDraft = {
    request,
    projectId: selectedProject,
    folders,
    pointAt,
    pointInput,
    runtime,
    model,
    ...(reasoning === undefined ? {} : { reasoning }),
    tickedSkills,
    attachments: uploads.items,
  };
  useEffect(() => session.sync(current));
  const holdsDraft = session.owns() || hasPageDraftContent(current);

  const project = projects.find((entry) => entry.id === selectedProject) ?? null;
  // A stored project that no longer exists reads as No project.
  const projectsLoaded = projects.length > 0;
  useEffect(() => {
    if (projectsLoaded && selectedProject && !project) setSelectedProject("");
  }, [projectsLoaded, selectedProject, project]);
  // Another project offers other skills and other defaults.
  const skillScope = project?.id ?? null;
  // The providers and models of the chosen project (Settings → Providers, and the project's own).
  const [loadedOptions, setLoadedOptions] = useState<PageOptions | null>(null);
  useEffect(() => {
    if (!loadOptions) return;
    let live = true;
    loadOptions(skillScope)
      .then((next) => {
        if (live) setLoadedOptions(next);
      })
      .catch((caught) => {
        if (!live) return;
        setError(errorMessage(caught));
        setLoadedOptions({ pagesOrigin: "", agents: [] });
      });
    return () => {
      live = false;
    };
  }, [loadOptions, skillScope]);
  const options = loadOptions ? loadedOptions : givenOptions;
  const agents = (options?.agents ?? []).filter((agent) => PAGE_RUNTIMES.includes(agent.runtime));
  // Until the user picks one, and when the project's options no longer offer the pick: the
  // provider's default model in Settings → Providers and the level a new task gets.
  const choice = offeredChoice(agents, { runtime, model, reasoning });
  const agent = agents.find((entry) => entry.runtime === choice?.runtime) ?? agents[0] ?? null;
  const modelOption = agent?.models.find((entry) => entry.id === choice?.model) ?? null;
  const levels = modelOption?.reasoning ?? [];
  const effort = choice?.reasoning ?? null;
  // The skills ticked in a resumed draft belong to its project's list.
  const tickedScope = useRef<string | null | undefined>(
    draft ? draft.projectId || null : undefined,
  );
  useEffect(() => {
    if (!loadSkills) return;
    let live = true;
    if (tickedScope.current !== skillScope) setTickedSkills(null);
    tickedScope.current = skillScope;
    // Not offered until this project's list is in: until then the server picks the defaults.
    setSkillList(null);
    setSkillsFailed(false);
    loadSkills(skillScope)
      .then((list) => {
        if (live) setSkillList(list);
      })
      .catch((caught) => {
        if (!live) return;
        // The list stays unknown: the page gets the server's defaults.
        setSkillList(null);
        setSkillsFailed(true);
        setError(errorMessage(caught));
      });
    return () => {
      live = false;
    };
  }, [loadSkills, skillScope]);
  const skillsState = skillsRow(
    skillList,
    skillsFailed,
    project?.pageSkillIds ?? null,
    tickedSkills,
  );
  const chosenSkills = "skills" in skillsState ? skillsState.ticked : [];
  // What is still typed in "Point it at" goes with the page too.
  const pending = addPath(pointAt, pointInput);
  const canCreate =
    requestReady(request) &&
    agent !== null &&
    modelOption !== null &&
    pending.problem === null &&
    uploads.uploading === null &&
    !busy;
  const blindToImages = modelOption !== null && !modelOption.images && uploads.items.some(isImage);

  const addFolder = (path: string) => {
    setPicking(false);
    setFolders((current) =>
      current.includes(path) || current.length >= MAX_PATHS ? current : [...current, path],
    );
  };
  const addPointAt = () => {
    setPointProblem(pending.problem);
    if (pending.problem) return;
    setPointAt(pending.list);
    setPointInput("");
  };

  const create = async () => {
    if (!canCreate || !agent || !modelOption) return;
    setBusy(true);
    setError(null);
    try {
      await submitNewPage(
        onCreate,
        {
          request: request.trim(),
          projectId: project?.id ?? null,
          folders,
          pointAt: pending.list,
          runtime: agent.runtime,
          model: modelOption.id,
          reasoning: effort && levels.includes(effort) ? effort : null,
          ...(uploads.items.length ? { attachmentIds: uploads.items.map((file) => file.id) } : {}),
          // Until the list loads, the server picks the same defaults.
          ...(skillList ? { skillIds: chosenSkills } : {}),
        },
        session,
      );
    } catch (caught) {
      setError(errorMessage(caught));
      setBusy(false);
    }
  };

  return (
    <div className="pages-create">
      <div className="breadcrumb pages-crumb">
        <button type="button" className="link crumb-link" onClick={onBack}>
          ← Pages
        </button>
      </div>
      <header className="pages-newhead">
        <div className="pages-eyebrow">PAGES / CREATE</div>
        <h1>Create a page</h1>
        <p className="muted">
          Turn an idea, project or data into a page you can explore and refine.
        </p>
      </header>
      <div className="pages-creation-layout">
        <div className="pages-creation-main">
          <h2>What would you like to create?</h2>
          <div
            className="pages-composer"
            onPaste={(event) => {
              const files = droppedFiles(event.clipboardData);
              if (!files.length || busy) return;
              event.preventDefault();
              uploads.add(files);
            }}
          >
            <textarea
              className="pages-bigask"
              aria-label="What would you like to create?"
              placeholder="Describe the page: what it should show, and what you want to decide or understand with it."
              value={request}
              maxLength={MAX_REQUEST_LENGTH}
              onChange={(event) => setRequest(event.target.value)}
            />
            <PageAttachmentDrop uploads={uploads} disabled={busy} />
            {blindToImages && modelOption ? (
              <div className="pages-hint">
                {modelOption.label} can’t see images: it gets them as files.
              </div>
            ) : null}
            <div className="pages-create-actions">
              <div className="pages-readable">
                <span className="muted">{readableLine(project, folders)}</span>
                <span className="pages-hint">
                  🔒 Secret files (<code>.env</code>, keys) stay hidden. What the agent reads is
                  sent to its AI provider.
                </span>
              </div>
              <div className="row pages-create-buttons">
                {onDiscardDraft && holdsDraft ? (
                  <button
                    type="button"
                    className="ghost danger"
                    disabled={busy || uploads.uploading !== null}
                    onClick={() => setDiscarding(true)}
                  >
                    Discard draft
                  </button>
                ) : null}
                <button
                  type="button"
                  className="primary"
                  disabled={!canCreate}
                  onClick={() => void create()}
                >
                  {busy ? "Creating…" : "Create page →"}
                </button>
              </div>
            </div>
          </div>
          <ErrorText error={error} onDismiss={() => setError(null)} />
          <div className="pages-example-head">
            <h2>Start with an idea</h2>
            <span className="muted">Optional</span>
          </div>
          <div className="pages-examples">
            {EXAMPLES.map((example) => (
              <button
                type="button"
                key={example}
                className="pages-example"
                onClick={() => setRequest(example)}
              >
                {example}
              </button>
            ))}
          </div>
        </div>
        <aside className="pages-creation-settings">
          <h2>Page setup</h2>
          <div className="pages-box">
            <div className="pages-box-title">Context</div>
            <div className="pages-srcrow">
              <label className="muted" htmlFor="page-new-project">
                Project
              </label>
              <div>
                <select
                  id="page-new-project"
                  value={project ? selectedProject : ""}
                  onChange={(event) => setSelectedProject(event.target.value)}
                >
                  <option value="">No project</option>
                  {projects.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
                <div className="pages-hint">
                  {project ? (
                    <>
                      The whole project folder · <code>{project.canonicalPath}</code>
                    </>
                  ) : (
                    "The page lives in Kith, not in a repository."
                  )}
                </div>
              </div>
            </div>
            <div className="pages-srcrow">
              <span className="muted">Folders</span>
              <div>
                {folders.map((folder) => (
                  <div className="pages-folder" key={folder}>
                    <span aria-hidden="true">📁</span>
                    <code>{folder}</code>
                    <span className="pages-hint">read-only</span>
                    <button
                      type="button"
                      className="ghost small"
                      aria-label={`Remove ${folder}`}
                      onClick={() =>
                        setFolders((current) => current.filter((entry) => entry !== folder))
                      }
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="small"
                  disabled={folders.length >= MAX_PATHS}
                  onClick={() => setPicking(true)}
                >
                  + Add folder
                </button>
              </div>
            </div>
            <div className="pages-srcrow">
              <label className="muted" htmlFor="page-new-point">
                Point it at
              </label>
              <div>
                {pointAt.length ? (
                  <div className="chip-row pages-point-chips">
                    {pointAt.map((path) => (
                      <span className="chip pages-chip" key={path}>
                        {path}
                        <button
                          type="button"
                          className="chip-remove"
                          aria-label={`Remove ${path}`}
                          onClick={() =>
                            setPointAt((current) => current.filter((entry) => entry !== path))
                          }
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="row pages-point-add">
                  <input
                    id="page-new-point"
                    value={pointInput}
                    maxLength={MAX_PATH_LENGTH}
                    disabled={pointAt.length >= MAX_PATHS}
                    placeholder="data/labels.csv, then Enter"
                    spellCheck={false}
                    onChange={(event) => {
                      setPointInput(event.target.value);
                      setPointProblem(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addPointAt();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="small"
                    aria-label="Add path"
                    disabled={!pointInput.trim() || pointAt.length >= MAX_PATHS}
                    onClick={addPointAt}
                  >
                    +
                  </button>
                </div>
                {(pointProblem ?? pending.problem) ? (
                  <div className="pages-hint pages-problem">{pointProblem ?? pending.problem}</div>
                ) : null}
                <div className="pages-hint">
                  Optional. “Look here first”, not a limit: Kith can still read everything above.
                </div>
              </div>
            </div>
          </div>
          <div className="pages-box pages-skills">
            <div className="pages-box-title">Skills</div>
            {"message" in skillsState ? (
              <p className="muted small">{skillsState.message}</p>
            ) : (
              <SkillPicker
                skills={skillsState.skills}
                chosen={chosenSkills}
                onChange={setTickedSkills}
                className="pages-skill-list"
                row={(skill, checked, toggle) => (
                  <label className="pages-skill" key={skill.id} title={skill.description}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) => toggle(event.target.checked)}
                    />
                    <code>{skill.name}</code>
                    {skill.builtIn ? <span className="pages-hint">built-in</span> : null}
                  </label>
                )}
              />
            )}
            <div className="pages-hint">
              How-to guides the agent reads. Kith’s page rules always apply.
            </div>
          </div>
          <div className="pages-box pages-agent">
            <div className="pages-box-title">Agent</div>
            {options === null ? (
              <p className="muted small">Loading agents…</p>
            ) : agents.length === 0 ? (
              <p className="muted small">
                No agent can make pages yet. Set up {PAGE_AGENT_NAMES} in Settings → Providers.
              </p>
            ) : (
              <>
                <div className="pages-srcrow">
                  <label className="muted" htmlFor="page-new-agent">
                    Agent
                  </label>
                  <select
                    id="page-new-agent"
                    value={agent?.runtime ?? ""}
                    onChange={(event) => {
                      setRuntime(event.target.value as PageRuntime);
                      setModel(null);
                      setReasoning(undefined);
                    }}
                  >
                    {agents.map((entry) => (
                      <option key={entry.runtime} value={entry.runtime}>
                        {runtimeProviderInfo(entry.runtime).label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="pages-srcrow">
                  <label className="muted" htmlFor="page-new-model">
                    Model
                  </label>
                  <select
                    id="page-new-model"
                    value={modelOption?.id ?? ""}
                    onChange={(event) => {
                      setModel(event.target.value);
                      setReasoning(undefined);
                    }}
                  >
                    {agent?.models.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.label}
                      </option>
                    ))}
                  </select>
                  {modelOption?.contextWindow &&
                  modelOption.contextWindow < SMALL_CONTEXT_TOKENS ? (
                    <div className="pages-hint">
                      Small context ({formatContextTokens(modelOption.contextWindow)}): page work
                      may not fit.
                    </div>
                  ) : null}
                  {agent && agent.models.length === 0 ? (
                    <div className="pages-hint pages-problem">
                      No models available for {runtimeProviderInfo(agent.runtime).label}.
                    </div>
                  ) : null}
                </div>
                {levels.length ? (
                  <div className="pages-srcrow">
                    <label className="muted" htmlFor="page-new-reasoning">
                      Reasoning
                    </label>
                    <select
                      id="page-new-reasoning"
                      value={effort ?? ""}
                      onChange={(event) => setReasoning(event.target.value || null)}
                    >
                      <option value="">Model default</option>
                      {levels.map((level) => (
                        <option key={level} value={level}>
                          {reasoningLabel(level)}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
                <div className="pages-srcrow">
                  <span className="muted">Access</span>
                  <span>
                    Reads what is listed above · <b>writes only the page</b>
                  </span>
                </div>
              </>
            )}
          </div>
        </aside>
      </div>
      {discarding ? (
        <div className="task-draft-confirmation task-draft-discard">
          <Modal title="Discard this draft?" onClose={() => setDiscarding(false)} dismissible>
            <div className="stack">
              <strong>{pageDraftTitle(current)}</strong>
              <p className="muted">
                This clears the draft and opens a blank page. You can’t undo this.
              </p>
              <div className="row wrap end">
                <button type="button" className="ghost" onClick={() => setDiscarding(false)}>
                  Keep editing
                </button>
                <button
                  type="button"
                  className="danger-fill"
                  onClick={() => {
                    session.clear();
                    setDiscarding(false);
                    onDiscardDraft?.();
                  }}
                >
                  Discard draft
                </button>
              </div>
            </div>
          </Modal>
        </div>
      ) : null}
      {picking ? (
        <DirectoryPicker
          title="Add a folder the agent may read"
          selectLabel="Add this folder"
          onSelect={addFolder}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * What the create screen's Skills row shows: a line while the list is loading, could not be
 * loaded or is empty; else the skills offered, ticked as the user chose or, until they touch
 * one, as the defaults (the project's page skills that are offered, else the built-in ones).
 */
export function skillsRow(
  list: Skill[] | null,
  failed: boolean,
  projectDefaults: string[] | null,
  ticked: string[] | null,
): { message: string } | { skills: Skill[]; ticked: string[] } {
  if (list === null)
    return {
      message: failed
        ? "Skills could not be loaded: the page gets its default skills."
        : "Loading skills…",
    };
  if (list.length === 0) return { message: "No skills. Add them on the Skills page." };
  return {
    skills: list,
    ticked:
      ticked ??
      pageDefaultIds(projectDefaults, list).filter((id) => list.some((skill) => skill.id === id)),
  };
}

/** The skills a new page may use: the project's and the global ones, or the global ones. */
/** The agents a page of this project (or of no project) may use. */
function pageOptions(projectId: string | null): Promise<PageOptions> {
  return api.pageOptions(projectId);
}

async function pageSkills(projectId: string | null): Promise<Skill[]> {
  return (projectId ? await api.projectSkills(projectId) : await api.skills()).skills;
}

export function PageNewPage({
  data,
  navigate,
  projectId,
  request,
}: PageProps & { projectId?: string; request?: string }) {
  // The unfinished draft, when there is one: New page asked to resume or discard it first.
  const [draft] = useState(() => readPageDraft() ?? undefined);
  // A failed load of the agents shows in the form, with its other errors.
  return (
    <div className="stack">
      <PageNewForm
        draft={draft}
        onDiscardDraft={() =>
          navigate(projectId ? { name: "page-new", projectId } : { name: "page-new" })
        }
        projects={data.projects}
        options={null}
        loadOptions={pageOptions}
        loadSkills={pageSkills}
        projectId={projectId}
        request={request}
        onBack={() => navigate({ name: "pages" })}
        onCreate={async (input) => {
          const page = await api.createPage(input);
          navigate({ name: "page", id: page.id });
        }}
      />
    </div>
  );
}
