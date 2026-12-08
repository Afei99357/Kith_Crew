import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";

/** Runs a system command and returns its output, or null when it can't be run. */
export type RunCommand = (file: string, args: string[]) => string | null;

const runSync: RunCommand = (file, args) => {
  try {
    return execFileSync(file, args, { encoding: "utf8", timeout: 2000 });
  } catch {
    return null;
  }
};

/**
 * macOS `vm_stat`: memory available without swapping is the free pages plus the speculative and
 * inactive ones macOS hands back on demand (as Linux's MemAvailable counts its reclaimable cache).
 */
export function parseVmStat(text: string): number | null {
  const pageSize = Number(text.match(/page size of (\d+) bytes/)?.[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const pages = (name: string) => Number(text.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))?.[1]);
  const free = pages("Pages free");
  if (!Number.isFinite(free)) return null;
  const extra = ["Pages speculative", "Pages inactive"]
    .map(pages)
    .filter(Number.isFinite)
    .reduce((sum, value) => sum + value, 0);
  return (free + extra) * pageSize;
}

/** macOS `sysctl vm.swapusage`: "total = 2048.00M  used = 1000.25M  free = 1047.75M ...". */
export function parseSwapUsage(text: string): { total: number; free: number } | null {
  const units: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
  const value = (name: string) => {
    const match = text.match(new RegExp(`${name} = ([\\d.]+)([KMGT])`));
    return match ? Number(match[1]) * (units[match[2]!] ?? 1) : null;
  };
  const total = value("total");
  const free = value("free");
  return total === null || free === null ? null : { total, free };
}

function meminfo(): Record<string, number> | null {
  try {
    const result: Record<string, number> = {};
    for (const line of readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const match = line.match(/^(\w+):\s+(\d+)\s+kB/);
      if (match) result[match[1]!] = Number(match[2]) * 1024;
    }
    return result;
  } catch {
    return null;
  }
}

/** The last macOS reading, refreshed at most every two seconds (checked before each agent start). */
let macReading: { at: number; bytes: number | null } | null = null;

/**
 * Memory available to new programs without swapping, in bytes. Linux: MemAvailable. macOS:
 * vm_stat (see `parseVmStat`). Elsewhere, or if it can't be read: unlimited, so nothing waits.
 */
export function memoryAvailableBytes(
  platform: NodeJS.Platform = process.platform,
  run: RunCommand = runSync,
): number {
  if (platform === "linux") return meminfo()?.MemAvailable ?? Number.POSITIVE_INFINITY;
  if (platform === "darwin") {
    if (!macReading || Date.now() - macReading.at > 2000 || run !== runSync) {
      const text = run("/usr/bin/vm_stat", []);
      macReading = { at: Date.now(), bytes: text === null ? null : parseVmStat(text) };
    }
    return macReading.bytes ?? Number.POSITIVE_INFINITY;
  }
  return Number.POSITIVE_INFINITY;
}

/** Available system memory in MiB; unknown platforms report unlimited. */
export function memoryAvailableMb(): number {
  return Math.floor(memoryAvailableBytes() / (1024 * 1024));
}

/** This machine's memory and swap, for Settings → Resources. */
export function memorySummary(
  platform: NodeJS.Platform = process.platform,
  run: RunCommand = runSync,
): { totalBytes: number; availableBytes: number; swapTotalBytes: number; swapFreeBytes: number } {
  const totalBytes = os.totalmem();
  const available = memoryAvailableBytes(platform, run);
  const availableBytes = Number.isFinite(available) ? available : os.freemem();
  if (platform === "linux") {
    const info = meminfo() ?? {};
    return {
      totalBytes: info.MemTotal ?? totalBytes,
      availableBytes,
      swapTotalBytes: info.SwapTotal ?? 0,
      swapFreeBytes: info.SwapFree ?? 0,
    };
  }
  const swap =
    platform === "darwin" ? parseSwapUsage(run("/usr/sbin/sysctl", ["vm.swapusage"]) ?? "") : null;
  return {
    totalBytes,
    availableBytes,
    swapTotalBytes: swap?.total ?? 0,
    swapFreeBytes: swap?.free ?? 0,
  };
}

/**
 * Why new agents wait for memory, or null. Names the amount to keep free, not the free memory,
 * which changes every moment (each change of a waiting reason is announced to the page).
 */
export function memoryWaitReason(availableMb: number, reserveMb: number): string | null {
  if (availableMb >= reserveMb) return null;
  const amount = reserveMb >= 1024 ? `${(reserveMb / 1024).toFixed(1)} GiB` : `${reserveMb} MB`;
  return `Waiting: free memory is below the ${amount} to keep free (Settings → Resources → Limits)`;
}
