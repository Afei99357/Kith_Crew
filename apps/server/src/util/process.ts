import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

export function resolveExecutable(name: string, override?: string | null): string | null {
  if (override) {
    try {
      accessSync(override, constants.X_OK);
      return override;
    } catch {
      return null;
    }
  }
  if (name.includes("/")) {
    try {
      accessSync(name, constants.X_OK);
      return name;
    } catch {
      return null;
    }
  }
  const pathValue = process.env.PATH ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

export function runCommand(
  file: string,
  args: string[],
  options: {
    cwd?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    /** Most output kept in memory (default 4 MB); more fails the command and says so. */
    maxBuffer?: number;
  } = {},
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024;
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: timeoutMs,
        maxBuffer,
        env: options.env ?? process.env,
      },
      (error, stdout, stderr) => {
        const execError = error as
          | (NodeJS.ErrnoException & { code?: number | string; killed?: boolean })
          | null;
        // Output past the limit is a failure of its own, never an empty or partial success.
        const overflow =
          execError?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
            ? `${String(stderr ?? "")}\n${file} printed more than ${Math.round(maxBuffer / 1024 / 1024)} MB of output, more than Kith keeps.`.trim()
            : null;
        resolvePromise({
          stdout: String(stdout ?? ""),
          stderr: overflow ?? String(stderr ?? ""),
          code: typeof execError?.code === "number" ? execError.code : execError ? 1 : 0,
          signal: (execError as { signal?: NodeJS.Signals } | null)?.signal ?? null,
          timedOut: Boolean(execError?.killed),
        });
      },
    );
  });
}

export async function executableVersion(
  executable: string,
  args: string[] = ["--version"],
  timeoutMs = 8000,
): Promise<string | null> {
  const result = await runCommand(executable, args, { timeoutMs });
  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (!output) return null;
  const firstLine = output.split("\n").find((line) => line.trim().length > 0);
  return firstLine?.trim() ?? null;
}

/** Whether a process is running; one owned by another user (EPERM) counts as running. */
export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function processStartTimeMs(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closing = stat.lastIndexOf(")");
    const fields = stat.slice(closing + 2).split(" ");
    const startTicks = Number.parseInt(fields[19] ?? "", 10);
    if (!Number.isFinite(startTicks)) return null;
    // Kernel boot time is stable. Recomputing it from Date.now()-uptime jitters
    // between inspections and can make an active owner appear to be a reused PID.
    const bootSeconds = Number(readFileSync("/proc/stat", "utf8").match(/^btime (\d+)$/m)?.[1]);
    if (!Number.isFinite(bootSeconds)) return null;
    const bootTime = bootSeconds * 1000;
    return Math.round(bootTime + startTicks * 10);
  } catch {
    return null;
  }
}
