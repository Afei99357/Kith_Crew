import { join } from "node:path";
import type { SandboxBinding } from "@kith/adapter-contract";
import type { PermissionLevel } from "@kith/contracts";
import { RuntimeSelectionSchema } from "@kith/contracts";
import { ClaudeAdapter } from "../../apps/server/src/adapters/claude/claude-adapter.js";
import { loadConfig } from "../../apps/server/src/config.js";
import { createLogger } from "../../apps/server/src/logger.js";

/** Claude Code's started options for a level in `cwd`, inside Kith's sandbox. */
export async function claudeOptions(
  level: PermissionLevel,
  cwd: string,
): Promise<Record<string, unknown>> {
  let options: Record<string, unknown> = {};
  const adapter = new ClaudeAdapter({
    config: loadConfig({ dataDir: join(cwd, ".claude-data"), port: 0 }),
    logger: createLogger({ level: "error" }),
    // An empty Claude folder: never your real settings or CLAUDE.md.
    profileConfigRoot: join(cwd, ".claude-home"),
    queryFn: ({ options: given }) => {
      options = given as Record<string, unknown>;
      return Object.assign((async function* () {})(), {
        interrupt: async () => undefined,
      }) as never;
    },
  });
  const sandbox = { root: cwd, providerRoot: join(cwd, ".provider"), spawn: () => null };
  await adapter.createSession(
    {
      taskId: "t",
      attemptId: "a",
      cwd,
      selection: RuntimeSelectionSchema.parse({ runtime: "claude" }),
      permissionLevel: level,
      sandbox: sandbox as unknown as SandboxBinding,
    },
    { emit: () => {}, requestInteraction: async () => ({ response: "reject" }) as never },
  );
  return options;
}

/** Whether Claude Code's refusal hook (it runs at every level) refuses the tool call. */
export async function claudeHookRefuses(
  options: Record<string, unknown>,
  tool_name: string,
  tool_input: Record<string, unknown>,
  cwd: string,
): Promise<boolean> {
  type Hook = (input: unknown, id: string, o: { signal: AbortSignal }) => Promise<unknown>;
  const hook = (options.hooks as { PreToolUse: { hooks: Hook[] }[] }).PreToolUse[0]!.hooks[0]!;
  const out = (await hook(
    { hook_event_name: "PreToolUse", tool_name, tool_input, cwd, tool_use_id: "x" },
    "x",
    { signal: new AbortController().signal },
  )) as { hookSpecificOutput?: { permissionDecision?: string } };
  return out.hookSpecificOutput?.permissionDecision === "deny";
}
