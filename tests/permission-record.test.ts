import type { Interaction } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { permissionRecord } from "../apps/server/src/orchestration/permission-record.js";

const question = (
  id: string,
  at: string,
  summary: string,
  reply: Record<string, unknown> | null,
  details: Record<string, unknown> = {},
): Interaction =>
  ({
    id,
    taskId: "t",
    attemptId: "a",
    nativeSessionId: null,
    nativeRequestId: id,
    kind: "permission",
    operation: "command",
    resource: null,
    displaySummary: summary,
    // Real questions carry what they are about: a command, or the site.
    details: {
      ...(summary.startsWith("Run command: ")
        ? { command: summary.slice("Run command: ".length) }
        : {}),
      ...details,
    },
    allowedResponses: ["once", "always", "reject"],
    status: reply ? "resolved" : "pending",
    reply,
    createdAt: at,
    resolvedAt: reply ? at : null,
  }) as Interaction;

describe("a task's permission record", () => {
  it("shows the exact button an answer used through the needs-you list", () => {
    const [entry] = permissionRecord(
      [
        question(
          "n1",
          "2026-11-22T21:00:00Z",
          "Allow this task to use the internet?",
          {
            response: "task",
          },
          { sandboxQuestion: "site", internet: true },
        ),
      ],
      [],
      [{ itemId: "n1", answer: "Allow all sites for this task" }],
    );
    expect(entry!.answer).toBe("Allow all sites for this task");
  });

  it("lists the user's answers and stop answers in time order, without the level's own", () => {
    const record = permissionRecord(
      [
        question("1", "2026-11-22T19:00:04Z", "Run command: uv pip install tqdm", {
          response: "always",
        }),
        question(
          "2",
          "2026-11-22T19:00:58Z",
          "Reach pypi.org",
          { response: "always" },
          { sandboxQuestion: "site", host: "pypi.org" },
        ),
        question("3", "2026-11-22T19:01:10Z", "Read README.md", {
          response: "once",
          automatic: "workspace",
        }),
        question("4", "2026-11-22T19:02:06Z", "Run command: uv pip install tqdm", {
          response: "once",
          automatic: "task",
        }),
        question(
          "5",
          "2026-11-22T19:02:30Z",
          "Reach example.com",
          { response: "deny" },
          { sandboxQuestion: "site", host: "example.com" },
        ),
        question("6", "2026-11-22T19:03:00Z", "Still waiting", null),
        question("7", "2026-11-22T19:03:30Z", "Run command: pytest", {
          response: "once",
          automatic: "workspace",
          permissionChange: 967,
        }),
      ],
      [
        {
          at: "2026-11-22T19:00:40Z",
          access: [{ kind: "folder", value: "/home/u/.cache/uv" }],
          answer: "allow_always",
        },
      ],
    );
    expect(record.map((entry) => [entry.topic, entry.subject])).toEqual([
      ["command", "uv pip install tqdm"],
      ["folder", "/home/u/.cache/uv"],
      ["site", "pypi.org"],
      ["command", "uv pip install tqdm"],
      ["site", "example.com"],
      ["command", "pytest"],
    ]);
    expect(record.map(({ topic: _topic, subject: _subject, ...rest }) => rest)).toEqual([
      {
        at: "2026-11-22T19:00:04Z",
        what: "Run command: uv pip install tqdm",
        answer: "Allowed for this task",
        by: "you",
      },
      {
        at: "2026-11-22T19:00:40Z",
        what: "Access to folder /home/u/.cache/uv",
        answer: "Always allowed for this project",
        by: "you",
      },
      {
        at: "2026-11-22T19:00:58Z",
        what: "Reach pypi.org",
        answer: "Always allowed for this project",
        by: "you",
      },
      {
        at: "2026-11-22T19:02:06Z",
        what: "Run command: uv pip install tqdm",
        answer: "Allowed once",
        by: "remembered",
      },
      { at: "2026-11-22T19:02:30Z", what: "Reach example.com", answer: "Denied", by: "you" },
      {
        at: "2026-11-22T19:03:30Z",
        what: "Run command: pytest",
        answer: "Allowed by your permission change",
        by: "change",
      },
    ]);
  });
});
