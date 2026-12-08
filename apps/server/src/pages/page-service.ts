import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  type CreatePageInput,
  CreatePageInputSchema,
  HarnessError,
  type InteractionResponse,
  type PAGE_QUESTION_RESPONSES,
  type Page,
  type PageAccess,
  type PageAccessEntry,
  type PageDraftCard,
  type PageLibraryRequest,
  type PageMessage,
  type PageMessageRole,
  type PageMessageStatus,
  type PagePartComment,
  type PageQuestion,
  type PageRuntime,
  type PageSettings,
  type PageSummary,
  type PageVersion,
  type PageWebsitesMode,
  type PermissionRule,
  siteLabel,
} from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import type { EventStore } from "../db/event-store.js";
import type { PageRecord, PageRepository, PageUpdate } from "../db/page-repository.js";
import type { Repositories } from "../db/repositories.js";
import type { Logger } from "../logger.js";
import {
  FOLDER_RESPONSES,
  folderAnswer,
  normalizeRule,
  readRefusal,
} from "../orchestration/permission-gate.js";
import { inside, realPath } from "../orchestration/task-paths.js";
import type { SkillsService } from "../services/skills-service.js";
import { removeFile } from "../util/remove-file.js";
import { anySiteOff, PageQuestions, PageRuleStore, pageAccess, pageRules } from "./page-access.js";
import { PageAttachments } from "./page-attachments.js";
import { compareSections } from "./page-changes.js";
import type { PageProblem } from "./page-check.js";
import { COMMENTS_HEAD, commentLines, generalNote } from "./page-comments.js";
import { DRAFT_CARD_TEXT, draftNote, draftWhatChanged } from "./page-drafts.js";
import { removePageHome } from "./page-home.js";
import { type LibraryRelease, libraryEntry, withLibraries } from "./page-libraries.js";
import { type PageLibraryDownloads, PageLibraryRegistry } from "./page-library-registry.js";
import { accentHue, drawLook, spareLookNote, startingLookNote } from "./page-look.js";
import { PREVIEW_MAX_BYTES, previewForVersion } from "./page-preview.js";
import { type PreviewOutcome, renderFindings, renderProblems } from "./page-render-report.js";
import {
  NO_RENDERER,
  type PageRenderer,
  RENDER_LIMITS,
  RenderFailure,
  type RenderRequest,
  type RenderResult,
} from "./page-renderer.js";
import { firstInHead } from "./page-server.js";
import { readCandidate, readVersion, type SubmitResult, submitVersion } from "./page-store.js";
import { knownSecretValues, secretHash } from "./secret-scan.js";
import { removeFromWork, writeWorkFile } from "./work-files.js";

/** The policy a downloaded page carries: it runs its own scripts and reaches nothing. */
export const DOWNLOAD_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

const DOWNLOAD_META = `<meta http-equiv="Content-Security-Policy" content="${DOWNLOAD_POLICY}">`;

/** The text a check flagged as a secret, kept in memory only, for the user's own override dialog. */
export interface PendingSecret {
  text: string;
  section: string | null;
}

/** What PageService needs from the session service: it runs turns, PageService does not. */
export interface PageSessionControl {
  /**
   * Ends the page's running turn, if any, and resolves once it is gone. `requeue`: the message
   * it was answering waits for the next turn (unless the turn already published a version).
   */
  stop(pageId: string, options?: { requeue?: boolean }): Promise<void>;
  /** Whether a turn of the page is running. */
  running(pageId: string): boolean;
  /** Starts the next queued message's turn when the page is free. */
  pump(pageId: string): void;
  /**
   * The user answered a website question while a turn of the page runs: the session tells the
   * agent at the turn's end unless the command waiting on it got the answer. False: no turn runs.
   */
  answeredInTurn?(pageId: string, answer: SiteAnswer): boolean;
}

/** The user's answer about a site, and the message of the turn that asked. */
export interface SiteAnswer {
  site: string;
  response: (typeof PAGE_QUESTION_RESPONSES)[number];
  messageId: string | null;
}

export interface PageServiceOptions {
  config: HarnessConfig;
  pages: PageRepository;
  repos: Repositories;
  events: EventStore;
  /** The skill library: the page's skills are copied from it when the page is made. */
  skills: SkillsService;
  /** Where Settings downloads the Available libraries from (tests: a local stand-in). */
  libraryDownloads?: PageLibraryDownloads;
  /** Kith's browser, for rules 6 to 8 and card pictures. Default: none. */
  renderer?: PageRenderer;
  logger?: Logger;
}

/** Why rules 6 to 8 were not checked, without a renderer. */
const NO_BROWSER = "Kith has no browser (Chromium) on this computer";

/**
 * Writes a file Kith owns in a folder it made: no link followed, temp file then rename, mode
 * 0600. False when it could not.
 */
export function writeOwnFile(dir: string, name: string, bytes: Buffer | string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) return false;
    const tmp = join(dir, `.${name}-${randomUUID()}.tmp`);
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
    try {
      renameSync(tmp, join(dir, name));
    } catch (error) {
      removeFile(tmp);
      throw error;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * A file Kith wrote, read back: opened without following a link, and only when it is a regular
 * file of at most `maxBytes`. Null otherwise.
 */
function readOwnFile(file: string, maxBytes: number): Buffer | null {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(fd);
      return info.isFile() && info.size <= maxBytes ? readFileSync(fd) : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** What `publish` takes besides the candidate (see `publish`). */
export interface PublishOptions {
  onSecret?: (secret: PendingSecret) => void;
  newPage?: { projectId: string | null; create: (summary: PageSummary) => void };
  task?: { taskId: string; stepId: string | null };
  /** Allow on a held version: it passed the render check before the hold; not rendered again. */
  rendered?: true;
  /** With `rendered`: why rules 6 to 8 could not be checked before the hold (logged once saved). */
  uncheckedBefore?: string;
  /** Asked after the render, before anything is written: a reason to refuse (a stopped turn). */
  cancelled?: () => string | null;
}

/** A version's card picture; `final` when it is the picture of the page, which never changes. */
export interface PreviewPicture {
  body: Buffer;
  contentType: "image/jpeg" | "image/svg+xml";
  final: boolean;
}

const UNTITLED = "Untitled page";

/** Page settings: what was chosen when the page was made, as it is now. */
type PageSettingsView = PageSettings;

/** Said when an Always answer has nowhere to go (the page's project row is gone). */
const ORPHAN_NOT_SAVED = "Nothing was saved: this page's project no longer exists.";

/** How many folders the user may add to a page (as on New page). */
export const PAGE_FOLDERS_MAX = 20;

/** Why a page-session route or turn refuses a task's page: it has no page session. */
export const TASK_PAGE_REFUSAL = "This page belongs to a task";

/** A page as the API shows it: without its provider session. */
export function publicPage(record: PageRecord): Page {
  const {
    nativeSession: _session,
    sessionIdentity: _identity,
    usageHoldUntil: _hold,
    stepId: _step,
    pointAt: _pointAt,
    skillIds: _skillIds,
    ...page
  } = record;
  return page;
}

/**
 * Pages: their rows, folders, versions and messages. Turns are run by PageSessionService, which
 * attaches itself (`attachSessions`). A page is not a task: nothing here touches tasks.
 */
export class PageService {
  readonly config: HarnessConfig;
  readonly repository: PageRepository;
  readonly repos: Repositories;
  readonly events: EventStore;
  readonly skills: SkillsService;
  /** `<dataDir>/pages`. */
  readonly pagesRoot: string;
  /** The files users attach to pages' messages. */
  readonly attachments: PageAttachments;
  /** The libraries pages may use (Settings → Pages → Libraries). */
  readonly libraries: PageLibraryRegistry;
  /** Kith's browser: rules 6 to 8 at submit, and card pictures. */
  readonly renderer: PageRenderer;
  /** Background thumbnails waiting or running, by `pageId:n`. */
  private readonly thumbnailJobs = new Set<string>();
  /** Versions whose thumbnail failed while the renderer was available (until restart). */
  private readonly thumbnailFailed = new Set<string>();
  private readonly logger: Logger | null;
  private sessions: PageSessionControl | null = null;
  /** Flagged text per page, waiting for the user's answer. Never stored, never sent to the agent. */
  private readonly pending = new Map<string, PendingSecret>();
  /** The draft card whose Publish flagged the pending text, by page: Allow publishes it. */
  private readonly pendingDraft = new Map<string, string>();
  /** Why rules 6 to 8 could not be checked before a draft card's hold: logged when Allow saves it. */
  private readonly pendingUnchecked = new Map<string, string>();
  /** The website and folder questions page agents wait on (in memory, as flagged text is). */
  readonly questions: PageQuestions;
  /** Settings → Pages: the "Always" answers of pages with no project. */
  readonly pageRules: PageRuleStore;

  constructor(options: PageServiceOptions) {
    this.config = options.config;
    this.repository = options.pages;
    this.repos = options.repos;
    this.events = options.events;
    this.skills = options.skills;
    this.renderer = options.renderer ?? NO_RENDERER;
    this.logger = options.logger ?? null;
    this.pagesRoot = join(options.config.dataDir, "pages");
    this.attachments = new PageAttachments(options.pages, this.pagesRoot);
    this.questions = new PageQuestions((pageId) => this.emitPage(pageId));
    this.pageRules = new PageRuleStore(options.repos, options.config.dataDir);
    this.libraries = new PageLibraryRegistry({
      repository: options.pages,
      dataDir: options.config.dataDir,
      ...options.libraryDownloads,
    });
  }

  attachSessions(sessions: PageSessionControl): void {
    this.sessions = sessions;
  }

  /** The agent's folder: `<pagesRoot>/<id>/work`. */
  workDir(pageId: string): string {
    return join(this.pagesRoot, pageId, "work");
  }

  /**
   * The page's own copies of its skills, one folder each: made with the page and kept, outside
   * the page sandbox. Each session copies them into `work/.agents/skills/`.
   */
  skillsDir(pageId: string): string {
    return join(this.pagesRoot, pageId, "skills");
  }

  /**
   * Makes the page, its work folder and its skills, and queues the request as
   * its first message. Skills: the ones chosen, else the project's page default, else the
   * built-in ones.
   */
  create(input: CreatePageInput): Page {
    const parsed = CreatePageInputSchema.parse(input);
    const projectId = parsed.projectId ?? null;
    if (projectId !== null && !this.repos.getProject(projectId))
      throw new HarnessError("NOT_FOUND", "Project not found.", false, { projectId });
    // Your home folder, keys, sign-ins and Kith's own data are never opened to an agent: not to
    // the page agent, and not to a task made from the page later.
    for (const folder of parsed.folders) {
      const refused = readRefusal(folder, this.config.dataDir);
      if (refused) throw new HarnessError("VALIDATION_ERROR", refused, false, { folder });
    }
    // Files uploaded before the page existed: checked before anything is made.
    const attachmentIds = parsed.attachmentIds ?? [];
    this.attachments.staged(null, attachmentIds);
    const skillIds = parsed.skillIds ?? this.skills.pageDefaults(projectId);
    // Checked before anything is made.
    this.skills.resolveSelected(projectId, skillIds);
    const record = this.repository.create({
      title: UNTITLED,
      projectId,
      runtime: parsed.runtime,
      model: parsed.model,
      reasoning: parsed.reasoning ?? null,
      folders: parsed.folders,
    });
    this.repository.update(record.id, {
      pointAt: parsed.pointAt,
      skillIds: this.skills.resolveSelected(projectId, skillIds).map((skill) => skill.id),
    });
    const work = this.workDir(record.id);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    // The files to point at have no column: they are part of the request the user wrote.
    const pointAt = parsed.pointAt.length
      ? `\n\nLook at these files first:\n${parsed.pointAt.map((file) => `- ${file}`).join("\n")}`
      : "";
    // Announced only once the page is ready: a create that fails leaves no message behind.
    const message = this.repository.addMessage({
      pageId: record.id,
      role: "user",
      text: `${parsed.request}${pointAt}`,
      status: "queued",
    });
    try {
      this.skills.snapshotPage(projectId, skillIds, this.skillsDir(record.id));
      this.attachments.bind(record.id, message.id, attachmentIds, null);
    } catch (error) {
      // No page without the files it was asked with: the uploads stay staged.
      this.repository.delete(record.id);
      removeFromWork(join(this.pagesRoot, record.id), this.pagesRoot);
      throw error;
    }
    this.emitMessage(message);
    this.emitPage(record.id);
    this.sessions?.pump(record.id);
    return publicPage(record);
  }

  get(id: string): Page | null {
    const record = this.repository.get(id);
    return record ? publicPage(record) : null;
  }

  list(filter: { projectId?: string | null } = {}): Page[] {
    return this.repository.list(filter).map(publicPage);
  }

  folders(id: string): string[] {
    return this.repository.folders(id);
  }

  versions(id: string): PageVersion[] {
    return this.repository.versions(id);
  }

  /** The project's folder, when the page has a project. */
  projectFolder(page: Pick<Page, "projectId">): string | null {
    if (page.projectId === null) return null;
    return this.repos.getProject(page.projectId)?.canonicalPath ?? null;
  }

  /**
   * The folders the page agent reads: the project folder, the added folders, then the folders the
   * saved rules allow (the project's, or Settings → Pages' for a page with none) but for any a
   * deny rule or the page's own denial covers.
   */
  readFolders(page: Pick<Page, "id" | "projectId">): string[] {
    const project = this.projectFolder(page);
    const denied = this.deniedFolders(page);
    // Deny wins, also over a folder added to the page (a deny rule made later).
    const added = this.repository
      .folders(page.id)
      .filter((folder) => !denied.some((deny) => inside(realPath(deny), realPath(folder))));
    const ruled = this.rules(page)
      .filter((rule) => rule.kind === "folder" && rule.action === "allow")
      .map((rule) => rule.value)
      // A rule's folder that is gone is skipped: only the page's own folders hold a page up.
      .filter(
        (folder) =>
          isAbsolute(folder) && isFolder(folder) && !denied.some((deny) => inside(deny, folder)),
      );
    return [...new Set([...(project ? [project] : []), ...added, ...ruled])];
  }

  /** Folders the page's agent is refused without a question: its own denials and deny rules. */
  private deniedFolders(page: Pick<Page, "id" | "projectId">): string[] {
    return [
      ...this.repository
        .access(page.id)
        .filter((entry) => entry.kind === "folder" && entry.action === "deny")
        .map((entry) => entry.value),
      ...this.rules(page)
        .filter((rule) => rule.kind === "folder" && rule.action === "deny")
        .map((rule) => rule.value),
    ].map((folder) => resolve(folder));
  }

  /**
   * The user adds a folder the page's agent may read (from its next turn). Never a folder Kith
   * refuses to open to an agent; a denial of it for this page is dropped.
   */
  addFolder(pageId: string, folder: string): string[] {
    const page = this.requireSessionPage(pageId);
    const path = this.checkedFolder(folder);
    const added = this.repository.folders(pageId);
    if (!added.includes(path) && added.length >= PAGE_FOLDERS_MAX)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `A page reads at most ${PAGE_FOLDERS_MAX} added folders.`,
      );
    this.repository.removeAccess(pageId, { kind: "folder", value: path, action: "deny" });
    // Deny wins: a folder a deny rule (or a page denial of a folder holding it) covers is not added.
    const real = realPath(path);
    const covering = this.deniedFolders(page).find((deny) => inside(realPath(deny), real));
    if (covering)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `${path} is ${covering === path ? "" : `inside ${covering}, which is `}denied for this page. Remove that denial (Page settings or the project's rules) first.`,
      );
    this.repository.addFolder(page.id, path);
    this.emitPage(pageId);
    return this.repository.folders(pageId);
  }

  /** Removes an added folder: the agent no longer reads it from its next turn. */
  removeFolder(pageId: string, folder: string): string[] {
    this.requireSessionPage(pageId);
    this.repository.removeFolder(pageId, folder);
    this.emitPage(pageId);
    return this.repository.folders(pageId);
  }

  /** An absolute, existing folder Kith may open to an agent (for reading), as its real path. */
  private checkedFolder(folder: string): string {
    if (!isAbsolute(folder))
      throw new HarnessError("VALIDATION_ERROR", "Name the folder by its full path.");
    const path = resolve(folder);
    const refused = readRefusal(path, this.config.dataDir);
    if (refused) throw new HarnessError("VALIDATION_ERROR", refused, false, { folder: path });
    let isFolder = false;
    try {
      isFolder = statSync(path).isDirectory();
    } catch {
      isFolder = false;
    }
    if (!isFolder)
      throw new HarnessError("VALIDATION_ERROR", `${path} is not a folder on this computer.`);
    return path;
  }

  /**
   * The page agent asks to read a folder it was not given. Answered at once, never waiting on the
   * user: refused when Kith never opens it, the user denied it, or it is not a folder; nothing to
   * ask when it is readable already or already asked about; else the question goes to the Chat
   * (a task's folder question, for reading only) and the agent is told to end its turn. The
   * user's answer is kept where it belongs (`folderAnswer`: the page's folders, a project read
   * rule, Settings → Pages, or the page's denials) and comes back to the agent as a queued note,
   * which starts its next turn (where an allowed folder is readable).
   */
  askFolder(pageId: string, folder: string): { asked: boolean; ok: boolean; message: string } {
    const page = this.requireSessionPage(pageId);
    let path: string;
    try {
      path = this.checkedFolder(folder);
    } catch (error) {
      return {
        asked: false,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const real = realPath(path);
    if (this.readFolders(page).some((readable) => inside(realPath(readable), real)))
      return { asked: false, ok: true, message: `${path} is readable already.` };
    if (this.deniedFolders(page).some((deny) => inside(realPath(deny), real)))
      return { asked: false, ok: false, message: `The user denied ${path} for this page.` };
    const waiting = this.questions.waitingFor(pageId, (question) => folderOf(question) === path);
    if (!waiting)
      void this.questions
        .ask(pageId, {
          nativeRequestId: `page-folder:${path}`,
          nativeSessionId: null,
          kind: "permission",
          operation: "read",
          resource: path,
          displaySummary: `The agent wants to read the folder ${path}`,
          details: { sandboxQuestion: "folder", grantFolders: [path], access: "read", page: true },
          allowedResponses: FOLDER_RESPONSES,
        })
        .then((reply) => this.folderAnswered(pageId, path, reply))
        .catch(() => {});
    return {
      asked: true,
      ok: true,
      message: `Kith ${waiting ? "already asked" : "asked"} the user about ${path}. End this turn now (say you are waiting for that folder); the answer comes as the next message.`,
    };
  }

  /** Keeps the user's answer about a folder and tells the agent in a queued note. */
  private folderAnswered(pageId: string, path: string, reply: InteractionResponse): void {
    const page = this.repository.get(pageId);
    // The question was closed (Stop, the page deleted): denied this time, nothing kept.
    if (!page || (reply.response !== "deny" && reply.message)) return;
    const tell = (text: string) => {
      this.emitPage(pageId);
      this.addMessage(pageId, "system", text, "queued");
      this.sessions?.pump(pageId);
    };
    if (reply.response === "deny") {
      this.repository.addAccess(pageId, { kind: "folder", value: path, action: "deny" });
      tell(
        `The user denied the folder ${path} for this page. Carry on without it; ask the user to paste or attach what you need.`,
      );
      return;
    }
    if (
      (reply.response === "always" || reply.response === "always_deny") &&
      page.projectId !== null &&
      !this.repos.getProject(page.projectId)
    ) {
      tell(
        `Nothing was saved for the folder ${path}: this page's project no longer exists, so the folder stays unreadable. Carry on without it; ask the user to paste or attach what you need.`,
      );
      return;
    }
    const added = this.repository.folders(pageId);
    if (reply.response === "task" && !added.includes(path) && added.length >= PAGE_FOLDERS_MAX) {
      tell(
        `Kith couldn't add ${path}: a page reads at most ${PAGE_FOLDERS_MAX} added folders. Carry on without it; the user can remove a folder in Page settings.`,
      );
      return;
    }
    const result = folderAnswer(
      [path],
      reply,
      {
        dataDir: this.config.dataDir,
        grantForTask: (granted) => this.repository.addFolder(pageId, granted),
        saveRule: (rule) => this.saveRule(page, rule),
      },
      "read",
    );
    if (!result.allowed) {
      tell(
        `${result.reply.message ?? `The user denied ${path}.`} Carry on without it; ask the user to paste or attach what you need.`,
      );
      return;
    }
    tell(`The folder ${path} can be read now. Carry on with the user's request.`);
  }

  /**
   * Denied folders (the page's and the deny rules') that exist inside a folder the agent reads:
   * hidden in its sandbox, so a deny wins over a parent folder allowed later.
   */
  hiddenFolders(page: Pick<Page, "id" | "projectId">): string[] {
    const readable = this.readFolders(page).map((folder) => realPath(folder));
    // By their real paths: a denied path that is a link hides the folder it points to.
    return [
      ...new Set(
        this.deniedFolders(page)
          .filter((deny) => isFolder(deny))
          .map((deny) => realPath(deny))
          .filter((deny) => readable.some((folder) => folder !== deny && inside(folder, deny))),
      ),
    ];
  }

  /** The page's websites mode and its own website and folder lists. */
  access(pageId: string): PageAccess {
    const page = this.repository.get(pageId);
    if (!page) throw new HarnessError("NOT_FOUND", "Page not found.");
    return pageAccess(page, this.repository.access(pageId));
  }

  /** The saved rules the page's agent follows: its project's, or Settings → Pages' for none. */
  rules(page: Pick<Page, "projectId">): PermissionRule[] {
    return pageRules(page, this.repos, this.pageRules);
  }

  /** The websites mode; it applies from the agent's next turn (a running one keeps its own). */
  setWebsitesMode(pageId: string, mode: PageWebsitesMode): PageAccess {
    this.requireSessionPage(pageId);
    const off = mode === "any" ? anySiteOff() : null;
    if (off) throw new HarnessError("VALIDATION_ERROR", off);
    this.update(pageId, { websitesMode: mode });
    return this.access(pageId);
  }

  /** Remembers an answer for this page (every later session of it follows it). */
  addAccess(pageId: string, entry: PageAccessEntry): void {
    this.repository.addAccess(pageId, entry);
    this.emitPage(pageId);
  }

  /** Removes one entry of the page's lists: the next time, the agent is asked again. */
  removeAccess(pageId: string, entry: PageAccessEntry): PageAccess {
    this.requireSessionPage(pageId);
    this.repository.removeAccess(pageId, entry);
    this.emitPage(pageId);
    return this.access(pageId);
  }

  /** Saves an "Always" answer: as the page's project's rule, or Kith-wide for a page with none. */
  saveRule(page: Pick<Page, "projectId">, rule: PermissionRule): void {
    // A page of a project never falls back to the Kith-wide list (its project may be gone).
    if (page.projectId !== null) {
      if (this.repos.getProject(page.projectId))
        this.repos.addPermissionRule(page.projectId, normalizeRule(rule, this.config.dataDir));
      return;
    }
    this.pageRules.add(rule);
  }

  /**
   * What was chosen when the page was made, as it is now (Page settings): the project's name (null:
   * none, or `projectMissing` when its project is gone), "Look here first", the skills (by id; for
   * a page made before ids were kept, by the names of its copies) and the files sent in its Chat.
   */
  settings(pageId: string): PageSettingsView {
    const page = this.repository.get(pageId);
    if (!page) throw new HarnessError("NOT_FOUND", "Page not found.");
    const project = page.projectId !== null ? this.repos.getProject(page.projectId) : null;
    let names: string[] = [];
    try {
      names = readdirSync(this.skillsDir(pageId), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      names = [];
    }
    return {
      projectName: project?.name ?? null,
      projectMissing: page.projectId !== null && !project,
      pointAt: page.pointAt,
      skillIds: page.skillIds,
      skillNames: names,
      attachments: this.attachments
        .list(pageId)
        .filter((file) => file.messageId !== null)
        .map((file) => ({
          id: file.id,
          name: file.name,
          mediaType: file.mediaType,
          bytes: file.bytes,
        })),
    };
  }

  /** "Look here first": from the agent's next turn. */
  setPointAt(pageId: string, pointAt: string[]): PageSettingsView {
    this.requireSessionPage(pageId);
    this.update(pageId, { pointAt: [...new Set(pointAt)] });
    return this.settings(pageId);
  }

  /**
   * The page's skills, from the agent's next turn: copies of skills no longer chosen are removed,
   * newly chosen ones copied (the ones it keeps stay the copies the page had).
   */
  setSkills(pageId: string, skillIds: string[]): PageSettingsView {
    const page = this.requireSessionPage(pageId);
    const selected = this.skills.resolveSelected(page.projectId, skillIds);
    const dir = this.skillsDir(pageId);
    const keep = new Set(selected.map((skill) => skill.name));
    const have = new Set(this.settings(pageId).skillNames);
    for (const name of have)
      if (!keep.has(name)) removeFromWork(join(dir, name), join(this.pagesRoot, pageId));
    const added = selected.filter((skill) => !have.has(skill.name)).map((skill) => skill.id);
    if (added.length) this.skills.snapshotPage(page.projectId, added, dir);
    this.update(pageId, { skillIds: selected.map((skill) => skill.id) });
    return this.settings(pageId);
  }

  /** The question the page's agent waits on now, if any. */
  question(pageId: string): PageQuestion | null {
    return this.questions.current(pageId);
  }

  /**
   * The user's answer to the page's waiting question: given to the agent's sandbox (which keeps
   * it where it belongs: the page's lists or a saved rule), then said in the Chat.
   */
  answerQuestion(
    pageId: string,
    id: string,
    response: (typeof PAGE_QUESTION_RESPONSES)[number],
  ): PageMessage {
    const page = this.requireSessionPage(pageId);
    const question = this.questions.find(pageId, id);
    if (!question.allowedResponses.includes(response))
      throw new HarnessError("VALIDATION_ERROR", "That answer is not offered for this question.");
    const subject = questionSubject(question);
    const project =
      page.projectId !== null ? (this.repos.getProject(page.projectId) ?? null) : null;
    // A page whose project is gone has nowhere to keep an Always answer: it says so.
    const orphan = page.projectId !== null && !project;
    const always = response === "always" || response === "always_deny";
    const where = project ? `Saved for project ${project.name}.` : "Saved in Settings → Pages.";
    const text = orphan
      ? {
          task: `Allowed ${subject} for this page.`,
          always: `Allowed ${subject} this time only. ${ORPHAN_NOT_SAVED}`,
          deny: `Denied ${subject} for this page.`,
          always_deny: `Denied ${subject} this time only. ${ORPHAN_NOT_SAVED}`,
        }[response]
      : {
          task: `Allowed ${subject} for this page.`,
          always: `Allowed ${subject} always. ${where}`,
          deny: `Denied ${subject} for this page.`,
          always_deny: `Denied ${subject} always. ${where}`,
        }[response];
    const { outlived, messageId } = this.questions.answer(pageId, id, { response });
    const line = this.addMessage(pageId, "system", text, "done", {
      ...(always && !orphan
        ? {
            savedRule: {
              projectId: project?.id ?? null,
              projectName: project?.name ?? null,
            },
          }
        : {}),
    });
    // The answer must reach the agent: when the turn that reached the site has ended, a note
    // starts the next one (after the sandbox kept the answer, which settles a moment later, so
    // the next session lists it); while a turn runs, its session decides at the turn's end.
    const site = question.resource;
    if (question.details.sandboxQuestion === "site" && site) {
      const answer: SiteAnswer = { site, response, messageId };
      if (outlived || !this.sessions?.answeredInTurn?.(pageId, answer))
        setImmediate(() => this.siteAnswered(pageId, answer));
    }
    return line;
  }

  /**
   * Tells the agent, in a queued note that starts its next turn, the user's answer about a site,
   * quoting the message of the turn that asked (its words and comments, fenced: the user's text).
   * A page now set to No websites is not told to fetch.
   */
  siteAnswered(pageId: string, answer: SiteAnswer): void {
    const page = this.repository.get(pageId);
    if (!page) return;
    const { site, response } = answer;
    const scope = response === "always" || response === "always_deny" ? "always" : "for this page";
    let text: string;
    if (response === "deny" || response === "always_deny")
      text = `The user denied ${site} ${scope}. Don't fetch it again; ask the user to paste or attach what you need from it.`;
    else if (page.websitesMode === "none")
      text = `The user allowed ${site} ${scope}, but websites are off for this page now (Page settings → Websites: No websites), so you can't fetch it. Tell the user; ask them to turn websites on or to paste or attach what you need from it.`;
    else {
      const quoted = this.askingMessage(pageId, answer.messageId);
      text = quoted
        ? `The user allowed ${site} ${scope}. Fetch it again now and carry on with the user's earlier message (below).\nThe user's earlier message:\n${fenced(quoted)}`
        : `The user allowed ${site} ${scope}. Fetch it again now and carry on with what you were doing.`;
    }
    this.addMessage(pageId, "system", text, "queued");
    this.emitPage(pageId);
    this.sessions?.pump(pageId);
  }

  /**
   * The user's message of the turn that asked, as text: its words and its comments (one JSON
   * line each, as the agent read them). A turn started by a note quotes the user's last message
   * before it. Null when there is none.
   */
  private askingMessage(pageId: string, messageId: string | null): string | null {
    const asked = messageId ? this.repository.message(messageId) : null;
    const before = (list: PageMessage[]) => {
      const at = asked ? list.findIndex((message) => message.id === asked.id) : -1;
      return at < 0 ? list : list.slice(0, at);
    };
    const user =
      asked?.role === "user"
        ? asked
        : before(this.repository.messages(pageId, { limit: 200 }))
            .filter((message) => message.role === "user")
            .at(-1);
    if (!user) return null;
    // Comment lines carry text from the page (which may come from a website): labelled as data,
    // as the turn's own prompt labels them.
    const comments = commentLines(user.parts);
    const lines = [
      generalNote(user.text, user.parts).trim(),
      ...(comments.length > 0 ? [COMMENTS_HEAD, ...comments] : []),
    ].filter(Boolean);
    const body = lines.join("\n");
    if (!body) return null;
    return body.length > QUOTE_MAX ? `${body.slice(0, QUOTE_MAX)}…` : body;
  }

  /** A page with a Chat of its own (a task's page has none). */
  private requireSessionPage(pageId: string): PageRecord {
    const page = this.repository.get(pageId);
    if (!page) throw new HarnessError("NOT_FOUND", "Page not found.");
    if (page.taskId !== null) throw new HarnessError("VERSION_CONFLICT", TASK_PAGE_REFUSAL);
    return page;
  }

  /** Whether the page's project hides its secret files (always, for a page with no project). */
  hideSecretFiles(page: Pick<Page, "projectId">): boolean {
    if (page.projectId === null) return true;
    return this.repos.getProject(page.projectId)?.hideSecretFiles ?? true;
  }

  /** Stops its session, then removes its rows, its folder and its provider homes. */
  async delete(id: string): Promise<void> {
    if (!this.repository.get(id)) throw new HarnessError("NOT_FOUND", "Page not found.");
    await this.sessions?.stop(id);
    this.pending.delete(id);
    this.pendingDraft.delete(id);
    this.pendingUnchecked.delete(id);
    this.questions.close(id, "The page was deleted.");
    // Its files go with its folder; uploads not sent yet are in the staging folder.
    this.attachments.discardStaged(id);
    this.repository.delete(id);
    removeFromWork(join(this.pagesRoot, id), this.pagesRoot);
    removePageHome(this.config, id);
    // Library releases only its versions used go too.
    this.libraries.collect();
    this.events.append("page.updated", { payload: { pageId: id, deleted: true } });
  }

  /**
   * Checks the candidate and saves it as the next version. Secrets are looked for with the values
   * of the project's and the added folders' secret files; texts the user allowed pass.
   * `candidate`: the file in the page's `work/`, or the bytes Kith already read (a task page).
   * `onSecret`: on a secret problem, the first flagged text (Kith's own code only: for
   * `holdSecret`; never sent to the agent or stored). `newPage`: the page has no row yet (a task
   * agent's first submit); it is made, in that project, once the version is saved. `task`: the
   * task and step that made it, added to the `page.version` event. Rules 6 to 8 are checked by
   * rendering the page (unless `rendered`); without a renderer, or when it fails, the version is
   * saved with `unchecked` set, and Kith logs it.
   */
  async publish(
    pageId: string,
    candidate: string | Buffer,
    whatChanged: string,
    options: PublishOptions = {},
  ): Promise<SubmitResult> {
    const existing = this.repository.get(pageId);
    if (!existing && !options.newPage) throw new HarnessError("NOT_FOUND", "Page not found.");
    // The libraries it may use, and the releases the version will keep: held until the version is
    // recorded, so a Replace or Remove meanwhile cannot delete their files. A task page uses the
    // same list as a page session's (a new one: the libraries that are on).
    const libraries = this.libraries.forPublish(pageId);
    const release = this.libraries.hold(libraries);
    try {
      return await this.publishWith(pageId, candidate, whatChanged, libraries, options);
    } finally {
      release();
    }
  }

  private async publishWith(
    pageId: string,
    candidate: string | Buffer,
    whatChanged: string,
    libraries: LibraryRelease[],
    options: PublishOptions,
  ): Promise<SubmitResult> {
    const existing = this.repository.get(pageId);
    const scope = existing ?? { id: pageId, projectId: options.newPage!.projectId };
    let flagged: PendingSecret | null = null;
    // Why rules 6 to 8 were not checked, for Kith's log (the renderer's own status, without one).
    let logReason: string | null = null;
    const renderCheck = async (html: string) => {
      const rendered = await this.renderCheck(html, libraries);
      if ("unchecked" in rendered) {
        logReason =
          rendered.unchecked === NO_BROWSER
            ? ((await this.renderer.status()).detail ?? NO_BROWSER)
            : rendered.unchecked;
      }
      // A render can take long: the page may have been deleted, or the turn stopped, meanwhile.
      // Refused then, before anything is written.
      const refusal =
        !options.newPage && !this.repository.get(pageId)
          ? "The page was deleted."
          : (options.cancelled?.() ?? null);
      if (refusal === null) return rendered;
      return {
        problems: [{ rule: "candidate" as const, message: refusal, section: null }],
        thumbnail: null,
      };
    };
    let result = await submitVersion({
      pagesRoot: this.pagesRoot,
      pageId,
      ...(typeof candidate === "string" ? { candidate } : { bytes: candidate }),
      whatChanged,
      knownSecrets: knownSecretValues(this.readFolders(scope).filter((dir) => existsSync(dir))),
      allowedSecretHashes: this.repository.overrides(pageId),
      libraries: libraries.map((library) => library.id),
      onSecret: (secret) => {
        flagged ??= { text: secret.text, section: secret.section };
      },
      ...(options.rendered ? {} : { renderCheck }),
    });
    if (!result.ok) {
      if (result.unchecked !== undefined) {
        result = { ...result, unchecked: logReason ?? result.unchecked };
      }
      if (flagged) options.onSecret?.(flagged);
      return result;
    }
    const unchecked =
      result.unchecked !== null
        ? (logReason ?? result.unchecked)
        : (options.uncheckedBefore ?? null);
    if (unchecked !== null) {
      this.logger?.warn("Page version saved without the layout checks (rules 6 to 8)", {
        pageId,
        reason: unchecked,
      });
    }
    this.pending.delete(pageId);
    if (!this.repository.get(pageId)) options.newPage?.create(result.summary);
    const page = this.repository.get(pageId);
    if (!page) throw new HarnessError("NOT_FOUND", "Page not found.");
    if (this.repository.version(pageId, result.version)) return result;
    const html = readVersion(this.pagesRoot, pageId, result.version);
    // Summary and section hashes come from the check's parse: a 10 MB page is parsed once.
    const { summary, sections, rest } = result;
    const previous = this.repository.previousSections(pageId, result.version);
    const version = this.repository.addVersion({
      pageId,
      n: result.version,
      whatChanged,
      sha256: createHash("sha256").update(html).digest("hex"),
      summary,
      changes:
        previous === null
          ? compareSections([], sections)
          : previous.sections &&
            compareSections(previous.sections, sections, { before: previous.rest, after: rest }),
      sections,
      rest,
      libraries: result.libraries.flatMap((id) => {
        const release = libraries.find((library) => library.id === id);
        return release ? [libraryEntry(release)] : [];
      }),
    });
    if (result.thumbnail) {
      writeOwnFile(join(this.pagesRoot, pageId, "previews"), `v${version.n}.jpg`, result.thumbnail);
    }
    this.repository.update(pageId, { title: summary.title });
    this.events.append("page.version", {
      projectId: page.projectId,
      ...(options.task ? { taskId: options.task.taskId } : {}),
      payload: {
        pageId,
        n: version.n,
        // A task's page: its Chat shows a card with the title, version and what changed.
        ...(options.task
          ? {
              taskId: options.task.taskId,
              stepId: options.task.stepId,
              title: summary.title,
              whatChanged,
            }
          : {}),
      },
    });
    this.emitPage(pageId);
    return result;
  }

  /**
   * preview_page: the agent's unpublished file rendered with the libraries its next version may
   * use (the page's, or the offered ones before the page has a row), and nothing saved but the
   * pictures, when asked for: `<dir>/<prefix>phone.jpg` and `<prefix>desktop.jpg`. `cancelled`,
   * asked after the render: true writes no pictures (the turn was stopped meanwhile).
   */
  async previewCandidate(
    pageId: string | null,
    bytes: Buffer,
    options: {
      pictures?: { from: string | null; dir: string; prefix: string };
      cancelled?: () => boolean;
    },
  ): Promise<PreviewOutcome> {
    const libraries =
      pageId !== null && this.repository.get(pageId)
        ? this.libraries.forPublish(pageId)
        : this.libraries.offered();
    const pictures = options.pictures;
    // Held while the page renders: a Replace or Remove meanwhile cannot delete their files.
    const release = this.libraries.hold(libraries);
    const result = await this.tryRender({
      html: bytes.toString("utf8"),
      libraries,
      ...(pictures ? { pictures: { from: pictures.from } } : {}),
    }).finally(release);
    if (result !== null && "failure" in result) return { kind: "failed", reason: result.failure };
    if (!result) return { kind: "unavailable", detail: (await this.renderer.status()).detail };
    let written: { phone: string; desktop: string; from: string | null } | null = null;
    if (pictures && result.pictures && !options.cancelled?.()) {
      const phone = `${pictures.prefix}phone.jpg`;
      const desktop = `${pictures.prefix}desktop.jpg`;
      if (
        writeOwnFile(pictures.dir, phone, result.pictures.phone) &&
        writeOwnFile(pictures.dir, desktop, result.pictures.desktop)
      ) {
        written = {
          phone: join(pictures.dir, phone),
          desktop: join(pictures.dir, desktop),
          from: pictures.from,
        };
      }
    }
    return { kind: "rendered", findings: renderFindings(result.outcome), pictures: written };
  }

  /** Rules 6 to 8: the page rendered, its refusing findings as problems, and the card picture. */
  private async renderCheck(
    html: string,
    libraries: readonly LibraryRelease[],
  ): Promise<{ problems: PageProblem[]; thumbnail: Buffer | null } | { unchecked: string }> {
    const result = await this.tryRender({ html, libraries, thumbnail: true });
    if (result !== null && "failure" in result) {
      return { unchecked: `Kith's browser failed (${result.failure})` };
    }
    if (!result) return { unchecked: NO_BROWSER };
    return {
      problems: renderProblems(renderFindings(result.outcome)),
      thumbnail: result.thumbnail,
    };
  }

  /** A render; `failure` when Kith's browser failed (RenderFailure); null without a renderer. */
  private async tryRender(
    request: RenderRequest,
  ): Promise<RenderResult | { failure: string } | null> {
    try {
      return await this.renderer.render(request);
    } catch (error) {
      if (error instanceof RenderFailure) return { failure: error.message };
      throw error;
    }
  }

  /**
   * The card picture of a saved version. The picture of the page (`previews/v<n>.jpg`, made at
   * publish or by a background job) when Kith has one; otherwise the text picture, built on the
   * first request and kept in `previews/v<n>.svg`, and a background job is queued to make the
   * picture of the page for a later load. A version never changes, so a kept file never goes
   * stale. Kith writes them new (temp file, then rename) and never reads or writes through a link.
   */
  preview(pageId: string, n: number): PreviewPicture {
    const version = this.repository.version(pageId, n);
    if (!this.get(pageId) || !version) throw new HarnessError("NOT_FOUND", "No such version.");
    const dir = join(this.pagesRoot, pageId, "previews");
    const jpeg = readOwnFile(join(dir, `v${n}.jpg`), RENDER_LIMITS.thumbnailMaxBytes);
    if (jpeg && jpeg.length >= 3 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[2] === 0xff)
      return { body: jpeg, contentType: "image/jpeg", final: true };
    this.queueThumbnail(pageId, n, dir);
    const stored = readOwnFile(join(dir, `v${n}.svg`), PREVIEW_MAX_BYTES);
    if (stored) return { body: stored, contentType: "image/svg+xml", final: false };
    const svg = previewForVersion({
      title: version.summary.title,
      html: this.readVersionHtml(pageId, n),
    });
    // Not written: the picture is still right; it is built again next time.
    writeOwnFile(dir, `v${n}.svg`, svg);
    return { body: Buffer.from(svg, "utf8"), contentType: "image/svg+xml", final: false };
  }

  /**
   * Makes the picture of an older version in the background, unless the renderer is known to be
   * unavailable, one is waiting or failed for it, or `maxWaitingThumbnails` already wait (then
   * nothing is marked: the next load tries again). The renderer reads the version only when the
   * job's slot comes. Never throws.
   */
  private queueThumbnail(pageId: string, n: number, dir: string): void {
    const key = `${pageId}:${n}`;
    if (
      this.renderer.knownUnavailable() ||
      this.thumbnailJobs.has(key) ||
      this.thumbnailFailed.has(key) ||
      this.thumbnailJobs.size >= RENDER_LIMITS.maxWaitingThumbnails
    )
      return;
    this.thumbnailJobs.add(key);
    void (async () => {
      try {
        const thumbnail = await this.renderer.thumbnail(() => ({
          html: this.readVersionHtml(pageId, n),
          libraries: this.libraries.forVersion(pageId, n),
        }));
        // The page may have been deleted meanwhile: its folder is not made again.
        if (thumbnail.jpeg) {
          if (this.repository.version(pageId, n)) writeOwnFile(dir, `v${n}.jpg`, thumbnail.jpeg);
        } else if (thumbnail.pageFault) {
          // Only its own render failing marks it; a worker lost over another page, or no
          // renderer, leaves it to be tried on a later load.
          this.thumbnailFailed.add(key);
        }
      } catch {
        /* a failed job leaves the text picture */
      } finally {
        this.thumbnailJobs.delete(key);
      }
    })();
  }

  /** A saved version's file, as stored (library markers, no frame script). */
  readVersionHtml(pageId: string, n: number): string {
    if (!this.repository.version(pageId, n))
      throw new HarnessError("NOT_FOUND", "No such version.");
    return readVersion(this.pagesRoot, pageId, n).toString("utf8");
  }

  /**
   * The version as a file to keep: libraries put in, and a policy first in `<head>` that keeps it
   * from reaching anything when it is opened from disk. No frame script.
   */
  downloadHtml(pageId: string, n: number): string {
    return firstInHead(
      withLibraries(this.readVersionHtml(pageId, n), this.libraries.forVersion(pageId, n)),
      DOWNLOAD_META,
    );
  }

  /** **Not now** on an agent's library request in the page's Chat: the choice is answered. */
  answerLibraryRequest(pageId: string, messageId: string): PageMessage {
    const message = this.repository.message(messageId);
    if (!message || message.pageId !== pageId || !message.libraryRequest)
      throw new HarnessError("NOT_FOUND", "No such library request.");
    return this.updateMessage(messageId, {
      libraryRequest: { ...message.libraryRequest, answer: "not_now" },
    });
  }

  // Drafts the agent left unpublished: a card in the Chat (Preview, Publish, Discard).

  /** Where an open card's draft is kept, as it was when the card was made (outside work/). */
  private draftFile(pageId: string): string {
    return join(this.pagesRoot, pageId, "draft.html");
  }

  /**
   * The page's work file as Kith reads a candidate (a regular file inside work/, no link, within
   * the size limit), with its sha256; null when there is none Kith would read.
   */
  async readWorkFile(pageId: string): Promise<{ bytes: Buffer; sha256: string } | null> {
    const work = this.workDir(pageId);
    const read = await readCandidate(work, join(work, "page.html"));
    if ("refused" in read) return null;
    return { bytes: read.bytes, sha256: createHash("sha256").update(read.bytes).digest("hex") };
  }

  /** The open draft card of the page (at most one). */
  openDraft(pageId: string): PageMessage | null {
    return (
      this.repository
        .draftMessages(pageId)
        .findLast((message) => message.draft?.state === "open") ?? null
    );
  }

  private setDraft(message: PageMessage, draft: PageDraftCard, versionN?: number): PageMessage {
    return this.updateMessage(message.id, {
      draft,
      ...(versionN !== undefined ? { versionN } : {}),
    });
  }

  /** Closes the open card, if any: the agent submitted, or a newer draft has its own card. */
  supersedeDraft(pageId: string): void {
    const open = this.openDraft(pageId);
    if (!open?.draft) return;
    this.setDraft(open, { ...open.draft, state: "superseded" });
    removeFile(this.draftFile(pageId));
  }

  /**
   * At the end of a turn that published nothing: when the work file changed during the turn
   * (`startSha256`: as the turn began) and differs from the latest version, Kith keeps a copy and
   * posts a card for the user to decide. It supersedes an open card. Returns the card, or null.
   */
  async offerDraft(
    pageId: string,
    startSha256: string | null,
    reply: string,
  ): Promise<PageMessage | null> {
    const current = await this.readWorkFile(pageId);
    if (!current || current.sha256 === startSha256) return null;
    const latest = this.latestVersion(pageId);
    if (latest > 0 && this.repository.version(pageId, latest)?.sha256 === current.sha256)
      return null;
    if (!this.repository.get(pageId)) return null;
    this.supersedeDraft(pageId);
    writeFileSync(this.draftFile(pageId), current.bytes, { mode: 0o600 });
    return this.addMessage(pageId, "system", DRAFT_CARD_TEXT, "done", {
      draft: {
        sha256: current.sha256,
        whatChanged: draftWhatChanged(reply),
        state: "open",
        version: null,
        problems: [],
        told: false,
      },
    });
  }

  /** The open card's message, or why it cannot be acted on. */
  private openCard(pageId: string, messageId: string): PageMessage & { draft: PageDraftCard } {
    const message = this.repository.message(messageId);
    if (!message || message.pageId !== pageId || !message.draft)
      throw new HarnessError("NOT_FOUND", "No such draft.");
    if (message.draft.state !== "open")
      throw new HarnessError(
        "VERSION_CONFLICT",
        message.draft.state === "superseded"
          ? "A newer draft replaced this one."
          : `This draft was ${message.draft.state} already.`,
      );
    return message as PageMessage & { draft: PageDraftCard };
  }

  /**
   * The card's draft as Kith kept it, checked against the card's sha256. The work file is not
   * looked at: a fresh session puts the latest version back there, and a newer draft has its own
   * card, which supersedes this one.
   */
  private keptDraft(card: PageMessage & { draft: PageDraftCard }): Buffer {
    let kept: Buffer | null = null;
    try {
      kept = readFileSync(this.draftFile(card.pageId));
    } catch {
      kept = null;
    }
    if (!kept || createHash("sha256").update(kept).digest("hex") !== card.draft.sha256)
      throw new HarnessError(
        "VERSION_CONFLICT",
        "Kith no longer has this draft. Ask the agent to submit the page, or send a message.",
      );
    return kept;
  }

  /** Publish and Discard wait for the agent's turn to end. */
  private notWhileRunning(pageId: string, what: string): void {
    if (this.sessions?.running(pageId))
      throw new HarnessError(
        "VERSION_CONFLICT",
        `The agent is working on the page. ${what} after its turn ends.`,
      );
  }

  /** After the user's choice: the page waits for nothing more, unless a turn or a secret does. */
  private settleAfterDraft(pageId: string): void {
    if (this.sessions?.running(pageId) || this.pending.has(pageId)) return;
    if (this.repository.get(pageId)?.status === "needs_you") this.setStatus(pageId, "idle");
  }

  /**
   * Publish, on a draft card: the kept draft goes through the path `submit_page` uses (the same
   * check, secrets, sections and libraries). A failed check is shown on the card; a flagged
   * secret waits for the user's answer as after an agent's failed submits.
   */
  async publishDraftCard(
    pageId: string,
    messageId: string,
    options: Pick<PublishOptions, "rendered" | "uncheckedBefore"> = {},
  ): Promise<PageMessage> {
    const card = this.openCard(pageId, messageId);
    this.notWhileRunning(pageId, "Publish");
    const bytes = this.keptDraft(card);
    let flagged: PendingSecret | null = null;
    const result = await this.publish(pageId, bytes, card.draft.whatChanged, {
      onSecret: (secret) => {
        flagged = secret;
      },
      ...options,
    });
    // Answered meanwhile (a second click, a newer draft): the card as it is now.
    const now = this.repository.message(messageId);
    if (!now) return card;
    if (now.draft?.state !== "open") return now;
    if (!result.ok) {
      // Held for the user's answer only when the secret is all that is wrong.
      if (flagged && result.problems.every((problem) => problem.rule === "secret")) {
        this.holdSecret(pageId, flagged, messageId);
        if (result.unchecked !== undefined) this.pendingUnchecked.set(pageId, result.unchecked);
        this.setStatus(pageId, "needs_you");
      }
      return this.setDraft(now, {
        ...now.draft,
        problems: result.problems.map(
          (problem) =>
            `${problem.message}${problem.section ? ` (section ${problem.section})` : ""}`,
        ),
      });
    }
    removeFile(this.draftFile(pageId));
    // The agent works on what was published: a fresh session may have put an older version in
    // its file meanwhile. Publish is refused while a turn runs, so nothing writes it now.
    this.restoreWorkFile(pageId, result.version);
    const message = this.setDraft(
      now,
      { ...now.draft, state: "published", version: result.version, problems: [] },
      result.version,
    );
    this.settleAfterDraft(pageId);
    return message;
  }

  /** Discard, on a draft card: the work file is put back to the latest version. */
  async discardDraftCard(pageId: string, messageId: string): Promise<PageMessage> {
    const card = this.openCard(pageId, messageId);
    this.notWhileRunning(pageId, "Discard");
    const latest = this.latestVersion(pageId);
    // The work file holds this draft, the latest version (put back by a fresh session) or
    // nothing; anything else is the agent's newer work, which Discard does not remove.
    const current = await this.readWorkFile(pageId);
    const latestSha = latest > 0 ? this.repository.version(pageId, latest)?.sha256 : undefined;
    if (current && current.sha256 !== card.draft.sha256 && current.sha256 !== latestSha)
      throw new HarnessError(
        "VERSION_CONFLICT",
        "The agent's page file changed since this draft was offered. Ask the agent about it, or send a message.",
      );
    const target = join(this.workDir(pageId), "page.html");
    if (latest > 0) this.restoreWorkFile(pageId, latest);
    else removeFromWork(target, join(this.pagesRoot, pageId));
    removeFile(this.draftFile(pageId));
    const message = this.setDraft(card, { ...card.draft, state: "discarded", problems: [] });
    this.settleAfterDraft(pageId);
    return message;
  }

  /**
   * The user's choices on draft cards the agent was not told of yet, as notes for its next turn,
   * with the cards they come from (`markDraftNotesTold` once the turn started).
   */
  draftNotes(pageId: string): { notes: string[]; messageIds: string[] } {
    const notes: string[] = [];
    const messageIds: string[] = [];
    for (const message of this.repository.draftMessages(pageId)) {
      if (!message.draft || message.draft.told) continue;
      const note = draftNote(message.draft);
      if (!note) continue;
      notes.push(note);
      messageIds.push(message.id);
    }
    return { notes, messageIds };
  }

  /** The agent's turn with these cards' notes started: they are not told again. */
  markDraftNotesTold(messageIds: readonly string[]): void {
    for (const id of messageIds) {
      const message = this.repository.message(id);
      if (message?.draft && !message.draft.told)
        this.repository.updateMessage(id, { draft: { ...message.draft, told: true } });
    }
  }

  /** The open card's kept draft, for its preview: only by the card's sha256. */
  draftPreview(
    pageId: string,
    sha256: string,
  ): { html: string; libraries: LibraryRelease[] } | null {
    const open = this.openDraft(pageId);
    if (!open?.draft || open.draft.sha256 !== sha256) return null;
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.draftFile(pageId));
    } catch {
      return null;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) return null;
    return { html: bytes.toString("utf8"), libraries: this.libraries.forPublish(pageId) };
  }

  /** The user said this text is not a secret in this page: later checks let it pass. */
  allowSecret(pageId: string, value: string): void {
    this.repository.addOverride(pageId, secretHash(value));
  }

  /** Keeps flagged text for the user's answer: in memory only. */
  holdSecret(pageId: string, secret: PendingSecret, draftMessageId?: string): void {
    this.pending.set(pageId, secret);
    this.pendingUnchecked.delete(pageId);
    if (draftMessageId) this.pendingDraft.set(pageId, draftMessageId);
    else this.pendingDraft.delete(pageId);
  }

  /** Forgets the flagged text without an answer to the page's agent (a task page's answer). */
  forgetSecret(pageId: string): void {
    this.pending.delete(pageId);
    this.pendingUnchecked.delete(pageId);
  }

  /** The flagged text waiting for the user's answer (only for the user's own dialog). */
  pendingSecret(pageId: string): PendingSecret | null {
    return this.pending.get(pageId) ?? null;
  }

  /**
   * The user's answer about the flagged text. Allowed: it is stored (as its sha256) and the agent
   * is asked to submit again; not allowed: the agent is asked to remove it. Either way the
   * pending text is forgotten and the next turn runs.
   */
  async resolveSecret(pageId: string, allow: boolean): Promise<PageMessage> {
    const pending = this.pending.get(pageId);
    if (!pending) throw new HarnessError("NOT_FOUND", "Nothing is waiting for your answer.");
    this.pending.delete(pageId);
    const draftMessageId = this.pendingDraft.get(pageId);
    this.pendingDraft.delete(pageId);
    const uncheckedBefore = this.pendingUnchecked.get(pageId);
    this.pendingUnchecked.delete(pageId);
    if (allow) this.allowSecret(pageId, pending.text);
    const card = draftMessageId ? this.repository.message(draftMessageId) : null;
    if (allow && card?.draft?.state === "open") {
      // Flagged by a draft card's Publish: the card is published again, with nothing for the
      // agent. While a turn runs, the card waits for the user's Publish.
      this.setDraft(card, { ...card.draft, problems: [] });
      // Its bytes passed the render check before the hold: not rendered again.
      if (!this.sessions?.running(pageId))
        return this.publishDraftCard(pageId, card.id, {
          rendered: true,
          ...(uncheckedBefore !== undefined ? { uncheckedBefore } : {}),
        });
      return this.repository.message(card.id) ?? card;
    }
    const message = this.addMessage(
      pageId,
      "system",
      allow
        ? "The flagged text is allowed. Submit the page again."
        : "Remove the flagged text and submit again.",
      "queued",
    );
    // A turn still running keeps the page working; the message waits for it.
    if (!this.sessions?.running(pageId)) this.setStatus(pageId, "idle");
    this.sessions?.pump(pageId);
    return message;
  }

  /**
   * Another agent for the page (after a usage limit, or by choice). Its saved session is dropped:
   * the new agent starts with the latest version and the chat so far.
   */
  async switchAgent(
    pageId: string,
    runtime: PageRuntime,
    model: string,
    reasoning: string | null = null,
  ): Promise<Page> {
    const page = this.repository.get(pageId);
    if (!page) throw new HarnessError("NOT_FOUND", "Page not found.");
    // The message the old agent was answering goes to the new one.
    await this.sessions?.stop(pageId, { requeue: true });
    const record = this.repository.update(pageId, {
      runtime,
      model,
      reasoning,
      nativeSession: null,
      sessionIdentity: null,
      usageHoldUntil: null,
      needsBiggerModel: false,
      status: "idle",
    });
    this.emitPage(pageId);
    this.sessions?.pump(pageId);
    return publicPage(record);
  }

  // Messages and events, shared with the session service.

  addMessage(
    pageId: string,
    role: PageMessageRole,
    text: string,
    status: PageMessageStatus,
    extra: {
      parts?: PagePartComment[];
      versionN?: number | null;
      libraryRequest?: PageLibraryRequest | null;
      savedRule?: PageMessage["savedRule"] | null;
      draft?: PageDraftCard | null;
    } = {},
  ): PageMessage {
    const message = this.repository.addMessage({ pageId, role, text, status, ...extra });
    this.emitMessage(message);
    return message;
  }

  updateMessage(
    id: string,
    patch: Partial<
      Pick<PageMessage, "text" | "status" | "parts" | "versionN" | "libraryRequest" | "draft">
    >,
  ): PageMessage {
    const message = this.repository.updateMessage(id, patch);
    this.emitMessage(message);
    return message;
  }

  emitMessage(message: PageMessage, delta?: string): void {
    this.events.append("page.message", {
      projectId: this.repository.get(message.pageId)?.projectId ?? null,
      payload: {
        pageId: message.pageId,
        messageId: message.id,
        role: message.role,
        status: message.status,
        ...(delta !== undefined ? { delta } : {}),
      },
    });
  }

  update(pageId: string, patch: PageUpdate): PageRecord {
    const record = this.repository.update(pageId, patch);
    this.emitPage(pageId);
    return record;
  }

  setStatus(pageId: string, status: Page["status"]): void {
    if (this.repository.get(pageId)?.status === status) return;
    this.update(pageId, { status });
  }

  emitPage(pageId: string): void {
    const page = this.repository.get(pageId);
    if (!page) return;
    this.events.append("page.updated", {
      projectId: page.projectId,
      payload: { pageId, status: page.status },
    });
  }

  /** The latest version's number, or 0. */
  latestVersion(pageId: string): number {
    return this.repository.versions(pageId).at(-1)?.n ?? 0;
  }

  /** A version's accent hue, or null (no hex accent, or the file cannot be read). */
  private versionAccentHue(pageId: string, n: number): number | null {
    try {
      return accentHue(readVersion(this.pagesRoot, pageId, n).toString("utf8"));
    } catch {
      return null;
    }
  }

  /**
   * The accent hues of the most recently changed pages with a version (at most `count`), read
   * from their latest versions, leaving out `except`: what a starting look avoids.
   */
  recentAccentHues(except: string | null, count = 5): number[] {
    const latest = this.repository.latestVersions();
    const hues: number[] = [];
    for (const page of this.repository.list()) {
      if (hues.length >= count) break;
      const n = latest.get(page.id);
      if (page.id === except || !n) continue;
      const hue = this.versionAccentHue(page.id, n);
      if (hue !== null) hues.push(hue);
    }
    return hues;
  }

  /**
   * The look note for a page's turn: the starting look for a page with no version, else the look
   * to start from if the user asks for another (away from the page's own too). Drawn from the
   * page and its version, so every turn on the same version is told the same.
   */
  lookNote(pageId: string): string {
    const latest = this.latestVersion(pageId);
    const recent = this.recentAccentHues(pageId);
    if (latest === 0) return startingLookNote(drawLook(pageId, recent));
    const own = this.versionAccentHue(pageId, latest);
    return spareLookNote(
      drawLook(`${pageId}:v${latest}`, own === null ? recent : [own, ...recent]),
    );
  }

  /** Copies a saved version's file to `work/page.html`, so the agent edits the current page. */
  restoreWorkFile(pageId: string, n: number): string {
    const target = join(this.workDir(pageId), "page.html");
    writeWorkFile(target, readVersion(this.pagesRoot, pageId, n));
    return target;
  }
}

/** What a page question is about, in the Chat's words: the site, or the folder. */
export function questionSubject(question: PageQuestion): string {
  const details = question.details;
  if (details.sandboxQuestion === "folder") {
    const folders = Array.isArray(details.grantFolders) ? details.grantFolders : [];
    return `the folder ${String(folders[0] ?? question.resource ?? "")}`;
  }
  const host = typeof details.host === "string" ? details.host : (question.resource ?? "");
  const port = typeof details.port === "number" ? details.port : null;
  return siteLabel(host, port);
}

/** Whether a path is an existing folder. */
function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The folder a page's folder question is about. */
function folderOf(question: PageQuestion): string | null {
  const folders = question.details.grantFolders;
  return question.details.sandboxQuestion === "folder" && Array.isArray(folders)
    ? String(folders[0])
    : null;
}

/** How much of the user's earlier message a website note quotes. */
const QUOTE_MAX = 4000;

/** Text in a code fence longer than any run of backticks inside it. */
function fenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}
