import { describe, expect, it } from "vitest";
import { describeTool, unwrapShell } from "../apps/server/src/orchestration/activity.js";

describe("describeTool", () => {
  it("reads Codex command actions and unwraps the shell", () => {
    expect(
      describeTool("command", {
        command: "/usr/bin/bash -lc 'rg --files'",
        item: { commandActions: [{ type: "listFiles", command: "rg --files" }] },
      }),
    ).toBe("Listing files");
    expect(
      describeTool("command", {
        command: "/usr/bin/bash -lc \"sed -n '1,240p' texttools/cli.py\"",
        item: { commandActions: [{ type: "read", path: "texttools/cli.py" }] },
      }),
    ).toBe("Reading texttools/cli.py");
    expect(describeTool("command", { command: "/usr/bin/bash -lc 'npm test'" })).toBe(
      "Running: npm test",
    );
  });
  it("names edited files, ACP titles and OpenCode tool inputs", () => {
    expect(
      describeTool("fileChange", { item: { changes: [{ path: "a.py" }, { path: "b.py" }] } }),
    ).toBe("Editing a.py, b.py");
    expect(describeTool("read", { title: "Read cli.py", kind: "read" })).toBe("Read cli.py");
    expect(describeTool("edit", { part: { state: { input: { filePath: "src/x.ts" } } } })).toBe(
      "Editing src/x.ts",
    );
    expect(describeTool("grep", { part: { state: { input: { pattern: "TODO" } } } })).toBe(
      "Searching for TODO",
    );
    expect(describeTool("mystery", {})).toBe("Using mystery");
  });
  it("keeps plain commands as they are", () => {
    expect(unwrapShell("git status")).toBe("git status");
  });
});
