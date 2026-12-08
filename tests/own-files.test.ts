/**
 * Kith's own files by path (plan 2026-12-07-npm-package.md): from source they are `.ts`, in the
 * npm package `.js` (Node does not strip types under node_modules). So no file names another
 * with `.ts`: the extension comes from the file that names it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ownExtension, ownFile } from "../apps/server/src/util/own-file.js";

const root = join(import.meta.dirname, "..");

/** Every .ts file under `dir`. */
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });

describe("Kith's own files by path", () => {
  it("are named without their extension: no source names a relative path ending in .ts", () => {
    const files = [
      ...sources(join(root, "apps", "server", "src")),
      ...readdirSync(join(root, "packages")).flatMap((name) =>
        sources(join(root, "packages", name, "src")),
      ),
    ];
    const naming = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, index) => ({
          line: line.trim(),
          at: `${file.slice(root.length + 1)}:${index + 1}`,
        }))
        // Comments may name a file, as a reader would.
        .filter(({ line }) => !line.startsWith("//") && !line.startsWith("*"))
        .filter(({ line }) => /["'`]\.{1,2}\/[^"'`]*\.ts["'`]/.test(line))
        .map(({ at }) => at),
    );
    expect(naming).toEqual([]);
  });

  it("take the extension of the file that names them", () => {
    expect(ownExtension("file:///k/src/sandbox/jobs.ts")).toBe(".ts");
    expect(ownExtension("file:///k/node_modules/kith-crew/src/sandbox/jobs.js")).toBe(".js");
    expect(ownFile("file:///k/src/sandbox/jobs.ts", "./job-host").href).toBe(
      "file:///k/src/sandbox/job-host.ts",
    );
    expect(ownFile("file:///k/src/sandbox/jobs.js", "../pages/x").href).toBe(
      "file:///k/src/pages/x.js",
    );
  });
});
