/**
 * Kith's disk use, by what it is: each project's task folders (with their agents' folders), the
 * database, its backups, and the rest of Kith's data folder.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { measureDiskUsage } from "../apps/server/src/services/disk-usage.js";

const dataDir = mkdtempSync(path.join(os.tmpdir(), "kith-disk-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const KiB = 1024;
const file = (relative: string, size: number) => {
  const full = path.join(dataDir, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, Buffer.alloc(size, 1));
};

file("kith-crew.sqlite", 64 * KiB);
file("kith-crew.sqlite-wal", 8 * KiB);
file("kith-crew.sqlite-shm", 4 * KiB);
file("kith-crew.sqlite.bak-2026-11-11T18-42-14-160Z", 32 * KiB);
file("kith-crew.sqlite.bak-2026-11-12T18-42-14-160Z", 32 * KiB);
file("logs/kith.log", 16 * KiB);
file("worktrees/prj_a/tsk_1/model.bin", 256 * KiB);
file("worktrees/prj_a/tsk_1-workers/w1/output/shard.bin", 128 * KiB);
file("worktrees/prj_a/tsk_2/readme.md", 4 * KiB);
file("worktrees/prj_gone/tsk_9/x.bin", 8 * KiB);

const config = {
  dataDir,
  dbPath: path.join(dataDir, "kith-crew.sqlite"),
  worktreesDir: path.join(dataDir, "worktrees"),
};
const projectName = (id: string) => (id === "prj_a" ? "spam classifier" : null);

describe("Kith's disk use", () => {
  it("splits the data folder by what it is", async () => {
    const usage = await measureDiskUsage(config, projectName);
    const at = (min: number) => expect.toSatisfy((value: number) => value >= min);
    expect(usage.projects).toEqual([
      { projectId: "prj_a", name: "spam classifier", folders: 2, bytes: at(388 * KiB) },
      { projectId: "prj_gone", name: "Removed project", folders: 1, bytes: at(8 * KiB) },
    ]);
    expect(usage.databaseBytes).toBeGreaterThanOrEqual(76 * KiB);
    expect(usage.backups.count).toBe(2);
    expect(usage.backups.bytes).toBeGreaterThanOrEqual(64 * KiB);
    expect(usage.otherBytes).toBeGreaterThanOrEqual(16 * KiB);
    const parts =
      usage.projects.reduce((sum, project) => sum + project.bytes, 0) +
      usage.databaseBytes +
      usage.backups.bytes +
      usage.otherBytes;
    expect(usage.totalBytes).toBe(parts);
    expect(Date.parse(usage.measuredAt!)).not.toBeNaN();
  });

  it("an empty or missing data folder measures as nothing", async () => {
    const empty = path.join(dataDir, "nothing-here");
    const usage = await measureDiskUsage(
      {
        dataDir: empty,
        dbPath: path.join(empty, "kith-crew.sqlite"),
        worktreesDir: path.join(empty, "worktrees"),
      },
      projectName,
    );
    expect(usage).toMatchObject({ totalBytes: 0, projects: [], databaseBytes: 0 });
  });
});
