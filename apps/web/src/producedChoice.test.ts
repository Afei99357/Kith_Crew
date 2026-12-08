/** Keeping produced files: a folder of any size is one path, never thousands. */
import { describe, expect, it } from "vitest";
import { choiceOf } from "./components/ProducedFiles.js";

type Destination = "new" | "same" | "different" | "here";
const file = (path: string, destination: Destination = "new") => ({ path, size: 1, destination });
const model = Array.from({ length: 30000 }, (_, index) => file(`output/shards/${index}.bin`));

describe("the choice sent to place produced files", () => {
  it("a whole folder is its path, however many files it holds", () => {
    const choice = choiceOf(model, new Set(model.map((entry) => entry.path)));
    expect(choice).toEqual({ paths: ["output"], replace: [], skip: [] });
  });
  it("a folder with a few files left out names those few", () => {
    const chosen = new Set(model.map((entry) => entry.path));
    chosen.delete("output/shards/7.bin");
    expect(choiceOf(model, chosen)).toEqual({
      paths: ["output"],
      replace: [],
      skip: ["output/shards/7.bin"],
    });
  });
  it("a few files picked from a big folder are named one by one", () => {
    const choice = choiceOf(model, new Set(["output/shards/1.bin", "output/shards/2.bin"]));
    expect(choice.paths).toEqual(["output/shards/1.bin", "output/shards/2.bin"]);
    expect(choice.skip).toEqual([]);
  });
  it("files at the top level are named; a file replacing yours is named in replace", () => {
    const files = [file("report.html"), file("output/a.txt", "different"), file("output/b.txt")];
    const choice = choiceOf(files, new Set(["report.html", "output/a.txt", "output/b.txt"]));
    expect(choice).toEqual({
      paths: ["report.html", "output"],
      replace: ["output/a.txt"],
      skip: [],
    });
  });
  it("identical files are neither placed nor counted as left out", () => {
    const files = [file("output/same.txt", "same"), file("output/new.txt")];
    expect(choiceOf(files, new Set(["output/new.txt"]))).toEqual({
      paths: ["output"],
      replace: [],
      skip: [],
    });
  });
});
