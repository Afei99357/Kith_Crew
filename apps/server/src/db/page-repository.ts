import {
  HarnessError,
  type Page,
  type PageAccessEntry,
  type PageAttachment,
  type PageChanges,
  type PageDraftCard,
  type PageLibraryRequest,
  type PageMessage,
  type PageMessageRole,
  type PageMessageStatus,
  type PagePartComment,
  type PageRuntime,
  type PageStatus,
  type PageSummary,
  PageSummarySchema,
  type PageVersion,
  type PageWebsitesMode,
} from "@kith/contracts";
import type { SectionHash } from "../pages/page-changes.js";
import type { LibraryEntry } from "../pages/page-libraries.js";
import { type Database, nowIso } from "./database.js";
import { newId } from "./repositories.js";

/** A page as the server keeps it: the page plus its saved provider session. */
export interface PageRecord extends Page {
  nativeSession: string | null;
  /** Hash of what the saved session was opened with; resume only when it still matches. */
  sessionIdentity: string | null;
  /** Until when a usage limit holds this page's agent. */
  usageHoldUntil: string | null;
  /** The plan step of the session that made it; null when the lead's planning turn made it. */
  stepId: string | null;
  /** "Look here first": paths in the project the agent reads first. */
  pointAt: string[];
  /** The skills chosen for the page, by id; null for a page made before they were kept. */
  skillIds: string[] | null;
}

export type PageUpdate = Partial<
  Pick<
    PageRecord,
    | "title"
    | "projectId"
    | "runtime"
    | "model"
    | "reasoning"
    | "status"
    | "nativeSession"
    | "sessionIdentity"
    | "usageHoldUntil"
    | "needsBiggerModel"
    | "websitesMode"
    | "pointAt"
    | "skillIds"
  >
>;

interface PageRow {
  id: string;
  title: string;
  project_id: string | null;
  runtime: string;
  model: string;
  reasoning: string | null;
  status: string;
  native_session: string | null;
  session_identity: string | null;
  usage_hold_until: string | null;
  needs_bigger_model: number;
  websites_mode: string | null;
  point_at_json: string | null;
  skill_ids_json: string | null;
  task_id: string | null;
  step_id: string | null;
  /** From the join with tasks: the task's title, null when there is no such task. */
  task_title: string | null;
  created_at: string;
  updated_at: string;
}

/** A page row with its task's title (one join: the list reads no task per page). */
const PAGE_SELECT =
  "SELECT pages.*, tasks.title AS task_title FROM pages LEFT JOIN tasks ON tasks.id = pages.task_id";

interface VersionRow {
  page_id: string;
  n: number;
  what_changed: string;
  sha256: string;
  summary_json: string;
  script_error: string | null;
  created_at: string;
  changed_json: string | null;
  sections_json: string | null;
  rest_sha256: string | null;
}

interface MessageRow {
  id: string;
  page_id: string;
  role: string;
  text: string;
  status: string;
  parts_json: string;
  version_n: number | null;
  library_request_json: string | null;
  saved_rule_json: string | null;
  draft_json: string | null;
  created_at: string;
}

/** A row of `page_libraries`: a library the user added, or a built-in one turned on or off. */
export interface PageLibraryRow {
  id: string;
  builtIn: boolean;
  enabled: boolean;
  /** Hidden from new pages; kept while a page version uses it. */
  removed: boolean;
  source: "npm" | "file" | null;
  /** The current release of a library the user added. */
  release: LibraryEntry | null;
}

/** A page attachment as stored: the file Kith keeps it in, and whose it is. */
export interface PageAttachmentRecord extends PageAttachment {
  pageId: string | null;
  messageId: string | null;
  /** The file name Kith made (never the uploaded name). */
  file: string;
  createdAt: number;
}

interface AttachmentRow {
  id: string;
  page_id: string | null;
  message_id: string | null;
  name: string;
  media_type: string;
  bytes: number;
  file: string;
  created_at: number;
}

function mapAttachment(row: AttachmentRow): PageAttachmentRecord {
  return {
    id: row.id,
    name: row.name,
    mediaType: row.media_type as PageAttachment["mediaType"],
    bytes: row.bytes,
    pageId: row.page_id,
    messageId: row.message_id,
    file: row.file,
    createdAt: row.created_at,
  };
}

/** What a message shows of its attachment. */
function shownAttachment(record: PageAttachmentRecord): PageAttachment {
  return { id: record.id, name: record.name, mediaType: record.mediaType, bytes: record.bytes };
}

const PAGE_COLUMNS: Record<keyof PageUpdate, string> = {
  title: "title",
  projectId: "project_id",
  runtime: "runtime",
  model: "model",
  reasoning: "reasoning",
  status: "status",
  nativeSession: "native_session",
  sessionIdentity: "session_identity",
  usageHoldUntil: "usage_hold_until",
  needsBiggerModel: "needs_bigger_model",
  websitesMode: "websites_mode",
  pointAt: "point_at_json",
  skillIds: "skill_ids_json",
};

function mapPage(row: PageRow): PageRecord {
  return {
    id: row.id,
    title: row.title,
    projectId: row.project_id,
    runtime: row.runtime as PageRuntime,
    model: row.model,
    reasoning: row.reasoning,
    status: row.status as PageStatus,
    nativeSession: row.native_session,
    sessionIdentity: row.session_identity,
    usageHoldUntil: row.usage_hold_until,
    needsBiggerModel: row.needs_bigger_model === 1,
    taskId: row.task_id ?? null,
    taskTitle: row.task_id ? (row.task_title ?? null) : null,
    taskDeleted: row.task_id !== null && row.task_title === null,
    websitesMode: (row.websites_mode ?? "ask") as PageWebsitesMode,
    stepId: row.step_id ?? null,
    pointAt: row.point_at_json ? (JSON.parse(row.point_at_json) as string[]) : [],
    skillIds: row.skill_ids_json ? (JSON.parse(row.skill_ids_json) as string[]) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * A stored summary, read without a kind a version saved before pages had none (the schema drops
 * it). One that fails the schema is read as stored: reading a page never throws over its summary.
 */
function storedSummary(json: string): PageSummary {
  const raw = JSON.parse(json) as PageSummary;
  const parsed = PageSummarySchema.safeParse(raw);
  return parsed.success ? parsed.data : raw;
}

function mapVersion(row: VersionRow): PageVersion {
  return {
    pageId: row.page_id,
    n: row.n,
    whatChanged: row.what_changed,
    sha256: row.sha256,
    summary: storedSummary(row.summary_json),
    scriptError: row.script_error,
    createdAt: row.created_at,
    changes:
      row.changed_json === null
        ? null
        : // Saved before page-wide changes were recorded: none.
          { pageWide: false, ...(JSON.parse(row.changed_json) as Omit<PageChanges, "pageWide">) },
  };
}

function mapMessage(row: MessageRow, attachments: PageAttachment[] = []): PageMessage {
  return {
    id: row.id,
    pageId: row.page_id,
    role: row.role as PageMessageRole,
    text: row.text,
    status: row.status as PageMessageStatus,
    parts: JSON.parse(row.parts_json) as PagePartComment[],
    versionN: row.version_n,
    attachments,
    ...(row.library_request_json
      ? { libraryRequest: JSON.parse(row.library_request_json) as PageLibraryRequest }
      : {}),
    ...(row.saved_rule_json
      ? { savedRule: JSON.parse(row.saved_rule_json) as NonNullable<PageMessage["savedRule"]> }
      : {}),
    ...(row.draft_json ? { draft: JSON.parse(row.draft_json) as PageDraftCard } : {}),
    createdAt: row.created_at,
  };
}

/** Pages, their versions, chat messages and secret overrides. A page is not a task. */
export class PageRepository {
  constructor(private readonly database: Database) {}

  private get db() {
    return this.database.raw;
  }

  create(input: {
    title: string;
    projectId: string | null;
    runtime: PageRuntime;
    model: string;
    reasoning: string | null;
    folders: string[];
    /** An id Kith chose before (a task page's first submit); default a new one. */
    id?: string;
    taskId?: string | null;
    stepId?: string | null;
  }): PageRecord {
    const id = input.id ?? newId("page");
    const now = nowIso();
    this.database.transaction((db) => {
      db.prepare(
        `INSERT INTO pages (id, title, project_id, runtime, model, reasoning, status,
          task_id, step_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?)`,
      ).run(
        id,
        input.title,
        input.projectId,
        input.runtime,
        input.model,
        input.reasoning,
        input.taskId ?? null,
        input.stepId ?? null,
        now,
        now,
      );
      const folder = db.prepare("INSERT OR IGNORE INTO page_folders (page_id, path) VALUES (?, ?)");
      for (const path of input.folders) folder.run(id, path);
    });
    return this.get(id) as PageRecord;
  }

  get(id: string): PageRecord | null {
    const row = this.db.prepare(`${PAGE_SELECT} WHERE pages.id = ?`).get(id) as PageRow | undefined;
    return row ? mapPage(row) : null;
  }

  /** Newest change first. `projectId: null` lists the pages with no project. */
  list(filter: { projectId?: string | null } = {}): PageRecord[] {
    const order = "ORDER BY pages.updated_at DESC, pages.rowid DESC";
    const rows =
      filter.projectId === undefined
        ? this.db.prepare(`${PAGE_SELECT} ${order}`).all()
        : filter.projectId === null
          ? this.db.prepare(`${PAGE_SELECT} WHERE pages.project_id IS NULL ${order}`).all()
          : this.db
              .prepare(`${PAGE_SELECT} WHERE pages.project_id = ? ${order}`)
              .all(filter.projectId);
    return (rows as unknown as PageRow[]).map(mapPage);
  }

  /** The pages a task's agents made, newest first (the task may since be deleted). */
  listByTask(taskId: string): PageRecord[] {
    const rows = this.db
      .prepare(
        `${PAGE_SELECT} WHERE pages.task_id = ? ORDER BY pages.created_at DESC, pages.rowid DESC`,
      )
      .all(taskId);
    return (rows as unknown as PageRow[]).map(mapPage);
  }

  update(id: string, patch: PageUpdate): PageRecord {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, column] of Object.entries(PAGE_COLUMNS) as Array<[keyof PageUpdate, string]>) {
      // A key given as undefined is left as it is; null clears it.
      if (patch[key] === undefined) continue;
      sets.push(`${column} = ?`);
      const value = patch[key] ?? null;
      values.push(
        typeof value === "boolean"
          ? value
            ? 1
            : 0
          : Array.isArray(value)
            ? JSON.stringify(value)
            : value,
      );
    }
    sets.push("updated_at = ?");
    values.push(nowIso());
    this.db.prepare(`UPDATE pages SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    const page = this.get(id);
    if (!page) throw new Error(`Page ${id} not found.`);
    return page;
  }

  /**
   * Sets the page's skill ids and leaves `updated_at` as it was: for a data move at start-up,
   * which is not a change the user made to the page.
   */
  setSkillIds(id: string, skillIds: string[]): void {
    this.db
      .prepare("UPDATE pages SET skill_ids_json = ? WHERE id = ?")
      .run(JSON.stringify(skillIds), id);
  }

  /** Removes the page with its folders, versions, messages and overrides. */
  delete(id: string): void {
    this.db.prepare("DELETE FROM pages WHERE id = ?").run(id);
  }

  /** The folders the user added, in the order added. */
  folders(pageId: string): string[] {
    return (
      this.db
        .prepare("SELECT path FROM page_folders WHERE page_id = ? ORDER BY rowid")
        .all(pageId) as Array<{ path: string }>
    ).map((row) => row.path);
  }

  /** Adds a folder the page's agent reads (a folder already there stays where it is). */
  addFolder(pageId: string, path: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO page_folders (page_id, path) VALUES (?, ?)")
      .run(pageId, path);
  }

  /** Removes a folder the page's agent reads (nothing to remove is not an error). */
  removeFolder(pageId: string, path: string): void {
    this.db.prepare("DELETE FROM page_folders WHERE page_id = ? AND path = ?").run(pageId, path);
  }

  /** The page's own website and folder answers, in the order given. */
  access(pageId: string): PageAccessEntry[] {
    return this.db
      .prepare("SELECT kind, value, action FROM page_access WHERE page_id = ? ORDER BY rowid")
      .all(pageId) as unknown as PageAccessEntry[];
  }

  /** Saves an answer for this page; the latest answer about the same site or folder wins. */
  addAccess(pageId: string, entry: PageAccessEntry): void {
    this.db
      .prepare(
        `INSERT INTO page_access (page_id, kind, value, action) VALUES (?, ?, ?, ?)
         ON CONFLICT (page_id, kind, value) DO UPDATE SET action = excluded.action`,
      )
      .run(pageId, entry.kind, entry.value, entry.action);
  }

  /** Removes one answer (nothing to remove is not an error). */
  removeAccess(pageId: string, entry: PageAccessEntry): void {
    this.db
      .prepare(
        "DELETE FROM page_access WHERE page_id = ? AND kind = ? AND value = ? AND action = ?",
      )
      .run(pageId, entry.kind, entry.value, entry.action);
  }

  /** Records a published version. Throws when version `n` already exists. */
  addVersion(input: {
    pageId: string;
    n: number;
    whatChanged: string;
    sha256: string;
    summary: PageSummary;
    /** Which sections changed against the version before; absent: not recorded. */
    changes?: PageChanges | null;
    /** Each section's hash, for comparing the next version; absent: not recorded. */
    sections?: SectionHash[] | null;
    /** The hash of the page with its sections taken out; absent: not recorded. */
    rest?: string | null;
    /** The library releases the version uses; absent: not recorded (the built-in ones). */
    libraries?: LibraryEntry[] | null;
  }): PageVersion {
    const now = nowIso();
    this.database.transaction((db) => {
      db.prepare(
        `INSERT INTO page_versions
          (page_id, n, what_changed, sha256, summary_json, changed_json, sections_json, rest_sha256,
           libraries_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.pageId,
        input.n,
        input.whatChanged,
        input.sha256,
        JSON.stringify(input.summary),
        input.changes ? JSON.stringify(input.changes) : null,
        input.sections ? JSON.stringify(input.sections) : null,
        input.rest ?? null,
        input.libraries ? JSON.stringify(input.libraries) : null,
        now,
      );
      db.prepare("UPDATE pages SET updated_at = ? WHERE id = ?").run(now, input.pageId);
    });
    return this.version(input.pageId, input.n) as PageVersion;
  }

  versions(pageId: string): PageVersion[] {
    return (
      this.db
        .prepare("SELECT * FROM page_versions WHERE page_id = ? ORDER BY n")
        .all(pageId) as unknown as VersionRow[]
    ).map(mapVersion);
  }

  /** Each page's newest version number (pages with no version are left out). */
  latestVersions(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT page_id, MAX(n) AS n FROM page_versions GROUP BY page_id")
      .all() as Array<{ page_id: string; n: number }>;
    return new Map(rows.map((row) => [row.page_id, row.n]));
  }

  version(pageId: string, n: number): PageVersion | null {
    const row = this.db
      .prepare("SELECT * FROM page_versions WHERE page_id = ? AND n = ?")
      .get(pageId, n) as VersionRow | undefined;
    return row ? mapVersion(row) : null;
  }

  /**
   * The newest version before `n` with its section hashes and the hash of the rest (each null
   * when it was saved without them), or null when there is no version before `n`.
   */
  previousSections(
    pageId: string,
    n: number,
  ): { n: number; sections: SectionHash[] | null; rest: string | null } | null {
    const row = this.db
      .prepare(
        "SELECT n, sections_json, rest_sha256 FROM page_versions WHERE page_id = ? AND n < ? ORDER BY n DESC LIMIT 1",
      )
      .get(pageId, n) as
      | { n: number; sections_json: string | null; rest_sha256: string | null }
      | undefined;
    if (!row) return null;
    return {
      n: row.n,
      sections:
        row.sections_json === null ? null : (JSON.parse(row.sections_json) as SectionHash[]),
      rest: row.rest_sha256,
    };
  }

  /** The library releases a version was published with; null when not recorded (saved before). */
  versionLibraries(pageId: string, n: number): LibraryEntry[] | null {
    const row = this.db
      .prepare("SELECT libraries_json FROM page_versions WHERE page_id = ? AND n = ?")
      .get(pageId, n) as { libraries_json: string | null } | undefined;
    return row?.libraries_json ? (JSON.parse(row.libraries_json) as LibraryEntry[]) : null;
  }

  /** The newest version's library releases (null: none, or not recorded). */
  latestVersionLibraries(pageId: string): LibraryEntry[] | null {
    const row = this.db
      .prepare("SELECT libraries_json FROM page_versions WHERE page_id = ? ORDER BY n DESC LIMIT 1")
      .get(pageId) as { libraries_json: string | null } | undefined;
    return row?.libraries_json ? (JSON.parse(row.libraries_json) as LibraryEntry[]) : null;
  }

  /** Every release of a library the user added that some page version uses: id and version. */
  usedLibraryReleases(): Array<{ id: string; version: string }> {
    return this.db
      .prepare(
        `SELECT DISTINCT json_extract(entry.value, '$.id') AS id,
                json_extract(entry.value, '$.version') AS version
           FROM page_versions, json_each(page_versions.libraries_json) AS entry
          WHERE page_versions.libraries_json IS NOT NULL
            AND json_extract(entry.value, '$.builtIn') = 0`,
      )
      .all() as Array<{ id: string; version: string }>;
  }

  /** How many page versions use the library `id` (any release). */
  libraryVersionCount(id: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT page_versions.page_id || ':' || page_versions.n) AS n
           FROM page_versions, json_each(page_versions.libraries_json) AS entry
          WHERE page_versions.libraries_json IS NOT NULL
            AND json_extract(entry.value, '$.id') = ?`,
      )
      .get(id) as { n: number };
    return row.n;
  }

  libraryRows(): PageLibraryRow[] {
    return (
      this.db.prepare("SELECT * FROM page_libraries ORDER BY rowid").all() as Array<{
        id: string;
        built_in: number;
        enabled: number;
        removed: number;
        source: string | null;
        release_json: string | null;
      }>
    ).map((row) => ({
      id: row.id,
      builtIn: row.built_in === 1,
      enabled: row.enabled === 1,
      removed: row.removed === 1,
      source: row.source as PageLibraryRow["source"],
      release: row.release_json ? (JSON.parse(row.release_json) as LibraryEntry) : null,
    }));
  }

  saveLibraryRow(row: PageLibraryRow): void {
    this.db
      .prepare(
        `INSERT INTO page_libraries (id, built_in, enabled, removed, source, release_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET built_in = excluded.built_in, enabled = excluded.enabled,
           removed = excluded.removed, source = excluded.source,
           release_json = excluded.release_json, updated_at = excluded.updated_at`,
      )
      .run(
        row.id,
        row.builtIn ? 1 : 0,
        row.enabled ? 1 : 0,
        row.removed ? 1 : 0,
        row.source,
        row.release ? JSON.stringify(row.release) : null,
        nowIso(),
      );
  }

  deleteLibraryRow(id: string): void {
    this.db.prepare("DELETE FROM page_libraries WHERE id = ?").run(id);
  }

  /** The script error the user's browser reported for a version, or null to clear it. */
  setScriptError(pageId: string, n: number, error: string | null): void {
    this.db
      .prepare("UPDATE page_versions SET script_error = ? WHERE page_id = ? AND n = ?")
      .run(error, pageId, n);
  }

  addMessage(input: {
    pageId: string;
    role: PageMessageRole;
    text: string;
    status: PageMessageStatus;
    parts?: PagePartComment[];
    versionN?: number | null;
    libraryRequest?: PageLibraryRequest | null;
    savedRule?: PageMessage["savedRule"] | null;
    draft?: PageDraftCard | null;
  }): PageMessage {
    const id = newId("pmsg");
    this.db
      .prepare(
        `INSERT INTO page_messages
          (id, page_id, role, text, status, parts_json, version_n, library_request_json,
           saved_rule_json, draft_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.pageId,
        input.role,
        input.text,
        input.status,
        JSON.stringify(input.parts ?? []),
        input.versionN ?? null,
        input.libraryRequest ? JSON.stringify(input.libraryRequest) : null,
        input.savedRule ? JSON.stringify(input.savedRule) : null,
        input.draft ? JSON.stringify(input.draft) : null,
        nowIso(),
      );
    return this.message(id) as PageMessage;
  }

  message(id: string): PageMessage | null {
    const row = this.db.prepare("SELECT * FROM page_messages WHERE id = ?").get(id) as
      | MessageRow
      | undefined;
    return row ? this.withAttachments([row])[0]! : null;
  }

  updateMessage(
    id: string,
    patch: Partial<
      Pick<PageMessage, "text" | "status" | "parts" | "versionN" | "libraryRequest" | "draft">
    >,
  ): PageMessage {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.draft !== undefined) {
      sets.push("draft_json = ?");
      values.push(JSON.stringify(patch.draft));
    }
    if (patch.libraryRequest !== undefined) {
      sets.push("library_request_json = ?");
      values.push(JSON.stringify(patch.libraryRequest));
    }
    if (patch.text !== undefined) {
      sets.push("text = ?");
      values.push(patch.text);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(patch.status);
    }
    if (patch.parts !== undefined) {
      sets.push("parts_json = ?");
      values.push(JSON.stringify(patch.parts));
    }
    if (patch.versionN !== undefined) {
      sets.push("version_n = ?");
      values.push(patch.versionN);
    }
    if (sets.length > 0) {
      this.db
        .prepare(`UPDATE page_messages SET ${sets.join(", ")} WHERE id = ?`)
        .run(...values, id);
    }
    const message = this.message(id);
    if (!message) throw new Error(`Page message ${id} not found.`);
    return message;
  }

  /** Removes one message (an agent's reply that stayed empty). */
  /** The page's draft cards, oldest first. */
  draftMessages(pageId: string): PageMessage[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM page_messages WHERE page_id = ? AND draft_json IS NOT NULL ORDER BY rowid",
      )
      .all(pageId) as unknown as MessageRow[];
    return this.withAttachments(rows);
  }

  deleteMessage(id: string): void {
    this.db.prepare("DELETE FROM page_messages WHERE id = ?").run(id);
  }

  appendMessageText(id: string, delta: string): void {
    this.db.prepare("UPDATE page_messages SET text = text || ? WHERE id = ?").run(delta, id);
  }

  /**
   * The newest `limit` messages (1–200, default 50), older than message `before` when given,
   * oldest first. A `before` that is not a message of this page is a VALIDATION_ERROR.
   */
  messages(pageId: string, options: { before?: string; limit?: number } = {}): PageMessage[] {
    const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50) || 1));
    let rows: MessageRow[];
    if (options.before === undefined) {
      rows = this.db
        .prepare("SELECT * FROM page_messages WHERE page_id = ? ORDER BY rowid DESC LIMIT ?")
        .all(pageId, limit) as unknown as MessageRow[];
    } else {
      const cursor = this.db
        .prepare("SELECT rowid AS at FROM page_messages WHERE id = ? AND page_id = ?")
        .get(options.before, pageId) as { at: number } | undefined;
      if (!cursor) {
        throw new HarnessError("VALIDATION_ERROR", "before is not a message of this page.");
      }
      rows = this.db
        .prepare(
          "SELECT * FROM page_messages WHERE page_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?",
        )
        .all(pageId, cursor.at, limit) as unknown as MessageRow[];
    }
    return this.withAttachments(rows.reverse());
  }

  /** The oldest message still waiting for the agent. */
  nextQueued(pageId: string): PageMessage | null {
    const row = this.db
      .prepare(
        "SELECT * FROM page_messages WHERE page_id = ? AND status = 'queued' ORDER BY rowid LIMIT 1",
      )
      .get(pageId) as MessageRow | undefined;
    return row ? this.withAttachments([row])[0]! : null;
  }

  /**
   * At start-up nothing runs: working pages become interrupted, and so do messages that were
   * being read or written. Queued messages stay queued. Returns the pages it changed.
   */
  interruptRunning(): string[] {
    return this.database.transaction((db) => {
      const changed = (
        db
          .prepare(
            `SELECT id FROM pages WHERE status = 'working'
             UNION SELECT page_id FROM page_messages WHERE status IN ('reading', 'streaming')`,
          )
          .all() as Array<{ id: string }>
      ).map((row) => row.id);
      db.prepare(
        "UPDATE pages SET status = 'interrupted', updated_at = ? WHERE status = 'working'",
      ).run(nowIso());
      db.prepare(
        "UPDATE page_messages SET status = 'interrupted' WHERE status IN ('reading', 'streaming')",
      ).run();
      return changed;
    });
  }

  /** The sha256 of each text the user said is not a secret in this page. */
  overrides(pageId: string): string[] {
    return (
      this.db
        .prepare("SELECT value_sha256 FROM page_secret_overrides WHERE page_id = ? ORDER BY rowid")
        .all(pageId) as Array<{ value_sha256: string }>
    ).map((row) => row.value_sha256);
  }

  addOverride(pageId: string, valueSha256: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO page_secret_overrides (page_id, value_sha256) VALUES (?, ?)")
      .run(pageId, valueSha256);
  }

  /** Messages with the files they carry, in the order given. */
  private withAttachments(rows: MessageRow[]): PageMessage[] {
    if (rows.length === 0) return [];
    const found = (
      this.db
        .prepare(
          `SELECT * FROM page_attachments
           WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid`,
        )
        .all(JSON.stringify(rows.map((row) => row.id))) as unknown as AttachmentRow[]
    ).map(mapAttachment);
    const byMessage = new Map<string, PageAttachment[]>();
    for (const record of found) {
      const list = byMessage.get(record.messageId!) ?? [];
      list.push(shownAttachment(record));
      byMessage.set(record.messageId!, list);
    }
    return rows.map((row) => mapMessage(row, byMessage.get(row.id) ?? []));
  }

  // Attachments: staged (no message yet) or bound to a message.

  addAttachment(record: Omit<PageAttachmentRecord, "messageId">): void {
    this.db
      .prepare(
        `INSERT INTO page_attachments (id, page_id, message_id, name, media_type, bytes, file, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.pageId,
        record.name,
        record.mediaType,
        record.bytes,
        record.file,
        record.createdAt,
      );
  }

  attachment(id: string): PageAttachmentRecord | null {
    const row = this.db.prepare("SELECT * FROM page_attachments WHERE id = ?").get(id) as
      | AttachmentRow
      | undefined;
    return row ? mapAttachment(row) : null;
  }

  /** The bytes of every upload not yet sent with a message. */
  stagedBytes(): number {
    return (
      this.db
        .prepare(
          "SELECT COALESCE(SUM(bytes), 0) AS bytes FROM page_attachments WHERE message_id IS NULL",
        )
        .get() as { bytes: number }
    ).bytes;
  }

  /** Uploads not yet sent: of page `pageId`, or (null) uploaded before a page existed. */
  stagedAttachments(pageId: string | null): PageAttachmentRecord[] {
    const rows = (pageId === null
      ? this.db
          .prepare("SELECT * FROM page_attachments WHERE page_id IS NULL AND message_id IS NULL")
          .all()
      : this.db
          .prepare("SELECT * FROM page_attachments WHERE page_id = ? AND message_id IS NULL")
          .all(pageId)) as unknown as AttachmentRow[];
    return rows.map(mapAttachment);
  }

  /** Uploads not yet sent, made before `before` (ms). */
  staleAttachments(before: number): PageAttachmentRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM page_attachments WHERE message_id IS NULL AND created_at < ?")
        .all(before) as unknown as AttachmentRow[]
    ).map(mapAttachment);
  }

  /** The files sent with the page's messages. */
  pageAttachments(pageId: string): PageAttachmentRecord[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM page_attachments WHERE page_id = ? AND message_id IS NOT NULL ORDER BY created_at, rowid",
        )
        .all(pageId) as unknown as AttachmentRow[]
    ).map(mapAttachment);
  }

  /** Marks the uploads as sent with the message. */
  bindAttachments(pageId: string, messageId: string, ids: readonly string[]): void {
    this.database.transaction((db) => {
      const bind = db.prepare(
        "UPDATE page_attachments SET page_id = ?, message_id = ? WHERE id = ? AND message_id IS NULL",
      );
      for (const id of ids) {
        if (bind.run(pageId, messageId, id).changes !== 1)
          throw new HarnessError("NOT_FOUND", "An upload is unavailable. Attach the file again.");
      }
    });
  }

  deleteAttachment(id: string): void {
    this.db.prepare("DELETE FROM page_attachments WHERE id = ?").run(id);
  }
}
