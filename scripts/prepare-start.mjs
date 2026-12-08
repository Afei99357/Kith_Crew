// Before Kith starts: install its dependencies if they changed since the last install, and build
// the browser screens if their code changed since the last build. So `just start` after a
// `git pull` always runs the pulled code, and never waits for a needless install or build.
import { execSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const built = join(root, "apps/web/dist/index.html");
const inputs = ["apps/web/src", "apps/web/index.html", "apps/web/vite.config.ts", "packages"];

function newest(path) {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let latest = 0;
  for (const entry of readdirSync(path)) {
    if (entry === "node_modules" || entry === "dist") continue;
    latest = Math.max(latest, newest(join(path, entry)));
  }
  return latest;
}

// npm records what it last installed in node_modules/.package-lock.json; a newer project
// lockfile (a pull that added or changed a package) or no node_modules at all means install.
const lockfile = join(root, "package-lock.json");
const installed = join(root, "node_modules/.package-lock.json");
if (
  existsSync(lockfile) &&
  (!existsSync(installed) || statSync(lockfile).mtimeMs > statSync(installed).mtimeMs)
) {
  console.log("Kith's dependencies changed since the last install; installing them first…");
  execSync("npm install", { cwd: root, stdio: "inherit" });
}

const builtAt = existsSync(built) ? statSync(built).mtimeMs : 0;
const changed = inputs
  .map((input) => join(root, input))
  .some((input) => existsSync(input) && newest(input) > builtAt);
if (changed) {
  console.log("Kith's screens changed since the last build; building them first…");
  execSync("npm run build -w apps/web", { cwd: root, stdio: "inherit" });
}
