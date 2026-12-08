/**
 * A question still open when its agent's session ends is closed by Kith, not by the user: the
 * refusal the agent and the log get says the session ended, never "the user denied".
 */
import { describe, expect, it } from "vitest";
import { folderAnswer } from "../apps/server/src/orchestration/permission-gate.js";
import { SESSION_ENDED, siteAnswer } from "../apps/server/src/sandbox/session-preparation.js";

const actions = { grantForTask: () => undefined, saveRule: () => undefined };

describe("a question closed because its session ended", () => {
  it("a site question says the session ended", () => {
    expect(siteAnswer("files.pythonhosted.org", "deny", actions, SESSION_ENDED)).toEqual({
      allow: false,
      reason: SESSION_ENDED,
    });
  });
  it("a site the user denied still says so", () => {
    expect(siteAnswer("files.pythonhosted.org", "deny", actions)).toEqual({
      allow: false,
      reason: "The user denied files.pythonhosted.org this time.",
    });
  });
  it("a folder question says the session ended; the user's own Deny still says denied", () => {
    const folderActions = { dataDir: "/nonexistent-kith-data", ...actions };
    expect(
      folderAnswer(["/srv/cache"], { response: "reject", message: SESSION_ENDED }, folderActions)
        .reply.message,
    ).toBe(SESSION_ENDED);
    expect(folderAnswer(["/srv/cache"], { response: "deny" }, folderActions).reply.message).toBe(
      "The user denied /srv/cache this time.",
    );
  });
});
