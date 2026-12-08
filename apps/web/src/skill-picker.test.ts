import type { Skill } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { filterSkills, SkillPicker, skillCount } from "./components/SkillPicker.js";

const skill = (id: string, name: string, description = ""): Skill => ({
  id,
  projectId: null,
  scope: "global",
  name,
  description,
  directory: `/s/${id}`,
  contentHash: "h",
  builtIn: false,
  createdAt: "2026-11-26T00:00:00Z",
  updatedAt: "2026-11-26T00:00:00Z",
});

const many = Array.from({ length: 40 }, (_, i) => skill(`s${i}`, `skill-${i}`, `does thing ${i}`));

function render(skills: Skill[], chosen: string[]) {
  return renderToStaticMarkup(
    createElement(SkillPicker, {
      skills,
      chosen,
      onChange: () => {},
      className: "pages-skill-list",
      row: (s: Skill, checked: boolean) =>
        createElement("label", { key: s.id, "data-checked": String(checked) }, s.name),
    }),
  );
}

describe("a long skill list", () => {
  it("filters by name and description, every word", () => {
    const list = [skill("a", "chart-style", "plots"), skill("b", "report", "tables and plots")];
    expect(filterSkills(list, "").map((s) => s.id)).toEqual(["a", "b"]);
    expect(filterSkills(list, "PLOTS").map((s) => s.id)).toEqual(["a", "b"]);
    expect(filterSkills(list, "plots tables").map((s) => s.id)).toEqual(["b"]);
    expect(filterSkills(list, "nothing")).toEqual([]);
  });
  it("counts chosen and available", () => {
    expect(skillCount(3, 40)).toBe("3 chosen · 40 available");
  });
  it("with 40 skills: a search box, a scrolling list, and the chosen ones as removable tags", () => {
    const html = render(many, ["s3", "s30"]);
    expect(html).toContain('aria-label="Filter skills"');
    expect(html).toContain("pages-skill-list skill-picker-list");
    expect(html).toContain("2 chosen · 40 available");
    expect(html).toContain('aria-label="Remove skill-3"');
    expect(html).toContain('aria-label="Remove skill-30"');
    expect(html.match(/<label /g)).toHaveLength(40);
  });
  it("with a few skills: no search box", () => {
    const html = render(many.slice(0, 3), []);
    expect(html).not.toContain("Filter skills");
    expect(html).toContain("0 chosen · 3 available");
  });
});
