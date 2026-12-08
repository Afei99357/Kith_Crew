import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { type FileHandle, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  HarnessError,
  PAGE_ATTACHMENTS_MAX,
  type PageAttachment,
  PageAttachmentSchema,
} from "@kith/contracts";
import type { PageAttachmentRecord, PageRepository } from "../db/page-repository.js";
import { ATTACHMENT_LIMITS, attachmentType } from "../services/task-attachments.js";
import { removeFile } from "../util/remove-file.js";

/** An upload not sent with a message is removed after this long. */
const STAGED_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** A staging folder with no upload row (an upload cut off) is removed after this long. */
const ORPHAN_GRACE_MS = 60 * 60 * 1000;
/** The longest name shown for a file. */
const NAME_MAX = 120;

const EXTENSION: Record<PageAttachment["mediaType"], string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "text/plain": ".txt",
  "application/pdf": ".pdf",
};

/** Control characters and the characters that turn text direction around. */
function hidden(code: number): boolean {
  return (
    code < 32 ||
    (code >= 127 && code < 0xa0) ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/**
 * The uploaded name made safe to show: its last path part, without control or direction
 * characters and leading dots, at most 120 characters (keeping a short extension). Never a path:
 * files are stored under names Kith makes.
 */
export function attachmentDisplayName(raw: string): string {
  const last = raw.split(/[/\\]/).pop() ?? "";
  const cleaned = Array.from(last)
    .filter((character) => !hidden(character.codePointAt(0)!))
    .join("")
    .trim()
    .replace(/^[.\s]+/, "");
  if (!cleaned) return "attachment";
  const characters = Array.from(cleaned);
  if (characters.length <= NAME_MAX) return cleaned;
  const extension = /\.[^.]{1,16}$/.exec(cleaned)?.[0] ?? "";
  const kept = characters.slice(0, NAME_MAX - Array.from(extension).length).join("");
  return `${kept.trimEnd()}${extension}`;
}

/** A stored attachment with the path of its file. */
export type PageAttachmentFile = PageAttachmentRecord & { path: string };

/**
 * The files users attach to pages. An upload is staged first, in a folder of its own under
 * `<pagesRoot>/.staging/<id>/` (uploaded before the page exists, or for a page, before its
 * message is sent); sending it with a message moves it into `<pagesRoot>/<pageId>/attachments/`,
 * outside the page's `work/` folder, where the page agent reads it and never writes. Files are
 * stored under `<id><extension>`, never under the uploaded name, and only from the upload's body,
 * written new (`wx`) into a folder Kith made.
 */
export class PageAttachments {
  readonly stagingRoot: string;
  private uploading = 0;

  constructor(
    private readonly repository: PageRepository,
    private readonly pagesRoot: string,
  ) {
    this.stagingRoot = join(pagesRoot, ".staging");
  }

  /** The page's attachments folder (it may not exist yet). */
  directory(pageId: string): string {
    return join(this.pagesRoot, pageId, "attachments");
  }

  /** Where the attachment's file is now. */
  path(record: PageAttachmentRecord): string {
    return record.messageId === null
      ? join(this.stagingRoot, record.id, record.file)
      : join(this.directory(record.pageId!), record.file);
  }

  /** Stores an upload, for page `pageId` or (null) for a page not made yet. */
  async stage(
    pageId: string | null,
    rawName: string,
    stream: AsyncIterable<Buffer>,
  ): Promise<PageAttachment> {
    if (this.uploading >= ATTACHMENT_LIMITS.concurrentUploads)
      throw new HarnessError("PAYLOAD_TOO_LARGE", "Wait for the current uploads to finish.");
    const name = attachmentDisplayName(rawName);
    const id = randomUUID();
    const folder = join(this.stagingRoot, id);
    let file: FileHandle | undefined;
    let ready = false;
    this.uploading++;
    try {
      await mkdir(this.stagingRoot, { recursive: true, mode: 0o700 });
      // A new folder for this upload only: refused if anything is there.
      await mkdir(folder, { mode: 0o700 });
      const temporary = join(folder, "upload");
      file = await open(temporary, "wx", 0o600);
      let bytes = 0;
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > ATTACHMENT_LIMITS.fileBytes)
          throw new HarnessError("PAYLOAD_TOO_LARGE", "A file can be at most 20 MiB.");
        await file.writeFile(chunk);
      }
      await file.close();
      file = undefined;
      if (!bytes) throw new HarnessError("VALIDATION_ERROR", "The attachment is empty.");
      const mediaType = attachmentType(await readFile(temporary));
      if (mediaType !== "application/pdf" && bytes > ATTACHMENT_LIMITS.imageOrTextBytes)
        throw new HarnessError("PAYLOAD_TOO_LARGE", "Images and text files can be at most 10 MiB.");
      const stored = `${id}${EXTENSION[mediaType]}`;
      // Same folder, a name Kith made: refused if anything is there.
      linkSync(temporary, join(folder, stored));
      unlinkSync(temporary);
      if (this.repository.stagedBytes() + bytes > ATTACHMENT_LIMITS.stagedBytes)
        throw new HarnessError(
          "PAYLOAD_TOO_LARGE",
          "Too many files are waiting to be sent. Send or remove some first.",
        );
      this.repository.addAttachment({
        id,
        pageId,
        name,
        mediaType,
        bytes,
        file: stored,
        createdAt: Date.now(),
      });
      ready = true;
      return { id, name, mediaType, bytes };
    } finally {
      this.uploading--;
      await file?.close().catch(() => {});
      if (!ready) await rm(folder, { recursive: true, force: true });
    }
  }

  /**
   * The uploads to send with a message, checked: up to eight, each once, all staged for this
   * page (null: for a page not made yet), at most 32 MiB together.
   */
  staged(pageId: string | null, ids: readonly string[]): PageAttachmentRecord[] {
    if (ids.length > PAGE_ATTACHMENTS_MAX || new Set(ids).size !== ids.length)
      throw new HarnessError("VALIDATION_ERROR", "Attach up to eight different files.");
    const records = ids.map((id) => {
      const record = this.repository.attachment(id);
      if (!record || record.messageId !== null || record.pageId !== pageId)
        throw new HarnessError("NOT_FOUND", "An upload is unavailable. Attach the file again.");
      return record;
    });
    const total = records.reduce((sum, record) => sum + record.bytes, 0);
    if (total > ATTACHMENT_LIMITS.messageBytes)
      throw new HarnessError("PAYLOAD_TOO_LARGE", "Files can add up to 32 MiB per message.");
    return records;
  }

  /**
   * Moves the uploads into the page's attachments folder and marks them sent with the message.
   * `scope`: whose uploads they must be (the page's, or null for uploads made before it existed).
   * The folder must be a real folder (never a link): nothing is written through what is there.
   */
  bind(
    pageId: string,
    messageId: string,
    ids: readonly string[],
    scope: string | null,
  ): PageAttachment[] {
    if (ids.length === 0) return [];
    const records = this.staged(scope, ids);
    const folder = this.directory(pageId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory())
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "The page's attachments folder is not a folder.",
      );
    const moved: string[] = [];
    try {
      for (const record of records) {
        const target = join(folder, record.file);
        // A new name in the folder: refused if anything is there.
        linkSync(this.path(record), target);
        moved.push(target);
      }
      this.repository.bindAttachments(pageId, messageId, ids);
    } catch (error) {
      for (const target of moved) removeFile(target);
      throw error;
    }
    for (const record of records)
      rmSync(join(this.stagingRoot, record.id), { recursive: true, force: true });
    return records.map(({ id, name, mediaType, bytes }) => ({ id, name, mediaType, bytes }));
  }

  /** Removes an upload not sent yet. */
  discard(pageId: string | null, id: string): void {
    const record = this.repository.attachment(id);
    if (!record || record.messageId !== null || record.pageId !== pageId) return;
    this.repository.deleteAttachment(id);
    rmSync(join(this.stagingRoot, id), { recursive: true, force: true });
  }

  /** Removes the uploads waiting for the page's next message (before the page is deleted). */
  discardStaged(pageId: string): void {
    for (const record of this.repository.stagedAttachments(pageId)) this.discard(pageId, record.id);
  }

  /** The files sent with the page's messages, with their paths. */
  list(pageId: string): PageAttachmentFile[] {
    return this.repository
      .pageAttachments(pageId)
      .map((record) => ({ ...record, path: this.path(record) }));
  }

  /** An attachment of the page (sent, or waiting to be sent), or (null) one uploaded before. */
  find(pageId: string | null, id: string): PageAttachmentFile | null {
    if (!PageAttachmentSchema.shape.id.safeParse(id).success) return null;
    const record = this.repository.attachment(id);
    if (!record || record.pageId !== pageId) return null;
    return { ...record, path: this.path(record) };
  }

  /**
   * Whether the agent may read this path with its own reader: a regular file directly in the
   * page's attachments folder that was sent with one of its messages.
   */
  canRead(pageId: string, path: string): boolean {
    if (!this.list(pageId).some((record) => record.path === path)) return false;
    try {
      return lstatSync(path).isFile();
    } catch {
      return false;
    }
  }

  /** Removes uploads not sent within 24 hours, and staging folders left by cut-off uploads. */
  async clean(): Promise<void> {
    const now = Date.now();
    for (const record of this.repository.staleAttachments(now - STAGED_LIFETIME_MS)) {
      this.repository.deleteAttachment(record.id);
      rmSync(join(this.stagingRoot, record.id), { recursive: true, force: true });
    }
    let names: string[];
    try {
      names = readdirSync(this.stagingRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      const record = this.repository.attachment(name);
      if (record && record.messageId === null) continue;
      const path = join(this.stagingRoot, name);
      let modified: number;
      try {
        modified = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      if (modified > now - ORPHAN_GRACE_MS) continue;
      rmSync(path, { recursive: true, force: true });
    }
  }
}
