import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type AddPageLibraryFileInput,
  AddPageLibraryFileInputSchema,
  HarnessError,
  type PageLibraryInfo,
  type PageLibraryUpload,
  type RemovePageLibraryResult,
} from "@kith/contracts";
import type { PageLibraryRow, PageRepository } from "../db/page-repository.js";
import {
  BUILT_IN_RELEASES,
  forgetInsertions,
  LIBRARY_ID,
  type LibraryEntry,
  type LibraryRelease,
  libraryFiles,
  releaseInsertion,
  safeInline,
} from "./page-libraries.js";
import { AVAILABLE_LIBRARIES, type AvailableLibrary, downloadPackage } from "./page-library-npm.js";

/** The npm registry Kith downloads the Available libraries from. */
export const NPM_REGISTRY = "https://registry.npmjs.org";

/** The largest file Add from file takes, and how long an upload waits for the user's confirm. */
const UPLOAD_MAX = 32 * 1024 * 1024;
const UPLOAD_TTL_MS = 30 * 60 * 1000;
const UPLOADS_KEPT = 8;

/** A release's folder name: a plain version (letters, digits, dots, plus, underscore, hyphens). */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

export interface PageLibraryDownloads {
  /** Default: the npm registry. Tests: a local stand-in. */
  registryUrl?: string;
  fetch?: typeof fetch;
  /** The clock the 14-day rule reads. */
  now?: () => number;
}

export interface PageLibraryRegistryOptions extends PageLibraryDownloads {
  repository: PageRepository;
  dataDir: string;
}

interface Upload {
  kind: "script" | "style";
  bytes: Buffer;
  sha256: string;
  at: number;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A library id from its name: lowercase letters, digits and hyphens. */
export function libraryIdFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/g, "");
  const id = /^[a-z]/.test(slug) ? slug : `lib-${slug}`.replace(/-+$/g, "");
  if (!LIBRARY_ID.test(id))
    throw new HarnessError("VALIDATION_ERROR", "Give the library a name with letters in it.");
  return id;
}

/**
 * The libraries a page may use, as the user manages them in Settings → Pages → Libraries:
 * the built-in ones (on or off), the Available ones Kith downloads from the npm registry when the
 * user adds them, and files the user adds. Only the user adds a library. Each page version
 * records the releases it was published with, and is always served with exactly those; a
 * release's files stay in `<dataDir>/page-libs/<id>/<version>/` while a version uses them.
 */
export class PageLibraryRegistry {
  /** `<dataDir>/page-libs`. */
  readonly root: string;
  private readonly repository: PageRepository;
  private readonly registryUrl: string;
  private readonly fetch: typeof fetch | undefined;
  private readonly now: () => number;
  private readonly uploads = new Map<string, Upload>();
  /** Libraries being downloaded: one Add at a time per library. */
  private readonly adding = new Set<string>();
  /** Releases held by publishes in progress (`hold`), as `<id>/<version>`, with a count each. */
  private readonly held = new Map<string, number>();
  /** A collect kept something only because it was held. */
  private collectPending = false;

  constructor(options: PageLibraryRegistryOptions) {
    this.repository = options.repository;
    this.root = join(options.dataDir, "page-libs");
    this.registryUrl = options.registryUrl ?? NPM_REGISTRY;
    this.fetch = options.fetch;
    this.now = options.now ?? Date.now;
  }

  private rows(): Map<string, PageLibraryRow> {
    return new Map(this.repository.libraryRows().map((row) => [row.id, row]));
  }

  private folder(id: string, version: string): string {
    if (!LIBRARY_ID.test(id) || !VERSION.test(version))
      throw new Error("Invalid library id or version.");
    return join(this.root, id, version);
  }

  /** A recorded release as Kith inserts it: a built-in one from Kith's assets. */
  private release(entry: LibraryEntry): LibraryRelease | null {
    if (entry.builtIn) return BUILT_IN_RELEASES.find((library) => library.id === entry.id) ?? null;
    if (!LIBRARY_ID.test(entry.id) || !VERSION.test(entry.version)) return null;
    return {
      ...entry,
      fonts: [],
      start: null,
      dir: `${this.folder(entry.id, entry.version)}/`,
    };
  }

  /** The libraries pages may use now, on or off: the built-in ones, then the user's. */
  releases(): LibraryRelease[] {
    const user = [...this.rows().values()].flatMap((row) =>
      !row.builtIn && !row.removed && row.release ? (this.release(row.release) ?? []) : [],
    );
    return [...BUILT_IN_RELEASES, ...user];
  }

  /** The libraries offered to page agents: the ones that are on. */
  offered(): LibraryRelease[] {
    const rows = this.rows();
    return this.releases().filter((release) => rows.get(release.id)?.enabled ?? true);
  }

  /**
   * What the next version of a page may use: the libraries that are on, and the ones its newest
   * version uses that were turned off (their current release) or removed since (the release it
   * has). A page keeps a library it already uses; another page cannot start using one that is off.
   */
  forPublish(pageId: string): LibraryRelease[] {
    const offered = this.offered();
    const ids = new Set(offered.map((release) => release.id));
    const installed = new Map(this.releases().map((release) => [release.id, release]));
    const kept = (this.repository.latestVersionLibraries(pageId) ?? []).flatMap((entry) => {
      if (ids.has(entry.id)) return [];
      return installed.get(entry.id) ?? this.release(entry) ?? [];
    });
    return [...offered, ...kept];
  }

  /**
   * Keeps the files of these releases while a version that may use them is being published
   * (between `forPublish` and the version's row): `collect` leaves them. Call the result once,
   * when the version is recorded or refused.
   */
  hold(releases: readonly LibraryRelease[]): () => void {
    const keys = releases
      .filter((release) => !release.builtIn)
      .map((release) => `${release.id}/${release.version}`);
    for (const key of keys) this.held.set(key, (this.held.get(key) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      for (const key of keys) {
        const count = (this.held.get(key) ?? 1) - 1;
        if (count > 0) this.held.set(key, count);
        else this.held.delete(key);
      }
      // What a collect left only because it was held goes now, unless a version uses it.
      if (this.collectPending && this.held.size === 0) this.collect();
    };
  }

  /** The releases a saved version is served with: the ones it was published with. */
  forVersion(pageId: string, n: number): LibraryRelease[] {
    const entries = this.repository.versionLibraries(pageId, n);
    // Saved before Kith recorded them: only built-in libraries existed.
    if (entries === null) return [...BUILT_IN_RELEASES];
    return entries.flatMap((entry) => this.release(entry) ?? []);
  }

  /** Settings → Pages → Libraries: built-in, then the user's, then the Available ones not added. */
  list(): PageLibraryInfo[] {
    const rows = this.rows();
    const info = (release: LibraryRelease, row: PageLibraryRow | undefined): PageLibraryInfo => ({
      id: release.id,
      name: release.name,
      version: release.version,
      source: release.builtIn ? "built-in" : (row?.source ?? "file"),
      license: release.license,
      use: release.use,
      installed: true,
      enabled: row?.enabled ?? true,
      files: this.fileInfo(release),
      packages:
        row?.source === "npm"
          ? (AVAILABLE_LIBRARIES.find((a) => a.id === release.id)?.packages.map((p) => p.name) ??
            [])
          : [],
      versions: release.builtIn ? 0 : this.repository.libraryVersionCount(release.id),
    });
    const installed = this.releases().map((release) => info(release, rows.get(release.id)));
    const taken = new Set(installed.map((library) => library.id));
    const available = AVAILABLE_LIBRARIES.filter((library) => !taken.has(library.id)).map(
      (library): PageLibraryInfo => ({
        id: library.id,
        name: library.name,
        version: null,
        source: "available",
        license: library.license,
        use: library.use,
        installed: false,
        enabled: false,
        files: [],
        packages: library.packages.map((pkg) => pkg.name),
        versions: 0,
      }),
    );
    return [...installed, ...available];
  }

  private fileInfo(release: LibraryRelease): PageLibraryInfo["files"] {
    const files = release.builtIn ? [...release.styles, ...release.scripts] : libraryFiles(release);
    return files.map((file) => {
      let bytes = 0;
      try {
        bytes = readFileSync(`${release.dir}${file.file}`).length;
      } catch {
        bytes = 0;
      }
      return { file: file.file, bytes, sha256: file.sha256 };
    });
  }

  private info(id: string): PageLibraryInfo {
    const library = this.list().find((entry) => entry.id === id);
    if (!library) throw new HarnessError("NOT_FOUND", "No such library.");
    return library;
  }

  /** On: offered to page agents. Off: not offered; pages that use it keep working. */
  setEnabled(id: string, enabled: boolean): PageLibraryInfo {
    const row = this.rows().get(id);
    if (BUILT_IN_RELEASES.some((library) => library.id === id)) {
      this.repository.saveLibraryRow({
        id,
        builtIn: true,
        enabled,
        removed: false,
        source: null,
        release: null,
      });
    } else if (row && !row.removed && row.release) {
      this.repository.saveLibraryRow({ ...row, enabled });
    } else {
      throw new HarnessError("NOT_FOUND", "No such library.");
    }
    return this.info(id);
  }

  /** An Available library not added yet, which an agent may ask the user to add; else null. */
  requestable(id: string): { id: string; name: string } | null {
    const library = this.list().find((entry) => entry.id === id && entry.source === "available");
    return library ? { id, name: library.name } : null;
  }

  /** The Available libraries not added yet, which an agent may ask for. */
  requestables(): Array<{ id: string; name: string }> {
    return this.list()
      .filter((entry) => entry.source === "available")
      .map((entry) => ({ id: entry.id, name: entry.name }));
  }

  /**
   * Add (or Replace) an Available library: Kith's server downloads each of its packages from the
   * npm registry (the newest stable version at least 14 days old, its tarball checked against the
   * registry's sha512 integrity), keeps only the named bundle files, and checks they can go inline.
   */
  async add(id: string): Promise<PageLibraryInfo> {
    const library = AVAILABLE_LIBRARIES.find((entry) => entry.id === id);
    if (!library) throw new HarnessError("NOT_FOUND", "No such library to download.");
    const row = this.rows().get(id);
    if (row && !row.removed && row.source === "file")
      throw new HarnessError(
        "VALIDATION_ERROR",
        `${row.release?.name ?? id} was added from a file. Remove it first to download it instead.`,
      );
    if (this.adding.has(id))
      throw new HarnessError("VALIDATION_ERROR", `${library.name} is being downloaded already.`);
    this.adding.add(id);
    try {
      const { version, files } = await this.download(library);
      this.install(
        {
          id,
          name: library.name,
          version,
          builtIn: false,
          license: library.license,
          use: library.use,
          styles: [],
          scripts: [],
        },
        files,
        "npm",
        row && !row.removed ? row : null,
      );
      return this.info(id);
    } finally {
      this.adding.delete(id);
    }
  }

  private async download(library: AvailableLibrary): Promise<{
    version: string;
    files: Array<{ file: string; kind: "script" | "style"; bytes: Buffer }>;
  }> {
    const files: Array<{ file: string; kind: "script" | "style"; bytes: Buffer }> = [];
    const versions = new Map<string, string>();
    for (const pkg of library.packages) {
      let got: Awaited<ReturnType<typeof downloadPackage>>;
      try {
        got = await downloadPackage({
          registryUrl: this.registryUrl,
          name: pkg.name,
          paths: pkg.files.map((file) => file.path),
          now: this.now(),
          ...(this.fetch ? { fetch: this.fetch } : {}),
        });
      } catch (error) {
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Kith could not download ${library.name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      versions.set(pkg.name, got.version);
      for (const file of pkg.files)
        files.push({ file: file.file, kind: file.kind, bytes: got.files.get(file.path) as Buffer });
    }
    // Several packages: the main one's version, then the others' as build metadata.
    const main = versions.get(library.primary) as string;
    const others = [...versions].filter(([name]) => name !== library.primary);
    const version = [main, ...others.map(([name, v]) => `${name}.${v}`)].join("+");
    return { version, files };
  }

  /** Keeps a file the user uploads for Add from file, until they confirm (or 30 minutes pass). */
  async stage(kind: "script" | "style", stream: AsyncIterable<Buffer>): Promise<PageLibraryUpload> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > UPLOAD_MAX)
        throw new HarnessError("PAYLOAD_TOO_LARGE", "A library file can be at most 32 MiB.");
      chunks.push(chunk);
    }
    if (total === 0) throw new HarnessError("VALIDATION_ERROR", "The file is empty.");
    const bytes = Buffer.concat(chunks);
    const now = this.now();
    for (const [key, upload] of this.uploads)
      if (now - upload.at > UPLOAD_TTL_MS) this.uploads.delete(key);
    while (this.uploads.size >= UPLOADS_KEPT) {
      const oldest = this.uploads.keys().next().value as string;
      this.uploads.delete(oldest);
    }
    const id = randomUUID();
    const upload: Upload = { kind, bytes, sha256: sha256(bytes), at: now };
    this.uploads.set(id, upload);
    return { id, kind, bytes: bytes.length, sha256: upload.sha256 };
  }

  private takeUpload(id: string, kind: "script" | "style"): Buffer {
    const upload = this.uploads.get(id);
    if (!upload || upload.kind !== kind || this.now() - upload.at > UPLOAD_TTL_MS)
      throw new HarnessError("NOT_FOUND", "The uploaded file is gone. Choose it again.");
    return upload.bytes;
  }

  /**
   * Add from file (or, with `replaces`, Replace): the user's script and optional styles, with the
   * name and version the user entered, after they saw each file's size and sha256.
   */
  addFromFile(raw: AddPageLibraryFileInput): PageLibraryInfo {
    const parsed = AddPageLibraryFileInputSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HarnessError(
        "VALIDATION_ERROR",
        `The library's ${issue?.path.join(".") || "details"} is not valid: ${issue?.message ?? ""}`,
      );
    }
    const input = parsed.data;
    const rows = this.rows();
    let id: string;
    let previous: PageLibraryRow | null = null;
    if (input.replaces) {
      const row = rows.get(input.replaces);
      if (!row || row.builtIn || row.removed || !row.release)
        throw new HarnessError("NOT_FOUND", "No such library to replace.");
      id = row.id;
      previous = row;
    } else {
      id = libraryIdFromName(input.name);
      const builtIn = BUILT_IN_RELEASES.find(
        (library) =>
          library.id === id ||
          library.id === id.replace(/-/g, "") ||
          library.name.toLowerCase() === input.name.toLowerCase(),
      );
      if (builtIn)
        throw new HarnessError(
          "VALIDATION_ERROR",
          `${builtIn.name} is built in. Give the library another name.`,
        );
      const row = rows.get(id);
      if (row && !row.removed)
        throw new HarnessError(
          "VALIDATION_ERROR",
          `A library named ${row.release?.name ?? id} is already added. Replace it instead.`,
        );
    }
    const script = this.takeUpload(input.script, "script");
    const style = input.style ? this.takeUpload(input.style, "style") : null;
    this.install(
      {
        id,
        name: input.name,
        version: input.version,
        builtIn: false,
        license: input.license || "Not stated",
        use: input.use || `${input.name} ${input.version}, added by the user from a file`,
        styles: [],
        scripts: [],
      },
      [
        ...(style ? [{ file: "library.css", kind: "style" as const, bytes: style }] : []),
        { file: "library.js", kind: "script" as const, bytes: script },
      ],
      "file",
      previous,
    );
    this.uploads.delete(input.script);
    if (input.style) this.uploads.delete(input.style);
    return this.info(id);
  }

  /**
   * Checks the files (each must sit inline in a page), keeps them in `<id>/<version>/`, and makes
   * the release the library's current one. A version already kept must have the same files.
   */
  private install(
    base: LibraryEntry,
    files: Array<{ file: string; kind: "script" | "style"; bytes: Buffer }>,
    source: "npm" | "file",
    previous: PageLibraryRow | null,
  ): void {
    if (!VERSION.test(base.version))
      throw new HarnessError("VALIDATION_ERROR", "The version must be letters, digits and dots.");
    for (const file of files) {
      if (!safeInline(file.bytes.toString("utf8"), file.kind))
        throw new HarnessError(
          "VALIDATION_ERROR",
          `${base.name}'s ${file.file} cannot be put inline in a page: it contains ${file.kind === "style" ? "</style" : "</script or <script"}.`,
        );
    }
    const entry: LibraryEntry = {
      ...base,
      styles: files
        .filter((file) => file.kind === "style")
        .map((file) => ({ file: file.file, sha256: sha256(file.bytes) })),
      scripts: files
        .filter((file) => file.kind === "script")
        .map((file) => ({ file: file.file, sha256: sha256(file.bytes) })),
    };
    const target = this.folder(entry.id, entry.version);
    if (existsSync(target)) {
      // Kept already (a version uses it): only the very same files.
      const same = files.every((file) => {
        try {
          return sha256(readFileSync(join(target, file.file))) === sha256(file.bytes);
        } catch {
          return false;
        }
      });
      if (!same || readdirSync(target).length !== files.length)
        throw new HarnessError(
          "VALIDATION_ERROR",
          `${entry.name} ${entry.version} is kept already with other files. Give this one another version.`,
        );
    } else {
      mkdirSync(join(this.root, entry.id), { recursive: true, mode: 0o700 });
      const temporary = join(this.root, entry.id, `.adding-${randomUUID()}`);
      mkdirSync(temporary, { mode: 0o700 });
      try {
        for (const file of files)
          writeFileSync(join(temporary, file.file), file.bytes, { mode: 0o444 });
        // The same insertion a page gets: every file read back, hashed and checked.
        // A check only: the temporary folder goes away, so nothing is cached for it.
        releaseInsertion(
          { ...entry, fonts: [], start: null, dir: `${temporary}/` },
          { cache: false },
        );
        renameSync(temporary, target);
      } catch (error) {
        rmSync(temporary, { recursive: true, force: true });
        if (error instanceof HarnessError) throw error;
        throw new HarnessError(
          "VALIDATION_ERROR",
          `${entry.name} cannot be put inline in a page: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.repository.saveLibraryRow({
      id: entry.id,
      builtIn: false,
      enabled: previous?.enabled ?? true,
      removed: false,
      source,
      release: entry,
    });
    this.collect();
  }

  /**
   * Remove: gone at once when no page version uses it; otherwise hidden from new pages (and from
   * Settings) and kept for the versions that use it, which keep working.
   */
  remove(id: string): RemovePageLibraryResult {
    if (BUILT_IN_RELEASES.some((library) => library.id === id))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "A library built in to Kith is turned off, not removed.",
      );
    const row = this.rows().get(id);
    if (!row || row.builtIn || row.removed) throw new HarnessError("NOT_FOUND", "No such library.");
    const versions = this.repository.libraryVersionCount(id);
    if (versions > 0) {
      this.repository.saveLibraryRow({ ...row, removed: true });
      this.collect();
      return { removed: false, versions };
    }
    this.repository.deleteLibraryRow(id);
    this.collect();
    return { removed: true, versions: 0 };
  }

  /**
   * Deletes the files of releases no page version uses and that are not a library's current
   * release, and forgets removed libraries no version uses any more.
   */
  collect(): void {
    this.collectPending = false;
    const keep = new Set<string>();
    for (const { id, version } of this.repository.usedLibraryReleases())
      keep.add(`${id}/${version}`);
    for (const row of this.rows().values()) {
      if (row.builtIn || !row.release) continue;
      const key = `${row.id}/${row.release.version}`;
      if (row.removed && !keep.has(key) && this.repository.libraryVersionCount(row.id) === 0) {
        this.repository.deleteLibraryRow(row.id);
        continue;
      }
      if (!row.removed) keep.add(key);
    }
    let ids: string[];
    try {
      ids = readdirSync(this.root);
    } catch {
      return;
    }
    for (const id of ids) {
      const dir = join(this.root, id);
      let versions: string[];
      try {
        versions = readdirSync(dir);
      } catch {
        continue;
      }
      for (const version of versions) {
        const key = `${id}/${version}`;
        if (keep.has(key)) continue;
        // A publish in progress may record it: kept until it is done (`hold`).
        if (this.held.has(key)) {
          this.collectPending = true;
          continue;
        }
        rmSync(join(dir, version), { recursive: true, force: true });
        forgetInsertions(join(dir, version));
      }
      try {
        if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
      } catch {
        /* gone already */
      }
    }
  }
}
