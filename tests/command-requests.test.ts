/**
 * The command channel's requests come from one list: how they are recognised, how prompts and
 * the tool spell them, and the error for an object Kith did not understand.
 */
import { describe, expect, it } from "vitest";
import {
  availableRequests,
  classifyCommand,
  listedRequests,
  notUnderstood,
  REQUESTS,
  type RequestContext,
  requestsForTool,
  requestsSection,
} from "../apps/server/src/orchestration/command-requests.js";

const all: RequestContext = {
  doesStep: true,
  jobs: true,
  attachments: true,
  helpers: true,
  helperAnswers: true,
  pages: true,
};

describe("classifying what a session sends", () => {
  it("every request's own example is that request, for a lead and for a report", () => {
    for (const spec of REQUESTS)
      for (const key of ["action", "outcome"] as const) {
        const sent = classifyCommand(JSON.parse(spec.example), key);
        expect(sent.type, spec.name).toBe("request");
        expect(sent.type === "request" && sent.name).toBe(spec.name);
      }
  });

  it("the forms in use before `kind` are the same requests", () => {
    const earlier: Array<[unknown, string, Record<string, unknown>]> = [
      [{ job: { command: "make", name: "build" } }, "job", { command: "make", name: "build" }],
      [{ job_status: "j1" }, "job_status", { id: "j1" }],
      [{ job_stop: "j1" }, "job_stop", { id: "j1" }],
      [{ page_instructions: {} }, "page_instructions", {}],
      [{ preview_page: { name: "report" } }, "preview_page", { name: "report" }],
      [
        { submit_page: { name: "report", whatChanged: "first" } },
        "submit_page",
        { name: "report", whatChanged: "first" },
      ],
      [
        { id: "d1", reason: "why", action: "ask_helpers", questions: [{ question: "q" }] },
        "ask_helpers",
        { questions: [{ question: "q" }] },
      ],
      [{ action: "helper_answers" }, "helper_answers", {}],
    ];
    for (const [input, name, fields] of earlier) {
      const sent = classifyCommand(input, "action");
      expect(sent, JSON.stringify(input)).toEqual({
        type: "request",
        name,
        command: { kind: name, ...fields },
      });
    }
  });

  it("an answer is an answer: a lead's action, a report's outcome", () => {
    expect(classifyCommand({ id: "1", action: "propose_work", reason: "r" }, "action")).toEqual({
      type: "answer",
    });
    expect(classifyCommand({ outcome: "done", summary: "s" }, "outcome")).toEqual({
      type: "answer",
    });
    // A report is not a lead's answer, and a decision is not a report.
    expect(classifyCommand({ outcome: "done" }, "action").type).toBe("not_understood");
    expect(classifyCommand({ action: "propose_work" }, "outcome").type).toBe("not_understood");
  });

  it("anything else is not understood", () => {
    for (const input of [{}, { foo: 1 }, "page_instructions", [], null, 3, { kind: "nope" }])
      expect(classifyCommand(input, "outcome"), JSON.stringify(input)).toEqual({
        type: "not_understood",
        nearMiss: null,
      });
  });

  it("a request's name in another key is a near miss, not accepted as it is", () => {
    for (const key of ["type", "action", "command"])
      for (const answerKey of ["action", "outcome"] as const)
        expect(classifyCommand({ [key]: "page_instructions" }, answerKey)).toEqual({
          type: "not_understood",
          nearMiss: "page_instructions",
        });
  });
});

describe("the error and the prompt are built from the list", () => {
  it("a near miss is told the request's form", () => {
    expect(notUnderstood("page_instructions", "report: {…}", [])).toBe(
      'Kith did not understand this. Send it as {"kind":"page_instructions"}.',
    );
  });

  it("not understood names the answer's form and the requests this session can send", () => {
    const message = notUnderstood(null, 'report: {"outcome":"…"}', ["page_instructions", "job"]);
    expect(message).toBe(
      'Kith did not understand this. To send your report: {"outcome":"…"}. Requests you can send now: {"kind":"page_instructions"}, {"kind":"job","command":"<shell command>","name":"<short name>"}.',
    );
  });

  it("the prompt and the tool list every request the session can send, with its example", () => {
    const names = availableRequests(all);
    expect(names).toEqual(REQUESTS.map((spec) => spec.name));
    const section = requestsSection(names);
    const tool = requestsForTool(names);
    for (const spec of REQUESTS) {
      expect(section).toContain(spec.example);
      expect(tool).toContain(spec.example);
    }
    expect(requestsSection([])).toBe("");
  });

  it("who may send what", () => {
    // A lead's decision turn: no jobs; told of helpers and attachments; its own page is accepted.
    const lead = { ...all, doesStep: false, jobs: false };
    expect(listedRequests(lead)).toEqual(["read_attachment", "ask_helpers", "helper_answers"]);
    expect(availableRequests(lead)).toContain("submit_page");
    expect(availableRequests(lead)).not.toContain("job");
    // Helpers off: earlier answers stay readable.
    expect(availableRequests({ ...all, helpers: false })).not.toContain("ask_helpers");
    expect(availableRequests({ ...all, helpers: false })).toContain("helper_answers");
    expect(availableRequests({ ...all, helpers: false, helperAnswers: false })).not.toContain(
      "helper_answers",
    );
    expect(availableRequests({ ...all, pages: false })).not.toContain("page_instructions");
    expect(availableRequests({ ...all, attachments: false })).not.toContain("read_attachment");
  });
});
