import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FolderStatusList, folderSummary } from "./components/FolderStatus.js";
import { FilesPanel } from "./components/TaskCodeView.js";

// The review of a task in the project folder: what each repository there reports, said in the
// decision bar (seen without scrolling) and listed below it.

const status = (repositories: Array<{ path: string; changed: number; untracked: number }>) => ({
  repositories,
  gitMissing: false,
});

describe("the folder's state in the review", () => {
  it("is summed up in one line for the decision bar", () => {
    expect(
      folderSummary(
        status([
          { path: "client-acme", changed: 3, untracked: 0 },
          { path: "client-globex", changed: 4, untracked: 1 },
        ]),
      ),
    ).toBe("client-acme: 3 changed · client-globex: 4 changed, 1 new");
    expect(folderSummary(status([{ path: ".", changed: 0, untracked: 0 }]))).toBe(
      "This folder: no changes",
    );
    expect(folderSummary(status([]))).toBe("No Git repository in the folder");
    expect(folderSummary({ repositories: [], gitMissing: true })).toBe("Git isn't installed");
    // Many repositories: a count, the list below has the rest.
    const many = status(
      ["a", "b", "c", "d"].map((path, i) => ({ path, changed: i % 2, untracked: 0 })),
    );
    expect(folderSummary(many)).toBe("4 repositories, 2 with changes");
  });

  it("is listed per repository below the bar", () => {
    const html = renderToStaticMarkup(
      createElement(FolderStatusList, {
        status: status([{ path: "client-acme", changed: 3, untracked: 0 }]),
      }),
    );
    expect(html).toContain("client-acme");
    expect(html).toContain("3 changed");
    expect(html).toContain("Files outside these repositories are not tracked by Git.");
  });
});

describe("the Files tab", () => {
  it("names the project folder for a task that works there", () => {
    const inFolder = renderToStaticMarkup(
      createElement(FilesPanel, { taskId: "t", initialPath: null, inFolder: true }),
    );
    expect(inFolder).toContain("Browse your project folder (read-only).");
    expect(inFolder).not.toContain("worktree");
    const isolated = renderToStaticMarkup(
      createElement(FilesPanel, { taskId: "t", initialPath: null }),
    );
    expect(isolated).toContain("Browse the task worktree");
  });
});
