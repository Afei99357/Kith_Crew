import type { ExecutionSettings, ProviderSettings } from "@kith/contracts";
import { ExecutionSettingsSchema, ProviderSettingsSchema } from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import type { Repositories } from "../db/repositories.js";

export class SettingsService {
  constructor(
    private readonly config: HarnessConfig,
    private readonly repos: Repositories,
  ) {}

  defaults(): ExecutionSettings {
    return {
      memoryReserveMb: this.config.defaultMemoryReserveMb,
      maxLeadWorkerAgents: 2,
      worktreeRetention: 10,
    };
  }

  get(): ExecutionSettings {
    const stored = this.repos.getSetting<Partial<ExecutionSettings>>("execution", {});
    return ExecutionSettingsSchema.parse({ ...this.defaults(), ...stored });
  }

  update(patch: Partial<ExecutionSettings>): ExecutionSettings {
    const merged = ExecutionSettingsSchema.parse({ ...this.get(), ...patch });
    this.repos.setSetting("execution", merged);
    return merged;
  }

  providerDefaults(): ProviderSettings {
    // Providers are detected automatically but stay off until the user enables them.
    return { enabled: [], defaultModels: [] };
  }

  providers(): ProviderSettings {
    const stored = this.repos.getSetting<Partial<ProviderSettings>>("providers", {});
    return ProviderSettingsSchema.parse({ ...this.providerDefaults(), ...stored });
  }

  /** Lead and worker agent sessions running at once across all tasks and providers. */
  maxLeadWorkerAgents(): number {
    return this.get().maxLeadWorkerAgents;
  }

  updateProviders(patch: Partial<ProviderSettings>): ProviderSettings {
    const merged = ProviderSettingsSchema.parse({ ...this.providers(), ...patch });
    this.repos.setSetting("providers", merged);
    return merged;
  }
}
