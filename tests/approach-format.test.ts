import { describe, expect, it } from "vitest";
import { formatApproach } from "../apps/web/src/approachFormat.js";

describe("lead approach presentation", () => {
  it("splits an existing dense proposal into context, scope, numbered work and verification", () => {
    const blocks = formatApproach(
      "Repository is an empty skeleton. Proposal: implement a minimal CLI. (1) todo.py — argparse entrypoint. (2) todo_store.py — JSON persistence. (3) tests/test_todo.py — pytest coverage. (4) README.md — usage examples. Verification: run `pytest -q` and `python todo.py list`.",
    );
    expect(blocks).toEqual([
      { kind: "paragraph", text: "Repository is an empty skeleton." },
      { kind: "heading", text: "Proposal" },
      { kind: "paragraph", text: "implement a minimal CLI." },
      {
        kind: "steps",
        items: [
          { number: 1, text: "todo.py — argparse entrypoint." },
          { number: 2, text: "todo_store.py — JSON persistence." },
          { number: 3, text: "tests/test_todo.py — pytest coverage." },
          { number: 4, text: "README.md — usage examples." },
        ],
      },
      { kind: "heading", text: "Verification" },
      { kind: "paragraph", text: "run `pytest -q` and `python todo.py list`." },
    ]);
  });
  it("accepts multiline numbered steps without inventing task status or dependencies", () => {
    expect(
      formatApproach("## Steps\n1. Write the CLI\n2. Test the CLI\n\nVerification: pytest -q"),
    ).toEqual([
      { kind: "heading", text: "Steps" },
      {
        kind: "steps",
        items: [
          { number: 1, text: "Write the CLI" },
          { number: 2, text: "Test the CLI" },
        ],
      },
      { kind: "heading", text: "Verification" },
      { kind: "paragraph", text: "pytest -q" },
    ]);
  });
});
