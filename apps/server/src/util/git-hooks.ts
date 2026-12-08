import type { PermissionLevel } from "@kith/contracts";

/**
 * Arguments for a git commit/merge Kith makes on a task's behalf. At Ask and Workspace git hooks
 * are switched off (`core.hooksPath=/dev/null`): with a tracked hooks folder (husky, .githooks)
 * they could hold code the sandboxed agent wrote, which Kith would then run outside the sandbox.
 * Full keeps git's normal behaviour.
 */
export function kithGitWrite(level: PermissionLevel | undefined, args: string[]): string[] {
  return level === "full" ? args : ["-c", "core.hooksPath=/dev/null", ...args];
}
