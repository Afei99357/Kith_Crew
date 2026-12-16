import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface TestCommandSuggestion {
  /** Shell text shown to the user and stored as `bash -lc <command>`. */
  command: string;
  /** Why Kith suggests it, e.g. "Found test_temperature.py". */
  reason: string;
}

const SKIP = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build"]);

/** Find files matching `test` within a shallow, bounded walk of the project. A folder that is a
 * repository of its own (a client repository inside a folder of them) is not entered: its tests
 * need its own command, run in it. */
function findFiles(
  root: string,
  test: (name: string) => boolean,
  depth = 3,
  limit = 2000,
): string[] {
  const found: string[] = [];
  let seen = 0;
  const walk = (dir: string, level: number) => {
    if (level > depth || seen > limit) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (++seen > limit) return;
      if (SKIP.has(name)) continue;
      const path = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(path).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (!existsSync(join(path, ".git"))) walk(path, level + 1);
      } else if (test(name)) found.push(path.slice(root.length + 1));
    }
  };
  walk(root, 0);
  return found;
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * Suggest a test command from the project's files. This only suggests: nothing is stored
 * or run until the user accepts it.
 */
export function detectTestCommand(root: string): TestCommandSuggestion | null {
  const packageJson = join(root, "package.json");
  if (existsSync(packageJson)) {
    try {
      const script = (JSON.parse(read(packageJson)) as { scripts?: Record<string, string> }).scripts
        ?.test;
      if (script && !/no test specified/i.test(script))
        return { command: "npm test", reason: "Found a test script in package.json" };
    } catch {
      // Not valid JSON; fall through to other detectors.
    }
  }
  if (existsSync(join(root, "Cargo.toml")))
    return { command: "cargo test", reason: "Found Cargo.toml" };
  if (existsSync(join(root, "go.mod"))) return { command: "go test ./...", reason: "Found go.mod" };
  const pythonTests = findFiles(root, (name) => /^test_.*\.py$|_test\.py$/.test(name));
  if (pythonTests.length) {
    const config = ["pyproject.toml", "setup.cfg", "pytest.ini", "tox.ini", "requirements.txt"]
      .map((file) => read(join(root, file)))
      .join("\n");
    const pytest = existsSync(join(root, "pytest.ini")) || /\bpytest\b/.test(config);
    const prefixed = pythonTests.some((path) => /(?:^|\/)test_[^/]*\.py$/.test(path));
    return {
      command: pytest
        ? "python -m pytest"
        : prefixed
          ? "python -m unittest"
          : 'python -m unittest discover -p "*_test.py"',
      reason: `Found ${pythonTests[0]}${pythonTests.length > 1 ? ` and ${pythonTests.length - 1} more test files` : ""}`,
    };
  }
  return null;
}
