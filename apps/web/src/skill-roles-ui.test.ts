import type { Skill } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProjectSkillList } from "./pages/Projects.js";
import { pageDefaultIds, rolesLabel, SkillsTable } from "./pages/Skills.js";
import { SkillEditor } from "./SkillEditor.js";

const skill = (id: string, name: string): Skill => ({
  id,
  projectId: null,
  scope: "global",
  name,
  description: "",
  directory: `/s/${id}`,
  contentHash: "h",
  builtIn: false,
  createdAt: "2026-11-26T00:00:00Z",
  updatedAt: "2026-11-26T00:00:00Z",
});
const guide: Skill = { ...skill("s-guide", "kith-pages"), builtIn: true };
const planning: Skill = { ...skill("s-plan", "kith-planning"), builtIn: true, roles: ["lead"] };

describe("skill roles in the web app", () => {
  it("names a skill's roles; none means every role", () => {
    expect(rolesLabel(null)).toBe("Every role");
    expect(rolesLabel(undefined)).toBe("Every role");
    expect(rolesLabel(["worker", "lead"])).toBe("Lead, worker");
    expect(rolesLabel(["helper", "lead", "worker"])).toBe("Lead, worker, helper");
  });
  it("the page defaults are the page built-ins only", () => {
    expect(pageDefaultIds(null, [guide, planning])).toEqual(["s-guide"]);
  });
  it("the global list badges each built-in by what it is for and shows roles", () => {
    const html = renderToStaticMarkup(
      createElement(SkillsTable, {
        skills: [guide, planning],
        busy: false,
        onEdit: () => {},
        onDuplicate: () => {},
        onDelete: () => {},
      }),
    );
    expect(html).toContain("Built-in · Pages: on by default");
    expect(html).toContain("Built-in · Tasks: on by default");
    expect(html).toContain("Every role");
    expect(html).toContain("Lead");
  });
  const list = (taskDefaults: string[]) =>
    renderToStaticMarkup(
      createElement(ProjectSkillList, {
        skills: [planning],
        taskDefaults,
        pageDefaults: pageDefaultIds(null, [guide, planning]),
        busy: false,
        onToggle: () => {},
        onEdit: () => {},
        onDelete: () => {},
      }),
    );
  it("Project → Skills says when a built-in task skill is off for this project's tasks", () => {
    const off = list([]);
    expect(off).toContain("Built-in · Tasks: off in this project");
    expect(off).not.toContain("Pages: off in this project");
    expect(list(["s-plan"])).toContain("Built-in · Tasks: on by default");
  });
  it("the editor offers the three roles, ticked for a new skill", () => {
    const html = renderToStaticMarkup(
      createElement(SkillEditor, { title: "New", onSave: async () => {}, onClose: () => {} }),
    );
    expect(html).toContain("Used by");
    for (const role of ["Lead", "Worker", "Helper"])
      expect(html).toMatch(new RegExp(`<input type="checkbox"[^>]*checked=""[^>]*/?>\\s*${role}`));
  });
  it("a saved skill's roles are ticked, the others not", () => {
    const html = renderToStaticMarkup(
      createElement(SkillEditor, {
        title: "Edit",
        initial: { ...skill("a", "a"), roles: ["worker"], body: "", files: [] },
        onSave: async () => {},
        onClose: () => {},
      }),
    );
    expect(html).toMatch(/<input type="checkbox" checked=""[^>]*\/?>\s*Worker/);
    expect(html).not.toMatch(/checked=""[^>]*\/?>\s*Lead/);
  });
});
