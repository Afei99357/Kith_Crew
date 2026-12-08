/**
 * Devices a sandboxed session gets. Linux binds them into bwrap's /dev; macOS's sandbox has no
 * device list, so there nothing is added (adding them broke every sandboxed session on a Mac:
 * "Kith couldn't give this task its GPU: the sandbox library's /dev setup changed").
 */
import { describe, expect, it } from "vitest";
import { addDevices } from "../apps/server/src/sandbox/devices.js";
import { machineDevices, neverGranted } from "../apps/server/src/sandbox/machine-devices.js";

describe("devices for the sandbox", () => {
  it("on macOS nothing is added, so the sandbox command is left as it is", () => {
    const grant = machineDevices("/dev", "darwin");
    expect(grant).toEqual({ paths: [], env: {} });
    const macCommand = "sandbox-exec -p '(version 1)' /bin/sh -c true";
    expect(addDevices(macCommand, grant.paths)).toBe(macCommand);
  });

  it("on Linux they go in right after the library's own /dev", () => {
    expect(addDevices("bwrap --dev /dev --ro-bind / / sh", ["/dev/kfd"])).toBe(
      "bwrap --dev /dev --dev-bind /dev/kfd /dev/kfd --ro-bind / / sh",
    );
  });

  it("never hands over disks, memory or input devices", () => {
    for (const path of ["/dev/sda", "/dev/mem", "/dev/input/event0", "/dev/nvme0n1"])
      expect(neverGranted(path)).toBe(true);
    expect(neverGranted("/dev/kfd")).toBe(false);
  });

  it.runIf(process.platform === "linux")("on this Linux machine it lists real devices", () => {
    for (const path of machineDevices().paths) {
      expect(path.startsWith("/dev/")).toBe(true);
      expect(neverGranted(path)).toBe(false);
    }
  });
});
