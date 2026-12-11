import { type ChildProcess, spawn } from "node:child_process";
import type * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { until } from "./fixtures/wait.js";

const broken = { fstat: false };
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof fs>();
  return {
    ...actual,
    fstatSync: ((...args: Parameters<typeof actual.fstatSync>) => {
      if (broken.fstat) throw new Error("fstat broke");
      return actual.fstatSync(...args);
    }) as typeof actual.fstatSync,
  };
});

const { followOutput } = await import("../apps/server/src/sandbox/follow-output.js");

const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  broken.fstat = false;
});

describe.skipIf(process.platform !== "linux")("following a job's output file", () => {
  it("says once in the job's log when a file's output can't be copied, not at every look", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kith-follow-"));
    dirs.push(dir);
    const logFile = join(dir, "job.log");
    writeFileSync(logFile, "");
    const out = join(dir, "out.txt");
    const startedAt = Date.now();
    const child = spawn("sh", ["-c", `exec > '${out}'; echo one; sleep 30`]);
    children.push(child);
    const notes: string[] = [];
    const follower = followOutput({
      rootPid: () => child.pid,
      logFile,
      startedAt,
      note: (line) => notes.push(line),
    });
    await until(() => {
      follower.look();
      return readFileSync(logFile, "utf8").includes("one");
    }, 5000);
    broken.fstat = true;
    follower.look();
    follower.look();
    follower.look();
    expect(notes.filter((line) => line.includes("fstat broke"))).toEqual([
      `could not copy the output of ${out}: fstat broke`,
    ]);
    broken.fstat = false;
    follower.finish();
  });
});
