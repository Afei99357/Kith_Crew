import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";
// Slow machines (and every Mac) get longer test limits too.
import { TIME_SCALE } from "./tests/fixtures/time-scale.js";

// Tests build paths from tmpdir(), and Kith reports real paths. On macOS the temp folder
// /var/folders/… is really /private/var/folders/…, so the tests use the real spelling too.
const realTemp = realpathSync(tmpdir());

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: [
      "tests/**/*.test.ts",
      "packages/**/*.test.ts",
      "apps/server/src/**/*.test.ts",
      "apps/web/src/**/*.test.ts",
    ],
    testTimeout: 20000 * TIME_SCALE,
    hookTimeout: 20000 * TIME_SCALE,
    pool: "forks",
    // No Chromium in the default suite: tests that need a renderer pass their own. Claude Code
    // signs in as on Linux everywhere (a test of the macOS token turns it on itself).
    env: { KITH_PAGE_RENDERER: "off", TMPDIR: realTemp, KITH_CLAUDE_TOKEN_LOGIN: "0" },
  },
});
