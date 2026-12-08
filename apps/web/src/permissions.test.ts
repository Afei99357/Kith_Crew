import { describe, expect, it } from "vitest";
import {
  accessLabel,
  blockerButtons,
  permissionNote,
  providerChoices,
  responseChoices,
  sandboxQuestion,
} from "./permissions.js";

const base = {
  kind: "permission",
  resource: null,
  details: {},
  allowedResponses: ["once", "task", "always", "deny", "always_deny"],
};

describe("sandboxQuestion", () => {
  it("words a site question and notes the project's checks", () => {
    const agent = sandboxQuestion({
      ...base,
      operation: "network",
      resource: "pypi.org",
      details: { sandboxQuestion: "site", host: "pypi.org", source: "agent" },
    });
    expect(agent).toMatchObject({ kind: "site", subjects: ["pypi.org"], tail: null });
    const checks = sandboxQuestion({
      ...base,
      operation: "network",
      details: { sandboxQuestion: "site", host: "pypi.org", source: "checks" },
    });
    expect(checks?.tail).toBe("during the project's checks");
  });
  it("names a local address with its port", () => {
    const info = sandboxQuestion({
      ...base,
      allowedResponses: ["once", "deny"],
      operation: "network",
      resource: "127.0.0.1:5432",
      details: { sandboxQuestion: "site", host: "127.0.0.1", port: 5432, source: "agent" },
    });
    expect(info?.subjects).toEqual(["127.0.0.1:5432"]);
    const v6 = sandboxQuestion({
      ...base,
      operation: "network",
      details: { sandboxQuestion: "site", host: "::1", port: 3000 },
    });
    expect(v6?.subjects).toEqual(["[::1]:3000"]);
    const site = sandboxQuestion({
      ...base,
      operation: "network",
      details: { sandboxQuestion: "site", host: "pypi.org", port: 443 },
    });
    expect(site?.subjects).toEqual(["pypi.org"]);
  });
  it("lists the folders the server will grant", () => {
    const info = sandboxQuestion({
      ...base,
      operation: "external_directory",
      resource: "/x/file.txt",
      details: { sandboxQuestion: "folder", grantFolders: ["/x", "/y"] },
    });
    expect(info?.subjects).toEqual(["/x", "/y"]);
    expect(info?.lead).toBe("The agent wants to write to the folders");
  });
  it("calls out a secret file by name", () => {
    const info = sandboxQuestion({
      ...base,
      operation: "command",
      details: {
        sandboxQuestion: "folder",
        access: "read",
        grantFolders: ["/repo/.env"],
        secretFiles: ["/repo/.env"],
      },
    });
    expect(info).toMatchObject({
      lead: "The agent wants to read the secret file",
      subjects: ["/repo/.env"],
    });
  });
  it("treats an edit outside the task as a folder question", () => {
    const info = sandboxQuestion({
      ...base,
      operation: "file_change",
      resource: "/out/commands.txt",
      details: { sandboxQuestion: "folder", tool: "Write", grantFolders: ["/out"] },
    });
    expect(info).toMatchObject({ kind: "folder", subjects: ["/out"] });
  });
  it("ignores requests the server did not mark", () => {
    expect(
      sandboxQuestion({ ...base, operation: "network", details: { host: "pypi.org" } }),
    ).toBeNull();
    expect(
      sandboxQuestion({ ...base, operation: "file_change", details: { grantFolders: ["/x"] } }),
    ).toBeNull();
  });
  it("leaves other requests alone", () => {
    expect(sandboxQuestion({ ...base, operation: "command" })).toBeNull();
    expect(sandboxQuestion({ ...base, kind: "question", operation: "network" })).toBeNull();
  });
});

describe("responseChoices", () => {
  it("offers only the allowed answers in a fixed order with exact labels", () => {
    expect(
      responseChoices(["always_deny", "deny", "once", "task", "always"]).map((c) => c.label),
    ).toEqual(["Allow once", "For this task", "Always for this project", "Deny", "Always deny"]);
    expect(
      responseChoices(["task", "always", "deny", "always_deny"]).map((c) => c.response),
    ).toEqual(["task", "always", "deny", "always_deny"]);
    expect(responseChoices(["once", "deny"]).map((c) => c.label)).toEqual(["Allow once", "Deny"]);
  });
});

describe("permissionNote", () => {
  it("labels Full as open and the others as the room", () => {
    expect(permissionNote("full")).toBe("Internet: open, no sandbox");
    expect(permissionNote("ask")).toMatch(/^Runs in Kith's sandbox/);
  });
});

describe("providerChoices", () => {
  it("offers only the answers the request allows", () => {
    expect(providerChoices(["once", "always", "reject"]).map((c) => c.label)).toEqual([
      "Allow once",
      "Allow for this task",
      "Deny",
    ]);
    expect(
      providerChoices(["task", "always", "deny", "always_deny"]).map((c) => c.response),
    ).toEqual(["always"]);
  });
});

describe("blockerButtons", () => {
  const answers = (action: Parameters<typeof blockerButtons>[0]) =>
    blockerButtons(action).map((button) => button.label);

  it("a stop naming hidden secret files offers the hidden-file question's answers", () => {
    const access = [{ kind: "file" as const, value: ".env" }];
    const buttons = blockerButtons({ kind: "permission", stepId: null, workerId: null, access });
    expect(buttons.map((button) => [button.answer, button.label])).toEqual([
      ["allow_once", "Allow once"],
      ["allow_task", "For this task"],
      ["allow_always", "Always for this project"],
      ["continue_without", "Continue without it"],
    ]);
    expect(accessLabel(access)).toBe("the secret file .env");
  });

  it("offers to allow exactly what a permission stop names, for a step or the lead", () => {
    const access = [
      { kind: "site" as const, value: "pypi.org" },
      { kind: "folder" as const, value: "/data/cache" },
    ];
    for (const stepId of ["do", null]) {
      const buttons = blockerButtons({ kind: "permission", stepId, workerId: null, access });
      expect(buttons.map((button) => [button.answer, button.label])).toEqual([
        ["allow_task", "Allow for this task"],
        ["allow_always", "Always for this project"],
        ["continue_without", "Continue without it"],
      ]);
    }
    expect(accessLabel(access)).toBe("pypi.org and the folder /data/cache");
    // A permission stop that names nothing to allow has no buttons (guidance and resume only).
    expect(answers({ kind: "permission", stepId: "do", workerId: null })).toEqual([]);
  });

  it("offers Check again for missing tools, including a lead stop with install advice", () => {
    expect(
      answers({
        kind: "missing_tool",
        stepId: null,
        workerId: null,
        install: { command: "uv tool install cowsay", needsAdmin: false },
      }),
    ).toEqual(["Check again"]);
    expect(
      answers({
        kind: "missing_tool",
        stepId: "do",
        workerId: null,
        install: { command: "sudo apt install x", needsAdmin: true },
      }),
    ).toEqual(["Check again"]);
    expect(answers({ kind: "missing_tool", stepId: "do", workerId: null })).toEqual([
      "Check again",
    ]);
    expect(answers({ kind: "input", stepId: null, workerId: null })).toEqual([]);
  });

  it("offers Approve and Discard for protected files the task changed", () => {
    const buttons = blockerButtons({
      kind: "protected_files_changed",
      stepId: null,
      workerId: null,
      files: [".mcp.json"],
    });
    expect(buttons.map((button) => [button.answer, button.label])).toEqual([
      ["approve_protected_files", "Approve"],
      ["discard_protected_files", "Discard"],
    ]);
  });
});
