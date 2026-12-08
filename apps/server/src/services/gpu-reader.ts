/**
 * Every GPU on this machine, whatever its brand or driver.
 *
 * Linux: the system's PCI device list (every display-class device, driver or not) says which GPUs
 * exist; the PCI ID list names them. Numbers come from the AMD driver's files and from nvidia-smi
 * (installed with NVIDIA's driver), matched by PCI slot. Anything unreadable is still listed, with
 * a note. macOS: the built-in GPU's busy level from ioreg. Nothing has to be installed.
 */
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import type { GpuInfo } from "@kith/contracts";
import { resolveExecutable, runCommand } from "../util/process.js";

const PCI_ID_FILES = ["/usr/share/hwdata/pci.ids", "/usr/share/misc/pci.ids", "/usr/share/pci.ids"];

let systemPciIds: string | undefined;
function systemIds(): string {
  if (systemPciIds !== undefined) return systemPciIds;
  systemPciIds = "";
  for (const file of PCI_ID_FILES) {
    try {
      systemPciIds = readFileSync(file, "utf8");
      break;
    } catch {
      /* try the next place */
    }
  }
  return systemPciIds;
}

const names = new Map<string, string>();
/**
 * A card's name from the PCI ID list: its board entry ("Radeon RX 7900 XTX") when listed, else the
 * marketing name in the chip's brackets ("Navi 31 [Radeon RX 7900 XT/…]" has a board entry; "Raphael
 * [Radeon 610M]" gives "Radeon 610M"), else the chip name, else the vendor and device number.
 */
export function pciName(
  ids: string,
  vendor: string,
  device: string,
  subVendor: string,
  subDevice: string,
): string {
  const key = `${ids.length}:${vendor}:${device}:${subVendor}:${subDevice}`;
  const cached = names.get(key);
  if (cached) return cached;
  let vendorName: string | null = null;
  let deviceName: string | null = null;
  let boardName: string | null = null;
  let inVendor = false;
  let inDevice = false;
  for (const line of ids.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith("\t")) {
      if (inVendor) break;
      if (line.startsWith(`${vendor}  `)) {
        inVendor = true;
        vendorName = line.slice(6).trim();
      }
      continue;
    }
    if (!inVendor) continue;
    if (!line.startsWith("\t\t")) {
      if (inDevice) break;
      if (line.startsWith(`\t${device}  `)) {
        inDevice = true;
        deviceName = line.slice(7).trim();
      }
      continue;
    }
    if (inDevice && line.startsWith(`\t\t${subVendor} ${subDevice}  `)) {
      boardName = line.slice(13).trim();
      break;
    }
  }
  const bracket = deviceName?.match(/\[([^\]]+)\]\s*$/)?.[1];
  const name =
    boardName ??
    bracket ??
    deviceName ??
    (vendorName ? `${vendorName} device ${device}` : `GPU ${vendor}:${device}`);
  names.set(key, name);
  return name;
}

const VENDORS: Record<string, GpuInfo["vendor"]> = {
  "1002": "amd",
  "10de": "nvidia",
  "8086": "intel",
};

const read = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};
const number = (value: string | null): number | null => {
  if (value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const hex = (file: string) => (read(file) ?? "").replace(/^0x/, "").toLowerCase();

interface NvidiaReading {
  busyPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
}

/** nvidia-smi's CSV, keyed by PCI slot in the system's form ("0000:01:00.0"). */
function parseNvidia(csv: string): Map<string, NvidiaReading> {
  const result = new Map<string, NvidiaReading>();
  const MiB = 1024 * 1024;
  for (const line of csv.split("\n")) {
    const [bus, busy, used, total] = line.split(",").map((part) => part.trim());
    if (!bus) continue;
    const [domain, ...rest] = bus.toLowerCase().split(":");
    if (!domain || rest.length !== 2) continue;
    const slot = `${domain.slice(-4)}:${rest.join(":")}`;
    const mib = (value: string | undefined) => {
      const parsed = number(value ?? null);
      return parsed === null ? null : parsed * MiB;
    };
    result.set(slot, {
      busyPercent: number(busy ?? null),
      memoryUsedBytes: mib(used),
      memoryTotalBytes: mib(total),
    });
  }
  return result;
}

async function runNvidiaSmi(): Promise<string | null> {
  const smi = resolveExecutable("nvidia-smi");
  if (!smi) return null;
  const result = await runCommand(
    smi,
    [
      "--query-gpu=pci.bus_id,utilization.gpu,memory.used,memory.total",
      "--format=csv,noheader,nounits",
    ],
    { timeoutMs: 5000 },
  ).catch(() => null);
  return result?.code === 0 ? result.stdout : null;
}

function readLinux(sysRoot: string, ids: string, nvidia: Map<string, NvidiaReading> | null) {
  const devices = join(sysRoot, "bus/pci/devices");
  let slots: string[];
  try {
    slots = readdirSync(devices);
  } catch {
    return [];
  }
  const gpus: GpuInfo[] = [];
  for (const slot of slots.sort()) {
    const dir = join(devices, slot);
    if (!(read(join(dir, "class")) ?? "").startsWith("0x03")) continue;
    const vendorId = hex(join(dir, "vendor"));
    const vendor = VENDORS[vendorId] ?? "other";
    const name = pciName(
      ids,
      vendorId,
      hex(join(dir, "device")),
      hex(join(dir, "subsystem_vendor")),
      hex(join(dir, "subsystem_device")),
    );
    let driver: string | null = null;
    try {
      driver = basename(readlinkSync(join(dir, "driver")));
    } catch {
      driver = null;
    }
    const gpu: GpuInfo = {
      slot,
      name,
      vendor,
      busyPercent: null,
      memoryUsedBytes: null,
      memoryTotalBytes: null,
      note: null,
    };
    if (!driver) {
      gpu.note = "no driver";
    } else if (vendor === "nvidia" && nvidia?.has(slot)) {
      Object.assign(gpu, nvidia.get(slot));
    } else {
      // The AMD driver's files (other drivers that offer the same files are read the same way).
      gpu.busyPercent = number(read(join(dir, "gpu_busy_percent")));
      gpu.memoryUsedBytes = number(read(join(dir, "mem_info_vram_used")));
      gpu.memoryTotalBytes = number(read(join(dir, "mem_info_vram_total")));
    }
    if (!gpu.note && gpu.busyPercent === null && gpu.memoryTotalBytes === null)
      gpu.note = "usage not available";
    gpus.push(gpu);
  }
  return gpus;
}

/** macOS: each GPU ioreg reports, with its busy level; memory is shared with RAM. */
async function readMac(): Promise<GpuInfo[]> {
  const result = await runCommand("/usr/sbin/ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"], {
    timeoutMs: 5000,
  }).catch(() => null);
  if (result?.code !== 0) return [];
  return result.stdout
    .split(/\n(?=\+-o )/)
    .filter((block) => block.includes("IOAccelerator") || block.includes("PerformanceStatistics"))
    .map((block, index): GpuInfo => {
      const busy = number(block.match(/"Device Utilization %"\s*=\s*(\d+)/)?.[1] ?? null);
      const model = block.match(/"model"\s*=\s*"([^"]+)"/)?.[1];
      return {
        slot: String(index),
        name: model ?? "Built-in GPU",
        vendor: "apple",
        busyPercent: busy,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        note: busy === null ? "usage not available" : "memory shared with RAM",
      };
    });
}

export async function readGpus(
  options: {
    sysRoot?: string;
    pciIds?: string;
    nvidiaSmi?: () => Promise<string | null>;
    platform?: NodeJS.Platform;
  } = {},
): Promise<GpuInfo[]> {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") return readMac();
  if (platform !== "linux") return [];
  const sysRoot = options.sysRoot ?? "/sys";
  const ids = options.pciIds ?? systemIds();
  // nvidia-smi is only asked when the list has an NVIDIA card.
  const hasNvidia = (() => {
    try {
      return readdirSync(join(sysRoot, "bus/pci/devices")).some(
        (slot) =>
          hex(join(sysRoot, "bus/pci/devices", slot, "vendor")) === "10de" &&
          (read(join(sysRoot, "bus/pci/devices", slot, "class")) ?? "").startsWith("0x03"),
      );
    } catch {
      return false;
    }
  })();
  const csv = hasNvidia ? await (options.nvidiaSmi ?? runNvidiaSmi)() : null;
  return readLinux(sysRoot, ids, csv === null ? null : parseNvidia(csv));
}
