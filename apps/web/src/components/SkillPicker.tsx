import type { Skill } from "@kith/contracts";
import { type ReactNode, useState } from "react";

/** Above this many skills the list gets a search box; the list itself always scrolls in a box. */
export const SKILL_FILTER_FROM = 7;

/** The skills whose name or description contains every word of `query`, in their order. */
export function filterSkills(skills: Skill[], query: string): Skill[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return skills;
  return skills.filter((skill) => {
    const text = `${skill.name} ${skill.description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** "3 chosen · 40 available" */
export function skillCount(chosen: number, available: number): string {
  return `${chosen} chosen · ${available} available`;
}

/**
 * A long skill list kept short: the chosen ones as removable tags, a search box once there are
 * many, and the rows in a scrolling box. Each screen draws its own rows.
 */
export function SkillPicker({
  skills,
  chosen,
  onChange,
  row,
  className,
}: {
  skills: Skill[];
  chosen: string[];
  onChange: (ids: string[]) => void;
  row: (skill: Skill, checked: boolean, toggle: (on: boolean) => void) => ReactNode;
  /** The list's own class (each screen keeps its row layout). */
  className: string;
}) {
  const [query, setQuery] = useState("");
  const shown = filterSkills(skills, query);
  const toggle = (id: string) => (on: boolean) =>
    onChange(on ? [...chosen.filter((x) => x !== id), id] : chosen.filter((x) => x !== id));
  const chosenSkills = skills.filter((skill) => chosen.includes(skill.id));
  return (
    <div className="skill-picker stack">
      <div className="row wrap skill-picker-head">
        <span className="muted small" role="status">
          {skillCount(chosenSkills.length, skills.length)}
        </span>
        {chosenSkills.map((skill) => (
          <span className="skill-chip" key={skill.id}>
            <code>{skill.name}</code>
            <button
              type="button"
              className="skill-chip-remove"
              aria-label={`Remove ${skill.name}`}
              onClick={() => toggle(skill.id)(false)}
            >
              ✕
            </button>
          </span>
        ))}
      </div>
      {skills.length >= SKILL_FILTER_FROM ? (
        <input
          type="search"
          aria-label="Filter skills"
          placeholder="Filter skills…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      ) : null}
      <div className={`${className} skill-picker-list`}>
        {shown.length === 0 ? (
          <p className="muted small">No skill matches “{query}”.</p>
        ) : (
          shown.map((skill) => row(skill, chosen.includes(skill.id), toggle(skill.id)))
        )}
      </div>
    </div>
  );
}
