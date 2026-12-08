// Builds the npm package `kith-crew` into build/package (plan 2026-12-07-npm-package.md).
//
// Kith runs its TypeScript directly from a clone. The package cannot: Node strips no types under
// node_modules. So the server and the two @kith packages are compiled to .js file for file
// (tsconfig.package.json), keeping the repository's layout, so every relative path in the code
// (the web app, the skills, the page libraries, the hosts' path into packages/contracts) holds.
//
//   node scripts/build-package.mjs              build (the web app too)
//   node scripts/build-package.mjs --skip-web   reuse apps/web/dist as it is
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = join(root, "build", "package");
const skipWeb = process.argv.includes("--skip-web");
const run = (command, args) =>
  execFileSync(command, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
const readJson = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));

/** Every file under `dir`. */
const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

rmSync(out, { recursive: true, force: true });

// 1. The web app.
if (!skipWeb) run("npm", ["run", "build", "-w", "apps/web"]);
if (!existsSync(join(root, "apps/web/dist/index.html")))
  throw new Error("apps/web/dist is missing: build the web app first (or drop --skip-web).");

// 2. The server and the @kith packages, file for file.
run("npx", ["tsc", "-p", "tsconfig.package.json"]);

// 3. "@kith/contracts" and "@kith/adapter-contract" become relative paths: they ship inside the
// package, not as packages of their own.
const INTERNAL = {
  "@kith/contracts": join(out, "packages/contracts/src/index.js"),
  "@kith/adapter-contract": join(out, "packages/adapter-contract/src/index.js"),
};
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(@kith\/[a-z-]+)\2/g;
for (const file of files(out).filter((path) => path.endsWith(".js"))) {
  const text = readFileSync(file, "utf8");
  const rewritten = text.replace(SPECIFIER, (_match, lead, quote, name) => {
    const target = INTERNAL[name];
    if (!target) throw new Error(`${relative(out, file)}: unknown internal package ${name}`);
    let path = relative(dirname(file), target).split("\\").join("/");
    if (!path.startsWith(".")) path = `./${path}`;
    return `${lead}${quote}${path}${quote}`;
  });
  if (rewritten !== text) writeFileSync(file, rewritten);
}
const left = files(out).filter(
  (path) =>
    path.endsWith(".js") &&
    /(\bfrom\s*|\bimport\s*\(\s*)["']@kith\//.test(readFileSync(path, "utf8")),
);
if (left.length)
  throw new Error(`@kith imports left in: ${left.map((p) => relative(out, p)).join(", ")}`);

// 4. What the server reads at run time, at the same paths as in a clone.
for (const path of ["apps/web/dist", "apps/server/skills", "apps/server/assets", "bin"])
  cpSync(join(root, path), join(out, path), { recursive: true });
for (const path of ["LICENSE", "README.md"]) cpSync(join(root, path), join(out, path));

// 5. The package's manifest: the server's run-time dependencies only.
const rootManifest = readJson("package.json");
const server = readJson("apps/server/package.json");
const contracts = readJson("packages/contracts/package.json");
const dependencies = Object.fromEntries(
  Object.entries({ ...contracts.dependencies, ...server.dependencies })
    .filter(([name]) => !name.startsWith("@kith/"))
    .sort(([a], [b]) => a.localeCompare(b)),
);
if (contracts.dependencies.zod !== server.dependencies.zod)
  throw new Error("The server and @kith/contracts ask for different zod versions.");
writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: "kith-crew",
      version: rootManifest.version,
      description:
        "Run Claude Code, Codex, OpenCode and other coding agents on your own machine, with a lead agent that plans, delegates and checks the work.",
      license: rootManifest.license,
      repository: { type: "git", url: "git+https://github.com/Afei99357/Kith_Crew.git" },
      homepage: "https://github.com/Afei99357/Kith_Crew#readme",
      bugs: "https://github.com/Afei99357/Kith_Crew/issues",
      type: "module",
      main: "apps/server/src/index.js",
      bin: { kithcrew: "bin/kithcrew.js" },
      engines: rootManifest.engines,
      os: ["linux", "darwin"],
      dependencies,
    },
    null,
    2,
  )}\n`,
);

console.log(`Built ${relative(root, out)}: kith-crew ${rootManifest.version}`);
