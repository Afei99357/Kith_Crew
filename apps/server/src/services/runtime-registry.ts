import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type {
  RuntimeInstallation,
  RuntimeInventory,
  RuntimeName,
  RuntimeProfile,
  RuntimeSelection,
  RuntimeValidationStatus,
  ValidationResult,
} from "@kith/contracts";
import {
  HarnessError,
  OFFERED_PROVIDERS,
  RUNTIME_PROVIDERS,
  runtimeProviderInfo,
} from "@kith/contracts";
import {
  LEGACY_OPENCODE_INSTALLATION,
  openCodeEnvironment,
  openCodeMajor,
  openCodeSignInCommand,
  openCodeState,
  openCodeXdg,
  type PinnedOpenCode,
} from "../adapters/acp/opencode-installation.js";
import type { HarnessConfig } from "../config.js";
import { newId, type Repositories } from "../db/repositories.js";
import type { Logger } from "../logger.js";
import {
  discoverOpenCode,
  discoverRuntime,
  discoverRuntimes,
  runtimeConfigRoot,
} from "./runtime-discovery.js";

export class RuntimeRegistry {
  private inventory: RuntimeInventory | null = null;
  private refreshing: Promise<RuntimeInventory> | null = null;

  constructor(
    private readonly config: HarnessConfig,
    private readonly repos: Repositories,
    private readonly logger: Logger,
  ) {}

  prime(inventory: RuntimeInventory): void {
    this.inventory = inventory;
    for (const installation of inventory.runtimes) {
      this.repos.saveRuntimeInstallation(installation.runtime, installation);
    }
    this.ensureDefaultProfiles(inventory);
  }

  async refresh(): Promise<RuntimeInventory> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const inventory = await discoverRuntimes(this.config, this.logger, this.legacyOpenCode());
      this.inventory = inventory;
      for (const installation of inventory.runtimes) {
        this.repos.saveRuntimeInstallation(installation.runtime, installation);
      }
      this.ensureDefaultProfiles(inventory);
      return inventory;
    })();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = null;
    }
  }

  /** Re-check one provider now (e.g. right after the user signed in) and keep the rest. */
  async refreshRuntime(runtime: RuntimeName): Promise<RuntimeInstallation> {
    const installation =
      runtime === "opencode"
        ? await discoverOpenCode(this.config, this.logger, undefined, this.legacyOpenCode())
        : await discoverRuntime(runtime, this.config, this.logger);
    const current = await this.getInventory();
    const runtimes = current.runtimes.some((entry) => entry.runtime === runtime)
      ? current.runtimes.map((entry) => (entry.runtime === runtime ? installation : entry))
      : [...current.runtimes, installation];
    this.inventory = { runtimes, refreshedAt: current.refreshedAt };
    this.repos.saveRuntimeInstallation(runtime, installation);
    this.ensureDefaultProfiles(this.inventory);
    return installation;
  }

  async getInventory(): Promise<RuntimeInventory> {
    if (this.inventory) return this.inventory;
    // Hidden providers are not offered, even when an earlier discovery saved them.
    const runtimes = OFFERED_PROVIDERS.map((provider) =>
      this.repos.getRuntimeInstallation<RuntimeInstallation>(provider.id),
    ).filter((entry): entry is RuntimeInstallation => entry !== null);
    if (runtimes.length > 0) {
      this.inventory = {
        runtimes,
        refreshedAt: new Date(
          Math.max(...runtimes.map((entry) => Date.parse(entry.discoveredAt))),
        ).toISOString(),
      };
      this.ensureDefaultProfiles(this.inventory);
      return this.inventory;
    }
    return this.refresh();
  }

  /** Where `runtime` keeps your personal settings: its installation's folder, else its default. */
  async configRoot(runtime: RuntimeName): Promise<string | null> {
    return (
      (await this.getInstallation(runtime))?.configRoot ?? runtimeConfigRoot(runtime, this.config)
    );
  }

  async getInstallation(runtime: RuntimeName): Promise<RuntimeInstallation | null> {
    const inventory = await this.getInventory();
    return inventory.runtimes.find((entry) => entry.runtime === runtime) ?? null;
  }

  listProfiles(): RuntimeProfile[] {
    const installations = new Map(
      RUNTIME_PROVIDERS.map(({ id }) => [
        id,
        this.inventory?.runtimes.find((entry) => entry.runtime === id) ??
          this.repos.getRuntimeInstallation<RuntimeInstallation>(id),
      ]),
    );
    return this.repos.listRuntimeProfiles().map((profile) => {
      if (profile.openCode) {
        const { executable, installation } = profile.openCode;
        return {
          ...profile,
          openCode: {
            ...profile.openCode,
            installation: {
              ...installation,
              signInCommand: openCodeSignInCommand(
                executable,
                installation.version,
                openCodeXdg(this.config, profile),
              ),
            },
          },
        };
      }
      const installation = installations.get(profile.runtime);
      if (
        !installation?.available ||
        !installation.configRoot ||
        installation.account.state !== "signed-in" ||
        !installation.account.identity ||
        profile.configProfile !== null
      )
        return profile;
      const probedRoot = resolve(installation.configRoot);
      return resolve(profile.nativeConfigRoot ?? probedRoot) === probedRoot
        ? { ...profile, detectedIdentity: installation.account.identity }
        : profile;
    });
  }

  defaultProfileId(runtime: RuntimeName): string | null {
    const profiles = this.repos.listRuntimeProfiles();
    return (
      profiles.find((profile) => profile.runtime === runtime && profile.isDefault)?.id ??
      profiles.find((profile) => profile.runtime === runtime)?.id ??
      null
    );
  }

  legacyOpenCodeProfileId(): string | null {
    return (
      this.repos
        .listRuntimeProfiles()
        .find((profile) => profile.runtime === "opencode" && !profile.openCode)?.id ?? null
    );
  }

  private legacyOpenCode(): PinnedOpenCode | undefined {
    return (
      this.repos.getSetting<PinnedOpenCode | null>(LEGACY_OPENCODE_INSTALLATION, null) ?? undefined
    );
  }

  private async probeOpenCode(id: string, executable: string, version?: string | null) {
    const state = openCodeState(this.config, { id });
    return discoverOpenCode(
      { ...this.config, opencodeExecutable: executable, opencodeConfigRoot: state.folders.config },
      this.logger,
      { ...openCodeEnvironment(state), OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
      version ? { executable, version } : undefined,
    );
  }

  async addOpenCode(executable: string): Promise<RuntimeProfile> {
    const path = executable.trim();
    let real: string;
    try {
      if (!isAbsolute(path)) throw new Error("Relative path");
      real = realpathSync(path);
    } catch {
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Choose the absolute path to an OpenCode executable.",
      );
    }
    const legacy = await this.getInstallation("opencode");
    let legacyExecutable: string | null = null;
    try {
      if (legacy?.executablePath) legacyExecutable = realpathSync(legacy.executablePath);
    } catch {
      // The previously discovered binary may have been removed.
    }
    const duplicate = () =>
      this.repos.listRuntimeProfiles().some((profile) => profile.openCode?.executable === real);
    if (legacyExecutable === real || duplicate())
      throw new HarnessError("VALIDATION_ERROR", "This OpenCode executable is already configured.");
    const id = newId("prf");
    const installation = await this.probeOpenCode(id, real);
    const major = openCodeMajor(installation.version);
    if (!installation.available || (major !== "1" && major !== "2"))
      throw new HarnessError(
        "VALIDATION_ERROR",
        "The executable must report an OpenCode 1 or 2 version.",
      );
    if (duplicate())
      throw new HarnessError("VALIDATION_ERROR", "This OpenCode executable is already configured.");
    if (
      !this.legacyOpenCode() &&
      legacyExecutable &&
      legacy?.version &&
      openCodeMajor(legacy.version)
    )
      this.repos.setSetting(LEGACY_OPENCODE_INSTALLATION, {
        executable: legacyExecutable,
        version: legacy.version,
      });
    return this.repos.createRuntimeProfile({
      id,
      runtime: "opencode",
      label: `OpenCode v${installation.version?.match(/\d+\.\d+\.\d+/)?.[0] ?? major}`,
      nativeConfigRoot: installation.configRoot,
      configProfile: null,
      displayIdentity: null,
      validationStatus: installation.status,
      isDefault: !this.defaultProfileId("opencode"),
      openCode: { executable: real, installation, defaultModel: null },
    });
  }

  async checkOpenCode(id: string): Promise<RuntimeProfile> {
    const profile = this.repos.getRuntimeProfile(id);
    if (!profile?.openCode) throw new HarnessError("NOT_FOUND", "OpenCode installation not found.");
    const installation = await this.probeOpenCode(
      id,
      profile.openCode.executable,
      profile.openCode.installation.version,
    );
    const current = this.repos.getRuntimeProfile(id)?.openCode ?? profile.openCode;
    return this.repos.updateRuntimeProfile(id, {
      validationStatus: installation.status,
      openCode: {
        ...current,
        installation,
      },
    });
  }

  setOpenCodeDefaultModel(id: string, model: string | null): RuntimeProfile {
    const profile = this.repos.getRuntimeProfile(id);
    if (!profile?.openCode) throw new HarnessError("NOT_FOUND", "OpenCode installation not found.");
    if (model && !profile.openCode.installation.models.some((entry) => entry.id === model))
      throw new HarnessError(
        "MODEL_NOT_AVAILABLE",
        "That model is not available on this installation.",
      );
    return this.repos.updateRuntimeProfile(id, {
      openCode: { ...profile.openCode, defaultModel: model },
    });
  }

  createProfile(input: {
    runtime: RuntimeName;
    label: string;
    nativeConfigRoot: string | null;
    configProfile: string | null;
    displayIdentity: string | null;
    validationStatus: RuntimeValidationStatus;
    isDefault?: boolean;
  }): RuntimeProfile {
    this.assertConfigRoot(input.nativeConfigRoot);
    const hasDefault = this.repos
      .listRuntimeProfiles()
      .some((profile) => profile.runtime === input.runtime && profile.isDefault);
    const created = this.repos.createRuntimeProfile({
      ...input,
      isDefault: input.isDefault || !hasDefault,
    });
    if (created.isDefault) this.repos.setDefaultRuntimeProfile(created.id, created.runtime);
    return created;
  }

  updateProfile(
    id: string,
    patch: Partial<
      Pick<
        RuntimeProfile,
        | "label"
        | "nativeConfigRoot"
        | "configProfile"
        | "displayIdentity"
        | "validationStatus"
        | "isDefault"
        | "maxSessions"
      >
    >,
  ): RuntimeProfile {
    if (patch.nativeConfigRoot !== undefined) {
      this.assertConfigRoot(patch.nativeConfigRoot);
    }
    const updated = this.repos.updateRuntimeProfile(id, patch);
    if (patch.isDefault) this.repos.setDefaultRuntimeProfile(updated.id, updated.runtime);
    return this.repos.getRuntimeProfile(id)!;
  }

  setDefaultProfile(id: string): RuntimeProfile {
    const profile = this.repos.getRuntimeProfile(id);
    if (!profile) throw new HarnessError("NOT_FOUND", "Profile not found.");
    this.repos.setDefaultRuntimeProfile(id, profile.runtime);
    return this.repos.getRuntimeProfile(id)!;
  }

  async validateSelection(selection: RuntimeSelection): Promise<ValidationResult> {
    const profile =
      selection.runtime === "opencode" && selection.profileId
        ? this.repos.getRuntimeProfile(selection.profileId)
        : null;
    return this.validateInstalledSelection(
      selection,
      profile?.openCode?.installation ?? (await this.getInstallation(selection.runtime)),
    );
  }

  cachedSelectionAvailable(selection: RuntimeSelection): boolean {
    const profile =
      selection.runtime === "opencode" && selection.profileId
        ? this.repos.getRuntimeProfile(selection.profileId)
        : null;
    const installation =
      profile?.openCode?.installation ??
      this.repos.getRuntimeInstallation<RuntimeInstallation>(selection.runtime);
    return this.validateInstalledSelection(selection, installation).ok;
  }

  private validateInstalledSelection(
    selection: RuntimeSelection,
    installation: RuntimeInstallation | null,
  ): ValidationResult {
    if (!installation) {
      return {
        ok: false,
        status: "unavailable",
        messages: [`Runtime ${selection.runtime} is not known.`],
      };
    }
    if (!installation.available) {
      return {
        ok: false,
        status: "unavailable",
        messages: installation.diagnostics.slice(0, 3).length
          ? installation.diagnostics
          : [`Runtime ${selection.runtime} is unavailable.`],
      };
    }
    if (installation.account.state === "signed-out") {
      const provider = runtimeProviderInfo(selection.runtime);
      if (selection.runtime === "opencode")
        return {
          ok: false,
          status: "unavailable",
          messages: [
            "OpenCode is not signed in. Open Settings → Providers → OpenCode, select your version, and follow the sign-in command under Details.",
          ],
        };
      const [command, ...rest] = provider.signInHint.split(", then ");
      return {
        ok: false,
        status: "unavailable",
        messages: [
          `${provider.label} is not signed in${installation.account.detail ? ` (${installation.account.detail})` : ""}. To sign in, run \`${command}\` in a terminal${rest.length ? `, then ${rest.join(", then ")}` : ""}, and refresh providers.`,
        ],
      };
    }
    const messages: string[] = [];
    if (selection.profileId) {
      const profile = this.repos.getRuntimeProfile(selection.profileId);
      if (!profile) {
        return {
          ok: false,
          status: "unavailable",
          messages: [`Profile ${selection.profileId} not found.`],
        };
      }
      if (profile.runtime !== selection.runtime) {
        return {
          ok: false,
          status: "unavailable",
          messages: [
            `Profile ${profile.label} belongs to ${profile.runtime}, not ${selection.runtime}.`,
          ],
        };
      }
      if (profile.validationStatus === "unavailable") {
        return {
          ok: false,
          status: "unavailable",
          messages: [`Profile ${profile.label} is unavailable.`],
        };
      }
    }
    if (selection.model) {
      const match = installation.models.find(
        (model) =>
          model.id === selection.model &&
          (!selection.provider || model.provider === selection.provider),
      );
      if (!match) {
        const customAllowed = selection.runtime === "opencode";
        messages.push(
          customAllowed
            ? `Model ${selection.model} was not reported by discovery; it will be attempted as a custom model.`
            : `Model ${selection.model} is not available in the installed runtime.`,
        );
        return {
          ok: customAllowed,
          status: customAllowed ? "configured-but-unverified" : "unavailable",
          messages,
        };
      }
      return { ok: true, status: match.status, messages };
    }
    if (installation.models.length === 0) {
      return {
        ok: false,
        status: "configured-but-unverified",
        messages: ["No models were discovered for this runtime."],
      };
    }
    return {
      ok: true,
      status: "configured-but-unverified",
      messages: ["A default runtime model will be used."],
    };
  }

  assertSelectionKnown(selection: RuntimeSelection): void {
    const profiles = this.repos.listRuntimeProfiles();
    if (selection.profileId && !profiles.some((profile) => profile.id === selection.profileId)) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        `Runtime profile ${selection.profileId} not found.`,
      );
    }
  }

  private assertConfigRoot(value: string | null): void {
    if (value === null) return;
    const hasControlCharacter = [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    });
    if (!value.trim() || hasControlCharacter) {
      throw new HarnessError("VALIDATION_ERROR", "Config folder is invalid.");
    }
    if (value === "~" || value.startsWith("~/")) return;
    if (!isAbsolute(value)) {
      throw new HarnessError(
        "VALIDATION_ERROR",
        "Config folder must be absolute or start with ~/.",
      );
    }
  }

  private ensureDefaultProfiles(inventory: RuntimeInventory): void {
    const existing = this.repos.listRuntimeProfiles();
    for (const installation of inventory.runtimes) {
      if (!installation.available) continue;
      const provider = runtimeProviderInfo(installation.runtime);
      const forRuntime = existing.filter((profile) => profile.runtime === installation.runtime);
      const hasDiscovered = forRuntime.some(
        (profile) =>
          profile.nativeConfigRoot === installation.configRoot ||
          (profile.nativeConfigRoot === null && provider.executionReady),
      );
      const identity = installation.account.identity;
      // Fill in who the discovered default login belongs to once the CLI reports it.
      for (const profile of forRuntime) {
        if (
          identity &&
          profile.displayIdentity === null &&
          profile.nativeConfigRoot === installation.configRoot
        )
          this.repos.updateRuntimeProfile(profile.id, { displayIdentity: identity });
      }
      if (!hasDiscovered) {
        this.repos.createRuntimeProfile({
          runtime: installation.runtime,
          label: `${provider.label} (default)`,
          nativeConfigRoot: installation.configRoot,
          configProfile: null,
          displayIdentity: identity,
          validationStatus: installation.status,
          isDefault: !forRuntime.some((profile) => profile.isDefault),
        });
      }
    }
    this.normalizeDefaultProfiles();
  }

  private normalizeDefaultProfiles(): void {
    for (const provider of RUNTIME_PROVIDERS) {
      const profiles = this.repos
        .listRuntimeProfiles()
        .filter((profile) => profile.runtime === provider.id);
      if (profiles.length === 0) continue;
      if (profiles.some((profile) => profile.isDefault)) continue;
      this.repos.setDefaultRuntimeProfile(profiles[0]!.id, provider.id);
    }
  }
}
