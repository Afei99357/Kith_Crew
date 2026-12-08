import type { PageRuntime, RuntimeName } from "@kith/contracts";
import { openCodeMajor } from "../adapters/acp/opencode-installation.js";
import type { HarnessConfig } from "../config.js";
import type { Repositories } from "../db/repositories.js";
import { openCodeVersionOf } from "../orchestration/runtime-factory.js";
import {
  accountKeyOf,
  type SlotDecision,
  type SlotLimits,
} from "../orchestration/session-slots.js";
import type { WorkflowStore } from "../orchestration/workflow-store.js";
import type { ProviderHome } from "../sandbox/provider-access.js";
import { providerHome } from "../sandbox/provider-homes.js";
import type { AgentService } from "../services/agent-service.js";
import { pageReachesProvider, piPageModel } from "./page-home.js";

/** The provider account a page session runs on. */
export interface PageAccount {
  /** The runtime profile (Settings → Providers → accounts), null when the runtime has none. */
  profileId: string | null;
  /** The one key of the login: session counts, Max agents per account and usage holds use it. */
  accountKey: string;
  /**
   * The account's own provider folders (its config folder, and OpenCode's four XDG folders): the
   * page home reaches its login there.
   */
  home: ProviderHome;
  /** OpenCode: the major version the account runs, when Kith knows it. */
  openCodeMajor?: string;
}

/**
 * Settings → Providers as page agents follow them, through the same code tasks use: which
 * providers are turned on, the models the workspace (or the page's project) allows, the provider's
 * default model, the account Kith picks, and the session slots tasks are admitted by.
 */
export interface PageProviders {
  /** Turned on in Settings → Providers (and, for a page of a project, in that project). */
  enabled(runtime: PageRuntime, projectId: string | null): boolean;
  /** Whether the model access list (workspace, and the project's) allows this model. */
  allowsModel(
    runtime: PageRuntime,
    projectId: string | null,
    model: { id: string; provider: string },
  ): boolean;
  /** The provider's default model in Settings → Providers, the one a new task gets. */
  defaultModel(runtime: PageRuntime): string | null;
  /** Whether a page reaches this provider's model servers (pi: see pageReachesProvider). */
  reaches?(runtime: PageRuntime, provider: string | null): boolean;
  /** The account a task on this provider runs on when its agent names none: the default one. */
  account(runtime: PageRuntime): PageAccount;
  /** Takes a session slot as tasks do (the check and the claim are one step), or says why not. */
  claim(pageId: string, sessionId: string, accountKey: string): SlotDecision;
  release(sessionId: string): void;
  /** Why a slot decision says no, in the words a task's waiting line uses. */
  waitingText(accountKey: string, decision: Exclude<SlotDecision, { ok: true }>): string;
  /** A page session ran out of usage: the login is held for tasks and pages alike. */
  holdLogin(accountKey: string, until: string | null, reason: string): void;
}

/** The PageProviders of the running app. */
export function appPageProviders(input: {
  config: HarnessConfig;
  repos: Repositories;
  agents: AgentService;
  workflows: Pick<WorkflowStore, "claimSlot" | "release">;
  slotLimits: () => SlotLimits;
  waitingText: (accountKey: string, decision: Exclude<SlotDecision, { ok: true }>) => string;
  providers: () => {
    enabled: RuntimeName[];
    defaultModels: { runtime: RuntimeName; provider?: string | null; model: string | null }[];
  };
}): PageProviders {
  const { config, repos, agents, workflows } = input;
  return {
    enabled: (runtime, projectId) =>
      projectId
        ? agents.runtimeEnabled(projectId, runtime)
        : input.providers().enabled.includes(runtime),
    allowsModel: (runtime, projectId, model) => {
      try {
        agents.modelAccess.resolve(
          {
            runtime,
            profileId: null,
            provider: model.provider,
            model: model.id,
            reasoningEffort: null,
          },
          projectId,
        );
        return true;
      } catch {
        return false;
      }
    },
    defaultModel: (runtime) => {
      const entry = input.providers().defaultModels.find((item) => item.runtime === runtime);
      if (!entry?.model) return null;
      // A pi page names its model with its provider (`opencode-go/deepseek-v4.1-flash`).
      return runtime === "pi" ? piPageModel(entry.provider, entry.model) : entry.model;
    },
    reaches(runtime, provider) {
      return runtime !== "pi" || pageReachesProvider(runtime, provider, this.account(runtime).home);
    },
    account: (runtime) => {
      const { profileId } = agents.withLogin({ runtime, profileId: null });
      const profile = profileId ? repos.getRuntimeProfile(profileId) : null;
      const home = providerHome(config, runtime, profile);
      const major =
        runtime === "opencode" ? openCodeMajor(openCodeVersionOf(repos, profile)) : undefined;
      return {
        profileId,
        accountKey: accountKeyOf({ runtime, profileId }),
        home,
        ...(major ? { openCodeMajor: major } : {}),
      };
    },
    // A page session is one conversation, like a task's lead: it counts toward its account's
    // Max agents per account and usage holds, not the work sessions of task workers.
    claim: (pageId, sessionId, accountKey) =>
      workflows.claimSlot(pageId, sessionId, { accountKey, kind: "lead" }, input.slotLimits()),
    release: (sessionId) => workflows.release(sessionId),
    waitingText: input.waitingText,
    holdLogin: (accountKey, until, reason) =>
      repos.setLoginHold({
        accountKey,
        until,
        reason: reason.slice(0, 2000),
        createdAt: new Date().toISOString(),
      }),
  };
}
