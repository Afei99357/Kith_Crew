import type { DatabaseSync } from "node:sqlite";
import type { PageOpenQuestion } from "@kith/contracts";
import { type Database, nowIso } from "./database.js";

/** The page version a task was created from, as the task keeps it (the page may be gone). */
export interface TaskPageLinkRecord {
  taskId: string;
  pageId: string;
  version: number;
  sections: string[] | "all";
  createdAt: string;
  /** The newest version whose "older version" notice the user left alone; null: none. */
  dismissedVersion: number | null;
  /** The page's open questions the task's prompt carried; null: not recorded (made before). */
  questions: PageOpenQuestion[] | null;
  /** The page's words, normalized, that a settled question's because may not quote; null: not recorded. */
  pageWords: string | null;
}

interface LinkRow {
  task_id: string;
  page_id: string;
  version: number;
  sections_json: string;
  created_at: string;
  dismissed_version: number | null;
  questions_json: string | null;
  page_words: string | null;
}

const toRecord = (row: LinkRow): TaskPageLinkRecord => ({
  taskId: row.task_id,
  pageId: row.page_id,
  version: row.version,
  sections: JSON.parse(row.sections_json) as string[] | "all",
  createdAt: row.created_at,
  dismissedVersion: row.dismissed_version,
  questions:
    row.questions_json === null ? null : (JSON.parse(row.questions_json) as PageOpenQuestion[]),
  pageWords: row.page_words,
});

/** Links between tasks and the page versions they started from. */
export class TaskPageLinks {
  constructor(private readonly database: Database) {}

  private get db(): DatabaseSync {
    return this.database.raw;
  }

  link(
    taskId: string,
    page: {
      pageId: string;
      version: number;
      sections: string[] | "all";
      questions?: PageOpenQuestion[] | null;
      pageWords?: string | null;
    },
  ): TaskPageLinkRecord {
    this.db
      .prepare(
        "INSERT INTO task_page_links (task_id, page_id, version, sections_json, created_at, questions_json, page_words) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        taskId,
        page.pageId,
        page.version,
        JSON.stringify(page.sections),
        nowIso(),
        page.questions ? JSON.stringify(page.questions) : null,
        page.pageWords ?? null,
      );
    return this.taskPageLink(taskId)!;
  }

  taskPageLink(taskId: string): TaskPageLinkRecord | null {
    const row = this.db.prepare("SELECT * FROM task_page_links WHERE task_id = ?").get(taskId) as
      | LinkRow
      | undefined;
    return row ? toRecord(row) : null;
  }

  /** Every task linked to a page. */
  linksForPage(pageId: string): TaskPageLinkRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM task_page_links WHERE page_id = ? ORDER BY created_at, task_id")
      .all(pageId) as unknown as LinkRow[];
    return rows.map(toRecord);
  }

  /** The task now uses this version of the page (its changes were sent to it). */
  setVersion(taskId: string, version: number): void {
    this.db
      .prepare("UPDATE task_page_links SET version = ? WHERE task_id = ?")
      .run(version, taskId);
  }

  /** The user left the task on its version: no notice until a version newer than this one. */
  dismiss(taskId: string, version: number): void {
    this.db
      .prepare("UPDATE task_page_links SET dismissed_version = ? WHERE task_id = ?")
      .run(version, taskId);
  }
}
