import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TasksBehindStrip } from "./PageTasksBehind.js";

const row = {
  taskId: "t1",
  title: "Fine-tune email classifier",
  version: 3,
  changedSections: ["trials", "eval"],
  waitingFor: null,
};
const strip = (over: Partial<Parameters<typeof TasksBehindStrip>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(TasksBehindStrip, {
      tasks: [row],
      newest: 4,
      sent: {},
      busy: null,
      error: null,
      send: () => {},
      leave: () => {},
      openTask: () => {},
      ...over,
    }),
  );

describe("TasksBehindStrip", () => {
  it("names the version and task, what changed, and offers both choices", () => {
    const html = strip();
    expect(html).toContain("A running task uses v3: Fine-tune email classifier");
    expect(html).toContain("changed: trials, eval");
    expect(html).toContain("Send the changes to the task");
    expect(html).toContain("Leave the task as it is");
  });

  it("shows one strip per task", () => {
    const html = strip({ tasks: [row, { ...row, taskId: "t2", title: "Second", version: 2 }] });
    expect(html).toContain("A running task uses v2: Second");
    expect(html.match(/Send the changes to the task/g)).toHaveLength(2);
  });

  it("shows nothing when no task is behind", () => {
    expect(strip({ tasks: [] })).toBe("");
  });

  it("after Send, says where it went and offers Open task", () => {
    const html = strip({ sent: { t1: 4 } });
    expect(html).toContain("Sent to Fine-tune email classifier");
    expect(html).toContain("Open task ↗");
    expect(html).not.toContain("Send the changes to the task");
  });

  it("shows an error from a refused send", () => {
    expect(strip({ error: "That task is finished." })).toContain("That task is finished.");
  });

  it("while the task's plan waits for approval, Send is off with a hint; Leave still works", () => {
    const html = strip({ tasks: [{ ...row, waitingFor: "approval" }] });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Send the changes to the task<\/button>/);
    expect(html).toContain("Approve or change the plan first; then send the changes.");
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Leave the task as it is<\/button>/);
    expect(strip()).not.toContain("Approve or change the plan first");
  });
});
