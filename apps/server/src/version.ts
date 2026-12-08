/**
 * Kith's version and how it was installed, from the root package.json: the repository's in a
 * clone, the package's own in the npm package (the same path from here in both layouts).
 */
import { readFileSync } from "node:fs";

const manifest = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
) as { version: string; private?: boolean };

export const KITH_VERSION: string = manifest.version;

/**
 * True when Kith runs from the npm package; false in a clone (whose manifest is private), which
 * is updated with Git.
 */
export const INSTALLED_FROM_NPM: boolean = manifest.private !== true;
