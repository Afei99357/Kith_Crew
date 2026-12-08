import { type Dirent, existsSync, readdirSync, realpathSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { DirectoryEntry, DirectoryListing } from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import type { HarnessConfig } from "../config.js";

export class FilesystemService {
  constructor(private readonly config: HarnessConfig) {}

  home(): string {
    return homedir();
  }

  projectsRoot(): string | null {
    if (!this.config.projectsRoot) return null;
    return existsSync(this.config.projectsRoot) ? this.config.projectsRoot : null;
  }

  defaultPath(): string {
    return this.projectsRoot() ?? this.home();
  }

  list(requested?: string | null): DirectoryListing {
    const candidate =
      requested && requested.trim().length > 0 ? requested.trim() : this.defaultPath();
    if (!isAbsolute(candidate)) {
      throw new HarnessError("INVALID_PROJECT_PATH", "Directory path must be absolute.", false, {
        path: candidate,
      });
    }
    if (!existsSync(candidate)) {
      throw new HarnessError(
        "INVALID_PROJECT_PATH",
        `Directory does not exist: ${candidate}`,
        false,
        {
          path: candidate,
        },
      );
    }
    let canonical: string;
    try {
      canonical = realpathSync(candidate);
    } catch {
      throw new HarnessError(
        "INVALID_PROJECT_PATH",
        `Cannot resolve directory: ${candidate}`,
        false,
        {
          path: candidate,
        },
      );
    }
    let info: Stats;
    try {
      info = statSync(canonical);
    } catch {
      throw new HarnessError("INVALID_PROJECT_PATH", `Cannot read directory: ${candidate}`, false, {
        path: candidate,
      });
    }
    if (!info.isDirectory()) {
      throw new HarnessError("INVALID_PROJECT_PATH", "Path is not a directory.", false, {
        path: canonical,
      });
    }
    let rawEntries: Dirent[];
    try {
      rawEntries = readdirSync(canonical, { withFileTypes: true });
    } catch {
      throw new HarnessError(
        "INVALID_PROJECT_PATH",
        `Permission denied reading directory: ${canonical}`,
        false,
        {
          path: canonical,
        },
      );
    }
    const entries: DirectoryEntry[] = [];
    const metadata = new Set([".git", ".hg", ".svn", ".jj"]);
    for (const entry of rawEntries) {
      if (metadata.has(entry.name)) continue;
      const entryPath = join(canonical, entry.name);
      let isDirectory = entry.isDirectory();
      const isSymlink = entry.isSymbolicLink();
      if (isSymlink) {
        try {
          isDirectory = statSync(entryPath).isDirectory();
        } catch {
          isDirectory = false;
        }
      }
      if (!isDirectory) continue;
      entries.push({ name: entry.name, path: entryPath, isSymlink });
    }
    entries.sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
    );
    const parent = dirname(canonical);
    return {
      path: canonical,
      parent: parent === canonical ? null : parent,
      home: this.home(),
      projectsRoot: this.projectsRoot(),
      entries,
    };
  }
}
