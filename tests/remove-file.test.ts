/**
 * removeFile removes a link to a folder as a link: rmSync refuses one on Node 24.0 to 24.12
 * (ERR_FS_EISDIR), found on a Mac with Node 24.2. A repository's file can be such a link.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeFile } from "../apps/server/src/util/remove-file.js";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "kith-remove-file-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const exists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

describe("removeFile", () => {
  it("removes a link to a folder, never the folder or what is in it", () => {
    const dir = temp();
    mkdirSync(join(dir, "folder"));
    writeFileSync(join(dir, "folder", "kept.txt"), "kept");
    symlinkSync("folder", join(dir, "relative"));
    symlinkSync(join(dir, "folder"), join(dir, "absolute"));
    removeFile(join(dir, "relative"));
    removeFile(join(dir, "absolute"));
    expect(exists(join(dir, "relative"))).toBe(false);
    expect(exists(join(dir, "absolute"))).toBe(false);
    expect(existsSync(join(dir, "folder", "kept.txt"))).toBe(true);
  });

  it("removes a file and a dangling link; a path already gone is fine", () => {
    const dir = temp();
    writeFileSync(join(dir, "file.txt"), "x");
    symlinkSync(join(dir, "nowhere"), join(dir, "dangling"));
    removeFile(join(dir, "file.txt"));
    removeFile(join(dir, "dangling"));
    removeFile(join(dir, "never-there"));
    expect(exists(join(dir, "file.txt"))).toBe(false);
    expect(exists(join(dir, "dangling"))).toBe(false);
  });

  it("refuses a real folder, as rmSync without recursive does", () => {
    const dir = temp();
    mkdirSync(join(dir, "folder"));
    expect(() => removeFile(join(dir, "folder"))).toThrow();
    expect(existsSync(join(dir, "folder"))).toBe(true);
  });
});
