import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { HarnessError } from "@kith/contracts";
import { removeFromWork } from "../pages/work-files.js";
import { removeFile } from "../util/remove-file.js";

/**
 * The login of a Kith-owned provider folder (a page home, an agent home): the folder holds a link
 * to the user's one login file. A CLI that refreshes its token by rename leaves a regular file
 * where the link was; syncLinkedLogin writes it back and restores the link.
 */

/** The most a login file can be: never read more. */
export const MAX_CREDENTIAL_BYTES = 1024 * 1024;

/** What a sync did. A refusal names why, never the file's contents. */
export type CredentialSync =
  | { result: "unchanged" }
  | { result: "relinked" }
  | { result: "written-back" }
  | { result: "refused"; reason: string };

/** The account a Codex login belongs to (`tokens.account_id`). */
export function codexAccount(login: Record<string, unknown>): string | null {
  const tokens = login.tokens;
  if (!tokens || typeof tokens !== "object") return null;
  const id = (tokens as Record<string, unknown>).account_id;
  return typeof id === "string" && id ? id : null;
}

export function parseLogin(bytes: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Whether the folder holds something other than a link where its login link goes. */
export function leftLogin(entry: string): boolean {
  try {
    return !lstatSync(entry).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * A refreshed login the folder holds, read without following a link and without reading more
 * than a login can be, or why it is not one.
 */
export function readHomeLogin(
  entry: string,
): { bytes: Buffer; login: Record<string, unknown>; mtimeMs: number } | { refused: string } {
  let fd: number;
  try {
    fd = openSync(entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { refused: "the login in Kith's folder is not a file" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { refused: "the login in Kith's folder is not a file" };
    if (stat.size < 1 || stat.size > MAX_CREDENTIAL_BYTES)
      return { refused: "the login in Kith's folder is empty or too large" };
    const buffer = Buffer.alloc(MAX_CREDENTIAL_BYTES + 1);
    let length = 0;
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
      if (length > MAX_CREDENTIAL_BYTES)
        return { refused: "the login in Kith's folder is empty or too large" };
    }
    const bytes = buffer.subarray(0, length);
    const login = parseLogin(bytes);
    if (!login) return { refused: "the login in Kith's folder is not a login file" };
    return { bytes, login, mtimeMs: stat.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

export interface LinkedLogin {
  /** Where the folder links the login (`<home>/auth.json`). */
  entry: string;
  /** The user's real login file. */
  credential: string;
  /** Where whatever a session left at `entry` is moved before it is removed (outside its reach). */
  trashParent: string;
  /** The error when the user has no login. */
  signIn(): HarnessError;
  /** The account a login names (Codex): a login of another account is not written back. */
  accountOf?(login: Record<string, unknown>): string | null;
  /** Test seam: runs between the old entry's removal and the new link. */
  beforeLink?: () => void;
}

/**
 * Host side, before a session starts and after it ends. A regular file left at `entry` is written
 * back over the user's real login only when it is a login (a regular file, read without following
 * a link, 1 byte to 1 MiB, a JSON object), newer than the real login, and of the same account
 * (`accountOf`); the write is atomic (a temp file beside the real file, after links, with its
 * mode, then a rename), so a login kept as a link by a dotfile manager stays one. Whatever is
 * there, the link is put back. An intact link is left alone. Contents are never logged or
 * returned. Throws only when the user has no login.
 */
export function syncLinkedLogin(link: LinkedLogin, retried = false): CredentialSync {
  const { entry, credential } = link;
  if (!existsSync(credential)) throw link.signIn();
  let stat: ReturnType<typeof lstatSync> | null = null;
  try {
    stat = lstatSync(entry);
  } catch {
    // no entry yet
  }
  if (stat?.isSymbolicLink() && readlinkSync(entry) === credential) return { result: "unchanged" };
  let outcome: CredentialSync = { result: "relinked" };
  if (stat && !stat.isSymbolicLink()) {
    const read = readHomeLogin(entry);
    if ("refused" in read) outcome = { result: "refused", reason: read.refused };
    else outcome = writeBack(credential, read, link.accountOf ?? (() => null));
  } else if (stat)
    outcome = { result: "refused", reason: "the login in Kith's folder is not a file" };
  // Whatever the session left there is moved out of its reach before it is removed.
  removeFromWork(entry, link.trashParent);
  link.beforeLink?.();
  try {
    symlinkSync(credential, entry);
  } catch (error) {
    // The CLI refreshed its login in that moment (a new file renamed in): once more, so that
    // login is written back too.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || retried) throw error;
    return syncLinkedLogin(link, true);
  }
  return outcome;
}

function writeBack(
  credential: string,
  fresh: { bytes: Buffer; login: Record<string, unknown>; mtimeMs: number },
  accountOf: (login: Record<string, unknown>) => string | null,
): CredentialSync {
  const target = realpathSync(credential);
  const current = statSync(target);
  if (fresh.mtimeMs <= current.mtimeMs)
    return { result: "refused", reason: "the login in Kith's folder is older than yours" };
  const freshAccount = accountOf(fresh.login);
  if (freshAccount !== null) {
    let currentLogin: Record<string, unknown> | null = null;
    try {
      // The real file is writable from the session (through the link): never read more than a login.
      if (current.isFile() && current.size <= MAX_CREDENTIAL_BYTES)
        currentLogin = parseLogin(readFileSync(target));
    } catch {
      // unreadable: no account to compare
    }
    const currentAccount = currentLogin ? accountOf(currentLogin) : null;
    if (currentAccount !== null && currentAccount !== freshAccount)
      return { result: "refused", reason: "the login in Kith's folder is another account" };
  }
  replaceFile(target, fresh.bytes, current.mode & 0o777);
  return { result: "written-back" };
}

/**
 * Replaces a file at once: a temp file beside it (created new, with `mode`), then a rename, so a
 * reader never sees half of it and a login kept as a link by a dotfile manager stays one (callers
 * pass the file the link points at).
 */
export function replaceFile(target: string, bytes: Buffer | string, mode: number): void {
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.kith-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(temp, bytes, { mode, flag: "wx" });
    chmodSync(temp, mode);
    renameSync(temp, target);
  } finally {
    removeFile(temp);
  }
}

/** The logins of a login file holding several providers' (pi's, OpenCode's auth.json), or null. */
export function readAccountLogins(file: string): Record<string, unknown> | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) return null;
    return parseLogin(readFileSync(file));
  } catch {
    return null;
  }
}

export const digestOf = (entry: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(entry ?? null))
    .digest("hex");

export const typeOf = (entry: unknown) =>
  entry && typeof entry === "object" && typeof (entry as { type?: unknown }).type === "string"
    ? (entry as { type: string }).type
    : null;

export interface CopiedLogin {
  /** Kith's copy, in the home (`<home>/auth.json`). */
  entry: string;
  /** The user's login file, holding one login per provider. */
  credential: string;
  /** What Kith put in the copy last (per provider: digest and type), outside the home. */
  marker: string;
  /** Where whatever a session left at `entry` is moved before it is removed. */
  trashParent: string;
}

interface CopyRecord {
  digests: Record<string, string>;
  types: Record<string, string | null>;
}

function readRecord(marker: string): CopyRecord | null {
  try {
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) return null;
    const value = JSON.parse(readFileSync(marker, "utf8")) as CopyRecord;
    return value && typeof value.digests === "object" && typeof value.types === "object"
      ? value
      : null;
  } catch {
    return null;
  }
}

/**
 * Host side, before a session starts and after it ends, for a home holding Kith's copy of a login
 * file of several providers (pi's auth.json: pi locks it with a folder beside it, so the copy
 * must be in the home, not a link to the user's file). An entry the session changed goes back
 * to the user's file only when it is a sign-in the CLI refreshed: Kith gave it an OAuth login
 * for that provider, the copy holds an OAuth login there, and the copy (read without following a
 * link, 1 byte to 1 MiB, a JSON object) is newer than the user's file. It is merged in, that
 * provider's entry only, the file's other logins kept, atomically. A changed or added key is
 * never written back: the CLI does not change keys by itself. Whatever happened, the copy is
 * then the user's file again. Contents are never logged or returned.
 */
export function syncCopiedLogin(copy: CopiedLogin): CredentialSync {
  const { entry, credential } = copy;
  const previous = readRecord(copy.marker);
  let outcome: CredentialSync = { result: "unchanged" };
  if (lstatOrNull(entry)) {
    const read = readHomeLogin(entry);
    if ("refused" in read) outcome = { result: "refused", reason: read.refused };
    else if (previous) outcome = mergeRefreshed(previous, read, credential);
  }
  let yours: Record<string, unknown> | null = null;
  let text = "";
  try {
    const target = realpathSync(credential);
    yours = readAccountLogins(target);
    // Your file as it is, byte for byte (read once its size is known to be a login's).
    if (yours) text = readFileSync(target, "utf8");
  } catch {
    // no login file
  }
  if (!yours) {
    removeFromWork(entry, copy.trashParent);
    removeFromWork(copy.marker, copy.trashParent);
    return outcome;
  }
  const stat = lstatOrNull(entry);
  if (stat && (!stat.isFile() || readHomeText(entry) !== text))
    removeFromWork(entry, copy.trashParent);
  if (!lstatOrNull(entry)) replaceFile(entry, text, 0o600);
  const record: CopyRecord = { digests: {}, types: {} };
  for (const [provider, login] of Object.entries(yours)) {
    record.digests[provider] = digestOf(login);
    record.types[provider] = typeOf(login);
  }
  writeFileSync(copy.marker, JSON.stringify(record), { mode: 0o600 });
  return outcome;
}

function mergeRefreshed(
  previous: CopyRecord,
  fresh: { login: Record<string, unknown>; mtimeMs: number },
  credential: string,
): CredentialSync {
  const changed = Object.keys(fresh.login).filter(
    (provider) => digestOf(fresh.login[provider]) !== previous.digests[provider],
  );
  if (changed.length === 0) return { result: "unchanged" };
  const refreshed = changed.filter(
    (provider) => previous.types[provider] === "oauth" && typeOf(fresh.login[provider]) === "oauth",
  );
  if (refreshed.length === 0)
    return { result: "refused", reason: "the login in Kith's folder is not a refreshed sign-in" };
  if (!existsSync(credential)) return { result: "refused", reason: "your login file is gone" };
  const target = realpathSync(credential);
  const current = statSync(target);
  if (fresh.mtimeMs <= current.mtimeMs)
    return { result: "refused", reason: "the login in Kith's folder is older than yours" };
  const logins = readAccountLogins(target);
  if (!logins) return { result: "refused", reason: "your login file is not one Kith can change" };
  for (const provider of refreshed) logins[provider] = fresh.login[provider];
  replaceFile(target, `${JSON.stringify(logins, null, 2)}\n`, current.mode & 0o777);
  return { result: "written-back" };
}

function lstatOrNull(entry: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(entry);
  } catch {
    return null;
  }
}

/** A file of the home as text, read without following a link (null: not a readable file). */
function readHomeText(entry: string): string | null {
  const read = readHomeLogin(entry);
  return "refused" in read ? null : read.bytes.toString("utf8");
}

/**
 * Every login in OpenCode 2's database (`credential`), the newest of each provider. Undefined: no
 * such database (or table). Opened immutable: nothing is written beside the user's database and
 * no lock is waited for. Contents are never logged or returned past the caller.
 */
export function storedLogins(
  database: string,
): Record<string, Record<string, unknown>> | undefined {
  if (!existsSync(database)) return undefined;
  let db: DatabaseSync | null = null;
  try {
    const url = pathToFileURL(database);
    url.searchParams.set("mode", "ro");
    url.searchParams.set("immutable", "1");
    db = new DatabaseSync(url, { readOnly: true });
    const table = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'credential'")
      .get();
    if (!table) return undefined;
    const rows = db
      .prepare(
        "SELECT integration_id AS provider, value FROM credential ORDER BY COALESCE(active, 0) DESC, time_updated DESC",
      )
      .all() as Array<{ provider?: unknown; value?: unknown }>;
    const logins: Record<string, Record<string, unknown>> = {};
    for (const row of rows) {
      if (typeof row.provider !== "string" || typeof row.value !== "string") continue;
      if (Object.hasOwn(logins, row.provider)) continue;
      const login = parseLogin(Buffer.from(row.value));
      if (login) logins[row.provider] = login;
    }
    return logins;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}
