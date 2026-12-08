/** `GET /api/projects/suggest`: the Git repository above a page folder, and the project there. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project } from "@kith/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Router } from "../apps/server/src/http/server.js";
import {
  registerProjectSuggestRoute,
  suggestProject,
} from "../apps/server/src/pages/project-suggest.js";
import { GitService } from "../apps/server/src/services/git-service.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kith-suggest-")));
  dirs.push(root);
  const repo = join(root, "datasets");
  mkdirSync(join(repo, "inbox-2026"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  const plain = join(root, "plain");
  mkdirSync(plain);
  writeFileSync(join(root, "file.txt"), "x");
  return { root, repo, plain };
}

const project = (id: string, name: string, canonicalPath: string) =>
  ({ id, name, canonicalPath }) as Project;

describe("project suggestion for a folder", () => {
  const git = new GitService();

  it("names the repository above the folder, and no project when it is not one", async () => {
    const { repo } = tree();
    const result = await suggestProject(join(repo, "inbox-2026"), { git, projects: () => [] });
    expect(result).toEqual({ repoRoot: repo, project: null, inProject: false });
  });

  it("names the project at the repository root and marks the folder in it", async () => {
    const { repo } = tree();
    const result = await suggestProject(join(repo, "inbox-2026"), {
      git,
      projects: () => [project("p2", "ml-data", repo)],
    });
    expect(result).toEqual({
      repoRoot: repo,
      project: { id: "p2", name: "ml-data" },
      inProject: true,
    });
  });

  it("gives no repository for a folder outside Git, and the project holding it if any", async () => {
    const { root, plain } = tree();
    expect(await suggestProject(plain, { git, projects: () => [] })).toEqual({
      repoRoot: null,
      project: null,
      inProject: false,
    });
    expect(
      await suggestProject(plain, { git, projects: () => [project("p3", "home", root)] }),
    ).toEqual({ repoRoot: null, project: { id: "p3", name: "home" }, inProject: true });
  });

  it("refuses a relative path, a missing folder and a file, and creates nothing", async () => {
    const { root } = tree();
    const projects = () => [];
    await expect(suggestProject("datasets", { git, projects })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(suggestProject(null, { git, projects })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(suggestProject(join(root, "gone"), { git, projects })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: `The folder no longer exists: ${join(root, "gone")}`,
    });
    await expect(suggestProject(join(root, "file.txt"), { git, projects })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("is served at GET /api/projects/suggest", async () => {
    const { repo } = tree();
    const router = new Router();
    registerProjectSuggestRoute(router, { git, projects: () => [] });
    const match = router.match("GET", "/api/projects/suggest");
    expect(match).not.toBeNull();
    let status = 0;
    let body = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (text: string) => {
        body = text;
      },
    };
    await match!.handler({
      res,
      url: new URL(`http://x/api/projects/suggest?path=${encodeURIComponent(repo)}`),
      params: {},
    } as never);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ repoRoot: repo, project: null, inProject: false });
  });
});
