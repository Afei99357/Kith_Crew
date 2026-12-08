/**
 * `just setup`'s Chromium step (scripts/setup-chromium.sh), with a stand-in `node` on PATH: the
 * renderer check and Playwright's install are faked, so nothing is installed or launched.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(import.meta.dirname, "../scripts/setup-chromium.sh");
const READY = "Chromium for page previews: ready.";
const SKIPPED =
  "Skipped Chromium. Kith works without it; page previews stay off. Run just setup again to add it.";
const FAILED =
  "Chromium could not be installed or started: a system library may be missing, or Chromium's sandbox could not start (some systems restrict user namespaces). Kith works without it. On Debian or Ubuntu, missing libraries can be added with: sudo npx playwright-core install-deps chromium";

/** The stand-in: the check passes once "installed", fails as `FAKE_CHECK` says before (its reason on stdout). */
const FAKE_NODE = `#!/usr/bin/env bash
case "$1" in
  *renderer-check.mjs)
    # Node may warn on stderr first; the check's own reason is its one line on stdout.
    echo "(node:4242) ExperimentalWarning: something is experimental" >&2
    if [ "$FAKE_CHECK" = broken ]; then
      echo "browserType.launch: Failed to launch: No usable sandbox!"
      exit 1
    fi
    if [ "$FAKE_CHECK" = ok ] || [ -f "$FAKE_STATE/installed" ]; then exit 0; fi
    echo "browserType.launch: Executable doesn't exist at /nowhere/chrome-headless-shell"
    exit 1
    ;;
  *cli.js)
    touch "$FAKE_STATE/installed"
    exit 0
    ;;
esac
exit 2
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(check: "ok" | "missing" | "broken", answer?: "1" | "0") {
  const dir = mkdtempSync(join(tmpdir(), "kith-setup-chromium-"));
  dirs.push(dir);
  writeFileSync(join(dir, "node"), FAKE_NODE);
  chmodSync(join(dir, "node"), 0o755);
  const env: Record<string, string> = {
    PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    FAKE_CHECK: check,
    FAKE_STATE: dir,
  };
  if (answer !== undefined) env.KITH_INSTALL_CHROMIUM = answer;
  // No terminal on stdin: the script never waits for an answer.
  const result = spawnSync("bash", [SCRIPT], { env, input: "", encoding: "utf8" });
  return {
    status: result.status,
    out: result.stdout.trim().split("\n"),
    installed: existsSync(join(dir, "installed")),
  };
}

describe("just setup's Chromium step", () => {
  it("says Chromium is ready when it starts", () => {
    expect(run("ok")).toEqual({ status: 0, out: [READY], installed: false });
  });

  it("skips Chromium that is not installed when nobody answers yes", () => {
    expect(run("missing")).toEqual({ status: 0, out: [SKIPPED], installed: false });
    expect(run("missing", "0")).toEqual({ status: 0, out: [SKIPPED], installed: false });
  });

  it("installs Chromium on yes and checks it again", () => {
    expect(run("missing", "1")).toEqual({ status: 0, out: [READY], installed: true });
  });

  it("says why (the error's first line) when Chromium is installed but cannot start, without asking or installing", () => {
    for (const answer of [undefined, "1"] as const) {
      expect(run("broken", answer)).toEqual({
        status: 0,
        out: [FAILED, "The error: browserType.launch: Failed to launch: No usable sandbox!"],
        installed: false,
      });
    }
  });
});
