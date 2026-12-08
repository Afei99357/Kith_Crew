/**
 * How much disk Kith's data folder uses, by what it is. Measured in the background (a walk of
 * tens of gigabytes takes a while) and kept; requests read the last measurement.
 */
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { DiskUsage } from "@kith/contracts";

interface DiskConfig {
  dataDir: string;
  dbPath: string;
  worktreesDir: string;
}

/** Space a folder's files take on disk, following no links. Unreadable parts count as nothing. */
async function folderBytes(path: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) total += await folderBytes(full);
    else total += await fileBytes(full);
  }
  return total;
}

async function fileBytes(path: string): Promise<number> {
  try {
    const stat = await lstat(path);
    if (stat.isDirectory()) return folderBytes(path);
    return typeof stat.blocks === "number" && stat.blocks > 0 ? stat.blocks * 512 : stat.size;
  } catch {
    return 0;
  }
}

async function names(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

export async function measureDiskUsage(
  config: DiskConfig,
  projectName: (projectId: string) => string | null,
): Promise<DiskUsage> {
  const worktrees = resolve(config.worktreesDir);
  const db = resolve(config.dbPath);
  const dbFolder = resolve(config.dbPath, "..");
  const databaseFiles = new Set([db, `${db}-wal`, `${db}-shm`, `${db}-journal`]);

  const projects: DiskUsage["projects"] = [];
  for (const projectId of await names(worktrees)) {
    const folder = join(worktrees, projectId);
    const tasks = (await names(folder)).filter((name) => !name.endsWith("-workers"));
    projects.push({
      projectId,
      name: projectName(projectId) ?? "Removed project",
      folders: tasks.length,
      bytes: await folderBytes(folder),
    });
  }
  projects.sort((left, right) => right.bytes - left.bytes);

  let databaseBytes = 0;
  const backups = { count: 0, bytes: 0 };
  for (const name of await names(dbFolder)) {
    const full = join(dbFolder, name);
    if (databaseFiles.has(full)) databaseBytes += await fileBytes(full);
    else if (name.startsWith(`${basename(db)}.bak-`) && !/-(wal|shm)$/.test(name)) {
      backups.count += 1;
      backups.bytes += await fileBytes(full);
    } else if (name.startsWith(`${basename(db)}.bak-`)) backups.bytes += await fileBytes(full);
  }

  let otherBytes = 0;
  const data = resolve(config.dataDir);
  for (const name of await names(data)) {
    const full = join(data, name);
    if (full === worktrees || databaseFiles.has(full)) continue;
    if (dbFolder === data && name.startsWith(`${basename(db)}.bak-`)) continue;
    otherBytes += await fileBytes(full);
  }

  const totalBytes =
    projects.reduce((sum, project) => sum + project.bytes, 0) +
    databaseBytes +
    backups.bytes +
    otherBytes;
  return {
    measuredAt: new Date().toISOString(),
    totalBytes,
    projects,
    databaseBytes,
    backups,
    otherBytes,
  };
}

const EVERY_MS = 5 * 60 * 1000;

export class DiskUsageService {
  private last: DiskUsage = {
    measuredAt: null,
    totalBytes: 0,
    projects: [],
    databaseBytes: 0,
    backups: { count: 0, bytes: 0 },
    otherBytes: 0,
  };
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<DiskUsage> | null = null;

  constructor(
    private readonly config: DiskConfig,
    private readonly projectName: (projectId: string) => string | null,
  ) {}

  start(): void {
    void this.measure();
    this.timer = setInterval(() => void this.measure(), EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  current(): DiskUsage {
    return this.last;
  }

  /** Measures now (one at a time); the result is kept for `current()`. */
  measure(): Promise<DiskUsage> {
    this.running ??= measureDiskUsage(this.config, this.projectName)
      .then((usage) => (this.last = usage))
      .catch(() => this.last)
      .finally(() => (this.running = null));
    return this.running;
  }
}
