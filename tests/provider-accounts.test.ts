import { describe, expect, it } from "vitest";
import {
  acpAccount,
  acpPlan,
  claudeAccount,
  isAuthError,
  parseOpenCodeLogins,
} from "../apps/server/src/services/runtime-discovery.js";

const GO = { name: "OpenCode Go", source: "api-key" as const, variable: "OPENCODE_API_KEY" };

describe("provider accounts", () => {
  it("reads OpenCode logins from `opencode auth list`, colours and all", () => {
    const output = [
      "\u001b[0m",
      "┌  Credentials \u001b[90m~/.local/share/opencode/auth.json",
      "│",
      "●  Anthropic \u001b[90moauth",
      "└  1 credentials",
      "",
      "┌  Environment",
      "│",
      "●  OpenRouter \u001b[90mOPENROUTER_API_KEY",
      "│",
      "●  OpenCode Go \u001b[90mOPENCODE_API_KEY",
      "└  2 environment variables",
    ].join("\n");
    expect(parseOpenCodeLogins(output)).toEqual([
      { name: "Anthropic", source: "stored", variable: null },
      { name: "OpenRouter", source: "api-key", variable: "OPENROUTER_API_KEY" },
      { name: "OpenCode Go", source: "api-key", variable: "OPENCODE_API_KEY" },
    ]);
    expect(parseOpenCodeLogins("┌  Credentials\n└  0 credentials\n")).toEqual([]);
  });

  it("shows Claude's email and plan, and says when it is signed out", () => {
    expect(
      claudeAccount(
        JSON.stringify({ loggedIn: true, email: "a@b.c", subscriptionType: "max", orgId: "x" }),
      ),
    ).toEqual({ state: "signed-in", identity: "a@b.c · max plan", detail: null, logins: [] });
    expect(claudeAccount(JSON.stringify({ loggedIn: false }))?.state).toBe("signed-out");
    // Older Claude Code prints something else; the caller falls back to the credentials file.
    expect(claudeAccount("Unknown command: auth")).toBeNull();
  });

  it("treats a failed ACP session as signed out only when the error is about the login", () => {
    expect(acpAccount(0, "Authentication required", null).state).toBe("signed-out");
    expect(acpAccount(0, "Token expired, please log in again", [GO])).toEqual({
      state: "signed-out",
      identity: "OpenCode Go",
      detail: "Token expired, please log in again",
      logins: [GO],
    });
    expect(acpAccount(0, "Runtime request timed out: session/new", null).state).toBe("unknown");
    expect(acpAccount(3, null, [GO])).toEqual({
      state: "signed-in",
      identity: "OpenCode Go",
      detail: null,
      logins: [GO],
    });
    expect(acpAccount(0, null, []).state).toBe("signed-out");
    expect(acpAccount(0, null, null).state).toBe("unknown");
    expect(isAuthError("ECONNRESET")).toBe(false);
  });

  it("shows the plan an ACP agent reports when a session opens", () => {
    const session = {
      sessionId: "s",
      _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } },
    };
    expect(acpPlan(session)).toBe("Google AI Pro");
    expect(acpPlan({ sessionId: "s" })).toBeNull();
    expect(acpAccount(18, null, null, "Google AI Pro")).toEqual({
      state: "signed-in",
      identity: "Google AI Pro plan",
      detail: null,
      logins: [],
    });
  });
});
