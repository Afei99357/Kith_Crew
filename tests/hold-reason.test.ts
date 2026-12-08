import { reasonHead } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { shortReason } from "../apps/server/src/orchestration/right-now.js";

const usage =
  'Waiting: Codex login "Codex (default)" reached its usage limit; resumes when you click Resume now';

describe("the short part of a waiting reason", () => {
  it("never cuts inside a quoted login name", () => {
    expect(reasonHead(usage)).toBe(
      'Waiting: Codex login "Codex (default)" reached its usage limit',
    );
    expect(shortReason(usage)).toBe('Codex login "Codex (default)" reached its usage limit');
  });

  it("still stops at the first separator outside quotes", () => {
    expect(
      reasonHead('Waiting: account full — Codex "work" (2 of 2; Max agents per account)'),
    ).toBe("Waiting: account full");
    expect(reasonHead("Waiting: 2 of 2 work sessions in use (Max concurrent work sessions)")).toBe(
      "Waiting: 2 of 2 work sessions in use",
    );
    expect(reasonHead("Waiting for an OpenCode session")).toBe("Waiting for an OpenCode session");
  });
});
