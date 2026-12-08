---
name: kith-test-first
description: Test first for a step that adds behaviour or fixes a bug - write a failing test, watch it fail for the right reason, make the smallest change that passes, then tidy; never report done without the test run. Use when your step changes code.
kith-roles: [worker]
---

# Test first

Kith's rules and the task's instructions come first. If your step's details say how to test,
do that; this skill fills in how.

Adapted from Superpowers by Jesse Vincent (MIT): test-driven-development. Licence in LICENSE.

## The cycle

1. Write one test for the next piece of behaviour, named for what it shows ("rejects an empty
   file").
2. Run it. It must fail, and fail because the behaviour is missing, not from a typo or an
   import error. If it passes, it tests nothing new: change the test.
3. Make the smallest change that passes it. Nothing extra.
4. Run it and the tests around it. All pass.
5. Tidy names and repetition with the tests passing; run them again.

Repeat for the next piece of behaviour.

## Bug fixes

First a test that shows the bug: see it fail with the bug's symptom. Then fix, and see it pass.

## Good tests

- One behaviour each, checked through the code's real interface; real code over mocks.
- Never weaken, skip or delete a test to make it pass, and don't change the project's required
  checks.
- No test for files that only configure, generate or document; still run the project's checks.

## No test set-up in the project

Use what the project has. If it has nothing, check with a short script or command and quote
it. Don't add a test framework your step didn't ask for: say in your report what you ran
instead.

## In your report

checks: each test command with passed or failed. summary: the first failing run and the final
run, with their counts ("2 failed before the change; 14 passed, 0 failed after").
