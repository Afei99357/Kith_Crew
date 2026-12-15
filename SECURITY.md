# Security

Kith is a **local, single-user tool**. It runs AI coding agents on your own machine, under your
own user account, with your own provider logins. It is not a multi-user service and has no
login of its own: anyone who can reach its port can use it, so it answers only on this machine.

This page is the short version: what Kith protects, what it does not, and how to report a
problem.

## Reporting a vulnerability

Please report security problems privately, not in a public issue: open the repository's
**Security** tab and click **Report a vulnerability**
(https://github.com/Afei99357/Kith_Crew/security). Say what you found, how to reproduce it,
and which version of Kith (`kithcrew --version`) and which operating system you used.

## What Kith trusts

| Part | Trust |
|---|---|
| Repository content, prompts, files the agents read, web pages they open | **Untrusted.** Can carry prompt injection or harmful scripts. |
| Agent CLIs (Codex, Claude Code, OpenCode, pi, …) and the commands they run | Run as you. Kept inside Kith's sandbox below Full access. |
| Kith's server | The only authority for paths, processes, Git, permissions and answers. |
| Your provider logins | Owned by each provider's CLI. Below Full access a task's CLI runs in a folder of Kith's (see the sandbox below): Codex and Claude Code use a link to your login file; pi gets a copy of its login file, and OpenCode a copy of your API keys (never a sign-in), kept in Kith's data folder, which only you can read. Page sessions do the same in their own folders. On macOS the Claude Code sign-in token you paste (from `claude setup-token`) is kept in Kith's data folder, encrypted. It is a separate token, not your own Claude Code login, which Kith never reads. |

## The server

- **Local only.** Kith listens on `127.0.0.1` by default (`KITH_HOST`) and refuses requests
  whose `Host` header is not a local name. To use it from another computer, use an SSH tunnel;
  never expose the port.
- **Origin check.** The API answers browser requests only from Kith's own web app (and the
  origins you add with `KITH_ALLOWED_ORIGINS`). Another web app on this machine gets `403`.
- **Checked input.** Every request body is checked against a schema and limited in size.
- **No shell strings.** Git and the agent CLIs are started with argument lists, never through a
  shell.

## Secrets

- **Kith never stores API keys.** Agents sign in with their own CLI.
- Webhook URLs and secrets, and on macOS the Claude Code sign-in token you paste, are encrypted
  at rest (AES-256-GCM, with a key in Kith's data folder that only you can read). Kith never
  sends the token back to the browser, and gives it only to Claude Code sessions on your default
  login.
- Logs and check output have API keys and bearer tokens replaced by `[REDACTED]`.
- Agent output is shown as text, never as HTML, except in pages (below).

## Permission levels and the sandbox

Each project and task has a level: **Ask before changes**, **Auto-approve in the task's
folder**, or **Full access**. Below Full access every agent session and every check command
runs inside Kith's sandbox
([`@anthropic-ai/sandbox-runtime`](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime):
bubblewrap on Linux, Seatbelt on macOS). Inside it:

- **Files:** an agent writes only in the task's folder, a private temp folder and its CLI's own
  folder in Kith's data (below). By default it can read the rest of the computer except credential stores (SSH
  and GPG keys, cloud and package-registry credentials, keyrings, browser profiles, shell
  histories) and other agents' logins; Kith's data folder is hidden. A project's **Keep agents'
  reads to this project** setting hides the rest of your home folder too.
- **The agent's own folder:** a task's Codex, Claude Code, OpenCode or pi runs in a folder of
  Kith's (`agent-homes` in Kith's data folder), not in `~/.codex`, `~/.claude`, OpenCode's
  folders or `~/.pi/agent`, which a session can't write (only the login file, which the CLI
  refreshes). Before each session Kith copies in your settings, instructions, MCP servers and
  add-ons (skills, plugins, hooks, agents, …); the session can't change them, and a setting or
  add-on you don't have is an empty one, so nothing a session leaves behind is loaded by your own
  CLI or by a Full access session. The rest of that folder (the CLI's history, caches and the
  tools it downloads) is shared by all the sandboxed tasks of that login, in every project: what
  one task leaves there, a later one can use, inside its own sandbox. An OpenCode task keeps your
  own OpenCode folders, as before, when its model is one you signed in to (rather than added with
  an API key), as OpenCode would refresh that sign-in where Kith can't give it back, or when the
  agent has no model chosen and your OpenCode settings name no default model (OpenCode then picks
  one, maybe such a model): there a setting or add-on you don't have could be created by the
  session. The other agents (Cursor, Copilot, Antigravity) also keep their own
  folders.
- **Protected files** (Git hooks and config, `.envrc`, `.mcp.json`, agent settings such as
  `.claude/` or `opencode.json`) can't be written without your approval, and Kith checks them
  again before it commits or merges.
- **Secret files** (`.env`, keys, `credentials.json`, …) can be hidden per project; reading one
  is then a question.
- **Network:** an agent reaches its own model service and the sites you allowed. Any other site
  is a question. Services on this computer and the local network are reachable unless the
  project turns on **No local services**; Kith's own server and Docker's API never are. Behind a
  proxy on this machine, every site is asked about one by one.
- **OpenCode on macOS is the exception:** OpenCode 2 runs its own local server, and macOS's
  sandbox can only allow that by letting the session connect to every program listening on this
  computer. Its agents can therefore reach Kith's own server (and so answer their own questions
  or change settings) and other local services, whatever **No local services** says. Files and
  the internet stay limited. Its provider card says so; use it only for projects and models you
  trust. On Linux each session has its own network, so this does not apply there.
- **Environment:** the CLI gets only basic variables plus its provider's own; tokens in Kith's
  environment (`GITHUB_TOKEN`, `AWS_*`, …) never reach it.
- If the sandbox can't start, Kith doesn't run the agent. It never falls back to running it
  unprotected.

At **Full access** there is no sandbox, no protected files and no questions. Kith only refuses
commands that would delete your whole system or home folder.

GitHub Copilot CLI and Cursor CLI can't run in the sandbox yet, so Kith runs them only at Full
access.

## Git

- By default a task works in its own Git worktree in Kith's data folder. Your checkout changes
  only when you click **Merge**. A task that works directly in your project folder changes your
  files as it goes; Kith keeps no copy of the folder and commits nothing there, and the hooks,
  config and protected files of every repository in the folder stay read-only below Full access.
- Agents commit their own work. Below Full access each writing session commits into a private
  Git folder of its own, so an agent writes nothing into your repository's `.git`. Kith takes
  the commits in with a checked `git fetch`, accepts them only if they start where the session
  started, and checks protected files before the task's branch moves.
- Kith never adds a new file that nobody committed. Such files are listed in Review as **Left
  in the task's folder, not merged**, and go in only when you click **Include**.
- Kith never runs `reset --hard`, force-pushes, or deletes unmerged branches on its own.

## Pages

A page is HTML and scripts written by an agent, so Kith treats every page as possibly hostile:

- Pages are served from their own port (`KITH_PAGES_PORT`), a different origin from Kith's app,
  in a locked frame: they can't read Kith's window or storage, open pop-ups or submit forms.
- A page has no network: every load and request is blocked. Libraries come only from Kith's own
  list, pinned by hash, and only you can add one.
- Every version is checked before it is saved, including a scan for secrets.
- The page's agent always runs in the sandbox, whatever the project's level, in a provider home
  of its own, reading only the project and the folders you gave it.
- A task made from a page gets the page's text as data, never its HTML.
- A downloaded **Interactive HTML** file runs the agent's scripts outside Kith's frame. Share
  the PDF by default, and the HTML only with people who trust you.

## What Kith does not protect against

- **Your code goes to the AI provider.** Whatever the agents read is sent to the model.
- **Full access has no wall.** Commands are not checked before they run.
- **Prompt injection.** A hostile repository or website can try to steer an agent. Below Full
  access the sandbox limits what it can reach; don't run untrusted repositories at Full access.
- **What Git can show.** The repository's `.git/config` stays readable (Git needs it), so a
  token written into a remote URL is visible, and a secret ever committed can be read back
  through `git log -p`.
- **Your login files.** A CLI refreshes its login in place, so an agent steered by what it read
  could damage or replace its own provider's login file.
- **No login of its own.** Do not bind Kith to a public network interface.

## Known advisory

`npm audit` reports a high-severity advisory in zod older than 4.6.6
([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5): memory can be
exhausted while validating oversized constrained collections). Kith's own code uses zod 4.6.7,
which is not affected. The affected copy is zod 3.25.76, a dependency of
`@anthropic-ai/sandbox-runtime` 0.0.83, which has no fixed release yet. As far as we can tell
Kith does not reach the vulnerable path: that copy validates input only in sandbox-runtime's own
command-line tool and proxy mode, which Kith does not use; Kith calls its library directly with
a configuration it builds itself. We are tracking it and will update the dependency when a fix
is released.
