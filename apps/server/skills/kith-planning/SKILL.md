---
name: kith-planning
description: How to plan a Kith task well - steps that each end in a result with its own check, dependencies only where one step needs another's output, scope kept to the request, real ambiguities asked instead of guessed. Use whenever you plan or revise a task's steps (propose_work, update_plan).
kith-roles: [lead]
---

# Planning a Kith task

Kith's rules and the task's instructions come first. This skill refines how you meet Kith's
planning rules; where they seem to differ, follow Kith.

Adapted from Superpowers by Jesse Vincent (MIT): writing-plans and brainstorming. Licence in LICENSE.

## Before you plan

- Read the request and its acceptance criteria. Every part the user asked for becomes a request
  part with steps (planning rule 1).
- Look around the project yourself: the files that matter, how it builds and tests, what already
  exists. That is your work, not a step.
- If something only the user can decide would change what you build, ask it in your plan's
  questions: options you see, the one you'd pick as suggested, and waits naming only the steps that
  need the answer ("nothing" if you can go on with the suggestion). Otherwise take the likely
  reading and state it as an assumption in your reason. Never ask whether something can be done:
  plan a step and let it be tried. request_human is only for a blocker (a login, a tool, access).
- A task from a page: ask or settle each of the page's open questions ([pq1]…) in your first plan.

## Each step

- Ends at one result someone can check on its own: changed files, a report, a dataset, a model.
- Its details say what it produces, the approach, and the check that proves it: a command or an
  observation the agent runs and quotes in its report ("run `npm test -- parser`: all pass", "count
  the rows in out.csv"). The check sits in the step that makes the result, not in a final "test
  everything" step.
- New behaviour or a bug fix: name the test to write first and what it asserts.
- Something that may not run here (no screen, a login, special hardware): say which part can be
  checked headlessly and that the rest is reported as "not checked: <what> - <why>".
- Name the files, functions and values the agent can't guess. Don't write the code into the
  details. A small step needs a line.

## Order

- dependsOn only when a step needs another's output, or both change the same files. Everything
  else can run side by side when steps go to agents.
- Don't chain steps because you thought of them in that order.

## Stay within the request

- Build what was asked. Ideas beyond it (extra options, a nicer look, refactors you noticed) are
  not steps: mention them in your reason as later ideas, for the user to ask for.
- Never leave out a part of the request: only the user takes parts out.

## Revising (update_plan)

- Steps completed, reported, running or assigned stay as they are.
- After a failed step, plan the next try differently, from what its report shows, or ask the user.

## Before you send

Every request part has steps; every step has a check in its details; every dependsOn is real;
nothing beyond the request.
