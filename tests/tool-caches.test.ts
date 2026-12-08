import { describe, expect, it } from "vitest";
import {
  cacheFolderOf,
  isToolCache,
  TOOL_CACHES,
} from "../apps/server/src/orchestration/tool-caches.js";

describe("tool caches", () => {
  it("cacheFolderOf names only the listed folders", () => {
    expect(TOOL_CACHES).toHaveLength(11);
    for (const { folder } of TOOL_CACHES) {
      expect(cacheFolderOf(`${folder}/x`)).toBe(folder);
      expect(cacheFolderOf(`game/${folder}/a/b`)).toBe(`game/${folder}`);
    }
    for (const path of [
      "output/cache/x",
      "cache/x",
      "my.godot/x",
      ".godot-notes/x",
      ".next/static/x",
      "models/model.pt",
      "node_modules_backup/x",
    ])
      expect(cacheFolderOf(path), path).toBeNull();
  });

  it("only the Python caches are hidden from produced files", () => {
    for (const path of ["__pycache__/a.pyc", "x/.pytest_cache/v", "a.pyc", ".DS_Store"])
      expect(isToolCache(path), path).toBe(true);
    for (const path of ["node_modules/a.js", ".godot/editor/x.cfg", ".cache/x", ".next/cache/x"])
      expect(isToolCache(path), path).toBe(false);
  });
});

describe("a file named like a cache folder", () => {
  it("is never a cache: only a folder of that name is", () => {
    for (const path of [".cache", "node_modules", "__pycache__", "a/.godot", "x/.next/cache"]) {
      expect(cacheFolderOf(path), path).toBeNull();
      expect(isToolCache(path), path).toBe(false);
    }
    expect(cacheFolderOf("a/.godot/x")).toBe("a/.godot");
    expect(isToolCache("a/__pycache__/")).toBe(true);
  });
});
