import { unlinkSync } from "node:fs";

/**
 * Removes one file, or a link itself (never what it points to); a path already gone is fine.
 * Not `rmSync(path, { force: true })`: Node 24.0 to 24.12 refuse a link to a folder with
 * ERR_FS_EISDIR (fixed by 24.15), and a repository's file can be such a link. A real folder
 * still throws, as with rmSync.
 */
export function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
