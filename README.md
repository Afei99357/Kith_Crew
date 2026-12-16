<div align="center">

# Kith Crew

**A local control room for coding agents. A lead agent plans the work, hands steps to Claude Code, Codex, OpenCode and pi, checks the results itself, and waits for your review before anything reaches your branch.**

[![npm version](https://img.shields.io/npm/v/kith-crew?color=cb3837&logo=npm)](https://www.npmjs.com/package/kith-crew)
[![Checks](https://github.com/Afei99357/Kith_Crew/actions/workflows/checks.yml/badge.svg)](https://github.com/Afei99357/Kith_Crew/actions/workflows/checks.yml)
[![License: FSL-1.1-MIT](https://img.shields.io/badge/license-FSL--1.1--MIT-blue)](https://github.com/Afei99357/Kith_Crew/blob/main/LICENSE)
![Node.js 22.18+](https://img.shields.io/badge/node-22.18%2B-339933?logo=node.js&logoColor=white)
![Linux](https://img.shields.io/badge/Linux-supported-2ea44f?logo=linux&logoColor=white)
![macOS](https://img.shields.io/badge/macOS-supported-2ea44f?logo=apple&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-not%20supported-lightgrey?logo=windows&logoColor=white)

[Quick start](#quick-start) · [Features](#feature-tour) · [How it works](#how-it-works) · [Security](#security-and-sandbox) · [Configuration](#configuration-and-data) · [FAQ](#faq) · [Troubleshooting](#troubleshooting) · [Issues](https://github.com/Afei99357/Kith_Crew/issues)

![A task's Plan & progress: two steps ran side by side on different agents, then Kith ran the checks](https://raw.githubusercontent.com/Afei99357/Kith_Crew/main/assets/readme/task-timeline.png)

</div>

## What is Kith Crew?

Kith Crew (on screen just **Kith**) is a web app that runs on your own machine and drives the
coding-agent CLIs you already have installed and signed in. You describe a piece of work. A
**lead agent** turns it into a plan of steps, hands the steps to **workers** (which can be
different agents from different providers), reviews each result, and checks the outcome against
your acceptance criteria. Each worker works in its own Git worktree, inside a sandbox, and
commits its own work.

Kith itself stays in charge of the facts. It runs your project's checks instead of trusting what
an agent says, keeps every agent within the limits you set, asks you plainly when an agent wants
something outside its sandbox, and changes your branch only when you click **Merge**. Kith also
makes **pages**: an agent writes a plan, report or explainer as a web page beside a chat, and you
comment on its parts until it is right.

### Why Kith Crew

A single agent in a terminal is good at one conversation. Kith adds what that does not give you:

- **Planning and delegation across providers.** One lead plans; workers from Claude Code, Codex,
  OpenCode and pi do the steps, each with the model you choose. Independent steps run at the
  same time.
- **Checks Kith runs itself.** Your check command runs after each accepted step and before
  review. An agent's claim that "tests pass" is recorded, not trusted.
- **A sandbox for every agent below Full access.** Agents write only in the task's folder and
  never see your keys or credential stores. A new website or a write elsewhere is one plain
  question.
- **Review before merge.** One screen with the changes, the check results and the lead's verdict
  per acceptance criterion. Nothing reaches your branch until you merge.
- **Many tasks at once, within limits.** Concurrency limits, a memory reserve, and a pause when a
  login hits its usage limit, so a day of tasks doesn't overrun your machine or your plan.
- **Local and private.** Kith listens on `127.0.0.1`, uses your existing CLI logins and never
  stores your API keys.

## Highlights

| | |
|---|---|
| **Lead and workers**<br>The lead plans, delegates, reviews each result and checks your acceptance criteria. | **Any mix of agents**<br>Claude Code, Codex, OpenCode and pi in one task, each with its own model. |
| **Checks Kith runs itself**<br>Your check command runs after each accepted step and before review. | **Agents commit their own work**<br>Kith takes their commits in and never adds a file nobody committed. |
| **Sandbox and plain questions**<br>Below Full access, every agent and check runs in Kith's sandbox. | **Review and merge**<br>Changes, checks and verdicts on one screen, with guided conflict resolution. |
| **Chat with a running task**<br>Ask questions or add requests while it works; pause, resume or stop. | **Lead questions**<br>When only you can decide, the lead asks with options instead of guessing. |
| **Pages**<br>An agent writes a page beside a chat; you comment on parts and compare versions. | **Workflows**<br>Run several tasks in order; each starts when the ones before it are merged. |
| **Helper agents**<br>Read-only helpers answer questions (survey the code, check a site) with sources. | **Long jobs**<br>Training runs and big builds outlive the agent's turn and a Kith restart. |
| **Limits that hold**<br>Work-session and per-account caps, a memory reserve, usage-limit pauses. | **Linear, Slack and Discord**<br>Import issues, and approve, allow or merge from a chat thread. |

## Quick start

### Prerequisites

| | Linux | macOS | Windows |
|---|---|---|---|
| **Node.js** | 22.18+ in the 22 line, or 23.6+ | 22.18+ in the 22 line, or 23.6+ | Not supported |
| **Git** (only for isolated tasks) | 2.38+ | 2.38+ (Apple's Git from older Command Line Tools is too old: `brew install git`) | |
| **Sandbox** | `bubblewrap`, `socat` and `ripgrep` | Built in (Seatbelt) | |
| **Agent CLI** | At least one, signed in | At least one, signed in (Claude Code also needs a sign-in token on macOS: see below) | |

Kith uses Node's built-in SQLite, and its helper processes need type stripping, which is on by
default from these Node versions. On an older Node, `kithcrew` says so and stops.

Kith checks each merge with `git merge-tree --write-tree`, which Git has had since 2.38. With an
older Git (or none), Kith says so at startup: isolated tasks need one, but a task in the project
folder runs no Git. Check yours with `git --version`.

Install the sandbox tools on Linux:

```bash
sudo apt install bubblewrap socat ripgrep      # Debian, Ubuntu
sudo pacman -S bubblewrap socat ripgrep        # Arch
sudo dnf install bubblewrap socat ripgrep      # Fedora
```

For the agent CLIs and how to sign in, see [Supported agents](#supported-agents).

### Install and run

```bash
npm install -g kith-crew
kithcrew
```

`kithcrew` starts Kith at **http://127.0.0.1:8787** and opens it in your browser. Stop it with
Ctrl+C.

### Your first task

1. **Settings → Providers**: turn on your agents and pick their default models.
2. **Projects → Add project**: import a Git repository, or create a new one.
3. **New task**: describe the work and click **Create** with **Start right away** ticked.

The lead inspects the request and proposes a plan; if **Ask me to approve any proposed work
plan** is on, it waits for your approval. Follow the task in its **Chat** and **Plan &
progress** tabs; when it is ready, open **Review** and merge.

### The `kithcrew` command

| Command | What it does |
|---|---|
| `kithcrew` | Start Kith and open it in your browser |
| `kithcrew --port <n>` | Use another port (default 8787; pages use the next one) |
| `kithcrew --data-dir <path>` | Keep Kith's data somewhere else (default `~/.local/share/kith-crew`) |
| `kithcrew --no-open` | Don't open the browser |
| `kithcrew install-chromium` | Add Chromium (about 100 MB) for page previews. Optional: Kith works without it |
| `kithcrew --version`, `kithcrew --help` | Print the version, or the help |

### Updating

Run `npm install -g kith-crew` again, then restart `kithcrew`. A restart pauses running tasks
(long jobs keep running); click **Resume lead** on each to continue. See
[Upgrading](#upgrading) for what happens to your data.

**Update notice.** When Kith runs from the npm package, it asks `registry.npmjs.org` for the
latest version number of `kith-crew` at most once a day, and nothing else. If there is a
newer one, it says so in the terminal and in **Settings → Diagnostics → Kith version**. It
never installs anything itself, and a failed check is silently ignored. Turn it off with the
checkbox in that panel, or start Kith with `KITH_NO_UPDATE_CHECK=1`. A copy run from a Git
clone never checks.

To run Kith from a clone of the repository instead, see
[Development and contributing](#development-and-contributing).

## How it works

```mermaid
flowchart LR
    A[New task] --> B[Lead plans the steps]
    B --> C{Approve plan?}
    C -->|you, or automatically| D[Workers run ready steps<br/>each in its own worktree<br/>and commit their work]
    D --> E[Lead reviews each result]
    E -->|rework| D
    E -->|accept| F[Kith takes the commits<br/>into the task and runs your checks]
    F --> G{All steps done?}
    G -->|no| D
    G -->|yes| H[Lead checks the<br/>acceptance criteria]
    H --> I[You review and merge]
```

### Who does what

| Role | What it does |
|---|---|
| **You** | Describe the work, approve the plan if you asked to, answer questions, review and merge. |
| **The lead** | Plans, answers you in Chat, reviews each worker's result (accept, or rework with notes) and judges the outcome against your acceptance criteria. Its planning and decision turns are read-only. It can also do a step itself. |
| **Workers** | Each does one step in its own Git worktree, with the task's goal, its acceptance criteria and the whole plan, and commits the files that belong to its step. |
| **Helper agents** | Read-only. Answer a question from the lead or a worker (survey the code, check a website) with sources and a confidence level. |
| **Kith** | Decides what runs next, enforces the limits and the sandbox, takes accepted commits in, runs your checks, asks you when something needs you, and records everything. |

The lead is only asked for judgement. Only facts block a task: failed checks, your limits, an
unsafe action. The lead's judgements are recorded and shown to you.

### The life of a task

1. **The lead inspects and plans.** It reads the request and the starting revision, then splits
   the work into steps. Steps with no dependency between them run at the same time. When only you
   can decide something, it asks you in the plan instead of guessing.
2. **You approve the plan**, if **Ask me to approve any proposed work plan** is on.
3. **Workers do the steps**, each in its own worktree, and commit their own work. Below Full
   access the commits go into a private Git folder for that session, so the agent writes nothing
   into your repository's `.git`. With **Delegate to worker agents** off, the lead does the steps
   itself, one at a time.
4. **The lead reviews each result.** A rework continues from the work so far: the same agent keeps
   its folder and conversation, with the lead's notes.
5. **Kith checks.** When the lead accepts a step, Kith takes its commits in (only commits that
   start where the step started, and only after checking protected files), then runs your check
   command. Kith never adds a new file that nobody committed.
6. **The lead checks the acceptance criteria**, and the task moves to review.
7. **You review and merge.** Your branch changes only when you click **Merge**.

If the request is already satisfied, the lead says so. Kith runs the configured checks and shows
the evidence in **Review**, where you can **Close with no changes** or ask for more work.

If the request only asks for information (what is in the project, how something works) and you
gave no acceptance criteria, the lead answers it in Chat on its first turn and the task is done
("Answered in Chat."): no plan, no worker, no review. Write again in the same Chat to ask for
more or for a change; the task reopens.

When something needs you (a permission, a new website, a stopped step, a plan to approve),
the task shows it under **Needs you** with the answer buttons:

![A Needs you question: the agent wants to reach example.com](https://raw.githubusercontent.com/Afei99357/Kith_Crew/main/assets/readme/needs-you.png)

## Feature tour

### Tasks

**New task** has three steps. Only the title and description are required; everything else
starts from the project's defaults.

- **Describe**: title, description, optional acceptance criteria, where the task works and its
  permission level.
- **How it runs**: lead agent, model and reasoning level, plan approval, workers
  (**Delegate to worker agents**), **Agent fallback**, helper agents, skills and limits.
- **Review**: a summary of everything before you click **Create**.

You can also fill the form from elsewhere: **Import from ▾ → Linear issue…** or
**Import from ▾ → Page…**.

![New task, How it runs: the lead agent, plan approval, and the worker agents the lead can assign steps to, each with its own model](https://raw.githubusercontent.com/Afei99357/Kith_Crew/main/assets/readme/new-task-how-it-runs.png)

**Where a task works:**

- **Worktree (recommended)**: its own Git worktree in Kith's data folder, starting from the
  branch or commit in **Starting from**. Your folder is untouched until you merge. The worktree
  holds only files Git tracks, so gitignored folders (for example `data/`) are not there.
- **Directly in my project folder**: edits your real files, gitignored data included, the way
  an agent CLI does on its own. Works in any folder: a Git repository, a folder without Git, or
  a folder holding several repositories (one per client, say). Agents may use Git there to look
  (status, diff, log) and commit only when the task asks. Kith keeps no copy of the folder and
  commits nothing: review lists what each repository in the folder reports and ends with
  **Done**; use Git there to see or undo the changes, or back the folder up first. Steps run one
  at a time in the folder.

An isolated workspace needs Git and a first commit; a project folder without them offers only
the project folder (Projects → its Repository panel can initialize Git; your files stay as they
are).

**Following a task:**

- **Chat** shows the lead's messages and live activity. Current workers and requests that need
  an answer stay above the message box; **View activity** shows a worker's commands, output and
  messages.
- **Plan & progress** shows each step, which agent did it, the checks Kith ran and what
  happened, oldest first. While the task is active, **Right now** says in one sentence what it is
  doing or waiting for, with the limits it is using.
- Whenever something waits, the task says why in plain words, for example
  *Waiting: account full* or *Waiting: usage limit until* a given time.
- **Pause** stops the agents and keeps everything; **Resume lead** continues the same
  conversation. Tasks, worktrees and pending requests survive a Kith restart.
- The permission level can change while a task runs, from the **Permissions** chip in its
  header. Running agents restart briefly in the new mode and continue the same conversation.

**Limits per task** (New task → How it runs): **Max retries** (default 15), **No-progress
rounds** (default 10) and **Agent work limit (minutes)** (default 240: time the agents spend
thinking, editing and running commands; background jobs and time waiting for you don't count).

### Chat with the lead, and lead questions

Write to the lead at any time: ask a question or ask for a change. Workers keep going while the
lead answers. If the lead is busy with a step, your message waits and the Chat shows it as queued
(**⏳ Queued · …**); the lead reads queued messages together, in order, at its next turn, and the
Chat shows **✓ Lead is reading this now**. A reply can come with an **Updated plan**, and a change
you asked for is marked done once the work for it is reviewed. Sending a message to a stopped task
resumes it.

When something only you can decide would change what gets built, the lead asks in its plan
instead of guessing. Each question shows as a card in the Chat headed **The lead asks**, with up
to four options (the suggested one preselected), a **Something else** box, a line saying what
waits for it (one step, some steps, or the whole plan) and an **Answer** button. Only the steps
that depend on the answer wait; the rest run. Approving a plan with open questions takes their
suggested answers.

![The lead proposes a plan: Approve plan or Request a revision, with the request as the lead read it](https://raw.githubusercontent.com/Afei99357/Kith_Crew/main/assets/readme/plan-approval.png)

### Review and merge

The **Review** tab shows the changes, Kith's check results and the lead's verdict per acceptance
criterion (met, not met, unverified, not assessed), with **Discard**, **Request changes** and
**Merge into** your branch.

- **What is in the change.** What the agents committed, plus edits to files Git already tracks.
- **Ready to merge** is checked when you open the review: whether your project folder has local
  changes and whether merging would conflict. Merge refuses before touching your project if it
  would conflict.
- **Resolve conflicts.** If other work reached your branch meanwhile, Kith brings it in and an
  agent combines both sides. You see each conflicting place side by side, what Kith knows for
  certain, and the agent's explanation, before you merge.
- **Left in the task's folder, not merged** lists new files that no agent committed. Click
  **Include** next to one that belongs to the work, and Kith commits it into the task; caches
  and generated files can stay out.
- **Files produced** lists what the agents made outside Git (reports, models, data), with sizes;
  Merge places the ticked ones into your project. A file that differs from yours is tagged
  *replaces your file* and is placed only if you tick it. Tool caches (`node_modules`, `.gradle`,
  `.cache`, …) are listed apart, unticked. After the merge you can tick more and click **Place
  selected** while the task's folder exists.

Old task folders are cleaned up for you: each project keeps its **last N worktrees** (default
10, set in the project's **Worktrees** tab or in **Settings → Resources**). Running and in-review
tasks, uncommitted changes and results not yet in your project are never removed.

### Pages

A **page** is one self-contained HTML file an agent writes for you: a plan, a report, a
comparison, a chart or data view, a diagram or an explainer. It opens beside its own Chat, where
you ask for changes or ask about it. A page is not a task: it has no worktree, no review and no
merge, and it never changes your project.

![A page beside its Chat: a comment on one step of the plan, with Add to list and Send now](https://raw.githubusercontent.com/Afei99357/Kith_Crew/main/assets/readme/page-comment.png)

- **Create.** **Pages → New page** (or **New page** on a project). Describe what you want;
  optionally pick a project, folders to read and files to attach (images, text, PDF); choose
  the agent and model; click **Create page →**. The agent may ask a question or two first; then
  the first version appears beside the Chat.
- **A starting look.** Kith picks each new page's accent colour family and background tone,
  away from the colours of your recent pages, so your pages don't all look alike. The agent
  designs the rest for the subject and the reader.
- **Comment on parts.** Select text in the page or click a labelled part (a table row, a chart,
  a diagram node) and click **✦ Ask Kith**. Write your comment, then **Send now**, or **Add to
  list** to collect several and send them together as one message.
- **Versions.** Every change is a new version (v1, v2, …) with a line saying what changed. Pick
  any version above the page; **Show changes since v<n-1>** compares a version's text with the
  one before, word by word.
- **Checked before saving.** Kith refuses a version that loads anything from the network, lacks
  the section ids and summary Kith needs, is larger than 10 MB, or contains what looks like a
  secret. The agent is told what failed and fixes it.
- **Libraries.** A page loads nothing from the network. It can use Kith's built-in copies of
  Chart.js, Mermaid, KaTeX and highlight.js. In **Settings → Pages → Libraries** you can add
  Plotly, D3, Vega-Lite or ECharts (Kith downloads a release at least 14 days old from the npm
  registry and checks it), or a library from a file. An agent can only ask for one; you add it.
- **Previews.** With Chromium installed (`kithcrew install-chromium`), the agent can look at its
  page at phone and desktop widths before you see it, Kith refuses a page that scrolls sideways or
  has a script error, and the Pages list shows a picture of each page. Without Chromium those
  checks are skipped and cards show a text preview.
- **Websites and folders.** In **⚙ Page settings** you choose whether the page's agent may open
  websites (**Ask each new site** by default, **No websites**, or **Allow any site**) and which
  folders it reads. It never writes your folders, and it always runs in Kith's sandbox, whatever
  the project's permission level.
- **Download.** **Download ▾ → PDF · for sharing**, or **Interactive HTML**. The HTML runs
  scripts an agent wrote, outside Kith's protections: share it only with people who trust you.
- **Hand off to a task.** **Work on this →** opens New task filled from the page: title,
  description, acceptance criteria and the sections you tick. The lead gets the page's text,
  marked as data, never its HTML. Later changes to the page can be sent to the running task with
  **Send the changes to the task**.
- **Pages from a task.** A task's agents can make pages too; they show in the task's **Pages**
  tab, and comments on them go to the task's Chat.

Pages can be made with Codex, Claude Code, OpenCode and pi. On macOS, pages made with Claude Code
are not tested yet (see [Platform support](#platform-support)).

### Workflows

A workflow runs several tasks in order. Each task starts as soon as every task it comes after is
**merged**, so later work always builds on earlier work; tasks with nothing to wait for run side
by side.

1. Create the tasks without starting them (untick **Start right away**), or import several Linear
   issues **As a workflow**, which fills **Runs after** from Linear's *blocked by* order.
2. Tune each task in its **Settings** tab before it starts.
3. **Workflows → New workflow**: add the tasks and choose what each one starts after. A task can
   wait for several; loops are refused.
4. **Start workflow.** Kith draws the order as a graph coloured by status.

If a task fails, stops or needs you, only the tasks after it wait, and the workflow page says so
in a sentence with a link to that task. **Pause** starts nothing new (running tasks finish);
**Resume** starts every task that is ready. A task in a workflow is started by the workflow, not
on its own.

### Helper agents

Helpers are read-only agents that answer a question and return a structured answer: the answer,
its sources (file paths or URLs) and a confidence level. The lead and its workers ask them; the
asker treats the answer as information to verify, not fact. A worker's helper answers are
attached to its report, so the lead sees what the step was based on.

- **Read-only at every level.** Helpers get only reading and searching tools; Kith refuses their
  edits and other commands.
- **Which agents.** Each helper is a row (provider, model, reasoning). Rows are in order of
  preference, so put the cheapest first. Set the project default in **Project → Agents → Helper
  agents**, and change it per task in How it runs. A switch turns helpers off.
- **Limits.** **Max helper agents** (default 4 at once per task), **Max helper steps** (default
  30 tool calls per question, then the helper is asked to wrap up) and **Helper hang limit**
  (default 20 minutes). Helpers' time counts toward the task's work limit.
- **On the task page**, the **Helpers** list shows each question, who asked, its status, a
  **Watch** link while it runs, and the answer with sources when done.

Each CLI's own sub-agent feature (Claude Code's Task tool, Codex multi-agent, and the like) is
switched off where the CLI allows it, because Kith manages delegation itself.

### Long jobs

Training runs, big builds and long downloads run as **Kith jobs**: an agent hands Kith a command
and ends its turn. The job runs in the task's sandbox with the task's permissions, keeps running
after the agent's turn ends and after a Kith restart, and Kith wakes the agent with the exit code
and the end of the log. You watch the output live in the task's **Jobs** list and can **Stop**
a job there. Kith checks in with the agent now and then, so a stuck job can be stopped and
started again.

### Skills

Skills are reusable how-to guides (`SKILL.md` folders) that agents read when the work matches.
Manage them on the **Skills** page (global) or a project's **Skills** tab, and pick them per task
in How it runs.

- A skill can be for some roles only: **Used by** in the editor (`kith-roles: [lead, worker,
  helper]` in `SKILL.md`). Without it, every agent gets it.
- Kith comes with built-in skills, adapted from Superpowers (MIT): `kith-planning` and
  `kith-reviewing` for the lead, `kith-test-first` and `kith-root-cause` for workers,
  `kith-prove-it` for both, `kith-research` for helpers, and `kith-pages`, a design guide for
  pages.
- To change a built-in skill, **Duplicate** it, edit the copy and untick the original.
- A task's agents read Kith's copies of its skills in Kith's data folder; Kith never adds skill
  copies, page drafts or other files of its own to your project folder. A project's own
  `.agents/skills/` is part of the project, as before.

### Integrations

<details>
<summary><b>Linear</b>: import issues as tasks, and report progress back</summary>

Connect a project to a Linear team in the project's **Integrations** tab. Then, in New task,
**Import from ▾ → Linear issue…** fills the form from one issue (title, description, acceptance
criteria), or creates several tasks from ticked issues, **As a workflow** (following Linear's
*blocked by* relations) or **As separate tasks**. An issue already linked to a task shows
**Already a Kith task**.

For each linked task, Kith comments on the issue when work starts, when it waits for you, when it
is ready for review and when it is merged, and can move the issue to Done on merge. Issue text is
treated as untrusted. The API key is stored encrypted and never shown to agents.
</details>

<details>
<summary><b>Slack and Discord</b>: answer Kith from a chat thread</summary>

Kith tells you in Slack or Discord when a task needs you, and you can act from there, for
example from your phone. Kith connects out, so nothing on your machine needs to be reachable from
the internet. Each task gets its own thread:

| When | Kith posts | You can |
|---|---|---|
| A plan waits for approval | The plan's steps | **Approve plan**, or reply to ask for changes |
| An agent asks permission | What it asks | **Allow once** · **Deny** |
| The lead asks a question | The question and its options | Reply with the answer |
| A task stopped | Why | Reply with a message; the task resumes |
| Work is ready for review | Summary and any warning | **Merge**, or **Resolve conflicts** if it would conflict |

Every message that needs an answer starts with what is asked (*Needs you: approve the plan*,
*permission*, *review and merge*, …) and mentions the people you allowed, so you are notified
even inside threads. Only the people you list, in your chosen channel, can act; every button is
checked against the task's current state, and Merge has the same checks as in Kith. Bot tokens
are stored encrypted and never shown to agents.

**Set up** in **Settings → Integrations** (step-by-step guides in the app):

- **Discord:** create an application and bot in the Discord Developer Portal, turn on *Message
  Content Intent*, invite the bot to your server. Paste the bot token, the channel ID and your
  username.
- **Slack:** create an app from the manifest shown in Kith (Socket Mode), install it, and invite
  it to your channel. Paste the bot token (`xoxb-…`), the app-level token (`xapp-…`), the
  channel ID and your member ID.

Then **Save & connect** and **Send a test message**. Optionally set a **Kith address for links**
(for example a Tailscale address) so messages link straight to the task.
</details>

<details>
<summary><b>Webhooks</b>: one-way notifications to Slack or Discord</summary>

Set per project in its **Integrations** tab. Kith posts task events to a Slack or Discord webhook:
by default the ones that matter (needs your input, ready for review, failed, finished, closed with
no changes, changes kept), or all task events, or a list you choose. Webhook URLs are encrypted at
rest. To act from chat rather than just be told, use the two-way Slack or Discord connection
above.
</details>

### Limits, memory and usage limits

| Setting | Where | Default | What it limits |
|---|---|---|---|
| **Max concurrent work sessions** | Settings → Providers | 2 (1–16) | Lead implementation turns and workers running at once, across all tasks and providers |
| **Max agents per account** | Settings → Providers, on each provider's row | No limit (1–16) | Everything running on that login: leads, workers and helpers |
| **Max helper agents** | New task → How it runs | 4 (1–16) | Helper agents one task runs at once |
| **Memory to keep free** | Settings → Resources → Limits | 2048 MB | New agents wait while free memory is below it |

An agent starts only when every limit that applies has room; otherwise it waits in order and says
which limit it waits on.

- **Usage limits.** When a login reports that its usage limit is reached, Kith starts nothing new
  on that login until the reset time, or until you click **Resume now** in Settings → Providers.
  Other logins keep working, and the interrupted turn is retried without counting as a failure.
- **Agent fallback.** With **Switch agents when a login runs out** on (project default in
  **Project → Agents**, per task in How it runs), Kith hands the lead or a worker to the next
  agent in your order and keeps the same plan, messages and worktree.
- **Silent agents.** If a provider stops answering mid-turn for 5 minutes while no command runs,
  Kith resumes the same conversation once; if it goes silent again, the task stops and says so.
- **Usage page.** **Usage** in the sidebar shows the tokens and estimated API cost of work run
  through Kith, for the last 7 or 30 days or all time.

### Provider accounts

**Settings → Providers** shows which account each provider is signed in with (for example the
email and plan, or the logins OpenCode and pi have, tagged *stored login* or *API key*). Kith
checks each login by asking the CLI, so an expired login shows **Needs sign-in** with the sign-in
command and **Copy command**; that provider can't be used until you sign in and click **Check
again**.

## Supported agents

Kith drives the agent CLIs installed on your machine and uses **your own logins**: the ones the
CLI uses when you run it yourself (`~/.codex`, `~/.claude`, …). At Full access a task's CLI runs
in those folders. Below Full access Codex, Claude Code, OpenCode and pi run in a folder of
Kith's instead, with a read-only copy of your settings and add-ons and your login (linked, or
copied for pi and OpenCode's API keys): a task can't change your agents' settings, and its
sessions show in Kith, not in your CLI's own history. An OpenCode task on a model you signed in
to, or with no model chosen and none set in your OpenCode settings, still runs in your own
OpenCode folders. See [SECURITY.md](https://github.com/Afei99357/Kith_Crew/blob/main/SECURITY.md).

| Agent | Status | Sign in with | Runs in Kith's sandbox |
| --- | --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/settings) | Supported | `claude auth login` | Yes |
| [Codex](https://developers.openai.com/codex/cli/) | Supported | `codex login` | Yes |
| [OpenCode](https://opencode.ai) (1.x and 2.x) | Supported | `opencode auth login` | Yes |
| [pi](https://github.com/badlogic/pi-mono) | Supported | `pi`, then type `/login` and pick a provider | Yes |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli) | Preview | `copilot login` | No: Full access only |
| [Cursor CLI](https://cursor.com/docs/cli/reference/configuration) | Preview | `agent login` | No: Full access only |

*Preview* agents run through a generic adapter that is not verified end to end. Each CLI's own
sub-agents are switched off where the CLI allows it, because Kith manages delegation itself.
To use a specific binary, set `KITH_CODEX_EXECUTABLE`, `KITH_CLAUDE_EXECUTABLE`,
`KITH_OPENCODE_EXECUTABLE` or `KITH_PI_EXECUTABLE`.

## Security and sandbox

Kith is a **local, single-user tool** with no login of its own. It listens on `127.0.0.1` only,
and its API answers only Kith's own web app.

### Permission levels

Each project and task has a permission level. The level decides how often you are asked; below
Full access the same sandbox protects you at every level.

| | Ask before changes | Auto-approve in the task's folder | Full access |
| --- | --- | --- | --- |
| Reading and searching the task | Runs | Runs | Runs |
| Editing files in the task | **Asks** | Runs | Runs |
| Running commands (tests, builds) | **Asks** (except read-only ones) | Runs | Runs |
| A new website, writing outside the task | **Asks** | **Asks** | Runs (no sandbox) |
| Git hooks, agent settings and other protected files | Refused | Refused | Runs |
| Deleting `/`, your home or a system folder | Refused | Refused | Refused (best effort) |

Set the default per project (**Project → Settings → Agent permissions**) and per task (New task →
Describe). Kith uses each provider's own "ask" mode and passes its questions to you.

### What the sandbox does

Below Full access, every agent session and every check command runs inside Kith's sandbox
([`@anthropic-ai/sandbox-runtime`](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime):
bubblewrap on Linux, Seatbelt on macOS).

- **Writes:** only the task's folder, a private temp folder and the CLI's own state folder.
  `.git` internals and the CLI's settings stay read-only.
- **Reads:** by default agents read the rest of the computer except credential stores (SSH and
  GPG keys, cloud and package-registry credentials, password stores and keyrings, browser
  profiles, shell histories) and other agents' logins. Kith's data folder is hidden too. Turn on
  **Keep agents' reads to this project** in the project's settings to hide the rest of your home
  folder as well (toolchains and package caches stay readable).
- **Network:** an agent reaches its model service; the first other site asks you
  (**Always allow this site**, **Deny**, or **Allow all sites for this task**). Services on this
  computer and the local network (a database, a model server) are reachable unless you turn on
  **No local services**; Kith's own server and Docker's API never are. Behind a proxy
  (`HTTP_PROXY`, `HTTPS_PROXY` or `ALL_PROXY` set), Kith asks about each site instead and never
  opens the whole internet for a task.
- **Environment:** the CLI gets only basic variables plus its provider's own; tokens in Kith's
  environment (`GITHUB_TOKEN`, `AWS_*`, `HF_TOKEN`, …) never reach it.
- **Devices:** GPUs, USB devices, audio and cameras are available unless you turn on **No
  devices**; disks and input devices never are.
- **If the sandbox can't start**, Kith doesn't run the agent. It never falls back to running it
  unprotected.

<details>
<summary><b>Permission questions, saved rules and blocked steps</b></summary>

**Questions.** When an agent wants something outside the sandbox, the task shows one question.
For a folder to write (or a local service, when **No local services** is on), the answers are
**Allow once**, **For this task**, **Always for this project**, **Deny** and **Always deny**.
After **Deny**, the same agent session isn't asked about it again. A check command that needs a
new website asks the same way (*A check command wants to reach …*). Some places are never opened,
whatever you answer: your home folder itself, system folders, `~/.ssh`, `~/.gnupg`, shell
start-up files, your agent CLI folders, Kith's data folder and `.git` internals.

**Saved rules.** "Always…" answers are saved per project. **Project → Settings** lists them under
the permission rules (sites, folders and secret files, allowed or denied); remove or add one
there. A deny rule wins over an allow rule. Full access ignores them.

**Protected files.** Below Full access agents can't write files that make Git or an agent run
code: `.git/hooks`, Git config, `.gitattributes`, `.mcp.json`, `.envrc`, `opencode.json`, and
anything in `.claude/`, `.opencode/`, `.codex/` or `.pi/`. Before Kith commits or merges, it
compares the work with the task's start; if a protected file was created or changed, the task
stops and asks (**Approve** keeps it, **Discard** reverts it).

**Secret files.** `.env`, `*.pem`, `*.key`, `credentials.json` and similar can be hidden per
project with **Hide secret files from agents** (off by default). Reading one is then a question
with **Allow once**, **For this task** or **Always for this project**.

**Git hooks and checks.** Kith's own commits and merges skip Git hooks (they can contain
agent-written code), unless the task and every agent session of it ran at Full access. Check
commands run in the sandbox with the workspace writable; point tool caches inside the project
(for example `npm_config_cache=.npm-cache`) or use Full access.

**Blocked steps.** A step that can't go on for a reason other than its code (a permission, a
missing tool, credentials, a service) stops without using retries and shows the reason, with
buttons such as **Allow for this task**, **Always for this project**, **Continue without it**,
or **Check again** once you have installed a missing tool.
</details>

### Honest limits

- **Your code goes to the AI provider.** Whatever the agents read is sent to the model.
- **Full access has no sandbox.** No protected files, no questions; the guard against deleting
  your system or home folder is best effort.
- **Reads are broad by default.** Below Full access agents can read most of your computer outside
  the credential stores; use **Keep agents' reads to this project** for a narrower view.
- **What Git can show.** `.git/config` stays readable, so a token in a remote URL is visible, and
  a secret ever committed can be read back through `git log -p`.
- **Prompt injection.** A hostile repository or website can try to steer an agent. Don't run
  untrusted repositories at Full access.

More in [SECURITY.md](https://github.com/Afei99357/Kith_Crew/blob/main/SECURITY.md), including how
to report a vulnerability.

## Configuration and data

Most settings live in the app: **Settings** for providers, integrations, resources and pages,
and each project's settings for its agents, permissions, checks and worktrees.

<details>
<summary><b>Environment variables</b></summary>

| Variable | Default | What it does |
|---|---|---|
| `KITH_PORT` | `8787` | Port for the web app (`kithcrew --port`) |
| `KITH_PAGES_PORT` | `KITH_PORT` + 1 | Port pages are served from. It must differ from `KITH_PORT`: pages get an origin of their own |
| `KITH_HOST` | `127.0.0.1` | Address to listen on. Keep it local: Kith has no login |
| `KITH_DATA_DIR` | `~/.local/share/kith-crew` (or `$XDG_DATA_HOME/kith-crew`) | Where Kith keeps its database, logs, pages and task folders (`kithcrew --data-dir`) |
| `KITH_PROJECTS_ROOT` | unset | New projects Kith creates must be inside this folder |
| `KITH_MEMORY_RESERVE_MB` | `2048` | Free memory to keep before starting new agents (also in Settings → Resources) |
| `KITH_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `KITH_CODEX_EXECUTABLE`, `KITH_CLAUDE_EXECUTABLE`, `KITH_OPENCODE_EXECUTABLE`, `KITH_PI_EXECUTABLE` | found on `PATH` | Use a specific agent binary |
| `KITH_ALLOWED_ORIGINS` | unset | Extra browser origins allowed to call the API, comma-separated |
| `KITH_PAGE_RENDERER` | unset | `off` turns off page previews even when Chromium is installed |
| `KITH_EVENT_RETENTION` | `20000` | How many recent live events Kith keeps |
| `KITH_NO_UPDATE_CHECK` | unset | `1` turns off the daily update check |

</details>

### Running on a remote machine

Run Kith where your repositories are and open it through an SSH tunnel. Forward both Kith's port
and the pages port, to the same local numbers:

```bash
# on the remote machine
tmux new -s kith 'kithcrew --no-open'

# on your computer
ssh -L 8787:localhost:8787 -L 8788:localhost:8788 you@remote-machine
```

Then open **http://localhost:8787**. Open Kith on `localhost` or `127.0.0.1`, not `[::1]`. If
you must use different local ports, add Kith's local origin to `KITH_ALLOWED_ORIGINS`; pages will
not show in that case. Never expose the ports: anyone who can reach Kith can run agents on that
machine.

### Where your data lives

```text
~/.local/share/kith-crew/        (or --data-dir / KITH_DATA_DIR)
├── kith-crew.sqlite   projects, tasks, pages, history and settings (secrets encrypted)
├── agent-homes/       the agents' own folders for tasks below Full access
├── logs/
├── pages/             one folder per page: its versions, attachments and the agent's work folder
├── page-homes/        each page session's own provider home
├── page-libs/         page libraries you added
├── skills/            your skills
├── task-skills/       copies of a task's skills its agents read (removed when the task ends)
├── task-page-skills/  copies of the page skills for a task's pages (removed when it ends)
├── task-page-drafts/  pages a task's agents write before submitting them (removed when it ends)
├── task-snapshots/    snapshots for tasks that work directly in your project folder
└── worktrees/         one folder per task and per worker
```

Nothing here is part of your repositories. To start over, stop Kith and remove that folder.

### Task history and retention

A task's history (what the lead decided, plan revisions, helper questions, messages, permission
changes) is kept in the database and is not trimmed. The live event stream is: Kith keeps the most
recent `KITH_EVENT_RETENTION` events (default 20,000), trimming at start and every few minutes. A
browser that reconnects catches up from the stored history, so nothing is lost. Old task folders
are cleaned up as described in [Review and merge](#review-and-merge).

### Upgrading

Kith only loads its code when it starts, so restart it after an update. Restarting stops agents
that are working; tasks, worktrees and pending requests are kept, and paused tasks continue with
**Resume lead**. Update when no task is running if you can.

When a new version changes the database format, Kith first copies the database to
`kith-crew.sqlite.bak-<time>` next to it, then migrates once at startup, before serving anything.
A migration that finds data it can't carry over rolls back and Kith does not start, so your data
stays as it was.

## Platform support

| | Status | Tested with |
|---|---|---|
| **Linux** | **Fully supported** | CachyOS (Arch-based), kernel 7.3, x86_64, Node.js 24.21, Git 2.56, bubblewrap 0.13, socat 1.8, ripgrep 16.0. The npm package was tested here too: packed, installed and started. |
| **macOS** | **Supported** | macOS 27.2 on Apple Silicon, Node.js 24.2, Git 2.56 (Homebrew). The full test suite passes. The npm package was installed and started, and Codex 0.172 ran a task end to end in the sandbox: plan, approval, permission questions, its commit, review. Claude Code 2.1.332 ran a task the same way. **Claude Code on macOS needs a sign-in token, once:** it keeps its login in the Keychain, which Kith's sandbox keeps closed to agents, so Kith's agents sign in with a token instead. Run `claude setup-token` in Terminal and paste the token it prints into Settings → Providers → Claude Code. Kith keeps it encrypted in its data folder; it lasts about a year, and your own Claude Code login is never read or changed. Sessions signed in this way can't use Remote Control or claude.ai connectors. OpenCode 2.4.6 ran a task the same way, **less isolated than other agents on macOS:** it runs its own local server, which macOS's sandbox can only allow by letting its agents reach every program on this computer, Kith's own server included (see [SECURITY.md](SECURITY.md)); its provider card warns about it. pi 1.8.0 ran a task the same way. Each agent's task was merged, and each made a page and revised it. |
| **Windows** | **Not supported** | See below. |

| Agent CLI | Tested version |
|---|---|
| Codex | 0.171 (Linux), 0.172 (macOS) |
| Claude Code | 2.1.331 (Linux), 2.1.332 (macOS) |
| OpenCode | 2.4.1 (Linux), 2.4.6 (macOS); 1.19.x also supported |
| pi | 1.5.0 (Linux), 1.8.0 (macOS) |

<!-- VERIFY: these versions come from the local provider-compatibility notes. The Linux test machine now has Codex 0.172.0 and Claude Code 2.1.337 installed; confirm which versions the last full run used. -->

**Why not Windows?** Kith's sandbox uses the operating system's own isolation: bubblewrap on
Linux and Seatbelt on macOS. Windows has neither, and Kith never runs an agent unprotected when
the sandbox can't start, so only *Full access* could work there. Paths, process groups and the
agent CLIs' own behaviour on Windows are also untested. WSL 2 with a Linux distribution is the
closest option, but it is untested too.

## FAQ

<details>
<summary><b>Does Kith cost anything? Who pays for the models?</b></summary>

Kith is free to use (license: FSL-1.1-MIT, see [License](#license)). The models are paid for the way you already pay for them: Kith runs
your own agent CLIs with your own logins, so work counts against your provider plans or API keys.
**Usage** in the sidebar shows the tokens and estimated API cost of work run through Kith. To keep
costs down, choose cheaper models for workers and helpers, and set **Max agents per account**.
</details>

<details>
<summary><b>Is my code sent anywhere?</b></summary>

Your code and whatever the agents read go to the AI providers those agents use, exactly as when
you run the CLIs yourself. Kith itself contacts the network only for the optional daily version
check against `registry.npmjs.org` (npm package only), a page library you add in Settings,
Chromium when you run `kithcrew install-chromium`, and the Linear, Slack, Discord or webhook
connections you set up.
</details>

<details>
<summary><b>Can I use it without the sandbox?</b></summary>

Yes: set a task or project to **Full access**. Agents then run with no sandbox, no protected files
and no questions, as they would in your terminal. Kith still refuses commands that would delete
your whole system or home folder. GitHub Copilot CLI and Cursor CLI run only at Full access.
</details>

<details>
<summary><b>Does Kith work on Windows?</b></summary>

No. See [Platform support](#platform-support).
</details>

<details>
<summary><b>Can several people share one Kith?</b></summary>

No. Kith is a single-user, local tool with no login: anyone who can reach its port can run
agents as you. Each person runs their own Kith.
</details>

<details>
<summary><b>Can I run it on a server?</b></summary>

Yes, on a machine you reach over SSH. Keep Kith on `127.0.0.1` and open it through an SSH tunnel
for both ports; see [Running on a remote machine](#running-on-a-remote-machine).
</details>

<details>
<summary><b>Does Kith store my API keys?</b></summary>

No. Agents sign in with their own CLIs, and Kith uses those logins in place. The Linear API key
and the Slack, Discord and webhook secrets you enter are stored encrypted in Kith's database and
never shown to agents.
</details>

## Troubleshooting

<details>
<summary><b>"Kith needs Node.js 22.18 or newer (or 23.6 or newer)"</b></summary>

Your Node.js is too old. Install a newer one from https://nodejs.org (or with your version
manager), then run `kithcrew` again.
</details>

<details>
<summary><b>"Kith needs Git 2.38 or newer"</b></summary>

Your Git is too old (or missing). Kith checks each merge before making it with
`git merge-tree --write-tree`, which older Git doesn't have. On macOS, Apple's Git from older
Command Line Tools is often 2.33 or so: run `brew install git` (Homebrew), or install the
Command Line Tools update that `softwareupdate --list` shows. On Linux, install a newer Git from
your distribution's packages. Then check with `git --version` in a new terminal and start Kith
again.
</details>

<details>
<summary><b>"Kith couldn't start its sandbox: bubblewrap is missing"</b></summary>

Install bubblewrap, socat and ripgrep (`sudo apt install bubblewrap socat ripgrep`, or your distribution's
equivalent), then start the task again. Or set the task to *Full access*, which runs without a
sandbox.
</details>

<details>
<summary><b>"Chromium is not available" in Settings → Pages</b></summary>

Nothing is wrong: Chromium is optional. Without it Kith works normally and only page previews
are off: agents don't look at their pages before you see them, the layout checks are skipped,
and page cards show a text preview instead of a picture.

To turn previews on, run `kithcrew install-chromium` (about 100 MB). If Chromium still can't
start, a system library may be missing or your system restricts user namespaces; on Debian or
Ubuntu, `sudo npx playwright-core install-deps chromium` adds the missing libraries.
**Settings → Pages → Page previews** shows the current state.
</details>

<details>
<summary><b>"This Codex version can't be made to ask before each change"</b></summary>

Newer Codex versions dropped the approval mode Kith uses for *Ask before changes*. Set the task
to *Auto-approve in the task's folder* (still sandboxed) or *Full access*, or pick another agent
for that task.
</details>

<details>
<summary><b>A task says "Waiting for free memory"</b></summary>

Kith holds back new agents while free memory is below the reserve. Free some memory, or lower
**Memory to keep free** in **Settings → Resources → Limits**. Waiting agents start by themselves.
</details>

<details>
<summary><b>A task is waiting for a work session or an account</b></summary>

Other work is using the slots. Raise **Max concurrent work sessions** or the provider's **Max
agents per account** in **Settings → Providers**, or wait: the task starts by itself when a slot
frees up.
</details>

<details>
<summary><b>A task is paused after Kith restarted</b></summary>

By design, a restart pauses tasks that were running. Long jobs keep running. Click **Resume
lead** to continue the same conversation.
</details>

<details>
<summary><b>An agent says it is not signed in</b></summary>

Kith uses each CLI's own login. Sign in with the command in [Supported agents](#supported-agents)
in a normal terminal, then click **Refresh integrations** in Settings.
</details>

<details>
<summary><b>A check command fails writing to a cache folder</b></summary>

Check commands run in the sandbox and can't write tool caches outside the workspace (`~/.npm`,
`~/.cache/pip`, …). Point the cache inside the project, for example `npm_config_cache=.npm-cache`
or `PIP_CACHE_DIR=.pip-cache`, or use Full access.
</details>

<details>
<summary><b>Port 8787 is already in use</b></summary>

Start Kith on another port: `kithcrew --port 8790` (pages then use 8791).
</details>

<details>
<summary><b>Pages don't show when I open Kith remotely</b></summary>

Forward both ports to the same local numbers (`-L 8787:localhost:8787 -L 8788:localhost:8788`)
and open Kith on `localhost` or `127.0.0.1`, not `[::1]`.
</details>

## Development and contributing

To run Kith from a clone you need the same as above, and optionally
[`just`](https://github.com/casey/just) for the short commands (plain `npm` works too):

```bash
git clone https://github.com/Afei99357/Kith_Crew.git kith-crew && cd kith-crew
just setup      # checks Git and Node.js versions, installs packages, builds, offers Chromium   (or: ./scripts/install.sh)
just start      # starts Kith and opens it in your browser                              (or: npm start)
```

To update a clone: `git pull`, then `just start`. It installs changed packages and rebuilds the
web app when needed; if it still fails, run `just setup`. On another port:
`KITH_PORT=8790 just start`.

```bash
just            # list the commands
just check      # type check, lint and tests: run before merging
npm run dev     # server + Vite dev server with hot reload (http://127.0.0.1:5173)
```

The default test suite needs no real agent CLI or sandbox; tests that use them are opt-in or skip
themselves when the tool is missing.

```text
apps/
  server/            Node.js server: HTTP API, the lead and worker engine, sandbox,
                     an adapter for each agent CLI, review and merge, integrations, SQLite
  web/               React + Vite web app
packages/
  contracts/         types and schemas shared by server and web
  adapter-contract/  the interface every agent adapter implements
tests/               Vitest suites
scripts/             install, start and packaging helpers
```

Project layout and conventions for contributors (and coding agents) are in
[AGENTS.md](https://github.com/Afei99357/Kith_Crew/blob/main/AGENTS.md). Bugs and ideas are
welcome in [Issues](https://github.com/Afei99357/Kith_Crew/issues).

### Contributors

Thanks to everyone who has helped shape Kith Crew:

- [Sean Gallagher](https://github.com/SeanTater) (@SeanTater): projects without Git
  ([#1](https://github.com/Afei99357/Kith_Crew/pull/1)), the start of tasks that work in any
  folder, including one holding a repository per client.

## Security

Please report security problems privately through the repository's
[Security tab](https://github.com/Afei99357/Kith_Crew/security), not in a public issue. See
[SECURITY.md](https://github.com/Afei99357/Kith_Crew/blob/main/SECURITY.md) for what Kith
protects and what it does not.

## License

Kith Crew is © 2026 Kith Platform LLC, under the
[Functional Source License 1.1, MIT Future](https://github.com/Afei99357/Kith_Crew/blob/main/LICENSE)
(FSL-1.1-MIT). In short:

- **Free to use, read and change**, for yourself, at work, for teaching and for research, and to
  share copies under the same license.
- **Not allowed:** offering Kith Crew, or something built from it, as a competing commercial
  product or service (for example selling a renamed copy, or hosting it for others).
- **Each version becomes MIT two years after it is released.**

The bundled skills adapted from Superpowers and the page libraries keep their own licenses,
listed beside them. The license text is the authority; this summary is not legal advice.
