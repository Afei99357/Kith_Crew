/**
 * Devices a task was granted (task needs phase 2), passed into the sandbox. The sandbox library
 * gives every session a minimal /dev and has no option for more, so Kith adds bwrap's
 * `--dev-bind` right after the library's own `--dev /dev`, and refuses rather than guesses when
 * that anchor is not there exactly once (a library change must be looked at, not worked around).
 */
export interface DeviceGrant {
  /** Device files bound into the sandbox at the same path. */
  paths: string[];
  /** Variables that point programs at the granted card (HIP_VISIBLE_DEVICES). */
  env: Record<string, string>;
}

const ANCHOR = " --dev /dev ";

export function addDevices(command: string, paths: readonly string[]): string {
  if (!paths.length) return command;
  for (const path of paths)
    if (!/^\/dev\/[\w./-]+$/.test(path) || path.includes(".."))
      throw new Error(`Refusing to pass an unexpected device path into the sandbox: ${path}`);
  const first = command.indexOf(ANCHOR);
  if (first < 0 || command.indexOf(ANCHOR, first + 1) >= 0)
    throw new Error(
      "Kith couldn't give this task its GPU: the sandbox library's /dev setup changed. Run the task without the GPU, or update Kith.",
    );
  const binds = paths.map((path) => ` --dev-bind ${path} ${path}`).join("");
  return `${command.slice(0, first + ANCHOR.length - 1)}${binds} ${command.slice(first + ANCHOR.length)}`;
}
