import { scaled } from "./time-scale.js";

/** Wait until `check()` is true; throws after `timeoutMs`, naming `what` it waited for. */
export async function until(check: () => boolean, timeoutMs = 7000, what = "the condition") {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > scaled(timeoutMs)) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
