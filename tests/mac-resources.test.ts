/**
 * Free memory and the machine's figures on macOS: read from vm_stat and sysctl (macOS has no
 * /proc), so the memory reserve holds agents back there too and Settings → Resources works.
 */
import os from "node:os";
import { describe, expect, it } from "vitest";
import { ResourceService } from "../apps/server/src/services/resource-service.js";
import {
  memoryAvailableBytes,
  memoryWaitReason,
  parseSwapUsage,
  parseVmStat,
} from "../apps/server/src/util/memory.js";

// Real output from an Apple Silicon Mac (16 KiB pages).
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               12000.
Pages active:                            400000.
Pages inactive:                          380000.
Pages speculative:                         8000.
Pages throttled:                              0.
Pages wired down:                        150000.
Pages purgeable:                          20000.
"Translation faults":                 900000000.
Pages copy-on-write:                   30000000.
Pages zero filled:                    500000000.
Pages reactivated:                      9000000.
Pages purged:                           1000000.
File-backed pages:                       300000.
Anonymous pages:                         488000.
Pages stored in compressor:              200000.
Pages occupied by compressor:             60000.
`;
const SWAP = "vm.swapusage: total = 2048.00M  used = 1000.25M  free = 1047.75M  (encrypted)\n";
const mac = (file: string) =>
  file.endsWith("vm_stat") ? VM_STAT : file.endsWith("sysctl") ? SWAP : null;

describe("reading memory on macOS", () => {
  it("counts free, speculative and inactive pages as available", () => {
    expect(parseVmStat(VM_STAT)).toBe((12000 + 8000 + 380000) * 16384);
    expect(parseVmStat("garbage")).toBeNull();
  });

  it("reads swap from sysctl", () => {
    expect(parseSwapUsage(SWAP)).toEqual({ total: 2048 * 1024 ** 2, free: 1047.75 * 1024 ** 2 });
    expect(parseSwapUsage("")).toBeNull();
  });

  it("the memory reserve sees a Mac's free memory, and lets agents start when it can't", () => {
    expect(memoryAvailableBytes("darwin", mac)).toBe(400000 * 16384);
    expect(memoryAvailableBytes("darwin", () => null)).toBe(Number.POSITIVE_INFINITY);
    expect(memoryAvailableBytes("win32", mac)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("Settings → Resources on macOS", () => {
  const repos = { listAttemptsForActiveTasks: () => [], listTasks: () => [] };

  it("reads CPU, memory and swap, and says processes can't be listed", () => {
    const service = new ResourceService(repos as any, { platform: "darwin", run: mac });
    const snapshot = service.sample();
    expect(snapshot.cpuCount).toBe(os.cpus().length);
    expect(snapshot.loadAverage).toHaveLength(3);
    expect(snapshot.memoryTotalBytes).toBe(os.totalmem());
    expect(snapshot.memoryAvailableBytes).toBe(400000 * 16384);
    expect(snapshot.swapTotalBytes).toBe(2048 * 1024 ** 2);
    expect(snapshot.processes).toEqual([]);
    expect(snapshot.processesAvailable).toBe(false);
  });

  it.runIf(process.platform === "linux")("on Linux it still lists Kith's own process", () => {
    const snapshot = new ResourceService(repos as any).sample();
    expect(snapshot.processesAvailable).toBe(true);
    expect(snapshot.processes.some((entry) => entry.pid === process.pid)).toBe(true);
    expect(snapshot.memoryAvailableBytes).toBeGreaterThan(0);
  });
});

describe("waiting for free memory", () => {
  it("names the amount to keep free and where to change it; nothing when there is enough", () => {
    expect(memoryWaitReason(1500, 2048)).toBe(
      "Waiting: free memory is below the 2.0 GiB to keep free (Settings → Resources → Limits)",
    );
    expect(memoryWaitReason(100, 512)).toBe(
      "Waiting: free memory is below the 512 MB to keep free (Settings → Resources → Limits)",
    );
    expect(memoryWaitReason(4096, 2048)).toBeNull();
  });
});
