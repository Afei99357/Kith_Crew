import type {
  PageAccess,
  PageAccessEntry,
  PageAttachment,
  PageSettings,
  PageWebsitesMode,
  Skill,
} from "@kith/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api, type PageDetail, type PageOptions } from "../api.js";
import { SkillPicker } from "../components/SkillPicker.js";
import {
  NEXT_TURN_NOTE,
  type PageAccessTarget,
  PageFoldersSection,
  PageWebsitesSection,
} from "./PageAccess.js";
import { PageAttachmentCards } from "./PageAttachments.js";
import { addPath, MAX_PATH_LENGTH } from "./PageNew.js";
import { agentLine } from "./pageAgent.js";

/** Said after a change in the panel is saved. */
export const SAVED_NOTE = "Saved · applies from the agent's next turn";

/** What the panel's controls do; each resolves true when the change was saved. */
export interface PageSettingsActions {
  setWebsites(mode: PageWebsitesMode): Promise<boolean>;
  removeAccess(entry: PageAccessEntry): Promise<boolean>;
  addFolder(path: string): Promise<boolean>;
  removeFolder(path: string): Promise<boolean>;
  setSkills(ids: string[]): Promise<boolean>;
  setPointAt(paths: string[]): Promise<boolean>;
  openRules(projectId: string | null): void;
  openProject(projectId: string): void;
  openTask?(taskId: string): void;
}

/** The skills the panel ticks: the page's ids, or (made before ids were kept) its copies' names. */
export function chosenSkillIds(settings: PageSettings, list: Skill[]): string[] {
  if (settings.skillIds !== null) return settings.skillIds;
  return list.filter((skill) => settings.skillNames.includes(skill.name)).map((s) => s.id);
}

/** The header button: `⚙ Page settings`, with a dot while a website or folder question waits. */
export function PageSettingsButton({
  open,
  waiting,
  onToggle,
  buttonRef,
}: {
  open: boolean;
  waiting: boolean;
  onToggle(): void;
  buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      ref={buttonRef}
      className="page-settings-button"
      aria-expanded={open}
      aria-controls="page-settings-panel"
      aria-label={`Page settings${waiting ? " (a question waits for you)" : ""}`}
      onClick={onToggle}
    >
      ⚙ Page settings
      {waiting ? <span className="page-access-dot" aria-hidden="true" /> : null}
    </button>
  );
}

/** A section of the drawer to show: each new request (`n`) scrolls to it and focuses it again. */
export interface PageSettingsFocus {
  section: PageAccessTarget;
  n: number;
}

/** The id of a drawer section the permissions line opens at. */
export const settingsSectionId = (section: PageAccessTarget) => `page-settings-${section}`;

/**
 * The page settings drawer over the page frame: Esc or ✕ closes it; focus moves to it when it
 * opens (the caller gives it back to the header button), or to the section asked for.
 */
export function PageSettingsDrawer({
  onClose,
  focus = null,
  children,
}: {
  onClose(): void;
  focus?: PageSettingsFocus | null;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const section = focus
      ? ref.current?.querySelector<HTMLElement>(`#${settingsSectionId(focus.section)}`)
      : null;
    if (section) {
      section.focus({ preventScroll: true });
      section.scrollIntoView({ block: "start" });
      return;
    }
    ref.current?.querySelector<HTMLElement>(".page-settings-close")?.focus();
  }, [focus]);
  // Not modal: no focus trap, the page and its Chat stay usable. Esc closes it while focus is in
  // it (not while typing in the Chat, not from the folder picker it opened).
  return (
    <aside
      id="page-settings-panel"
      ref={ref}
      className="page-settings-drawer"
      aria-labelledby="page-settings-title"
      onKeyDown={closeOnEscape(onClose)}
    >
      <div className="page-settings-head">
        <h2 id="page-settings-title">Page settings</h2>
        <button
          type="button"
          className="ghost page-settings-close"
          aria-label="Close page settings"
          onClick={onClose}
        >
          ✕
        </button>
      </div>
      {children}
    </aside>
  );
}

/** The drawer's key handler: Esc closes it. */
export function closeOnEscape(
  onClose: () => void,
): (event: { key: string; target: unknown; defaultPrevented?: boolean }) => void {
  return (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    // Esc in a window opened from the drawer (the folder picker) closes that window only.
    const target = event.target as { closest?: (selector: string) => unknown } | null;
    if (target?.closest?.(".modal-backdrop")) return;
    onClose();
  };
}

/** The panel's sections, from the page's data (the state lives in `PageSettingsPanel`). */
export function PageSettingsView({
  detail,
  options,
  skills,
  saved,
  busy,
  actions,
}: {
  detail: PageDetail;
  options: PageOptions | null;
  /** The skills the page may use (null: loading; "failed": could not be loaded). */
  skills: Skill[] | null | "failed";
  saved: boolean;
  busy?: boolean;
  actions: PageSettingsActions;
}) {
  const { page } = detail;
  const settings = detail.settings;
  const taskPage = page.taskId !== null;
  const running = page.status === "working";
  const access: PageAccess | undefined = detail.access;
  return (
    <div className="page-settings stack">
      {saved ? (
        <p className="page-settings-saved small" role="status">
          {SAVED_NOTE}
        </p>
      ) : null}
      <section className="page-settings-section" aria-labelledby="page-settings-about">
        <h3 id="page-settings-about">About</h3>
        <dl className="page-settings-facts">
          <dt>Project</dt>
          <dd>
            {page.projectId === null ? (
              "No project"
            ) : settings?.projectMissing ? (
              "From a deleted project"
            ) : (
              <button
                type="button"
                className="link"
                onClick={() => actions.openProject(page.projectId!)}
              >
                {settings?.projectName ?? "Project"}
              </button>
            )}
          </dd>
          <dt>Created</dt>
          <dd>
            <time dateTime={page.createdAt}>{new Date(page.createdAt).toLocaleDateString()}</time>
          </dd>
          <dt>Made by</dt>
          <dd>
            {!taskPage ? (
              "This page's Chat"
            ) : page.taskDeleted || page.taskTitle === null ? (
              "A task that was deleted"
            ) : actions.openTask ? (
              <button
                type="button"
                className="link"
                onClick={() => actions.openTask?.(page.taskId!)}
              >
                Task {page.taskTitle}
              </button>
            ) : (
              `Task ${page.taskTitle}`
            )}
          </dd>
        </dl>
      </section>

      {taskPage ? null : (
        <>
          <section className="page-settings-section" aria-labelledby="page-settings-agent">
            <h3 id="page-settings-agent">Agent</h3>
            <p>
              {agentLine(options, {
                runtime: page.runtime,
                model: page.model,
                reasoning: page.reasoning,
              }).join(" · ")}
            </p>
            <p className="muted small">Change below the Chat box.</p>
          </section>

          <section className="page-settings-section" aria-labelledby="page-settings-skills">
            <h3 id="page-settings-skills">Skills</h3>
            {skills === null ? (
              <p className="muted small">Loading skills…</p>
            ) : skills === "failed" ? (
              <p className="muted small">
                Skills could not be loaded. The page has:{" "}
                {settings?.skillNames.join(", ") || "none"}.
              </p>
            ) : settings ? (
              <SkillPicker
                skills={skills}
                chosen={chosenSkillIds(settings, skills)}
                onChange={(ids) => void actions.setSkills(ids)}
                className="pages-skill-list"
                row={(skill, checked, toggle) => (
                  <label className="pages-skill" key={skill.id} title={skill.description}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={(event) => toggle(event.target.checked)}
                    />
                    <code>{skill.name}</code>
                    {skill.builtIn ? <span className="pages-hint">built-in</span> : null}
                  </label>
                )}
              />
            ) : null}
            <p className="muted small">{NEXT_TURN_NOTE}</p>
          </section>

          <section
            id={settingsSectionId("folders")}
            className="page-settings-section"
            aria-label="Folders"
            tabIndex={-1}
          >
            {access ? (
              <PageFoldersSection
                projectFolder={detail.projectFolder ?? null}
                folders={detail.folders}
                denied={access.foldersDenied}
                running={running}
                busy={busy}
                actions={{
                  add: (path) => void actions.addFolder(path),
                  remove: (path) => void actions.removeFolder(path),
                  removeDenied: (path) =>
                    void actions.removeAccess({ kind: "folder", value: path, action: "deny" }),
                }}
              >
                {settings ? (
                  <LookHereFirst
                    paths={settings.pointAt}
                    busy={busy}
                    onChange={(paths) => void actions.setPointAt(paths)}
                  />
                ) : null}
              </PageFoldersSection>
            ) : null}
          </section>

          {access ? (
            <section
              id={settingsSectionId("websites")}
              className="page-settings-section"
              aria-label="Websites"
              tabIndex={-1}
            >
              <PageWebsitesSection
                access={access}
                hasProject={page.projectId !== null}
                running={running}
                busy={busy}
                actions={{
                  setMode: (mode) => void actions.setWebsites(mode),
                  remove: (entry) => void actions.removeAccess(entry),
                  openRules: () => actions.openRules(page.projectId),
                }}
              />
            </section>
          ) : null}
        </>
      )}

      <section className="page-settings-section" aria-labelledby="page-settings-files">
        <h3 id="page-settings-files">Files attached</h3>
        {settings?.attachments.length ? (
          <PageAttachmentCards
            pageId={page.id}
            items={settings.attachments as unknown as PageAttachment[]}
          />
        ) : (
          <p className="muted small">None.</p>
        )}
      </section>
    </div>
  );
}

/** "Look here first": paths in the project the agent reads first, edited as on New page. */
export function LookHereFirst({
  paths,
  busy,
  onChange,
}: {
  paths: string[];
  busy?: boolean;
  onChange(paths: string[]): void;
}) {
  const [input, setInput] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const add = () => {
    const next = addPath(paths, input);
    setProblem(next.problem);
    if (next.problem || next.list === paths) return;
    setInput("");
    onChange(next.list);
  };
  return (
    <div className="page-settings-point">
      <h4 className="small">Look here first</h4>
      <p className="pages-hint">Paths in the project it reads before anything else; not a limit.</p>
      {paths.length ? (
        <div className="chip-row pages-point-chips">
          {paths.map((path) => (
            <span className="chip pages-chip" key={path}>
              {path}
              <button
                type="button"
                className="chip-remove"
                aria-label={`Remove ${path}`}
                disabled={busy}
                onClick={() => onChange(paths.filter((entry) => entry !== path))}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div className="row pages-point-add">
        <input
          aria-label="Add a path to look at first"
          value={input}
          maxLength={MAX_PATH_LENGTH}
          placeholder="data/labels.csv, then Enter"
          spellCheck={false}
          disabled={busy}
          onChange={(event) => {
            setInput(event.target.value);
            setProblem(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
        />
        <button
          type="button"
          className="small"
          aria-label="Add path"
          disabled={busy || !input.trim()}
          onClick={add}
        >
          +
        </button>
      </div>
      {problem ? <p className="pages-hint pages-problem">{problem}</p> : null}
    </div>
  );
}

/** The panel with its state: the skills list (read when it opens) and the Saved note. */
export function PageSettingsPanel({
  detail,
  options,
  busy,
  actions,
  onClose,
  focus = null,
}: {
  detail: PageDetail;
  options: PageOptions | null;
  busy?: boolean;
  actions: PageSettingsActions;
  onClose(): void;
  /** The section to show (from the permissions line); null opens at the top. */
  focus?: PageSettingsFocus | null;
}) {
  const [skills, setSkills] = useState<Skill[] | null | "failed">(null);
  const [saved, setSaved] = useState(false);
  const { projectId, taskId } = detail.page;
  const missing = detail.settings?.projectMissing === true;
  useEffect(() => {
    if (taskId !== null) return;
    let live = true;
    const load = projectId !== null && !missing ? api.projectSkills(projectId) : api.skills();
    load.then(
      (result) => live && setSkills(result.skills),
      () => live && setSkills("failed"),
    );
    return () => {
      live = false;
    };
  }, [projectId, taskId, missing]);
  const saving =
    <A extends unknown[]>(fn: (...args: A) => Promise<boolean>) =>
    async (...args: A) => {
      setSaved(false);
      const ok = await fn(...args);
      setSaved(ok);
      return ok;
    };
  const tracked: PageSettingsActions = {
    ...actions,
    setWebsites: saving(actions.setWebsites),
    removeAccess: saving(actions.removeAccess),
    addFolder: saving(actions.addFolder),
    removeFolder: saving(actions.removeFolder),
    setSkills: saving(actions.setSkills),
    setPointAt: saving(actions.setPointAt),
  };
  return (
    <PageSettingsDrawer onClose={onClose} focus={focus}>
      <PageSettingsView
        detail={detail}
        options={options}
        skills={skills}
        saved={saved}
        busy={busy}
        actions={tracked}
      />
    </PageSettingsDrawer>
  );
}
