/**
 * What agents are told about the machine matches what Kith enforces: devices, local services,
 * reads, the internet question, the folders the user allowed, and the stop kinds agents report.
 * A sentence without enforcement behind it (or the reverse) fails here (needs-you design).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCKER_KINDS } from "@kith/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { limitsNote, sessionLimits } from "../apps/server/src/orchestration/session-limits.js";
import { BLOCKER_KINDS_TEXT, stepStop } from "../apps/server/src/orchestration/step-blockers.js";
import { buildConfig } from "../apps/server/src/sandbox/sandbox-manager.js";
import {
  accessOptions,
  NETWORK_RESPONSES,
} from "../apps/server/src/sandbox/session-preparation.js";

const dir = mkdtempSync(join(tmpdir(), "kith-told-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const task = join(dir, "task");
const hidden = { found: [], complete: true };

describe("what agents are told about the machine is what the sandbox does", () => {
  for (const noDevices of [false, true])
    for (const noLocalServices of [false, true])
      for (const projectOnlyReads of [false, true])
        it(`devices ${!noDevices}, local services ${!noLocalServices}, project-only reads ${projectOnlyReads}`, () => {
          const access = { noDevices, noLocalServices, projectOnlyReads };
          const note = limitsNote(sessionLimits("workspace", "writing"), task, hidden, true, {
            projectFolder: join(dir, "project"),
            access,
          });
          const told = (text: string) => note.includes(text);
          const enforced = accessOptions({ agentAccess: access });
          expect(told("Devices (GPUs, USB, audio, cameras) are available"), "devices").toBe(
            enforced.devices !== undefined,
          );
          expect(told("Devices are not available"), "no devices").toBe(!enforced.devices);
          expect(told("Local services (localhost, the local network) are reachable"), "local").toBe(
            !enforced.noLocalServices,
          );
          expect(told("Local services ask the user first"), "no local").toBe(
            Boolean(enforced.noLocalServices),
          );
          expect(told("You can read the rest of this computer"), "reads").toBe(
            !enforced.projectOnlyReads,
          );
        });

  it("the internet is one question per task, with a task-wide answer", () => {
    const note = limitsNote(sessionLimits("workspace", "writing"), task, hidden, true, {
      projectFolder: join(dir, "project"),
    });
    expect(note).toContain("The first internet connection asks the user once for the whole task");
    expect(NETWORK_RESPONSES).toContain("task");
    // No single-connection allow: one answer covers the task.
    expect(NETWORK_RESPONSES).not.toContain("once");
  });

  it("the folders agents are told they may write are the ones the sandbox opens", () => {
    const allowed = mkdtempSync(join(dir, "allowed-"));
    const note = limitsNote(sessionLimits("workspace", "writing"), task, hidden, true, {
      projectFolder: join(dir, "project"),
      writableFolders: [allowed],
    });
    expect(note).toContain(
      `The user allowed writing in these folders outside the task: ${allowed}`,
    );
    const config = buildConfig(
      {
        runtime: "codex",
        worktree: task,
        argv: [],
        cwd: task,
        env: {},
        providerHome: { root: join(dir, ".provider") },
        allowedDomains: [],
        deniedDomains: [],
        writablePaths: [allowed],
        ask: async () => ({ allow: false }) as never,
      },
      join(dir, ".tmp"),
    );
    expect(config.filesystem.allowWrite).toContain(allowed);
    // Nothing allowed: nothing listed.
    const none = limitsNote(sessionLimits("workspace", "writing"), task, hidden, true, {
      projectFolder: join(dir, "project"),
    });
    expect(none).not.toContain("The user allowed writing in these folders");
  });
});

describe("the stop kinds agents are told they may report are the ones Kith handles", () => {
  for (const kind of BLOCKER_KINDS)
    it(kind, () => {
      // Every kind is explained to agents.
      expect(BLOCKER_KINDS_TEXT).toContain(`${kind} (`);
      const stop = stepStop("s", null, [{ kind, detail: "something" }], []);
      // "code" is another try's job; every other kind stops the step for the user.
      if (kind === "code") expect(stop).toBeNull();
      else expect(stop, kind).not.toBeNull();
    });
});
