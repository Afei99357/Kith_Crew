import { describe, expect, it } from "vitest";
import { commandPaths } from "../apps/server/src/orchestration/task-paths.js";

describe("the paths a command's text names", () => {
  it("expands ~ and $HOME words, keeps absolute ones, ignores relative ones", () => {
    expect(commandPaths("cat ~/Documents/a.txt | head", "/h")).toEqual(["/h/Documents/a.txt"]);
    expect(commandPaths('grep -r x "$HOME/notes" > /dev/null', "/h")).toEqual([
      "/h/notes",
      "/dev/null",
    ]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's ${HOME}, not a template
    expect(commandPaths("ls ${HOME}/a;cat ~", "/h")).toEqual(["/h/a", "/h"]);
    expect(commandPaths("ls src", "/h")).toEqual([]);
  });
});
