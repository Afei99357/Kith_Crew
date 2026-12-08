import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const VARS = [
  "HOME",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "KITH_CODEX_CONFIG_ROOT",
  "KITH_OPENCODE_CONFIG_ROOT",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

/**
 * Point HOME at a temp folder and clear the provider folder variables for the whole test file,
 * so no test reads or writes the user's real ~/.codex, ~/.claude, ~/.config/opencode or ~/.pi.
 * Returns the fake home.
 */
export function useFakeHome(): string {
  const saved = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));
  const home = mkdtempSync(join(tmpdir(), "kith-fake-home-"));
  for (const name of VARS) delete process.env[name];
  process.env.HOME = home;
  // Git's identity normally comes from ~/.gitconfig, which the fake home lacks.
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Kith Test";
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "test@kith.invalid";
  afterAll(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}
