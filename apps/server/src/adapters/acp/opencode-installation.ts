import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RuntimeProfile } from "@kith/contracts";
import type { HarnessConfig } from "../../config.js";

export const LEGACY_OPENCODE_INSTALLATION = "opencode-legacy-installation";
export interface PinnedOpenCode {
  executable: string;
  version: string;
}

export function openCodeXdg(config: HarnessConfig, profile: Pick<RuntimeProfile, "id">) {
  const root = join(config.dataDir, "opencode-installations", profile.id);
  return {
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
  };
}

export function openCodeState(config: HarnessConfig, profile: Pick<RuntimeProfile, "id">) {
  const env = openCodeXdg(config, profile);
  const folders = {
    config: join(env.XDG_CONFIG_HOME, "opencode"),
    data: join(env.XDG_DATA_HOME, "opencode"),
    cache: join(env.XDG_CACHE_HOME, "opencode"),
    state: join(env.XDG_STATE_HOME, "opencode"),
  };
  for (const dir of Object.values(folders)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { env, folders, database: join(folders.data, "opencode.db") };
}

/**
 * OpenCode run in folders Kith already made (a page session's home): each is OpenCode's own
 * folder (`…/opencode`) under the XDG folder its variable names.
 */
export function openCodeStateAt(folders: {
  config: string;
  data: string;
  cache: string;
  state: string;
}): ReturnType<typeof openCodeState> {
  return {
    env: {
      XDG_CONFIG_HOME: dirname(folders.config),
      XDG_DATA_HOME: dirname(folders.data),
      XDG_CACHE_HOME: dirname(folders.cache),
      XDG_STATE_HOME: dirname(folders.state),
    },
    folders: { ...folders },
    database: join(folders.data, "opencode.db"),
  };
}

export function openCodeMajor(version: string | null): string | undefined {
  return version?.match(/(?:^|\s)v?(\d+)\.\d+\.\d+/)?.[1];
}

export function openCodeEnvironment(state: ReturnType<typeof openCodeState>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...state.env };
  delete env.OPENCODE_CONFIG;
  delete env.OPENCODE_CONFIG_DIR;
  delete env.OPENCODE_CONFIG_CONTENT;
  delete env.OPENCODE_PERMISSION;
  return env;
}

/** OpenCode 2's background server can share a port across different XDG installations. */
export function openCodeAuthArgs(action: "login" | "list", version: string | null): string[] {
  return openCodeMajor(version) === "2" ? ["auth", action, "--standalone"] : ["auth", action];
}

/** Share the paths the CLI uses, never login values. */
export function openCodeSignInCommand(
  executable: string,
  version: string | null,
  env = process.env,
): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
  const folders = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"];
  return [
    ...folders.flatMap((key) => {
      const folder = env[key];
      return folder ? [`${key}=${quote(folder)}`] : [];
    }),
    [quote(executable), ...openCodeAuthArgs("login", version)].join(" "),
  ].join(" \\\n  ");
}
