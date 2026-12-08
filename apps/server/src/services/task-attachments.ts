import { randomUUID } from "node:crypto";
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import {
  HarnessError,
  type TaskAttachment,
  type TaskAttachmentPages,
  TaskAttachmentSchema,
} from "@kith/contracts";
import type { Database } from "../db/database.js";

const MiB = 1024 * 1024;
const MAX_FILE_BYTES = 20 * MiB;
const MAX_MESSAGE_BYTES = 32 * MiB;
const MAX_STAGED_BYTES = 256 * MiB;

/** The limits task attachments use; page attachments use the same. */
export const ATTACHMENT_LIMITS = {
  /** Any one file (a PDF can be this large). */
  fileBytes: MAX_FILE_BYTES,
  /** An image or a text file. */
  imageOrTextBytes: 10 * MiB,
  /** All files of one message. */
  messageBytes: MAX_MESSAGE_BYTES,
  /** All uploads not yet sent. */
  stagedBytes: MAX_STAGED_BYTES,
  /** Files per message. */
  perMessage: 8,
  /** Uploads at the same time. */
  concurrentUploads: 4,
} as const;
const ORPHAN_GRACE_MS = 60 * 60 * 1000;
const STAGING_LIFETIME_MS = 30 * 24 * ORPHAN_GRACE_MS;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a", "hex");

/** Read a JPEG's start-of-frame dimensions before a provider decodes it. */
function jpegSize(bytes: Buffer): [number, number] | undefined {
  for (let offset = 2; offset + 8 <= bytes.length; ) {
    if (bytes[offset++] !== 0xff) return undefined;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++]!;
    if (marker === 0xd9 || marker === 0xda || offset + 7 > bytes.length) return undefined;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return undefined;
    if (
      [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
        marker,
      )
    ) {
      if (length < 8) return undefined;
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
}

function checkImageSize(width: number, height: number): void {
  if (!width || !height || Math.max(width, height) > 8192 || width * height > 32_000_000)
    throw new HarnessError(
      "VALIDATION_ERROR",
      "Choose an image under 8192 pixels per side and 32 megapixels.",
    );
}

/** What the bytes are (PNG, JPEG, PDF or UTF-8 text); anything else is refused. */
export function attachmentType(bytes: Buffer): TaskAttachment["mediaType"] {
  if (
    bytes.length >= 33 &&
    bytes.subarray(0, 8).equals(PNG_HEADER) &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.toString("ascii", 12, 16) === "IHDR"
  ) {
    checkImageSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const size = jpegSize(bytes);
    if (!size)
      throw new HarnessError("VALIDATION_ERROR", "Kith could not find the JPEG image dimensions.");
    checkImageSize(...size);
    return "image/jpeg";
  }
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.includes("\0")) return "text/plain";
  } catch {
    // Unrecognized binary data.
  }
  throw new HarnessError("VALIDATION_ERROR", "Attach a PNG, JPEG, UTF-8 text file, or PDF.");
}

export class TaskAttachments {
  private readonly directory: string;
  private uploading = 0;

  constructor(
    private readonly db: Database,
    dataDir: string,
  ) {
    this.directory = join(dataDir, "attachments");
  }

  async stage(
    projectId: string,
    name: string,
    stream: AsyncIterable<Buffer>,
  ): Promise<TaskAttachment> {
    const cleanedName = name.split(/[/\\]/).pop()?.trim();
    if (
      !cleanedName ||
      cleanedName.length > 255 ||
      Array.from(cleanedName).some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
      })
    ) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Choose a file with a name of 1 to 255 characters.",
      );
    }
    if (this.uploading >= 4) {
      throw new HarnessError("PAYLOAD_TOO_LARGE", "Wait for the current uploads to finish.");
    }
    const id = randomUUID();
    const temporary = join(this.directory, `.${id}.upload`);
    const stored = join(this.directory, id);
    let file: FileHandle | undefined;
    let ready = false;
    this.uploading++;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      file = await open(temporary, "wx", 0o600);
      let bytes = 0;
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > MAX_FILE_BYTES) {
          throw new HarnessError("PAYLOAD_TOO_LARGE", "A file can be at most 20 MiB.");
        }
        await file.writeFile(chunk);
      }
      await file.close();
      file = undefined;
      if (!bytes) throw new HarnessError("VALIDATION_ERROR", "The attachment is empty.");
      const mediaType = attachmentType(await readFile(temporary));
      if (mediaType !== "application/pdf" && bytes > 10 * MiB) {
        throw new HarnessError("PAYLOAD_TOO_LARGE", "Images and text files can be at most 10 MiB.");
      }
      await rename(temporary, stored);
      this.db.transaction((db) => {
        const usage = db
          .prepare(
            "SELECT COALESCE(SUM(bytes), 0) AS bytes FROM task_attachments WHERE task_id IS NULL",
          )
          .get() as { bytes: number };
        if (usage.bytes + bytes > MAX_STAGED_BYTES) {
          throw new HarnessError(
            "PAYLOAD_TOO_LARGE",
            "The staging area is full. Remove unused uploads.",
          );
        }
        db.prepare(
          `INSERT INTO task_attachments (id, project_id, name, media_type, bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(id, projectId, cleanedName, mediaType, bytes, Date.now());
      });
      ready = true;
      return { id, name: cleanedName, mediaType, bytes };
    } finally {
      this.uploading--;
      await file?.close().catch(() => {});
      if (!ready) {
        await rm(temporary, { force: true });
        await rm(stored, { force: true });
      }
    }
  }

  async discardStaged(projectId: string, id: string): Promise<void> {
    const deleted = this.db.raw
      .prepare("DELETE FROM task_attachments WHERE project_id = ? AND id = ? AND task_id IS NULL")
      .run(projectId, id);
    if (deleted.changes) await rm(join(this.directory, id), { force: true });
  }

  async clean(): Promise<void> {
    const now = Date.now();
    this.db.raw
      .prepare("DELETE FROM task_attachments WHERE task_id IS NULL AND created_at < ?")
      .run(now - STAGING_LIFETIME_MS);
    const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const name of names) {
      const temporary = /^\.([a-f0-9-]+)\.upload$/.exec(name)?.[1];
      const id = temporary ?? name;
      if (!TaskAttachmentSchema.shape.id.safeParse(id).success) continue;
      const path = join(this.directory, name);
      const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!info || info.mtimeMs > now - ORPHAN_GRACE_MS) continue;
      const retained =
        !temporary && this.db.raw.prepare("SELECT 1 FROM task_attachments WHERE id = ?").get(id);
      if (!retained) await rm(path, { force: true });
    }
  }

  /** Validate before creating a task or message, then repeat under the binding transaction. */
  staged(
    projectId: string,
    ids: readonly string[],
    pages: TaskAttachmentPages = {},
  ): TaskAttachment[] {
    if (ids.length > 8 || new Set(ids).size !== ids.length) {
      throw new HarnessError("VALIDATION_ERROR", "Select up to eight different attachments.");
    }
    if (Object.keys(pages).some((id) => !ids.includes(id)))
      throw new HarnessError("VALIDATION_ERROR", "Only select pages for attached PDFs.");
    const select = this.db.raw.prepare(
      `SELECT id, name, media_type AS mediaType, bytes FROM task_attachments
       WHERE id = ? AND project_id = ? AND task_id IS NULL`,
    );
    const attachments = ids.map((id) => {
      const row = select.get(id, projectId);
      if (!row)
        throw new HarnessError("NOT_FOUND", "An upload is unavailable. Attach the file again.");
      const page = pages[id];
      const attachment = TaskAttachmentSchema.parse(row);
      if (page !== undefined && attachment.mediaType !== "application/pdf")
        throw new HarnessError("VALIDATION_ERROR", "Only PDFs have a starting page.");
      return page === undefined ? attachment : { ...attachment, page };
    });
    if (attachments.reduce((total, item) => total + item.bytes, 0) > MAX_MESSAGE_BYTES) {
      throw new HarnessError("PAYLOAD_TOO_LARGE", "Attachments can add up to 32 MiB per message.");
    }
    return attachments;
  }

  bind(
    taskId: string,
    messageId: string,
    ids: readonly string[],
    pages?: TaskAttachmentPages,
  ): TaskAttachment[] {
    if (ids.length === 0) return [];
    return this.db.transaction((db) => {
      const owner = db
        .prepare(
          `SELECT tasks.project_id AS projectId FROM tasks JOIN task_messages
         ON task_messages.task_id = tasks.id WHERE tasks.id = ? AND task_messages.id = ?`,
        )
        .get(taskId, messageId) as { projectId: string } | undefined;
      if (!owner) throw new HarnessError("NOT_FOUND", "The attachment message does not exist.");
      const selected = this.staged(owner.projectId, ids, pages);
      const update = db.prepare(
        "UPDATE task_attachments SET task_id = ?, message_id = ?, initial_page = ? WHERE id = ?",
      );
      for (const item of selected) update.run(taskId, messageId, item.page ?? null, item.id);
      return selected;
    });
  }

  releaseDraft(taskId: string): void {
    this.db.raw
      .prepare(
        "UPDATE task_attachments SET task_id = NULL, message_id = NULL, initial_page = NULL WHERE task_id = ?",
      )
      .run(taskId);
  }

  list(taskId: string) {
    const rows = this.db.raw
      .prepare(
        `SELECT id, name, media_type AS mediaType, bytes, initial_page AS page, message_id AS messageId
       FROM task_attachments WHERE task_id = ? ORDER BY created_at, id`,
      )
      .all(taskId);
    return rows.map((row) => ({
      ...TaskAttachmentSchema.parse({ ...row, page: row.page ?? undefined }),
      messageId: String(row.messageId),
      path: join(this.directory, String(row.id)),
    }));
  }

  forTask(taskId: string, id: string) {
    return this.find("task_id = ?", taskId, id);
  }

  forProject(projectId: string, id: string) {
    return this.find("project_id = ? AND task_id IS NULL", projectId, id);
  }

  private find(
    scope: "task_id = ?" | "project_id = ? AND task_id IS NULL",
    ownerId: string,
    id: string,
  ) {
    const row = this.db.raw
      .prepare(
        `SELECT id, name, media_type AS mediaType, bytes FROM task_attachments
       WHERE id = ? AND ${scope}`,
      )
      .get(id, ownerId);
    if (row) return { ...TaskAttachmentSchema.parse(row), path: join(this.directory, id) };
  }
}
