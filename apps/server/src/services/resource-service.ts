import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import type { ResourceProcess, ResourceSnapshot } from "@kith/contracts";
import type { Repositories } from "../db/repositories.js";
import { memorySummary, type RunCommand } from "../util/memory.js";

interface ProcStat {
  pid: number;
  name: string;
  state: string;
  ppid: number;
  utime: number;
  stime: number;
  rssPages: number;
}

function readProcStat(pid: number): ProcStat | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closing = raw.lastIndexOf(")");
    const name = raw.slice(raw.indexOf("(") + 1, closing);
    const fields = raw.slice(closing + 2).split(" ");
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    const utime = Number.parseInt(fields[11] ?? "", 10);
    const stime = Number.parseInt(fields[12] ?? "", 10);
    const rssPages = Number.parseInt(fields[21] ?? "", 10);
    if (![ppid, utime, stime, rssPages].every(Number.isFinite)) return null;
    return { pid, name, state: fields[0] ?? "?", ppid, utime, stime, rssPages };
  } catch {
    return null;
  }
}

/** All cores' time so far, in milliseconds (every platform). */
function cpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const { user, nice, sys, idle: rest, irq } = cpu.times;
    idle += rest;
    total += user + nice + sys + rest + irq;
  }
  return { idle, total };
}

/** Linux reports a process's CPU time in clock ticks of 10 ms. */
const TICK_MS = 10;

export class ResourceService {
  private lastCpu = cpuTimes();
  private lastProcCpu = new Map<number, number>();

  constructor(
    private readonly repos: Repositories,
    /** Stand-ins for tests: the platform and how system commands are run. */
    private readonly system: { platform?: NodeJS.Platform; run?: RunCommand } = {},
  ) {}

  sample(): ResourceSnapshot {
    const now = cpuTimes();
    const totalDelta = now.total - this.lastCpu.total;
    const idleDelta = now.idle - this.lastCpu.idle;
    const cpuPercent =
      totalDelta > 0 ? Math.round(((totalDelta - idleDelta) / totalDelta) * 1000) / 10 : 0;
    this.lastCpu = now;

    const platform = this.system.platform ?? process.platform;
    const memory = memorySummary(platform, this.system.run);
    const load = os.loadavg();

    // Kith's processes are listed from /proc, which only Linux has.
    const processesAvailable = platform === "linux";
    let pids: number[] = [];
    try {
      if (processesAvailable)
        pids = readdirSync("/proc")
          .filter((entry) => /^\d+$/.test(entry))
          .map(Number);
    } catch {
      pids = [];
    }
    const stats = new Map<number, ProcStat>();
    for (const pid of pids) {
      const stat = readProcStat(pid);
      if (stat) stats.set(pid, stat);
    }
    const attempts = this.repos.listAttemptsForActiveTasks();
    const pidToAttempt = new Map<number, { taskId: string; attemptId: string }>();
    for (const attempt of attempts) {
      if (!attempt.pid) continue;
      pidToAttempt.set(attempt.pid, { taskId: attempt.taskId, attemptId: attempt.id });
      let frontier = [attempt.pid];
      const seen = new Set<number>();
      while (frontier.length > 0) {
        const next: number[] = [];
        for (const candidate of stats.values()) {
          if (frontier.includes(candidate.ppid) && !seen.has(candidate.pid)) {
            seen.add(candidate.pid);
            pidToAttempt.set(candidate.pid, { taskId: attempt.taskId, attemptId: attempt.id });
            next.push(candidate.pid);
          }
        }
        frontier = next;
      }
    }

    const processes: ResourceProcess[] = [];
    for (const stat of stats.values()) {
      if (stat.state === "Z") continue;
      const mapped = pidToAttempt.get(stat.pid);
      if (!mapped && stat.pid !== process.pid) continue;
      const cpuTicks = stat.utime + stat.stime;
      const previous = this.lastProcCpu.get(stat.pid) ?? cpuTicks;
      const deltaTicks = Math.max(0, cpuTicks - previous);
      this.lastProcCpu.set(stat.pid, cpuTicks);
      // Like `top`: a share of one core (a process using two cores fully shows 200%).
      const coreMs = totalDelta / Math.max(1, os.cpus().length);
      const cpu = coreMs > 0 ? Math.round(((deltaTicks * TICK_MS) / coreMs) * 1000) / 10 : 0;
      processes.push({
        pid: stat.pid,
        ppid: stat.ppid,
        name: stat.name,
        cpuPercent: cpu,
        rssBytes: stat.rssPages * 4096,
        taskId: mapped?.taskId ?? null,
        attemptId: mapped?.attemptId ?? null,
      });
    }
    const tasks = this.repos.listTasks();
    return {
      sampledAt: new Date().toISOString(),
      cpuPercent,
      loadAverage: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
      cpuCount: Number.parseInt(process.env.KITH_CPU_COUNT ?? "", 10) || os.cpus().length,
      memoryTotalBytes: memory.totalBytes,
      memoryAvailableBytes: memory.availableBytes,
      memoryUsedBytes: Math.max(0, memory.totalBytes - memory.availableBytes),
      swapTotalBytes: memory.swapTotalBytes,
      swapFreeBytes: memory.swapFreeBytes,
      activeTasks: tasks.filter((task) =>
        ["preparing", "running", "needs_attention"].includes(task.status),
      ).length,
      queuedTasks: tasks.filter((task) => task.status === "queued").length,
      processes: processes.sort((a, b) => b.rssBytes - a.rssBytes).slice(0, 200),
      processesAvailable,
    };
  }
}
