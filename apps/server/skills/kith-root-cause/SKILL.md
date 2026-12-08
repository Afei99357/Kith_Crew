---
name: kith-root-cause
description: Find the cause before fixing - read the error, reproduce it, trace it to where it starts, test one idea at a time, then fix with a test; no guess-and-patch. Use for any bug, failing test or unexpected behaviour in your step.
kith-roles: [worker]
---

# Find the cause first

Kith's rules and the task's instructions come first.

Adapted from Superpowers by Jesse Vincent (MIT): systematic-debugging. Licence in LICENSE.

## Before any fix

1. Read the whole error: message, stack trace, file and line.
2. Reproduce it with one command and keep that command. If it won't reproduce, gather more
   evidence (inputs, logs, versions) instead of guessing.
3. See what changed: `git diff` and `git log -p` of the files involved.
4. Trace the bad value back to where it starts. Compare with similar code that works and list
   every difference.

## Testing an idea

- Write it down: "X fails because Y".
- Test it with the smallest change or one added print. One change at a time.
- Wrong? Undo it and form a new idea from what you learned. Don't stack fixes.

## The fix

- Fix the cause, not the symptom, with a test that failed before (kith-test-first, if you have
  it). Run the reproduction again and quote its output.
- No "while I'm here" changes.

## After three failed fixes

Stop patching: the design may be wrong. Report outcome partial or failed with a blocker of kind
code: each idea you tested, what it showed, and what you think must change. The lead decides.

## Not a cause

"Probably timing", "add a retry", "raise the timeout", "catch and ignore", without evidence.
