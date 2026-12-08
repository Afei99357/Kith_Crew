import { createHash, randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  HarnessError,
  type NeedItem,
  PAGE_RUNTIMES,
  type PageRuntime,
  type PageSummary,
  RuntimeSelectionSchema,
} from "@kith/contracts";
import { z } from "zod";
import { newId } from "../db/repositories.js";
import type { Logger } from "../logger.js";
import { attachmentVision } from "../services/session-attachments.js";
import { type SkillsService, TASK_PAGE_PREVIEWS } from "../services/skills-service.js";
import type { PageProblem } from "./page-check.js";
import { pageInstructions } from "./page-instructions.js";
import { drawLook, taskLookNote } from "./page-look.js";
import {
  PREVIEW_SECTION,
  PREVIEWS_PER_TURN,
  type PreviewReply,
  previewReply,
} from "./page-render-report.js";
import type { PageService, PendingSecret } from "./page-service.js";
import { readCandidate, uncheckedNote } from "./page-store.js";

/**
 * Pages made by a task's agents (M4). A task page is an ordinary page row with `task_id` (and
 * the step of the session that made it) and no page session: the task's lead or worker writes
 * `.kith/pages/<name>.html` in its own folder, Kith reads it there on the host and publishes it
 * through the same checks, versions and secret handling page sessions use.
 */

/** Where a task agent writes its pages, relative to its working folder. Kept out of Git. */
export const TASK_PAGES_DIR = join(".kith", "pages");
/** Kith's copies of the page skills for every task, in its data folder. */
export const TASK_PAGE_SKILLS_ROOT = "task-page-skills";
/**
 * Kith's copies of the project's page skills (each a folder with its references) for one task:
 * in Kith's data folder, written only by Kith, brought up to date on each `page_instructions`.
 * The task's sessions read it (their sandbox opens it read-only). A cache: removed when the task
 * ends (`TASK_ENDED`) or is removed, and made again if an ended task runs again.
 */
export function taskPageSkillsDir(dataDir: string, taskId: string): string {
  return join(dataDir, TASK_PAGE_SKILLS_ROOT, taskId);
}
/**
 * The statuses in which a task's work has ended (its page skill copies go): done, cancelled,
 * failed. Cancelled and failed can be queued again; their next session makes the folder again.
 */
export const TASK_ENDED: ReadonlySet<string> = new Set(["done", "cancelled", "failed"]);
/** A page file's name in `.kith/pages/` (without `.html`). */
export const TASK_PAGE_NAME = /^[a-z0-9-]{1,48}$/;
/** The one line about pages in an ordinary task prompt. */
export const TASK_PAGE_NOTE =
  "You can make a page (a self-contained HTML report, plan or chart) for a result worth showing: call page_instructions first.";

const SubmitSchema = z.object({
  pageId: z.string().min(1).max(100).optional(),
  name: z.string(),
  whatChanged: z.string().trim().min(1).max(200),
});

const PreviewSchema = z.object({
  name: z.string(),
  pageId: z.string().min(1).max(100).optional(),
  section: z.string().regex(PREVIEW_SECTION).optional(),
});

/** The session that calls a page command: its task, step and folder, and its agent. */
export interface TaskPageCaller {
  taskId: string;
  projectId: string;
  /** The step of the calling session; null for the lead's planning turn. */
  stepId: string | null;
  /** The folder the calling session runs in (its worktree). */
  sessionDir: string;
  /** The folder is the user's own project checkout (an in-place task). */
  inPlace?: boolean;
  runtime: string;
  model: string;
  reasoning: string | null;
}

/** What `submit_page` answers: the page and its new version, or what the agent must fix. */
export type TaskPageReply =
  | {
      ok: true;
      pageId: string;
      version: number;
      /** Rules 6 to 8 were not checked (no browser, or it failed), and `note` says why. */
      checked?: false;
      note?: string;
    }
  | { ok: false; problems: PageProblem[] };

/**
 * A page command sent through the task's command channel: `{"page_instructions":{}}`,
 * `{"preview_page":{"name":"…","section":"optional","pageId":"optional"}}` or
 * `{"submit_page":{"name":"…","whatChanged":"…","pageId":"optional"}}`; null for any other.
 */
export function pageCommandInput(
  input: unknown,
):
  | { kind: "instructions" }
  | { kind: "submit"; input: unknown }
  | { kind: "preview"; input: unknown }
  | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  if ("page_instructions" in value) return { kind: "instructions" };
  if ("submit_page" in value) return { kind: "submit", input: value.submit_page };
  if ("preview_page" in value) return { kind: "preview", input: value.preview_page };
  return null;
}

/** The key of a page file's preview count: one per task, folder and file. */
const previewKey = (caller: TaskPageCaller, name: string) =>
  `${caller.taskId}\0${caller.sessionDir}\0${name}`;

/** A version refused for what looks like a secret, waiting for the user's answer. In memory. */
interface Held {
  taskId: string;
  stepId: string | null;
  projectId: string;
  /** The file as Kith read it: what is saved if the user says the text is not a secret. */
  bytes: Buffer;
  whatChanged: string;
  /** No page row yet: the first submit of a new page. */
  newPage: boolean;
  name: string;
  runtime: PageRuntime;
  model: string;
  reasoning: string | null;
  at: string;
  /** Where and what kind (never the value). */
  problem: string;
  /** Its key in the failure count (and, for a new page, in the provisional ids). */
  key: string;
  /** Why rules 6 to 8 could not be checked before the hold: logged when Allow saves it. */
  unchecked: string | null;
}

export interface TaskPagesOptions {
  pages: PageService;
  skills: SkillsService;
  /**
   * Where the task is: "active" (not done, cancelled or failed), "ended", or "gone" (removed).
   * A submit is refused once the task has ended; one in flight when it ends is still saved (its
   * last page), unless the task is removed meanwhile. A preview whose render ends after the task
   * ended writes no pictures. Default: always active.
   */
  taskState?: (taskId: string) => TaskState;
  /** Adds a line to the task's Chat (the lead reads it on its next turn). */
  note: (taskId: string, text: string) => void;
  /** Records a fact on the task and tells its screens (its "needs you" changed). */
  changed: (taskId: string, kind: string, payload: Record<string, unknown>) => void;
  logger?: Logger;
}

/**
 * How long a new page's id is kept after its first version is saved: a submit can outlast the
 * agent's wait for the reply, so its retry without pageId must be the same page (the same file is
 * then a duplicate, a changed one the next version), not a second page.
 */
const PROVISIONAL_KEPT_MS = 10 * 60_000;
/** Where a task is, for its page commands (`TaskPagesOptions.taskState`). */
export type TaskState = "active" | "ended" | "gone";
/** What a submit answers once its task has ended, or when it was removed during the render. */
const TASK_ENDED_MESSAGE = "The task has ended.";
const TASK_GONE_MESSAGE = "The task was removed.";

const refuse = (message: string): TaskPageReply => ({
  ok: false,
  problems: [{ rule: "candidate", message, section: null }],
});

/**
 * Pages rows keep one of the page agents (the task's own when it is one); a task page has none of
 * its own (no session).
 */
function pageRuntime(runtime: string): PageRuntime {
  return (PAGE_RUNTIMES as readonly string[]).includes(runtime)
    ? (runtime as PageRuntime)
    : "codex";
}

export class TaskPages {
  readonly pages: PageService;
  private readonly skills: SkillsService;
  private readonly note: TaskPagesOptions["note"];
  private readonly changed: TaskPagesOptions["changed"];
  private readonly logger: Logger | undefined;
  private readonly taskState: (taskId: string) => TaskState;
  /** Failed submits in a row, by task and page (or new page file). */
  private readonly failures = new Map<string, number>();
  /**
   * The id a new page gets, by task and page file: until its first version is saved, and for
   * `PROVISIONAL_KEPT_MS` after (`until`, from Date.now(); null while not yet saved).
   */
  private readonly provisional = new Map<string, { id: string; until: number | null }>();
  /** Versions waiting for the user's answer about a secret, by page id. */
  private readonly held = new Map<string, Held>();
  /** Previews of a page file since its last successful submit (`previewKey`). */
  private readonly previews = new Map<string, number>();

  constructor(options: TaskPagesOptions) {
    this.pages = options.pages;
    this.skills = options.skills;
    this.note = options.note;
    this.changed = options.changed;
    this.logger = options.logger;
    this.taskState = options.taskState ?? (() => "active");
  }

  /**
   * `page_instructions`: the page rules page sessions get, the project's page
   * skills as text, the libraries, and how to submit. `.kith/` is kept out of Git first; the page
   * skills are copied, with their references, into Kith's folder for the task
   * (`taskPageSkillsDir`), which the task's sessions can read.
   */
  async instructions(
    task: { id: string; projectId: string },
    sessionDir: string,
    inPlace = false,
  ): Promise<string> {
    await this.keepOutOfGit(sessionDir, inPlace);
    return this.pageInstructionsFor(task, sessionDir, this.copyPageSkills(task));
  }

  /** Kith's folder of page skill copies for a task. */
  skillCopiesDir(taskId: string): string {
    return taskPageSkillsDir(this.pages.config.dataDir, taskId);
  }

  /**
   * Copies the project's page skills into the task's folder of copies, replacing what was there.
   * Answers each skill's folder, or null where the copy failed; never throws (a skill missing
   * from the answer gets the "unavailable" note).
   */
  private copyPageSkills(task: { id: string; projectId: string }): Map<string, string | null> {
    try {
      return this.skills.copyPageSkills(task.projectId, this.skillCopiesDir(task.id));
    } catch {
      return new Map();
    }
  }

  /** Removes the task's page skill copies, preview pictures and new pages' ids (it ended or was removed). */
  removeSkillCopies(taskId: string): void {
    this.forgetPreviews(`${taskId}\0`);
    // Its new pages' ids too: it submits no more.
    for (const key of this.provisional.keys())
      if (key.startsWith(`${taskId}\0`)) this.provisional.delete(key);
    try {
      rmSync(this.skillCopiesDir(taskId), { recursive: true, force: true });
    } catch {
      // tried again by the sweep at the next start
    }
  }

  /**
   * At start: removes the copies of every task `keep` turns down (one that ended or no longer
   * exists), including copies a session made again after its task ended.
   */
  sweepSkillCopies(keep: (taskId: string) => boolean): void {
    const root = join(this.pages.config.dataDir, TASK_PAGE_SKILLS_ROOT);
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const name of names) if (!keep(name)) this.removeSkillCopies(name);
  }

  /**
   * The page instructions for an agent of this task working in `sessionDir`. `folders`: where
   * each page skill was copied (null: the copy failed), named only for a skill with references;
   * without it, the skills' text only.
   */
  pageInstructionsFor(
    task: { id?: string; projectId: string },
    sessionDir: string,
    folders?: Map<string, string | null>,
  ): string {
    return pageInstructions({
      agent: {
        kind: "task",
        folder: join(sessionDir, TASK_PAGES_DIR),
        // Drawn for the task and the pages made so far: asked again, the same unless one was made.
        look: taskLookNote(
          drawLook(`${task.id ?? task.projectId}:${sessionDir}`, this.pages.recentAccentHues(null)),
        ),
      },
      libraries: this.pages.libraries.offered(),
      skills: this.skills.pageSkillTexts(task.projectId).map((skill) => ({
        name: skill.name,
        description: skill.description,
        body: skill.body,
        // A skill missing from `folders` could not be copied.
        ...(skill.hasReferences && folders ? { folder: folders.get(skill.name) ?? null } : {}),
      })),
    });
  }

  /**
   * `submit_page`: reads `.kith/pages/<name>.html` in the caller's folder on the host (no link
   * on the way or at the end, a regular file with one link, at most 10 MB) and publishes it as a
   * new page of the task, or as the next version of the task's page `pageId`.
   */
  async submitTaskPage(caller: TaskPageCaller, input: unknown): Promise<TaskPageReply> {
    // First, so a file written for a refused submit is not picked up by `git add -A` either.
    try {
      await this.keepOutOfGit(caller.sessionDir, caller.inPlace ?? false);
    } catch (error) {
      // A `.kith` (or its `.gitignore`) that is a link: refused, nothing written through it.
      return refuse(error instanceof Error ? error.message : String(error));
    }
    const parsed = SubmitSchema.safeParse(input);
    if (!parsed.success)
      return refuse(
        'Pass {"name": "<the file name in .kith/pages, without .html>", "whatChanged": "one line, 1 to 200 characters", "pageId": "<only for a new version of your page>"}.',
      );
    const { pageId, name, whatChanged } = parsed.data;
    // Checked once, here: a submit already rendering when the task ends is still saved.
    const state = this.taskState(caller.taskId);
    if (state !== "active")
      return refuse(state === "gone" ? TASK_GONE_MESSAGE : TASK_ENDED_MESSAGE);
    const read = await this.readPageFile(caller, name, pageId);
    if ("refused" in read) return read.refused;
    const key = `${caller.taskId}\0${pageId ?? `new\0${caller.sessionDir}\0${name}`}`;
    let target = pageId;
    if (target === undefined) {
      // A saved page's id is kept for a while, unless the page was deleted meanwhile.
      const kept = this.provisional.get(key);
      const reuse =
        kept &&
        (kept.until === null ||
          (Date.now() < kept.until && this.pages.repository.get(kept.id) !== null));
      if (reuse) target = kept.id;
      else {
        target = newId("page");
        this.provisional.set(key, { id: target, until: null });
      }
    }
    const id = target;
    let flagged: PendingSecret | null = null;
    const result = await this.pages.publish(id, read.bytes, whatChanged, {
      onSecret: (secret) => {
        flagged = secret;
      },
      newPage:
        pageId === undefined
          ? {
              projectId: caller.projectId,
              create: (summary) => this.createRow(id, caller, summary),
            }
          : undefined,
      task: { taskId: caller.taskId, stepId: caller.stepId },
      cancelled: () => (this.taskState(caller.taskId) === "gone" ? TASK_GONE_MESSAGE : null),
    });
    if (result.ok) {
      this.failures.delete(key);
      this.previews.delete(previewKey(caller, name));
      if (pageId === undefined) {
        // An ended task submits no more: its new pages' ids are not kept.
        if (this.taskState(caller.taskId) === "active")
          this.provisional.set(key, { id, until: Date.now() + PROVISIONAL_KEPT_MS });
        else this.provisional.delete(key);
        this.forgetExpiredProvisional();
      }
      this.forget(id);
      return { ok: true, pageId: id, version: result.version, ...uncheckedNote(result) };
    }
    const failures = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, failures);
    const secret = result.problems.find((problem) => problem.rule === "secret");
    // As in a page session: after two failed tries where a secret is all that is wrong, the user
    // decides.
    const onlySecret = result.problems.every((problem) => problem.rule === "secret");
    if (failures >= 2 && secret && onlySecret && flagged) {
      this.pages.holdSecret(id, flagged);
      const runtime = pageRuntime(caller.runtime);
      this.held.set(id, {
        taskId: caller.taskId,
        stepId: caller.stepId,
        projectId: caller.projectId,
        bytes: read.bytes,
        whatChanged,
        newPage: pageId === undefined,
        name,
        runtime,
        model: caller.model,
        reasoning: caller.reasoning,
        at: new Date().toISOString(),
        problem: secret.message,
        key,
        unchecked: result.unchecked ?? null,
      });
      this.changed(caller.taskId, "page_secret_held", { pageId: id, name });
    }
    return { ok: false, problems: result.problems };
  }

  /**
   * `preview_page`: renders `.kith/pages/<name>.html` (read as `submit_page` reads it) and answers
   * what Kith measured; no page or version is made. A Claude or Codex agent whose model reads
   * images gets the paths of two pictures, written in the task's read-only folder of page skill
   * copies. At most `PREVIEWS_PER_TURN` previews of a file in a session, until it is submitted.
   */
  async previewTaskPage(
    caller: TaskPageCaller,
    input: unknown,
  ): Promise<PreviewReply | TaskPageReply> {
    try {
      await this.keepOutOfGit(caller.sessionDir, caller.inPlace ?? false);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    const parsed = PreviewSchema.safeParse(input);
    if (!parsed.success)
      return refuse(
        'Pass {"name": "<the file name in .kith/pages, without .html>", "section": "<optional: a section id to start the pictures at>", "pageId": "<optional: your page\'s id>"}.',
      );
    const { name, pageId, section } = parsed.data;
    const read = await this.readPageFile(caller, name, pageId);
    if ("refused" in read) return read.refused;
    const key = previewKey(caller, name);
    // Capped: past the limit the count stays where it is.
    const count = Math.min((this.previews.get(key) ?? 0) + 1, PREVIEWS_PER_TURN + 1);
    this.previews.set(key, count);
    const pictures = this.seesPictures(caller);
    const mode = pictures ? "files" : "none";
    if (count > PREVIEWS_PER_TURN) return previewReply({ kind: "limit" }, mode);
    const outcome = await this.pages.previewCandidate(pageId ?? null, read.bytes, {
      // A task that ended meanwhile has lost its folder of copies: no pictures make it again.
      cancelled: () => this.taskState(caller.taskId) !== "active",
      ...(pictures
        ? {
            pictures: {
              from: section ?? null,
              dir: join(this.skillCopiesDir(caller.taskId), TASK_PAGE_PREVIEWS),
              // The folder and file in the name; each call its own pictures.
              prefix: `${createHash("sha256").update(caller.sessionDir).digest("hex").slice(0, 8)}-${name}-${randomBytes(4).toString("hex")}-`,
            },
          }
        : {}),
    });
    return previewReply(outcome, mode);
  }

  /** Drops the new pages' ids whose time to be kept is over. */
  private forgetExpiredProvisional(): void {
    const now = Date.now();
    for (const [key, kept] of this.provisional)
      if (kept.until !== null && now >= kept.until) this.provisional.delete(key);
  }

  /**
   * A new session of the task in `sessionDir`: its page files' preview counts start again (the
   * limit is per turn). A successful submit also starts its file's count again.
   */
  resetPreviews(taskId: string, sessionDir: string): void {
    this.forgetPreviews(`${taskId}\0${sessionDir}\0`);
  }

  /** Drops the preview counts whose key starts with `prefix`. */
  private forgetPreviews(prefix: string): void {
    for (const key of this.previews.keys()) if (key.startsWith(prefix)) this.previews.delete(key);
  }

  /** The caller's agent opens image files: Claude or Codex, with a model that reads images. */
  private seesPictures(caller: TaskPageCaller): boolean {
    if (caller.runtime !== "claude" && caller.runtime !== "codex") return false;
    const selection = RuntimeSelectionSchema.safeParse({
      runtime: caller.runtime,
      model: caller.model,
      reasoningEffort: caller.reasoning,
    });
    return selection.success && attachmentVision(this.pages.repos, selection.data);
  }

  /**
   * Reads `.kith/pages/<name>.html` in the caller's folder on the host (no link on the way or at
   * the end, a regular file with one link, at most 10 MB), after checking the name and that
   * `pageId`, when given, is the task's page.
   */
  private async readPageFile(
    caller: TaskPageCaller,
    name: string,
    pageId: string | undefined,
  ): Promise<{ bytes: Buffer } | { refused: TaskPageReply }> {
    if (!TASK_PAGE_NAME.test(name))
      return {
        refused: refuse(
          "The name is the page file's name in .kith/pages without .html: 1 to 48 lowercase letters, digits and hyphens.",
        ),
      };
    if (pageId !== undefined) {
      const page = this.pages.repository.get(pageId);
      if (!page || page.taskId !== caller.taskId)
        return { refused: refuse(`Page ${pageId} is not this task's page.`) };
    }
    return readCandidate(
      caller.sessionDir,
      join(caller.sessionDir, TASK_PAGES_DIR, `${name}.html`),
      { realParents: true },
    );
  }

  /** The task's pages waiting for the user's answer about a secret, as "needs you" items. */
  needs(taskId: string, who: (stepId: string | null) => string): NeedItem[] {
    const items: NeedItem[] = [];
    for (const [pageId, held] of this.held) {
      if (held.taskId !== taskId || !this.pages.pendingSecret(pageId)) continue;
      const title = this.pages.repository.get(pageId)?.title ?? held.name;
      items.push({
        id: `pagesecret:${pageId}`,
        kind: "permission",
        topic: "other",
        who: who(held.stepId),
        title: "Kith found what looks like a secret in a page",
        detail: `The page "${title}" was not published: ${held.problem} Publish it anyway if the flagged text is not a secret.`,
        actions: [
          { id: "publish", label: "It's not a secret, save it", tone: "primary" },
          { id: "keep", label: "Remove it", tone: "plain" },
        ],
        since: held.at,
      });
    }
    return items;
  }

  /**
   * The user's answer: publish (the flagged text is allowed in this page, stored as its sha256,
   * and the held version is saved) or keep it unpublished. Either way a line goes to the task's
   * Chat, which the lead reads on its next turn.
   */
  async answer(taskId: string, pageId: string, publish: boolean): Promise<TaskPageReply | null> {
    const held = this.held.get(pageId);
    const pending = this.pages.pendingSecret(pageId);
    if (!held || held.taskId !== taskId || !pending) {
      // Nothing left to answer for it (the flagged text is gone): drop what was held.
      if (held && held.taskId === taskId) this.forget(pageId);
      throw new HarnessError("INTERACTION_ALREADY_RESOLVED", "This is no longer waiting for you.");
    }
    this.forget(pageId);
    // Answered: the next failed tries count from zero again.
    this.failures.delete(held.key);
    const label = this.pages.repository.get(pageId)?.title ?? held.name;
    if (!publish) {
      this.note(
        taskId,
        `The user kept the page "${label}" unpublished: Kith flagged what looks like a secret in it. Remove the flagged text before the page is submitted again.`,
      );
      this.changed(taskId, "page_secret_answered", { pageId, publish: false });
      return null;
    }
    // A new page gets its row now: the allowed text is stored with the page.
    const made = held.newPage && !this.pages.repository.get(pageId);
    if (made)
      this.pages.repository.create({
        id: pageId,
        title: held.name,
        projectId: held.projectId,
        runtime: held.runtime,
        model: held.model,
        reasoning: held.reasoning,
        folders: [],
        taskId: held.taskId,
        stepId: held.stepId,
      });
    this.pages.allowSecret(pageId, pending.text);
    // Its bytes passed the render check before the hold: not rendered again.
    const result = await this.pages.publish(pageId, held.bytes, held.whatChanged, {
      task: { taskId: held.taskId, stepId: held.stepId },
      rendered: true,
      ...(held.unchecked !== null ? { uncheckedBefore: held.unchecked } : {}),
    });
    if (result.ok) {
      // The provisional id stays: the agent never got this page's id, so its next submit of the
      // same file without pageId is the next version of this page, not another page.
      const title = this.pages.repository.get(pageId)?.title ?? label;
      this.note(
        taskId,
        `The user said the flagged text in the page "${title}" is not a secret: Kith saved it as version ${result.version} (pageId ${pageId}).`,
      );
    } else {
      // Something else in it fails too: nothing is saved, and no empty page is left.
      if (made && this.pages.versions(pageId).length === 0) this.pages.repository.delete(pageId);
      this.note(
        taskId,
        `The page "${label}" is still not published: ${result.problems.map((problem) => problem.message).join(" ")}`,
      );
    }
    this.changed(taskId, "page_secret_answered", { pageId, publish: true });
    return result.ok
      ? { ok: true, pageId, version: result.version }
      : { ok: false, problems: result.problems };
  }

  /**
   * Keeps `.kith/` in the folder out of Git: run when a task session's folder is prepared, and
   * again on each page command. In Kith's worktrees a `.gitignore` of `*` inside `.kith/`; in the
   * user's own checkout (an in-place task) a line in the repository's exclude file. Git config is
   * never changed.
   */
  async keepOutOfGit(sessionDir: string, inPlace = false): Promise<void> {
    await this.skills.excludeFromWorktree(sessionDir, ".kith", { inPlace });
  }

  /**
   * `keepOutOfGit` when a session's folder is prepared. A `.kith` Kith will not write through (a
   * link, say one a merge brought in) is logged and left as it is, so the session still starts;
   * `submit_page` refuses until it is a real folder again.
   */
  async keepOutOfGitAtStart(sessionDir: string, inPlace = false): Promise<void> {
    try {
      await this.keepOutOfGit(sessionDir, inPlace);
    } catch (error) {
      this.logger?.warn("Could not keep .kith out of Git; the session starts without it", {
        sessionDir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private createRow(pageId: string, caller: TaskPageCaller, summary: PageSummary): void {
    this.pages.repository.create({
      id: pageId,
      title: summary.title,
      projectId: caller.projectId,
      runtime: pageRuntime(caller.runtime),
      model: caller.model,
      reasoning: caller.reasoning,
      folders: [],
      taskId: caller.taskId,
      stepId: caller.stepId,
    });
  }

  /**
   * Drops what is held once nothing can answer it: the page was deleted, or the task (or its
   * project) was removed.
   */
  dropHeld(gone: { pageId?: string; taskId?: string; projectId?: string }): void {
    for (const [pageId, held] of [...this.held]) {
      if (
        pageId === gone.pageId ||
        (gone.taskId !== undefined && held.taskId === gone.taskId) ||
        (gone.projectId !== undefined && held.projectId === gone.projectId)
      )
        this.forget(pageId);
    }
  }

  /** Drops a held version and its flagged text. */
  private forget(pageId: string): void {
    this.held.delete(pageId);
    this.pages.forgetSecret(pageId);
  }
}
