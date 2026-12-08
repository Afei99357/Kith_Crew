import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/**
 * Kith writes into a page's work folder from its own process, outside the sandbox, while the
 * agent owns what is in that folder. So Kith never writes through what it finds there: whatever
 * is at `path` (a link, dangling or not, a folder, a hard-linked file) is moved away without
 * following it (`removeFromWork`), and the file is created new (`wx`: refused if anything
 * appeared there meanwhile). `path` is a file directly in `<pagesRoot>/<pageId>/work/`.
 */
export function writeWorkFile(path: string, data: string | Buffer): void {
  const pageDir = dirname(dirname(path));
  for (let attempt = 0; ; attempt += 1) {
    removeFromWork(path, pageDir);
    try {
      writeFileSync(path, data, { flag: "wx", mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 2) throw error;
    }
  }
}

/**
 * Removes an entry an agent controls (in `work/` or a page's provider home) without walking it
 * in place: the entry itself (a link is moved as a link, a folder as a whole) is renamed into
 * `<trashParent>/.trash-<uuid>`, outside the agent's reach (the page sandbox sees only `work/`
 * and its provider home), and only then removed from there. A
 * recursive remove inside `work/` could be turned onto host files by an agent process swapping a
 * subfolder for a link while it runs.
 */
export function removeFromWork(path: string, trashParent: string): void {
  const trash = join(trashParent, `.trash-${randomUUID()}`);
  try {
    renameSync(path, trash);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  rmSync(trash, { recursive: true, force: true });
}

/**
 * Rebuilds `work/.agents/skills/` from the page's skill copies (`snapshotRoot/<name>/`, Kith's,
 * outside the sandbox) at the start of each session, so changes the agent made to its copy last
 * time are undone. The new folder is built in a folder Kith creates next to `work/` (out of the
 * agent's reach) with files created new (`wx`), then moved into place as `work/.agents` after
 * whatever the agent left there (a folder, a link, a file) was moved away without following it.
 * Kith owns `work/.agents`. Returns the names of the skills given, sorted.
 */
export function provisionWorkSkills(snapshotRoot: string, work: string): string[] {
  const pageDir = dirname(work);
  const agents = join(work, ".agents");
  const names = existsSync(snapshotRoot)
    ? readdirSync(snapshotRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];
  if (names.length === 0) {
    removeFromWork(agents, pageDir);
    return [];
  }
  const staging = join(pageDir, `.skills-${randomUUID()}`);
  mkdirSync(staging, { mode: 0o700 });
  try {
    const skills = join(staging, "skills");
    mkdirSync(skills, { mode: 0o700 });
    for (const name of names) copyNew(join(snapshotRoot, name), join(skills, name));
    for (let attempt = 0; ; attempt += 1) {
      removeFromWork(agents, pageDir);
      try {
        renameSync(staging, agents);
        return names;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR"].includes(code ?? "") || attempt >= 2)
          throw error;
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Copies Kith's folder `source` to the new folder `target`: folders and regular files only. */
function copyNew(source: string, target: string): void {
  mkdirSync(target, { mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) copyNew(from, to);
    else if (entry.isFile())
      writeFileSync(to, readFileSync(from), { flag: "wx", mode: lstatSync(from).mode & 0o777 });
  }
}
