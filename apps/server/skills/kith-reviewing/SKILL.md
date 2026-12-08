---
name: kith-reviewing
description: How to review a step's result in Kith - against the request, the step's details and the evidence, not the worker's own account; concrete fix notes; when to start over. Use whenever you answer review_result, assess_step, repair or propose_complete.
kith-roles: [lead]
---

# Reviewing a step's result

Kith's rules and the task's instructions come first. This skill refines how you review; Kith's
actions and formats stay as they are.

Adapted from Superpowers by Jesse Vincent (MIT): requesting-code-review and receiving-code-review.
Licence in LICENSE.

## What to check

1. The step's details and "Done when": was each thing produced?
2. The changes themselves: read the changed files, not only the summary. A change outside the
   step's scope needs a reason.
3. The evidence: each check the worker reports, with its output, and Kith's own check runs. A
   check named without output, or "should pass", is not evidence.
4. Each "not checked: <what> - <why>": is the reason real on this machine, and was everything
   that can be checked headlessly checked? An honest not-checked is not a reason to reject.

## review_result and assess_step

- Accept when the result does what the step asked and the evidence shows it. Taste is not a
  reason to reject.
- Reject with numbered, concrete fixes in reason: the file, what is wrong, what right looks like,
  and the check that will show it. Not "improve error handling" but "parse() in src/cli.py
  crashes on an empty file: return [] and add a test for it".
- Say which parts are right and must stay; the next attempt continues from this work.
- startOver: true only when the approach is wrong (wrong design, wrong files, the request
  misread), never for fixable mistakes.
- The result is what the worker saved as its work. Files it made but left out are listed
  apart: when one belongs to the work (a source file, a test), accept with include: [its path]
  rather than rejecting; leave caches, build output and logs out.

## repair

- reason is the next attempt's instructions: what failed (quote the error), the cause if the
  evidence shows it, what to change, and how to check it.
- Don't repeat an instruction that already failed: change the approach or ask the user.
- If the worker showed, with evidence from the code, that your earlier note was wrong, check it
  and say so instead of repeating the note.

## propose_complete

One entry per criterion. met only with evidence (a check run or a changed path that shows it);
unverified when nothing independent shows it, including what was reported "not checked"; unmet
when it is not done.
