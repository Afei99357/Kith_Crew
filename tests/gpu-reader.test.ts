/**
 * Every GPU the system lists is found, whatever its brand or driver; numbers are filled in where
 * they can be read (AMD from the driver's files, NVIDIA from nvidia-smi) and marked otherwise.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pciName, readGpus } from "../apps/server/src/services/gpu-reader.js";

const root = mkdtempSync(path.join(os.tmpdir(), "kith-gpu-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PCI_IDS = [
  "1002  Advanced Micro Devices, Inc. [AMD/ATI]",
  "\t164e  Raphael [Radeon 610M]",
  "\t744c  Navi 31 [Radeon RX 7900 XT/7900 XTX/7900 GRE/7900M]",
  "\t\t1849 5304  Radeon RX 7900 XTX",
  "10de  NVIDIA Corporation",
  "\t2684  AD102 [GeForce RTX 4090]",
  "8086  Intel Corporation",
  "\ta780  Raptor Lake-S GT1 [UHD Graphics 770]",
  "1af4  Red Hat, Inc.",
  "",
].join("\n");

function device(
  slot: string,
  ids: { cls?: string; vendor: string; device: string; subVendor?: string; subDevice?: string },
  driver: string | null,
  files: Record<string, string> = {},
) {
  const dir = path.join(root, "sys/bus/pci/devices", slot);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "class"), `${ids.cls ?? "0x030000"}\n`);
  writeFileSync(path.join(dir, "vendor"), `0x${ids.vendor}\n`);
  writeFileSync(path.join(dir, "device"), `0x${ids.device}\n`);
  writeFileSync(path.join(dir, "subsystem_vendor"), `0x${ids.subVendor ?? "0000"}\n`);
  writeFileSync(path.join(dir, "subsystem_device"), `0x${ids.subDevice ?? "0000"}\n`);
  if (driver) {
    const target = path.join(root, "drivers", driver);
    mkdirSync(target, { recursive: true });
    symlinkSync(target, path.join(dir, "driver"));
  }
  for (const [name, value] of Object.entries(files)) writeFileSync(path.join(dir, name), value);
}

const GiB = 1024 ** 3;
device(
  "0000:03:00.0",
  { vendor: "1002", device: "744c", subVendor: "1849", subDevice: "5304" },
  "amdgpu",
  {
    gpu_busy_percent: "37\n",
    mem_info_vram_used: `${3 * GiB}\n`,
    mem_info_vram_total: `${24 * GiB}\n`,
  },
);
device("0000:10:00.0", { vendor: "1002", device: "164e" }, "amdgpu", {
  gpu_busy_percent: "0\n",
  mem_info_vram_used: `${GiB / 8}\n`,
  mem_info_vram_total: `${GiB / 2}\n`,
});
device("0000:01:00.0", { cls: "0x030200", vendor: "10de", device: "2684" }, "nvidia");
device("0000:00:02.0", { vendor: "8086", device: "a780" }, null);
// Not a display device: never listed.
device("0000:00:1f.0", { cls: "0x060100", vendor: "8086", device: "7a06" }, "lpc_ich");

const options = (smi: string | null) => ({
  sysRoot: path.join(root, "sys"),
  pciIds: PCI_IDS,
  nvidiaSmi: async () => smi,
  platform: "linux" as const,
});

describe("finding the GPUs", () => {
  it("names a card by its board entry, else by the name in brackets", () => {
    expect(pciName(PCI_IDS, "1002", "744c", "1849", "5304")).toBe("Radeon RX 7900 XTX");
    expect(pciName(PCI_IDS, "1002", "164e", "0000", "0000")).toBe("Radeon 610M");
    expect(pciName(PCI_IDS, "10de", "2684", "0000", "0000")).toBe("GeForce RTX 4090");
    expect(pciName(PCI_IDS, "1af4", "1050", "0000", "0000")).toBe("Red Hat, Inc. device 1050");
    expect(pciName("", "1af4", "1050", "0000", "0000")).toBe("GPU 1af4:1050");
  });

  it("lists every display device, of any brand, with what can be read", async () => {
    const gpus = await readGpus(options("00000000:01:00.0, 64, 10240, 24564\n"));
    expect(gpus.map((gpu) => gpu.slot)).toEqual([
      "0000:00:02.0",
      "0000:01:00.0",
      "0000:03:00.0",
      "0000:10:00.0",
    ]);
    const bySlot = Object.fromEntries(gpus.map((gpu) => [gpu.slot, gpu]));
    expect(bySlot["0000:03:00.0"]).toEqual({
      slot: "0000:03:00.0",
      name: "Radeon RX 7900 XTX",
      vendor: "amd",
      busyPercent: 37,
      memoryUsedBytes: 3 * GiB,
      memoryTotalBytes: 24 * GiB,
      note: null,
    });
    expect(bySlot["0000:10:00.0"]).toMatchObject({ name: "Radeon 610M", busyPercent: 0 });
    expect(bySlot["0000:01:00.0"]).toMatchObject({
      name: "GeForce RTX 4090",
      vendor: "nvidia",
      busyPercent: 64,
      memoryUsedBytes: 10240 * 1024 * 1024,
      memoryTotalBytes: 24564 * 1024 * 1024,
      note: null,
    });
    expect(bySlot["0000:00:02.0"]).toMatchObject({
      name: "UHD Graphics 770",
      vendor: "intel",
      busyPercent: null,
      note: "no driver",
    });
  });

  it("an NVIDIA card is still listed when nvidia-smi can't be run", async () => {
    const nvidia = (await readGpus(options(null))).find((gpu) => gpu.vendor === "nvidia");
    expect(nvidia).toMatchObject({
      name: "GeForce RTX 4090",
      busyPercent: null,
      memoryTotalBytes: null,
      note: "usage not available",
    });
  });

  it("finds nothing, without failing, where the hardware list can't be read", async () => {
    expect(await readGpus({ ...options(null), sysRoot: path.join(root, "missing") })).toEqual([]);
  });
});

describe.runIf(process.platform === "linux")("this machine", () => {
  it("reads without throwing", async () => {
    const gpus = await readGpus();
    for (const gpu of gpus) expect(gpu.name.length).toBeGreaterThan(0);
  });
});
