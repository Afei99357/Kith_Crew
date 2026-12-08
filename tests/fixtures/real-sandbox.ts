/**
 * Whether tests may start agents in Kith's real sandbox here: Linux, the tools installed, and a
 * sandbox that really starts (sandboxAvailable starts one). GitHub's virtual machines refuse the
 * nested user namespace the sandbox needs, so there these tests are skipped, with a note saying
 * why; on a machine where Kith's sandbox works they always run.
 */
import { sandboxAvailable } from "../../apps/server/src/sandbox/sandbox-manager.js";

const answer = process.platform === "linux" ? await sandboxAvailable() : null;

export const realSandbox = answer?.ok === true;

if (answer && !answer.ok)
  console.warn(`Tests in Kith's real sandbox are skipped: ${answer.reason}`);
