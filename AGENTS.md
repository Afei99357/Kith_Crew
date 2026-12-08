# Agent Instructions

## Build, run and test

```bash
just setup        # first time: checks Git and Node, installs packages, builds, offers Chromium for page previews
just start        # runs Kith on http://127.0.0.1:8787 (installs changed packages, rebuilds changed screens)
npm run dev       # server and web app with reload, for development
just check        # before merging: npm run typecheck && npm run lint && npm test
```

- `npm run typecheck` checks the server and the web app; `npx tsc -b` does not check the web app.
- Tests that use real agent CLIs or a real sandbox are opt-in or skip themselves when the tool is
  missing; the default suite needs neither.
- `scripts/probe-agent-sandbox.mts` runs one agent CLI inside Kith's sandbox and prints what it
  asks for and what is refused: the first step when an agent works outside Kith but not inside.

## Layout

- `apps/server`: the Node server (HTTP API, orchestration of lead and worker agents, sandbox,
  adapters for each agent CLI, SQLite store).
- `apps/web`: the React web app.
- `packages/contracts`: types and schemas shared by server and web.
- `packages/adapter-contract`: the interface every agent adapter implements.
- `tests/`: the test suite (vitest).
- `docs/`: reference, design notes and plans, kept on this machine only: it is in `.gitignore`
  and never pushed. Write new specs and plans there; never `git add -f` them.

## Non-Interactive Shell Commands

**ALWAYS use non-interactive flags** with file operations to avoid hanging on confirmation prompts.

Shell commands like `cp`, `mv`, and `rm` may be aliased to include `-i` (interactive) mode on some systems, causing the agent to hang indefinitely waiting for y/n input.

**Use these forms instead:**
```bash
# Force overwrite without prompting
cp -f source dest           # NOT: cp source dest
mv -f source dest           # NOT: mv source dest
rm -f file                  # NOT: rm file

# For recursive operations
rm -rf directory            # NOT: rm -r directory
cp -rf source dest          # NOT: cp -r source dest
```

**Other commands that may prompt:**
- `scp` - use `-o BatchMode=yes` for non-interactive
- `ssh` - use `-o BatchMode=yes` to fail instead of prompting
- `apt-get` - use `-y` flag
- `brew` - use `HOMEBREW_NO_AUTO_UPDATE=1` env var

## Development Workflow (project convention)

- Do not make code changes directly on `main`. Keep the main checkout clean.
- Before editing, create an isolated Git worktree on a feature branch:

  ```bash
  git worktree add ../Kith_Harness.worktrees/<slug> -b agent/<slug> main
  cd ../Kith_Harness.worktrees/<slug>
  ```

- Do all edits, tests, builds, and commits inside that worktree.
- After quality gates pass, get approval before committing, merging, or pushing.
  Merge into `main` or open a pull request as requested.
- Remove the worktree after merging:

  ```bash
  git worktree remove ../Kith_Harness.worktrees/<slug>
  git branch -d agent/<slug>
  ```

- Read-only inspection and planning may be done on `main`; all file changes
  should happen in a worktree.
