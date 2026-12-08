import type { UsageWait } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { messageStatus } from "../apps/web/src/leadInbox.js";
import {
  usageWaitHint,
  usageWaitLine,
  usageWaitNote,
  usageWaitStatus,
  usageWaitTitle,
  usageWaitTried,
} from "../apps/web/src/usageWait.js";

const now = new Date("2026-11-19T15:00:00Z");
const lead: UsageWait = {
  who: "lead",
  workerId: null,
  stepNumber: null,
  stepTitle: null,
  agent: "Codex gpt-6-luna",
  accountKey: "codex:prf_1",
  provider: "Codex",
  login: "Codex (default)",
  until: null,
  checkedAt: null,
};
const worker: UsageWait = {
  ...lead,
  who: "worker",
  workerId: "w2",
  stepNumber: 2,
  stepTitle: "Add tests",
  until: "2026-11-19T17:53:00Z",
};

describe("the usage-limit waiting box", () => {
  it("says the lead waits on a used-up login with no reset time", () => {
    expect(usageWaitTitle([lead])).toBe("Waiting · Codex login used up");
    expect(usageWaitLine(lead)).toBe(
      'The lead (Codex gpt-6-luna) can\'t run: your Codex login "Codex (default)" reached its usage limit.',
    );
    expect(usageWaitStatus(lead, now)).toBe("Codex didn't say when it resets.");
    expect(usageWaitHint(lead, now)).toBe(
      "Use this when your Codex quota is back. You can also pause or cancel.",
    );
  });

  it("names the waiting step, keeps its changes, and gives the reset time", () => {
    expect(usageWaitTitle([worker])).toBe("Step 2 waiting · Codex login used up");
    expect(usageWaitLine(worker)).toContain('Step 2 · "Add tests" is waiting');
    expect(usageWaitLine(worker)).toContain("Changes it already made are kept.");
    expect(usageWaitStatus(worker, now)).toMatch(/^It resets at .+\. Other steps keep running\.$/);
    expect(usageWaitHint(worker, now)).toMatch(/^Use this if your Codex quota is back before /);
  });

  it("says no other worker can start and lists the agents Kith tried", () => {
    const exhausted: UsageWait = {
      ...worker,
      tried: [
        { agent: "Claude Code", why: "login used up" },
        { agent: "OpenCode", why: "not set up" },
      ],
    };
    expect(usageWaitTitle([exhausted])).toBe("Step 2 waiting · no other worker can start");
    expect(usageWaitTried(exhausted)).toBe(
      "Tried: Claude Code (login used up) · OpenCode (not set up).",
    );
    expect(usageWaitTried(worker)).toBeNull();
  });

  it("says Still used up after Resume now found the login still at its limit", () => {
    const bounced = { ...lead, checkedAt: "2026-11-19T15:05:00Z" };
    expect(usageWaitTitle([bounced])).toBe("Still used up");
    expect(usageWaitStatus(bounced, now)).toMatch(
      /^Checked at .+: Codex says the login is still at its limit\. Codex didn't say when it resets\.$/,
    );
  });

  it("marks queued Chat messages as not read while the lead waits on its login", () => {
    expect(usageWaitNote([lead])).toBe("⏳ Not read yet · waiting for the Codex login");
    expect(usageWaitNote([worker])).toBeNull();
    const inbox = [{ id: "m1", seq: 1, status: "queued" }] as unknown as Parameters<
      typeof messageStatus
    >[0];
    expect(messageStatus(inbox, "m1", null, [], usageWaitNote([lead]))).toBe(
      "⏳ Not read yet · waiting for the Codex login",
    );
    expect(messageStatus(inbox, "m1", null, [], null)).toBe("⏳ Queued · 1 of 1");
  });
});
