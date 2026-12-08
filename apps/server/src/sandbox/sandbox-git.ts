// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the generated Bash script uses shell expansions.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveExecutable } from "../util/process.js";
import type { SandboxPlaceholders } from "./placeholders.js";
import { shellQuote } from "./shell-quote.js";

/**
 * Keep the sandbox's Git view separate from the real index and the repository's ignore files.
 * With `sessionGit` (a writing session's own Git folder, see `orchestration/session-git.ts`), Git
 * run for the task's folder uses that folder (`GIT_DIR`), so the agent's commits never touch the
 * user's repository; Git in any other folder (a nested repository, a clone) is untouched.
 */
export function prepareSandboxGit(
  baseDir: string,
  repository: SandboxPlaceholders,
  hiddenFiles: string[],
  sessionGit?: string,
) {
  const excludes = path.join(baseDir, "git-exclude");
  writeFileSync(excludes, repository.excludes, { mode: 0o400 });
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: excludes,
  };
  const git = resolveExecutable("git");
  const specs = hiddenFiles
    .map((file) => path.relative(repository.topLevel, file))
    .filter(
      (file) =>
        file && file !== ".." && !file.startsWith(`..${path.sep}`) && !path.isAbsolute(file),
    )
    .map((file) => `:(exclude,top,literal)${file}`);
  if (!git || (!specs.length && !sessionGit)) return { env, executable: null, bin: null };

  const bin = path.join(baseDir, "git-bin");
  mkdirSync(bin, { mode: 0o700 });
  const executable = path.join(bin, "git");
  // These commands inspect the worktree. A masked path is excluded only in this repository.
  // Commands that operate on trees or the staged index alone keep showing their full results.
  const script = [
    "#!/bin/bash",
    `git=${shellQuote(git)}`,
    'original=("$@")',
    "global=()",
    "while (( $# )); do",
    '  case "$1" in',
    "    -C|-c|--git-dir|--work-tree|--namespace|--config-env)",
    '      (( $# >= 2 )) || exec "$git" "${original[@]}"',
    '      global+=("$1" "$2"); shift 2 ;;',
    "    -C?*|-c?*|--git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--no-pager|--paginate|-p|-P|--no-optional-locks)",
    '      global+=("$1"); shift ;;',
    "    *) break ;;",
    "  esac",
    "done",
    ...(sessionGit
      ? [
          // The task's folder: its Git is the session's own (clone and init make new repositories).
          'case "${1:-}" in',
          "  clone|init) ;;",
          "  *)",
          '    here=$("$git" "${global[@]}" rev-parse --show-toplevel 2>/dev/null) || here=',
          `    if [[ "$here" == ${shellQuote(repository.topLevel)} ]]; then`,
          `      export GIT_DIR=${shellQuote(sessionGit)} GIT_WORK_TREE=${shellQuote(repository.topLevel)}`,
          "    fi ;;",
          "esac",
        ]
      : []),
    ...(specs.length ? [] : ['exec "$git" "${original[@]}"']),
    'case "${1:-}" in',
    "  status|add|diff) ;;",
    '  *) exec "$git" "${original[@]}" ;;',
    "esac",
    'case "${GIT_LITERAL_PATHSPECS:-0}" in',
    '  1|true) exec "$git" "${original[@]}" ;;',
    "esac",
    "pathspec=",
    'for arg in "${@:2}"; do',
    '  if [[ "$pathspec" == after-separator ]]; then pathspec=yes; break; fi',
    '  case "$arg" in',
    '    --) [[ "$pathspec" == yes ]] && break; pathspec=after-separator ;;',
    "    --all|--update|--no-ignore-removal|--interactive|--patch) pathspec=yes ;;",
    '    --cached|--staged|--no-index|--pathspec-from-file|--pathspec-from-file=*) exec "$git" "${original[@]}" ;;',
    '    -[!-]*) [[ "$arg" =~ [Auip] ]] && pathspec=yes ;;',
    "    --*) ;;",
    "    *) pathspec=yes ;;",
    "  esac",
    "done",
    'if [[ "$1" == add && "$pathspec" != yes ]]; then exec "$git" "${original[@]}"; fi',
    'root=$("$git" "${global[@]}" rev-parse --show-toplevel 2>/dev/null) || exec "$git" "${original[@]}"',
    `if [[ "$root" != ${shellQuote(repository.topLevel)} ]]; then exec "$git" "\${original[@]}"; fi`,
    `exec "$git" "\${original[@]}" ${specs.map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
  writeFileSync(executable, script, { mode: 0o500 });
  return { env, executable, bin };
}
