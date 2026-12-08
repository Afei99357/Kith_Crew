/**
 * Long jobs run by Kith (foundations phase 2): a worker starts a job, a detached job host runs it
 * in a sandbox built from the worker's own rules, and the job's files (job.json, status.json,
 * output.log) let Kith follow it, also after a restart. See job-host.ts.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_KITH_PORT, HarnessError } from "@kith/contracts";
import { ownFile } from "../util/own-file.js";
import { isProcessAlive } from "../util/process.js";
import type { JobNetwork } from "./host-rules.js";
import type { JobAsk, JobSpec, JobStatus } from "./job-host.js";
import {
  buildConfig,
  type SandboxSessionOptions,
  sandboxAvailable,
  sandboxEnv,
} from "./sandbox-manager.js";

const HOST_ENTRY = fileURLToPath(ownFile(import.meta.url, "./job-host"));

/**
 * Give a running job the task's network permissions as they are now. Written only when they
 * changed, and in one step (a rename), so the job's host never reads half a file.
 */
export function writeJobNetwork(folder: string, network: JobNetwork): void {
  const file = path.join(folder, "network.json");
  const next = JSON.stringify(network);
  try {
    if (readFileSync(file, "utf8") === next) return;
  } catch {
    // not written yet
  }
  writeFileSync(`${file}.new`, next, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

/** The sites a job needs and may not reach yet, as its host recorded them. */
export function readJobAsks(folder: string): JobAsk[] {
  try {
    return JSON.parse(readFileSync(path.join(folder, "asks.json"), "utf8")) as JobAsk[];
  } catch {
    return [];
  }
}

/**
 * Start a job host for `command` in a sandbox with the session's rules (`options`), writing its
 * files to `folder` (created). Returns once the host has started; the job runs on its own.
 */
export async function startJob(
  folder: string,
  command: string,
  /** The sandbox's rules; `unsandboxed` at Full access (the job runs as the agents do there). */
  options: SandboxSessionOptions | { unsandboxed: true; cwd: string; env: NodeJS.ProcessEnv },
  network: { internet: boolean },
): Promise<void> {
  if (!("unsandboxed" in options)) {
    const available = await sandboxAvailable();
    if (!available.ok) throw new HarnessError("SANDBOX_UNAVAILABLE", available.reason);
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // Short paths for srt's sockets (108-byte limit), outside the sandbox folders Kith sweeps.
  const base = path.join("/tmp", `kith-job-${randomBytes(6).toString("hex")}`);
  const tmpDir = path.join(base, "t");
  const srtTmpDir = path.join(base, "s");
  mkdirSync(base, { mode: 0o700 });
  mkdirSync(tmpDir);
  mkdirSync(srtTmpDir);
  const spec: JobSpec =
    "unsandboxed" in options
      ? {
          command,
          cwd: options.cwd,
          env: sandboxEnv(options.env, null, {}),
          devices: [],
          tmpDir,
          srtTmpDir,
          config: null,
          internet: true,
          projectAllowed: [],
          projectDenied: [],
          kithPorts: [],
        }
      : {
          command,
          cwd: options.cwd,
          env: { ...sandboxEnv(options.env, null, {}), ...options.devices?.env },
          devices: options.devices?.paths ?? [],
          tmpDir,
          srtTmpDir,
          config: buildConfig(options, tmpDir),
          internet: network.internet,
          projectAllowed: options.allowedDomains,
          projectDenied: options.deniedDomains,
          kithPorts: [...new Set([DEFAULT_KITH_PORT, ...(options.kithPorts ?? [])])],
          noLocalServices: options.noLocalServices === true,
        };

  writeFileSync(path.join(folder, "job.json"), JSON.stringify(spec), { mode: 0o600 });
  writeJobNetwork(folder, {
    internet: spec.internet,
    allowed: spec.projectAllowed,
    denied: spec.projectDenied,
    noLocalServices: spec.noLocalServices === true,
  });
  writeFileSync(path.join(folder, "output.log"), "");
  const log = openSync(path.join(folder, "host.log"), "a");
  // Detached, own session, no channel to Kith: it keeps running when Kith stops.
  const host = spawn(process.execPath, [HOST_ENTRY, folder], {
    cwd: options.cwd,
    detached: true,
    stdio: ["ignore", log, log],
  });
  closeSync(log);
  host.unref();
  // Wait until the host says it runs the job (or failed to).
  for (let waited = 0; waited < 15_000; waited += 100) {
    const status = readJob(folder).status;
    if (status && status.state !== "starting") {
      if (status.state === "exited" && status.error)
        throw new HarnessError("SANDBOX_UNAVAILABLE", `The job could not start: ${status.error}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new HarnessError("SANDBOX_UNAVAILABLE", "The job did not start within 15 seconds.");
}

/** The end of a file (the last `bytes`), as text. */
function tail(file: string, bytes: number): string {
  if (!existsSync(file)) return "";
  const size = statSync(file).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    // Drop a partial first line when cut.
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/** A part of a job's log, in whole lines: `start`..`end` are byte offsets in the file. */
export interface JobLogPart {
  text: string;
  start: number;
  end: number;
  size: number;
}

/**
 * Part of a job's full log for the page: the lines after `after` (new output), the lines before
 * `before` (older output, for scrolling up), or the end of the log. At most `limit` bytes, cut
 * at line breaks so a line (and a character) is never split.
 */
export function readJobLog(
  folder: string,
  range: { before?: number; after?: number; limit?: number; complete?: boolean } = {},
): JobLogPart {
  const file = path.join(folder, "output.log");
  if (!existsSync(file)) return { text: "", start: 0, end: 0, size: 0 };
  const size = statSync(file).size;
  const limit = Math.max(1024, Math.min(range.limit ?? 65_536, 1_048_576));
  let from: number;
  let to: number;
  if (range.after !== undefined) {
    from = Math.min(Math.max(0, range.after), size);
    to = Math.min(size, from + limit);
  } else {
    to = Math.min(Math.max(0, range.before ?? size), size);
    from = Math.max(0, to - limit);
  }
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(to - from);
    readSync(fd, buffer, 0, buffer.length, from);
    let head = 0;
    let tailEnd = buffer.length;
    // Older output: start after the first line break, unless this is the file's start.
    if (range.after === undefined && from > 0) {
      const nl = buffer.indexOf(10);
      head = nl < 0 ? buffer.length : nl + 1;
    }
    // Stop at the last complete line while more may still come (a running job, or a cut).
    if ((range.after !== undefined && !range.complete) || to < size) {
      const nl = buffer.lastIndexOf(10);
      if (nl >= head) tailEnd = nl + 1;
      else if (to < size) tailEnd = head;
    }
    return {
      text: buffer.subarray(head, tailEnd).toString("utf8"),
      start: from + head,
      end: from + tailEnd,
      size,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * A job's state from its files: `lost` when its host died without saying how the job ended
 * (the machine restarted, or it was killed).
 */
export function readJob(
  folder: string,
  outputBytes = 8000,
): { status: JobStatus | null; lost: boolean; output: string } {
  const file = path.join(folder, "status.json");
  let status: JobStatus | null = null;
  try {
    status = JSON.parse(readFileSync(file, "utf8")) as JobStatus;
  } catch {
    status = null;
  }
  const lost = Boolean(status && status.state !== "exited" && !isProcessAlive(status.hostPid));
  return { status, lost, output: tail(path.join(folder, "output.log"), outputBytes) };
}

/** Stop a job: its host ends the job's process group; a dead host's group is ended here. */
export function stopJob(folder: string): void {
  const { status } = readJob(folder, 0);
  if (!status || status.state === "exited") return;
  try {
    process.kill(status.hostPid, "SIGTERM");
  } catch {
    // host gone
  }
  if (status.pid) {
    const group = status.pid;
    setTimeout(() => {
      try {
        process.kill(-group, "SIGKILL");
      } catch {
        // already gone
      }
    }, 5000).unref();
  }
}
