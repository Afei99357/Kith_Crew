import type { LeadInboxMessage, RightNow as RightNowData } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RightNow } from "./components/RightNow.js";
import { composerHint, messageStatus } from "./leadInbox.js";

it("shows the approved status text in queue order", () => {
  const first: LeadInboxMessage = { id: "1", text: "First", at: "2026-11-17", status: "queued" };
  const second: LeadInboxMessage = { ...first, id: "2" };
  expect(messageStatus([first], "1", null)).toBe("⏳ Queued · 1 of 1");
  expect(messageStatus([first], "1", 2)).toBe(
    "⏳ Queued · the lead reads this when it finishes step 2",
  );
  expect(messageStatus([first, second], "1", 2)).toBe("⏳ Queued · 1 of 2");
  expect(messageStatus([first, second], "2", 2)).toBe("⏳ Queued · 2 of 2");
  expect(messageStatus([{ ...first, status: "reading" }], "1", null)).toBe(
    "✓ Lead is reading this now",
  );
  expect(messageStatus([{ ...first, status: "dropped" }], "1", null)).toBe(
    "Not read · the task was cancelled",
  );
  expect(messageStatus([{ ...first, status: "answered" }], "1", null)).toBeNull();
  expect(composerHint(2)).toBe(
    "The lead is working on step 2; it reads new messages when that step ends",
  );
  expect(composerHint(null)).toBe("Workers keep going; the lead replies as soon as it's free");
});

it("renders the separate lead line and uses the singular waiting badge", () => {
  const rightNow: RightNowData = {
    lead: { state: "reading", step: null, who: "Codex" },
    waitingMessages: 1,
    active: [{ kind: "lead", label: "Lead", who: "Codex", sinceMs: 2000 }],
    sentence: "The lead is replying to you.",
    waitingOn: null,
    limits: [{ label: "Lead (replying)", value: "not counted", full: false }],
  };
  const html = renderToStaticMarkup(createElement(RightNow, { rightNow }));
  expect(html).toContain("reading your message");
  expect(html).toContain("✉ 1 more message waiting for the lead");
  expect(html).toContain("Lead (replying)");
  expect(html).toContain("not counted");
  expect(html).not.toContain("2 s");
});

it("keeps the requested work visible until the linked step completes", () => {
  const request: LeadInboxMessage = {
    id: "readme",
    text: "Append i love python.",
    at: "2026-11-18",
    status: "answered",
    outcome: { kind: "scheduled", stepIds: ["append"] },
    answer: { kind: "plan", decisionId: "update", revision: 2 },
  };
  const step = {
    id: "append",
    title: "Append i love python.",
    dependsOn: [],
    status: "reported",
    outcome: null,
  };
  expect(messageStatus([request], "readme", null, [step])).toBe("Scheduled in Revision 2");
  expect(messageStatus([request], "readme", null, [{ ...step, status: "completed" }])).toBe(
    "Completed · Revision 2",
  );
  // The lead took the step out of the plan: said plainly, never "Scheduled" forever.
  expect(messageStatus([request], "readme", null, [{ ...step, id: "other" }])).toBe(
    "⚠ Plan changed · this request is no longer in a step",
  );
  // One of its steps left, another is there: it goes by the one that is.
  const both = { ...request, outcome: { kind: "scheduled" as const, stepIds: ["gone", "append"] } };
  expect(messageStatus([both], "readme", null, [{ ...step, status: "completed" }])).toBe(
    "Completed · Revision 2",
  );
  expect(
    messageStatus(
      [{ ...request, outcome: { kind: "clarification", note: "Which file?" } }],
      "readme",
      null,
    ),
  ).toBe("Waiting for your clarification");
});
