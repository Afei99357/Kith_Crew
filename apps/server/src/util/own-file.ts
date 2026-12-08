/**
 * Kith's own files named by path (a process to start, a module to load by URL). From source they
 * are `.ts` (Node strips the types); in the npm package they are compiled `.js`, because Node
 * strips no types under node_modules. So a file is named without its extension, and gets the
 * extension of the file that names it (plan 2026-12-07-npm-package.md).
 *
 * The sandbox and job hosts cannot import this (they run their `.ts` files directly, so a static
 * import would name the wrong file): each does the same in one line.
 */

/** ".ts" when `from` (an import.meta.url) is a source file, ".js" when it is compiled. */
export function ownExtension(from: string): ".ts" | ".js" {
  return new URL(from).pathname.endsWith(".ts") ? ".ts" : ".js";
}

/** The Kith file at `relative` (no extension) from `from` (an import.meta.url). */
export function ownFile(from: string, relative: string): URL {
  return new URL(`${relative}${ownExtension(from)}`, from);
}
