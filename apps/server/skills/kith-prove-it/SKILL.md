---
name: kith-prove-it
description: Prove it before you say it - run the real check after your last change and quote its output before any claim of done, fixed or passing; when something can't be checked here (no screen, login or hardware), check what can be checked headlessly and report the rest as "not checked" instead of stopping. Use before every report, and before you accept a result.
kith-roles: [lead, worker]
---

# Prove it before you say it

Kith's rules and the task's instructions come first. Never claim a check you did not run.

Adapted from Superpowers by Jesse Vincent (MIT): verification-before-completion. Licence in
LICENSE.

## Before "done", "fixed" or "passes"

1. Name the check that proves the claim: the test command, the build, running the program,
   opening the output.
2. Run it now, in full, after your last change.
3. Read the output: exit code, failures, warnings.
4. Report what it shows: in checks the command with passed or failed; in summary the key lines
   ("42 passed, 0 failed", "exit 0", "out.csv: 1,204 rows"). Never "should work" or "looks right".

| Claim | Needs | Not enough |
|---|---|---|
| Tests pass | this run, 0 failures | an earlier run |
| It builds | the build, exit 0 | the linter passing |
| Bug fixed | the original symptom gone | the code changed |
| Output made | the file, with its content checked | the script finished |

## When something can't be checked here

No screen, no login or key, no device: don't stop the step for it, and don't report blocked for
it alone.

- Check everything that can be checked headlessly: tests, the build, the program run from the
  command line, a headless browser or screenshot if one is installed, a request to a server you
  start, the files produced.
- Report each part you could not check as "not checked: <what> - <why>" in summary, and as a
  check with result "skipped".
- Report blocked only when the step's work itself can't be done without the missing thing, and
  say exactly what is missing in blockers.

## As the lead

Hold results to the same rule: a claim needs its output. Before you accept or propose
completion, look for the check and its output; without them the criterion is unverified.
