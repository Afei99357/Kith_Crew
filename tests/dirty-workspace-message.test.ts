import { describe, expect, it } from "vitest";
import { dirtyWorkspaceMessage } from "../apps/server/src/orchestration/workflow-integration.js";

describe("dirtyWorkspaceMessage", () => {
  it("names the changed files", () => {
    const message = dirtyWorkspaceMessage(
      " M __pycache__/distance.cpython-314.pyc\n M __pycache__/test_all.cpython-314.pyc\n?? notes.txt\n",
    );
    expect(message).toContain(
      "__pycache__/distance.cpython-314.pyc, __pycache__/test_all.cpython-314.pyc, notes.txt.",
    );
    expect(message).toContain("stop tracking them");
  });

  it("keeps the first file whole when git output was trimmed", () => {
    expect(dirtyWorkspaceMessage("M __pycache__/a.pyc\n M b.pyc")).toContain(
      ": __pycache__/a.pyc, b.pyc.",
    );
  });

  it("shows the first five and counts the rest", () => {
    const lines = Array.from({ length: 8 }, (_, i) => ` M f${i}.txt`).join("\n");
    expect(dirtyWorkspaceMessage(lines)).toContain(
      "f0.txt, f1.txt, f2.txt, f3.txt, f4.txt (+3 more).",
    );
  });
});
