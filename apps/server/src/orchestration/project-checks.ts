import type { VerificationCommand } from "@kith/contracts";

/** The project's checks Kith runs on task work: enabled and required. */
export function taskChecks(commands: VerificationCommand[]): VerificationCommand[] {
  return commands.filter((command) => command.enabled !== false && command.required);
}

/** What a role is told about the project's checks: a writer runs them, a reader can't. */
export function projectChecksText(commands: VerificationCommand[], runs = true): string {
  const checks = taskChecks(commands);
  if (checks.length === 0)
    return runs
      ? "No test command is configured for this project. Before running tests, find how this project runs them (README, test files, pyproject.toml/package.json, CI config); don't install packages into the system Python or other system-wide tools."
      : "No test command is configured for this project.";
  const list = checks.map((check) => `\`${check.argv.join(" ")}\` (${check.name})`).join(", ");
  return runs
    ? `This project's checks: ${list}. Run them to verify your work; Kith also runs them when the work is done.`
    : `This project's checks: ${list}. Kith runs them after each accepted result and when the work is done.`;
}
