import type { AgentRuntimeAdapter } from "@kith/adapter-contract";
import {
  HarnessError,
  type RuntimeInstallation,
  type RuntimeProfile,
  type RuntimeSelection,
  runtimeProviderInfo,
} from "@kith/contracts";
import { ACP_RUNTIMES, AcpAdapter } from "../adapters/acp/acp-adapter.js";
import {
  LEGACY_OPENCODE_INSTALLATION,
  openCodeMajor,
  openCodeState,
  openCodeStateAt,
  type PinnedOpenCode,
} from "../adapters/acp/opencode-installation.js";
import { ClaudeAdapter } from "../adapters/claude/claude-adapter.js";
import { CodexAdapter } from "../adapters/codex/codex-adapter.js";
import { PiAdapter } from "../adapters/pi/pi-adapter.js";
import type { HarnessConfig } from "../config.js";
import type { Repositories } from "../db/repositories.js";
import type { Logger } from "../logger.js";
import type { AgentHome } from "../sandbox/agent-homes.js";

/**
 * The single place a runtime selection becomes an execution adapter. `home` runs the CLI in
 * another provider folder than the account's own (a page session's provider home): the account's
 * Codex config profile lives in the account's own config.toml, which that folder does not have,
 * so it is not passed. OpenCode runs in the home's own XDG folders (`home.opencode`), with the
 * account's installation (its executable and version).
 */
/** The version of the OpenCode an account runs: its managed installation, else the one found. */
export function openCodeVersionOf(
  repos: Repositories,
  profile: Pick<RuntimeProfile, "openCode"> | null,
): string | null {
  const managed = profile?.openCode;
  const legacy = managed
    ? null
    : repos.getSetting<PinnedOpenCode | null>(LEGACY_OPENCODE_INSTALLATION, null);
  return (
    managed?.installation.version ??
    legacy?.version ??
    repos.getRuntimeInstallation<RuntimeInstallation>("opencode")?.version ??
    null
  );
}

export function createLeadAdapter(
  config: HarnessConfig,
  repos: Repositories,
  logger: Logger,
  selection: RuntimeSelection,
  home?: { configRoot: string; opencode?: Parameters<typeof openCodeStateAt>[0] },
  /** A task session below Full access: its CLI runs in Kith's agent home (agent-homes). */
  agentHome?: AgentHome,
): AgentRuntimeAdapter {
  const provider = runtimeProviderInfo(selection.runtime);
  if (!provider.executionReady)
    throw new HarnessError(
      "RUNTIME_CAPABILITY_UNAVAILABLE",
      `${provider.label} does not support execution.`,
      false,
      { runtime: selection.runtime },
    );
  const profile = selection.profileId ? repos.getRuntimeProfile(selection.profileId) : null;
  const profileConfigRoot =
    home?.configRoot ?? agentHome?.home.root ?? profile?.nativeConfigRoot ?? null;
  switch (selection.runtime) {
    case "codex":
      return new CodexAdapter({
        config,
        logger,
        profileConfigRoot,
        configProfile: home ? null : (profile?.configProfile ?? null),
      });
    case "opencode": {
      const managed = profile?.openCode;
      const legacy = managed
        ? null
        : repos.getSetting<PinnedOpenCode | null>(LEGACY_OPENCODE_INSTALLATION, null);
      const version = openCodeVersionOf(repos, profile);
      return new AcpAdapter({
        config,
        logger,
        spec: ACP_RUNTIMES.opencode,
        profileConfigRoot,
        executableOverride: managed?.executable ?? legacy?.executable ?? config.opencodeExecutable,
        openCodeVersion: openCodeMajor(version),
        requireOpenCodeMajor: Boolean(managed || legacy),
        ...(home?.opencode
          ? { openCodeState: openCodeStateAt(home.opencode), isolated: true }
          : agentHome?.home.opencode
            ? { openCodeState: openCodeStateAt(agentHome.home.opencode) }
            : managed
              ? { openCodeState: openCodeState(config, profile!) }
              : {}),
      });
    }
    case "claude":
      return new ClaudeAdapter({
        config,
        logger,
        profileConfigRoot,
        ...(agentHome ? { loginRoot: agentHome.real.root } : {}),
      });
    case "pi":
      // In a page session's home, pi loads only Kith's extension.
      return new PiAdapter({ config, logger, profileConfigRoot, isolated: Boolean(home) });
    case "antigravity":
    case "copilot":
    case "cursor":
      return new AcpAdapter({
        config,
        logger,
        spec: ACP_RUNTIMES[selection.runtime],
        profileConfigRoot,
      });
    default:
      throw new HarnessError(
        "RUNTIME_CAPABILITY_UNAVAILABLE",
        `${provider.label} has no execution adapter.`,
        false,
        { runtime: selection.runtime },
      );
  }
}
