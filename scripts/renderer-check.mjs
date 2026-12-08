// Checks that Kith's page renderer can start: launches Playwright's headless Chromium the way the
// server does (sandbox on), then closes it. Exit 0 on success; otherwise the first line of the
// error is the one line on stdout (stderr may carry Node's own warnings) and the exit code is 1.
// Used by `just setup`.
import { chromium } from "playwright-core";

try {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, timeout: 30_000 });
  await browser.close();
} catch (error) {
  const text = error instanceof Error ? error.message : String(error);
  console.log(text.split("\n").find((line) => line.trim() !== "") ?? "Chromium did not start.");
  process.exit(1);
}
