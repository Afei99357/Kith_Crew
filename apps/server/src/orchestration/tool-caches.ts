/**
 * The one list of regenerable tool caches. `.gitignore` never decides anything about a produced
 * file; only these folders (by exact name, at any depth) mark a file as a cache.
 *
 * `hidden: true` folders (Python's) are never listed among produced files. The others are listed
 * and flagged. Kith deletes none of them: what nobody committed stays in the folder, uncommitted.
 */
export const TOOL_CACHES: ReadonlyArray<{ folder: string; hidden: boolean }> = [
  { folder: "__pycache__", hidden: true },
  { folder: ".pytest_cache", hidden: true },
  { folder: ".mypy_cache", hidden: true },
  { folder: ".ruff_cache", hidden: true },
  { folder: "node_modules", hidden: false },
  { folder: ".godot", hidden: false },
  { folder: ".gradle", hidden: false },
  { folder: ".next/cache", hidden: false },
  { folder: ".parcel-cache", hidden: false },
  { folder: ".turbo", hidden: false },
  { folder: ".cache", hidden: false },
];

/** Only a folder is a cache: something must follow the matched name (a file named `.cache` isn't). */
function folderOf(path: string, entries: ReadonlyArray<{ folder: string }>): string | null {
  const segments = path.split("/");
  for (let start = 0; start < segments.length; start++) {
    for (const { folder } of entries) {
      const parts = folder.split("/");
      if (start + parts.length >= segments.length) continue;
      if (parts.every((part, offset) => segments[start + offset] === part && part !== ""))
        return segments.slice(0, start + parts.length).join("/");
    }
  }
  return null;
}

/** The path up to and including the first listed cache folder, or null. */
export function cacheFolderOf(path: string): string | null {
  return folderOf(path, TOOL_CACHES);
}

/** Never listed among produced files: Python's caches and bytecode, and macOS's folder files. */
export function isToolCache(path: string): boolean {
  return (
    folderOf(
      path,
      TOOL_CACHES.filter((cache) => cache.hidden),
    ) !== null ||
    /\.py[co]$/.test(path) ||
    /(?:^|\/)\.DS_Store$/.test(path)
  );
}
