import { homedir } from "node:os";
import path from "node:path";
import {
  HarnessError,
  isSandboxedRuntime,
  type RuntimeName,
  type RuntimeProfile,
  runtimeProviderInfo,
  SANDBOXED_RUNTIMES,
  type SandboxedRuntime,
} from "@kith/contracts";
import { openCodeState } from "../adapters/acp/opencode-installation.js";
import type { HarnessConfig } from "../config.js";
import { opencodeConfigRoot, runtimeConfigRoot } from "../services/runtime-discovery.js";
import type { ProviderHome } from "./provider-access.js";

export { isSandboxedRuntime, SANDBOXED_RUNTIMES, type SandboxedRuntime };

/** The message for a provider Kith cannot sandbox yet, at Ask or Workspace. */
export function notSandboxableError(runtime: RuntimeName): HarnessError {
  const label = runtimeProviderInfo(runtime).label;
  return new HarnessError(
    "SANDBOX_UNAVAILABLE",
    `${label} can't run in Kith's sandbox yet. Set this task's permissions to Full access to use it, or pick another agent.`,
    false,
    { runtime },
  );
}

const xdg = (name: string, fallback: string[]) =>
  process.env[name]?.trim() || path.join(homedir(), ...fallback);

/**
 * The user's own provider folders, the same ones the CLI uses at Full (and when run by hand), so
 * a sandboxed session uses the user's normal login: the profile's folder when it has one, else
 * the CLI's default (runtime discovery's single source: $CODEX_HOME or ~/.codex, $CLAUDE_CONFIG_DIR
 * or ~/.claude, $PI_CODING_AGENT_DIR or ~/.pi/agent; OpenCode's XDG folders).
 */
export function providerHome(
  config: HarnessConfig,
  runtime: SandboxedRuntime,
  profile:
    | (Pick<RuntimeProfile, "nativeConfigRoot"> & Partial<Pick<RuntimeProfile, "id" | "openCode">>)
    | null,
): ProviderHome {
  if (runtime === "opencode") {
    if (profile?.id && profile.openCode) {
      const { folders } = openCodeState(config, { id: profile.id });
      return { root: folders.config, opencode: folders };
    }
    // OpenCode has no single home: it uses the XDG folders (a profile folder is not used at Full either).
    const configDir = opencodeConfigRoot(config);
    return {
      root: configDir,
      opencode: {
        data: path.join(xdg("XDG_DATA_HOME", [".local", "share"]), "opencode"),
        config: configDir,
        cache: path.join(xdg("XDG_CACHE_HOME", [".cache"]), "opencode"),
        state: path.join(xdg("XDG_STATE_HOME", [".local", "state"]), "opencode"),
      },
    };
  }
  const profileRoot = profile?.nativeConfigRoot ?? null;
  const root = path.resolve(profileRoot ?? runtimeConfigRoot(runtime, config)!);
  // Without CLAUDE_CONFIG_DIR, Claude Code keeps `.claude.json` in the home folder, next to ~/.claude.
  if (runtime === "claude" && !profileRoot && !process.env.CLAUDE_CONFIG_DIR?.trim())
    return { root, stateFile: path.join(homedir(), ".claude.json") };
  return { root };
}
