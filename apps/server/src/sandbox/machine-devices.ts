import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DeviceGrant } from "./devices.js";

/**
 * The devices a sandboxed session gets (agent access design): every ordinary character device
 * on this machine (GPUs, USB serial adapters, cameras, audio, …), as with Claude Code, minus kinds
 * that are never safe. Refusing the dangerous keeps it general: no device needs Kith support first.
 */
const NEVER: RegExp[] = [
  // Memory, firmware and kernel interfaces.
  /^\/dev\/(mem|kmem|port|kmsg|nvram|snapshot|userfaultfd|autofs|btrfs-control|mcelog)$/,
  /^\/dev\/(cpu|mei|tpm|tpmrm|watchdog|rtc|hpet)/,
  // Keyboard, mouse and other input: they can read or fake what you type.
  /^\/dev\/(input\/|uinput$|uhid$|hidraw)/,
  // Terminals and consoles of this computer (the sandbox brings its own /dev/pts).
  /^\/dev\/(console|tty\d*|ttyS\d+|vcs|vcsa|vcsu|ptmx$|pts\/)/,
  // Disks, partitions and raw storage: they bypass every file rule.
  /^\/dev\/(sd|nvme|hd|vd|xvd|mmcblk|md|dm-|sr|sg|bsg|loop|mapper\/|zram|nbd|ram)/,
  // Raw NVMe namespaces ("ng" char devices) are disks too.
  /^\/dev\/ng\d/,
  // Mice and keyboards on other interfaces.
  /^\/dev\/(psaux|userio|usb\/hiddev)/,
  // Hardware buses and display hardware: monitor firmware, screen contents, display control
  // (GPU compute uses the render nodes, which stay).
  /^\/dev\/(i2c-|drm_dp_aux|fb\d|dri\/card|vga_arbiter)/,
  // Radio switches, debug ports, mounting, virtual machine and Bluetooth plumbing.
  /^\/dev\/(rfkill|dbc|cuse|fuse$|vhost-|vfio\/|vhci|vmci|vmmon|vmnet)/,
  // The basics the sandbox library provides itself.
  /^\/dev\/(null|zero|full|random|urandom|tty|shm\/|mqueue\/|core|fd|stdin|stdout|stderr)$/,
];

export function neverGranted(path: string): boolean {
  return NEVER.some((pattern) => pattern.test(path));
}

function walk(dir: string, depth: number, out: Set<string>) {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    let real: string;
    let stat: ReturnType<typeof statSync>;
    try {
      real = realpathSync(path);
      stat = statSync(real);
    } catch {
      continue;
    }
    if (!real.startsWith("/dev/")) continue;
    if (stat.isDirectory()) {
      if (depth > 0 && !neverGranted(`${real}/`)) walk(real, depth - 1, out);
    } else if (stat.isCharacterDevice() && !neverGranted(real)) out.add(real);
  }
}

/**
 * This machine's ordinary devices, bound into the sandbox at the same paths. Linux only: the
 * devices go in through bwrap's --dev-bind. macOS's sandbox has no device list to extend (its
 * profile decides what it reaches), so there nothing is added and no session fails over it.
 */
export function machineDevices(
  root = "/dev",
  platform: NodeJS.Platform = process.platform,
): DeviceGrant {
  if (platform !== "linux") return { paths: [], env: {} };
  const found = new Set<string>();
  walk(root, 3, found);
  return { paths: [...found].sort(), env: {} };
}
