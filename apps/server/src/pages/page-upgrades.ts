import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Skill } from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import type { Repositories } from "../db/repositories.js";
import type { Logger } from "../logger.js";
import type { SkillsService } from "../services/skills-service.js";
import type { PageService } from "./page-service.js";
import { removeFromWork } from "./work-files.js";

/** The built-in page skills Kith had before the page guide `kith-pages`. */
export const RETIRED_PAGE_SKILLS = ["kith-page-design", "kith-page-kinds"] as const;

/** The page guide that replaces them. */
const GUIDE = "kith-pages";

interface UpgradeDeps {
  config: HarnessConfig;
  skills: SkillsService;
  pages: PageService;
  repos: Repositories;
  /** Where a page or project that could not be moved is reported. */
  logger?: Pick<Logger, "warn">;
}

/**
 * Moves pages and projects stored by an earlier Kith to what Kith has now, once, at start-up
 * (before page sessions are recovered). The names of the finished steps are kept in
 * `<dataDir>/page-upgrades.json`, and a step named there is skipped. A step is recorded only when
 * it finished for every page; one stopped half-way, or that could not move a page, is safe to run
 * again and is tried again at the next start. Returns the steps finished in this call, by name.
 */
export function upgradeStoredPages(deps: UpgradeDeps): string[] {
  const record = join(deps.config.dataDir, "page-upgrades.json");
  let finished: string[] = [];
  try {
    finished = JSON.parse(readFileSync(record, "utf8")) as string[];
  } catch {
    finished = [];
  }
  const steps: Array<[string, (deps: UpgradeDeps) => boolean]> = [
    ["page-guide", movePagesToGuide],
    ["no-template", removeOldTemplates],
  ];
  const done: string[] = [];
  for (const [name, step] of steps) {
    if (finished.includes(name)) continue;
    if (!step(deps)) continue;
    finished.push(name);
    writeFileSync(record, JSON.stringify(finished), { mode: 0o600 });
    done.push(name);
  }
  return done;
}

/**
 * "page-guide": pages and project page defaults that used the two retired built-in page skills
 * get the guide instead (the built-in, or the user's own global skill of that name), in the place
 * of the first retired one; then the retired skills leave the library. One that already has a
 * skill named `kith-pages` (a project's own) keeps it and only loses the retired ones. A page's
 * session is left alone: its instructions change, so its next turn starts fresh with the chat so
 * far. Without the guide in the library (Kith could not add it at this start) nothing changes and
 * the step waits for the next start. A page or project that cannot be moved is reported and the
 * rest go on; the retired skills then stay until every one is moved. Answers whether the step
 * finished.
 */
function movePagesToGuide({ skills, pages, repos, logger }: UpgradeDeps): boolean {
  const retired = RETIRED_PAGE_SKILLS.map((name) => skills.globalByName(name)).filter(
    (skill): skill is Skill => skill?.builtIn === true,
  );
  if (retired.length === 0) return true;
  const retiredIds = new Set(retired.map((skill) => skill.id));
  const guide = skills.globalByName(GUIDE);
  if (!guide) {
    logger?.warn(`Pages wait for the page guide ${GUIDE}, which is not in the skill library yet.`, {
      skill: GUIDE,
    });
    return false;
  }
  const nameOf = (id: string): string | null => {
    try {
      return skills.get(id).name;
    } catch {
      return null;
    }
  };
  /** The first retired id becomes the guide (unless one named kith-pages is there); the others go. */
  const replace = (ids: string[]): string[] => {
    const hasOwnGuide = ids.some((id) => !retiredIds.has(id) && nameOf(id) === GUIDE);
    const out: string[] = [];
    let replaced = false;
    for (const id of ids) {
      if (!retiredIds.has(id)) out.push(id);
      else if (!replaced) {
        replaced = true;
        if (!hasOwnGuide) out.push(guide.id);
      }
    }
    return [...new Set(out)];
  };

  let failed = false;
  for (const page of pages.repository.list()) {
    try {
      const skillsDir = pages.skillsDir(page.id);
      const hasCopy = (name: string) => {
        try {
          return statSync(join(skillsDir, name)).isDirectory();
        } catch {
          return false;
        }
      };
      // A page from before ids were kept goes by the names of its copies; any other by its ids
      // (a project's own skill may share a retired one's name).
      const used = retired.filter((skill) =>
        page.skillIds === null ? hasCopy(skill.name) : page.skillIds.includes(skill.id),
      );
      if (used.length === 0) continue;
      // The guide is copied in first, so a stop at any point leaves the page found next time.
      // It is copied beside the folder and moved in whole, so a copy found there is complete.
      if (!existsSync(join(skillsDir, GUIDE))) {
        const staging = join(pages.pagesRoot, page.id, `.guide-${randomUUID()}`);
        try {
          skills.snapshotPage(page.projectId, [guide.id], staging);
          renameSync(join(staging, GUIDE), join(skillsDir, GUIDE));
        } finally {
          rmSync(staging, { recursive: true, force: true });
        }
      }
      for (const skill of used)
        removeFromWork(join(skillsDir, skill.name), join(pages.pagesRoot, page.id));
      // Not a change the user made: the page keeps its place in the list.
      if (page.skillIds !== null) pages.repository.setSkillIds(page.id, replace(page.skillIds));
    } catch (error) {
      failed = true;
      logger?.warn(`Page ${page.id} could not be moved to the page guide ${GUIDE}.`, {
        pageId: page.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const project of repos.listProjects()) {
    const ids = project.pageSkillIds;
    if (!ids?.some((id) => retiredIds.has(id))) continue;
    try {
      repos.updateProject(project.id, { pageSkillIds: replace(ids) });
    } catch (error) {
      failed = true;
      logger?.warn(
        `Project ${project.id}'s page skills could not be moved to the page guide ${GUIDE}.`,
        {
          projectId: project.id,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  // A page or project not moved still needs the retired skills to be found next time.
  if (failed) return false;
  for (const skill of retired) skills.delete(skill.id);
  return true;
}

/**
 * "no-template": Kith no longer gives pages a template, so the `template.html` it kept in every
 * page's work folder goes (a link of that name is removed as a link, never followed). It runs
 * once: a file an agent names `template.html` later is its own. A page that cannot be cleaned is
 * reported and the rest go on; the step is then tried again at the next start.
 */
function removeOldTemplates({ pages, logger }: UpgradeDeps): boolean {
  let failed = false;
  for (const page of pages.repository.list()) {
    try {
      removeFromWork(join(pages.workDir(page.id), "template.html"), join(pages.pagesRoot, page.id));
    } catch (error) {
      failed = true;
      logger?.warn(`Page ${page.id} could not lose Kith's old template.html.`, {
        pageId: page.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return !failed;
}
