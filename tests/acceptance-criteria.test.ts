import { describe, expect, it } from "vitest";
import {
  assessCriteria,
  checkCoverage,
  criteriaPrompt,
  parseCriteria,
  UNCONFIRMED_EVIDENCE,
} from "../apps/server/src/orchestration/acceptance-criteria.js";

// Criteria exactly as the Linear issue KIT-5 wrote them.
const KIT5 =
  "- `texttools --version` prints the version from one place in the code\n- A test covers it";

describe("acceptance criteria", () => {
  it("numbers bullets, numbered lists and checkboxes, and joins wrapped lines", () => {
    expect(parseCriteria(KIT5)).toEqual([
      { id: "AC1", text: "`texttools --version` prints the version from one place in the code" },
      { id: "AC2", text: "A test covers it" },
    ]);
    expect(parseCriteria("1. First\n2) Second\n- [ ] Third\n  still third\n\n* Fourth")).toEqual([
      { id: "AC1", text: "First" },
      { id: "AC2", text: "Second" },
      { id: "AC3", text: "Third still third" },
      { id: "AC4", text: "Fourth" },
    ]);
    expect(parseCriteria(null)).toEqual([]);
    expect(criteriaPrompt(parseCriteria(KIT5))).toBe(
      "AC1: `texttools --version` prints the version from one place in the code\nAC2: A test covers it",
    );
  });

  it("accepts answers by id or by the text with different formatting", () => {
    const criteria = parseCriteria(KIT5);
    expect(checkCoverage(["AC2", "ac1"], criteria)).toMatchObject({
      ok: true,
      resolved: [criteria[1], criteria[0]],
    });
    // The failure from the live run: the lead dropped the dash and the backticks.
    expect(
      checkCoverage(
        ["texttools --version prints the version from one place in the code", "- A test covers it"],
        criteria,
      ).ok,
    ).toBe(true);
  });

  it("says exactly what is missing, repeated or unknown", () => {
    const criteria = parseCriteria(KIT5);
    expect(checkCoverage(["AC1", "AC1", "Tests pass"], criteria)).toEqual({
      ok: false,
      problem:
        'Assess each acceptance criterion exactly once, by id (AC1, AC2): missing AC2; repeated AC1; not a criterion id: "Tests pass".',
    });
  });

  it("asks for one objective entry when the task has no criteria", () => {
    expect(checkCoverage([], []).ok).toBe(false);
    expect(checkCoverage(["objective"], [])).toEqual({
      ok: true,
      resolved: [{ id: "objective", text: "objective" }],
    });
  });

  it("records the lead's assessment without ever rejecting it, and marks what Kith cannot confirm", () => {
    const criteria = parseCriteria(KIT5);
    const known = new Set(["texttools/cli.py", "run-7"]);
    const answer = (criterion: string, outcome: "met" | "unmet", evidence: string[]) => ({
      criterion,
      outcome,
      evidence,
      reason: "r",
    });
    // AC2 skipped, an unknown entry, a repeat of AC1 (the last one wins), and a path cited
    // with "./" and a line number.
    const recorded = assessCriteria(
      [
        answer("AC1", "unmet", []),
        answer("Tests pass", "met", []),
        answer("ac1", "met", ["./texttools/cli.py:12"]),
      ],
      criteria,
      known,
      false,
    );
    expect(recorded.map(({ outcome, warning }) => [outcome, warning])).toEqual([
      ["met", null],
      ["not_assessed", "The lead did not assess this criterion."],
    ]);
    expect(recorded[0]!.criterion).toBe(criteria[0]!.text);

    const unconfirmed = assessCriteria(
      [answer("AC1", "met", ["somewhere.py"]), answer("AC2", "unmet", [])],
      criteria,
      known,
      false,
    );
    expect(unconfirmed.map((entry) => [entry.warning, entry.note])).toEqual([
      [null, UNCONFIRMED_EVIDENCE],
      ["The lead says this criterion is not met.", null],
    ]);
    // Without any checks, "met" is recorded as unverified.
    expect(
      assessCriteria([answer("AC1", "met", ["run-7"])], criteria, known, true)[0]!.outcome,
    ).toBe("unverified");
  });
});
