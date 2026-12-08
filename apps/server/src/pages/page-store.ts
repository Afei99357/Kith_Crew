import { createHash } from "node:crypto";
import { constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, realpath, rm, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PAGE_LIMITS, type PageSummary } from "@kith/contracts";
import type { SectionHash } from "./page-changes.js";
import { checkPage, type PageCheckOptions, type PageProblem } from "./page-check.js";

/**
 * M0 store (files only; M1 adds the database):
 *   <pagesRoot>/<pageId>/work/            the agent's folder, candidate `page.html`
 *   <pagesRoot>/<pageId>/versions/<n>.html  a saved version, mode 0444, never changed
 *   <pagesRoot>/<pageId>/versions/<n>.json  { n, whatChanged, sha256, createdAt }
 */

export const PAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const VERSION_FILE = /^([1-9][0-9]{0,8})\.(html|json)$/;

export type SubmitResult =
  | {
      ok: true;
      version: number;
      duplicate: boolean;
      /** The page's summary, section hashes and rest hash, from the check's one parse. */
      summary: PageSummary;
      sections: SectionHash[];
      rest: string;
      /** The ids of the libraries the page's markers name. */
      libraries: string[];
      /**
       * The card picture from the render check: null on a duplicate, without a renderer, or when
       * the render gave none.
       */
      thumbnail: Buffer | null;
      /** Why rules 6 to 8 were not checked; null when they were, or on a duplicate. */
      unchecked: string | null;
    }
  | {
      ok: false;
      problems: PageProblem[];
      /** Only secrets failed and rules 6 to 8 were not checked: why (kept with a held version). */
      unchecked?: string;
    };

export interface SubmitInput {
  pagesRoot: string;
  pageId: string;
  /** The candidate file in the page's `work/`, read once here. */
  candidate?: string;
  /** Or the candidate as Kith already read it (a task agent's page file, read in its folder). */
  bytes?: Buffer;
  whatChanged: string;
  knownSecrets: string[];
  /** Texts the user said are not secrets. */
  allowedSecrets?: string[];
  /** The same as sha256 (hex) of each text: how a page's overrides are stored. */
  allowedSecretHashes?: string[];
  /** Kith's own code only: each secret problem's matched text (see checkPage). */
  onSecret?: PageCheckOptions["onSecret"];
  /** The libraries a marker may name (see checkPage). Default: the built-in ones. */
  libraries?: readonly string[];
  /**
   * Rules 6 to 8: the page rendered. Run once checkPage passes (or fails only on secrets) and the
   * file is not the latest version again. `{ unchecked }`: rules 6 to 8 were not checked, with the
   * reason. Absent: not rendered (Allow on a version that passed it before it was held).
   */
  renderCheck?: (
    html: string,
  ) => Promise<{ problems: PageProblem[]; thumbnail: Buffer | null } | { unchecked: string }>;
}

/** What a submit reply adds when rules 6 to 8 were not checked; nothing when they were. */
export function uncheckedNote(result: {
  unchecked: string | null;
}): { checked: false; note: string } | Record<string, never> {
  return result.unchecked === null
    ? {}
    : {
        checked: false,
        note: `Rules 6 to 8 were not checked: ${result.unchecked}. The version is saved.`,
      };
}

function assertPageId(pageId: string): void {
  if (!PAGE_ID.test(pageId)) throw new Error("Invalid page id.");
}

export function versionsDir(pagesRoot: string, pageId: string): string {
  assertPageId(pageId);
  return join(pagesRoot, pageId, "versions");
}

export function versionPath(pagesRoot: string, pageId: string, n: number): string {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid version number.");
  return join(versionsDir(pagesRoot, pageId), `${n}.html`);
}

/** The highest version with an `.html`, and the highest number any version file uses. */
function versionNumbers(dir: string): { latest: number; highest: number } {
  let latest = 0;
  let highest = 0;
  if (!existsSync(dir)) return { latest, highest };
  for (const name of readdirSync(dir)) {
    const match = VERSION_FILE.exec(name);
    if (!match) continue;
    const n = Number(match[1]);
    highest = Math.max(highest, n);
    if (match[2] === "html") latest = Math.max(latest, n);
  }
  return { latest, highest };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Publishes a new read-only file: written next to its final name, made 0444 and synced before it
 * appears, then linked into place. `link` fails with EEXIST when the name is taken, so an
 * existing version can never be replaced.
 */
export async function publishFile(path: string, bytes: Buffer): Promise<void> {
  const tmp = `${path}.tmp`;
  await rm(tmp, { force: true });
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(0o444);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(tmp, path);
  } finally {
    await unlink(tmp);
  }
}

async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    /* best effort: not every platform can sync a directory */
  }
}

/** A file refused before its check. */
type Refusal = Extract<SubmitResult, { ok: false }>;

const candidateProblem = (message: string): Refusal => ({
  ok: false,
  problems: [{ rule: "candidate", message, section: null }],
});

/**
 * Whether the file that was actually opened is inside the work folder. On Linux the kernel's
 * name for the open file is read from /proc. Elsewhere the path is resolved again and must
 * still be `real`, naming the same file (device and inode) as the one that is open.
 */
export async function openedInside(
  handle: FileHandle,
  real: string,
  workReal: string,
  /** When given, the open file must be exactly this path (no other name inside the folder). */
  exact?: string,
): Promise<boolean> {
  try {
    if (process.platform === "linux") {
      const opened = await realpath(`/proc/self/fd/${handle.fd}`);
      return exact !== undefined ? opened === exact : opened.startsWith(workReal + sep);
    }
    const [opened, named, again] = await Promise.all([handle.stat(), lstat(real), realpath(real)]);
    return (
      again === real &&
      (exact === undefined || again === exact) &&
      again.startsWith(workReal + sep) &&
      opened.dev === named.dev &&
      opened.ino === named.ino
    );
  } catch {
    return false;
  }
}

/** Tests only: runs between the size check and the read of a candidate. */
export const pageStoreHooks: { afterStat: (() => Promise<void>) | null } = { afterStat: null };

/**
 * Reads the open file from its start, at most `max` bytes: null as soon as it holds more (one
 * byte past the limit is read to know it), however large it has grown.
 */
export async function readAtMost(handle: FileHandle, max: number): Promise<Buffer | null> {
  const buffer = Buffer.alloc(max + 1);
  let length = 0;
  while (length <= max) {
    const { bytesRead } = await handle.read(buffer, length, max + 1 - length, length);
    if (bytesRead === 0) return buffer.subarray(0, length);
    length += bytesRead;
  }
  return null;
}

const sizeProblem = (): Refusal => ({
  ok: false,
  problems: [
    {
      rule: "size",
      message: `The page is larger than ${PAGE_LIMITS.maxBytes / (1024 * 1024)} MB.`,
      section: null,
    },
  ],
});

/**
 * Reads the candidate once: the bytes returned are the copy that is checked and saved.
 * `realParents`: every folder between `workDir` and the file must be a real folder, not a link
 * (a task agent's `.kith/pages/` in its own folder).
 */
export async function readCandidate(
  workDir: string,
  candidate: string,
  options: { realParents?: boolean } = {},
): Promise<{ bytes: Buffer } | { refused: Refusal }> {
  let workReal: string;
  let real: string;
  try {
    // The work folder itself must be a real folder: a link would move it into the project.
    if (!(await lstat(workDir)).isDirectory()) throw new Error("not a folder");
    workReal = await realpath(workDir);
    real = await realpath(candidate);
  } catch {
    return { refused: candidateProblem("The page file does not exist in the page's folder.") };
  }
  if (!real.startsWith(workReal + sep)) {
    return { refused: candidateProblem("The page file is not inside the page's folder.") };
  }
  if (options.realParents) {
    const rel = relative(resolve(workDir), dirname(resolve(candidate)));
    if (rel.startsWith("..") || isAbsolute(rel))
      return { refused: candidateProblem("The page file is not inside the page's folder.") };
    let dir = resolve(workDir);
    for (const part of rel ? rel.split(sep) : []) {
      dir = join(dir, part);
      try {
        const stat = await lstat(dir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("not a folder");
      } catch {
        return {
          refused: candidateProblem(
            `${relative(resolve(workDir), dir)} is not a real folder (a link or a file is there).`,
          ),
        };
      }
    }
  }
  let handle: FileHandle;
  try {
    // With real parents, the name itself is opened: a link there (even to a file inside) is
    // refused by O_NOFOLLOW.
    handle = await open(
      options.realParents ? resolve(candidate) : real,
      // O_NONBLOCK: a FIFO opens at once (and is refused below) instead of waiting for a writer.
      constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return { refused: candidateProblem("The page file could not be opened.") };
  }
  try {
    // A folder on the way could have been swapped for a link after the check above. With real
    // parents, the open file must be the very name asked for.
    const exact = options.realParents
      ? join(workReal, relative(resolve(workDir), resolve(candidate)))
      : undefined;
    if (!(await openedInside(handle, real, workReal, exact))) {
      return { refused: candidateProblem("The page file is not inside the page's folder.") };
    }
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { refused: candidateProblem("The page file is not a regular file.") };
    }
    // A hard link would publish a file that also lives somewhere else, such as the project.
    if (stat.nlink !== 1) {
      return { refused: candidateProblem("The page file is linked from somewhere else.") };
    }
    if (stat.size > PAGE_LIMITS.maxBytes) return { refused: sizeProblem() };
    await pageStoreHooks.afterStat?.();
    // Grown since the look above: refused without reading more than the limit.
    const bytes = await readAtMost(handle, PAGE_LIMITS.maxBytes);
    if (bytes === null) return { refused: sizeProblem() };
    return { bytes };
  } finally {
    await handle.close();
  }
}

async function submitNow(input: SubmitInput): Promise<SubmitResult> {
  const dir = versionsDir(input.pagesRoot, input.pageId);
  let bytes: Buffer;
  if (input.bytes) {
    if (input.bytes.length > PAGE_LIMITS.maxBytes) return sizeProblem();
    bytes = input.bytes;
  } else {
    if (input.candidate === undefined) throw new Error("No page file to submit.");
    const read = await readCandidate(join(input.pagesRoot, input.pageId, "work"), input.candidate);
    if ("refused" in read) return read.refused;
    bytes = read.bytes;
  }

  const text = bytes.toString("utf8");
  const check = checkPage(text, {
    knownSecrets: input.knownSecrets,
    allowedSecrets: input.allowedSecrets,
    allowedSecretHashes: input.allowedSecretHashes,
    onSecret: input.onSecret,
    libraries: input.libraries,
  });
  if (!check.ok) {
    // Only secrets: the render problems too, so a secret is held only for a page that is
    // otherwise right (Allow then publishes it without rendering again).
    if (!input.renderCheck || !check.problems.every((problem) => problem.rule === "secret"))
      return check;
    const rendered = await input.renderCheck(text);
    return "problems" in rendered
      ? { ok: false, problems: [...check.problems, ...rendered.problems] }
      : { ok: false, problems: check.problems, unchecked: rendered.unchecked };
  }
  const { summary, sections, rest, libraries } = check;

  const hash = sha256(bytes);
  const { latest, highest } = versionNumbers(dir);
  if (latest > 0 && sha256(readFileSync(join(dir, `${latest}.html`))) === hash) {
    return {
      ok: true,
      version: latest,
      duplicate: true,
      summary,
      sections,
      rest,
      libraries,
      thumbnail: null,
      unchecked: null,
    };
  }

  let thumbnail: Buffer | null = null;
  let unchecked: string | null = null;
  if (input.renderCheck) {
    const rendered = await input.renderCheck(text);
    if ("unchecked" in rendered) unchecked = rendered.unchecked;
    else if (rendered.problems.length > 0) return { ok: false, problems: rendered.problems };
    else thumbnail = rendered.thumbnail;
  }

  const n = highest + 1;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await publishFile(join(dir, `${n}.html`), bytes);
  const meta = {
    n,
    whatChanged: input.whatChanged,
    sha256: hash,
    createdAt: new Date().toISOString(),
  };
  await publishFile(join(dir, `${n}.json`), Buffer.from(`${JSON.stringify(meta, null, 2)}\n`));
  await syncDir(dir);
  return {
    ok: true,
    version: n,
    duplicate: false,
    summary,
    sections,
    rest,
    libraries,
    thumbnail,
    unchecked,
  };
}

/** One promise chain per page, so two submits in this process cannot pick the same version. */
const chains = new Map<string, Promise<unknown>>();

export function submitVersion(input: SubmitInput): Promise<SubmitResult> {
  assertPageId(input.pageId);
  const key = join(resolve(input.pagesRoot), input.pageId);
  const previous = chains.get(key) ?? Promise.resolve();
  const next = previous.then(() => submitNow(input));
  const settled = next.catch(() => undefined);
  chains.set(key, settled);
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return next;
}

export function readVersion(pagesRoot: string, pageId: string, n: number): Buffer {
  return readFileSync(versionPath(pagesRoot, pageId, n));
}
