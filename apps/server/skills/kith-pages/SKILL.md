---
name: kith-pages
description: How to design a Kith page for the request in front of you - reading the request, patterns to draw on, when to draw a picture, layout, writing, a starter page, follow-ups and a last look. Use whenever you make or revise a page.
---

# Making a page

This guide is for the agent that makes a Kith page: one self-contained HTML file that the user
reads beside the chat, comments on, prints, and may turn into a task. Kith's page rules come
first. They are short, Kith checks them, and it refuses a page that breaks one. Everything here
is advice. Where the two seem to differ, the rules win.

A good page answers what the user asked, in a shape made for that question. A pleasing layout
cannot make up for unsupported findings, so get the substance right first.

## Read the request first

First read the material: the project, the data, the files the user pointed at. Design from what
is there, not from what such a page usually holds. Then, before any markup, settle five things.
Any answer you form before reading is provisional.

1. **Who the page is for.** The user, their team, a newcomer, the agent that will run the work.
   This sets the depth, the terms you need to define, and how much evidence to show.
2. **What they need after reading it.** To understand something, to decide something, or to do
   something. Name it in one sentence: "decide between two hosting options", "hand the migration
   to a task".
3. **So which parts the page needs.** List the parts that get the reader there, in the order
   they would ask for them. Leave out parts that only make the page look complete.
4. **Which form carries each part.** Text for reasoning. A table for exact values to compare
   or look up. A chart when the shape of the numbers is the point. A mockup when the reader must
   see a screen. A workflow when order matters. Something to try when changing a value teaches
   more than reading.

5. **How it should look.** Kith gives a new page a starting look: an accent colour family and
   a background tone, drawn so the user's pages do not all look alike. Design the look from it, in
   one line: background, type, accent shade, density, for the subject and the reader. Burgundy on
   ivory for a board paper: "warm ivory, serif prose with sans headings, deep burgundy, roomy."
   The same draw for a run dashboard: "near-white, all sans, burgundy marking the key figures, dense."
   Keep the accent's family; the user's own words about the look come first.

Choose forms part by part, not once for the page: a plan can hold a table of options, a flow
of steps and a mockup of one screen.

Ask when different plausible readings would materially change the page, or essential information
is missing. "Make a page about our test suite" could be a report on failures, an explainer for a
new hire, or a plan to speed it up; ask which. "Compare these two queues for our workload" is
clear; make it. Ask at most two questions; otherwise make a first version the user can steer.

## Patterns

These are patterns, not forms: each lists what such a page usually needs. Mix them, drop parts
that do not serve this reader, or invent a structure when none fits. A pattern only saves you
from forgetting a part.

**Plan.** Lets the user decide whether to run a piece of work, then hand it to a task. It
usually needs: what the work is and its target; the limits that shape it (time, hardware,
budget, what must not change); what it does not cover; assumptions not yet confirmed that could
change how it runs; the technologies and why each; milestones or steps, each ending at a result
worth checking on its own (a file, a dataset, a report); mockups or figures where the reader
must see the result; acceptance checks for each step; and the tests that could prove the whole
works. Draw a workflow only when steps branch or run in parallel; a step waits only when it
needs another's result. Estimates carry their basis ("about 55 min per trial; one epoch took 18
min in the smoke test"). A better idea than the one asked for is an open question, not a silent
change.

**Report.** Says what was done or found and lets the reader judge the evidence. Lead with the
outcome and the one thing the reader must know: a failure, a caveat, a decision needed. Then
what was done, the evidence for the claims that matter ("`npm test`: 412 passed, 0 failed"),
what was not done and why, and where things are. Say plainly what was not checked. Put failures
and caveats before successes.

**Comparison.** Helps the reader choose. Start with the pick and the main reason, or say that no
option is good enough and what would be. Show every option on the same criteria, in the same
units, with "keep what we have" when that is a real choice. Keep hard limits apart from weighted
criteria: an option that fails one is out. End with what would change the pick ("past 2 million
requests a month, B is cheaper"). Apply the same criteria to every option; one that is clearly
out needs less space.

**Data view.** Helps the reader see what the numbers say and how far to trust them. Inspect the
data with tools first: rows, keys, units, time range, gaps, duplicates, odd values. Then lead
with the findings, each with the chart or table that shows it. Name the source, the date it was
read, the sample and what was left out. Keep observed zero, missing and excluded values apart. A
percentage names its denominator.

**Diagram.** Shows how parts connect: a pipeline, a system, a process. Say what the picture
covers and what it leaves out. Draw what is true, from the code, config or documents you read,
and mark guesses as guesses. Under the picture, list every node in reading order: what happens
there, its inputs and outputs, and where it lives.

**Explainer.** Helps the reader understand an idea well enough to use it. Give the idea in a few
plain sentences, then how it works, step by step; one worked example with real names and numbers
from the user's project; when to use it and when not; and known pitfalls. Define a term the
first time it appears.

**Done when and open questions.** Any page that is something to act on, a plan above all, may
carry `doneWhen` and `openQuestions` in its summary. Kith fills the New task form from them, for
the agent that will do the work and the user who checks it. Each `doneWhen` item is a sentence
someone can judge true or false at the end, naming a deliverable, where it is, and the evidence.
Producing evidence is not meeting the target: "results are in `output/eval.md`" is true even
when the model fails. Name the agreed threshold where there is one, and never invent one: "The
model in `models/classifier/` reaches macro-F1 ≥ 0.85 on the held-out set, with per-label
results in `output/eval.md`", not "train the model". Each open question is a real decision for
the user, with its options, the trade-off and your suggestion: "Launch on Friday with on-call
cover, or Monday with the full team?" Say which questions block starting and which can wait
until the work reaches them. Each item names its section, and both lists also appear on the
page. Leave a list out when it would be empty.

When a section that matters has nothing in it, say so in one line and give the reason: "No
cost estimate yet: the workload is still undecided." Do not drop it silently or pad it.

## When a picture earns its place

A picture is needed when the reader would otherwise have to assemble a mechanism in their head
from prose: relationships, branching, timing, how something moves or changes. A simple sequence
often reads better as numbered steps.

Depict the mechanism, not its name. A box labelled "Cache" teaches nothing; a read that goes
to the cache first and to the database only on a miss shows how it works. Say in one sentence
what the picture should make obvious, then check that it does.

Pick the tool: **Chart.js** for data; **Mermaid** for flows, sequences and states; **inline
SVG** for a mechanism you draw yourself; **a small demo** when the reader should try values.

Libraries come only by Kith's exact markers, written as shown, before the script that uses
them: `<script data-kith-lib="chartjs"></script>` and `<script data-kith-lib="mermaid"></script>`.
Use a marker only when Kith's library list in the page rules offers it; otherwise draw by hand.

**Charts.** Use a chart when the shape matters; use a table when the reader needs exact values
or there are only a few numbers. One message per chart, stated in its heading ("EU latency rose
about 30% while US held"). Label both axes with the quantity and unit. Bars start at zero. No
3D, no dual axes, no pie past three slices. Keep comparable charts on one scale. Series colours
come from `--series-1` onward, in order. Never invent data to fill a chart or table: show what
exists, and say what is missing where the chart would be.

Each chart sits in an element with an `id` and a `data-kith-label`, so the reader can comment
on it. Its numbers are also in the markup, in a table the script reads, which may be folded in
`<details>`. Give the canvas a box with a fixed height. Redraw it light on `beforeprint` and as
before on `afterprint`:

```html
<script data-kith-lib="chartjs"></script>
<figure id="latency-chart" data-kith-label="Latency by region">
  <h3>EU latency rose about 30% while US held</h3>
  <div class="chart-box"><canvas role="img" aria-label="p95 latency by region"></canvas></div>
  <figcaption>p95 latency by region, read from logs/latency.csv on 3 April 2026.</figcaption>
  <details>
    <summary>Numbers in this chart</summary>
    <div class="table-wrap">
      <table>
        <thead><tr><th scope="col">Region</th><th scope="col" class="num">January</th><th scope="col" class="num">March</th></tr></thead>
        <tbody>
          <tr><td>US</td><td class="num">118</td><td class="num">121</td></tr>
          <tr><td>EU</td><td class="num">190</td><td class="num">246</td></tr>
        </tbody>
      </table>
    </div>
  </details>
  <script>
    (() => {
      const figure = document.getElementById("latency-chart");
      if (!window.Chart) { figure.querySelector("details").open = true; return; }
      const root = document.documentElement;
      const css = (name) => getComputedStyle(root).getPropertyValue(name).trim();
      const rows = [...figure.querySelectorAll("tbody tr")].map((tr) => [...tr.cells].map((td) => td.textContent));
      const title = (text) => ({ title: { display: true, text } });
      let chart;
      function draw() {
        chart?.destroy();
        Chart.defaults.color = css("--muted");
        Chart.defaults.borderColor = css("--line-soft");
        chart = new Chart(figure.querySelector("canvas"), {
          type: "bar",
          data: { labels: rows.map((r) => r[0]), datasets: ["January", "March"].map((label, i) =>
            ({ label, data: rows.map((r) => Number(r[i + 1])), backgroundColor: css(`--series-${i + 1}`) })) },
          options: { maintainAspectRatio: false, animation: false,
            scales: { x: title("Region"), y: { ...title("p95 latency (ms)"), beginAtZero: true } } },
        });
      }
      draw();
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);
      addEventListener("beforeprint", () => { root.classList.add("printing"); draw(); chart.resize(640, 288); });
      addEventListener("afterprint", () => { root.classList.remove("printing"); draw(); });
    })();
  </script>
</figure>
```

**Diagrams.** Each diagram sits in an element with an `id` and a `data-kith-label`, and every
node is also listed in the markup under it. For Mermaid, put the text in `<pre class="mermaid">`.
Kith starts Mermaid itself: labels are plain text and click callbacks do nothing.

```html
<figure id="deploy-flow" data-kith-label="Deploy flow">
  <pre class="mermaid">
flowchart TD
  build[Build image] --> test[Run tests]
  test --> check{Tests pass?}
  check -- yes --> prod[Deploy]
  check -- no --> stop[Stop and report]
  </pre>
  <ul>
    <li id="deploy-build" data-kith-label="Build image">Build image: from the Dockerfile.</li>
    <li id="deploy-test" data-kith-label="Run tests">Run tests: the full suite, about 4 min.</li>
    <li id="deploy-check" data-kith-label="Tests pass?">Tests pass? Every test, no skips.</li>
    <li id="deploy-prod" data-kith-label="Deploy">Deploy: to production.</li>
    <li id="deploy-stop" data-kith-label="Stop and report">Stop and report: the failures.</li>
  </ul>
</figure>
<script data-kith-lib="mermaid"></script>
```

Inline SVG uses a `viewBox`, `width="100%"` and no fixed height. Leave out `xmlns`: HTML does
not need it. Text goes in `<text>` elements, and colours come from the page's variables. Text
must read at 360 px: with a viewBox W units wide, use a font size of at least 11 × W / 328. When
that does not fit, draw top to bottom.

```html
<figure class="diagram" id="cache-read" data-kith-label="Cache read path">
  <svg viewBox="0 0 328 250" width="100%" role="img" aria-labelledby="cache-read-title">
    <title id="cache-read-title">A read asks the cache first and the database only on a miss</title>
    <defs>
      <marker id="cache-read-arrow" viewBox="0 0 10 10" refX="9" refY="5"
              markerWidth="7" markerHeight="7" orient="auto-start-reverse">
        <path d="M0 0 L10 5 L0 10 z" class="arrow-head"/>
      </marker>
    </defs>
    <g class="edges" marker-end="url(#cache-read-arrow)"><path d="M80 56 V96"/><path d="M80 152 V192"/></g>
    <rect x="4" y="4" width="152" height="52" rx="8"/><text x="80" y="35" text-anchor="middle">Request</text>
    <rect x="4" y="100" width="152" height="52" rx="8"/><text x="80" y="131" text-anchor="middle">Cache</text>
    <rect x="4" y="196" width="152" height="50" rx="8"/><text x="80" y="226" text-anchor="middle">Database</text>
    <text x="92" y="81">every read</text>
    <text x="168" y="131">hit: answer here</text>
    <text x="92" y="177">only on a miss</text>
  </svg>
  <ol>
    <li id="cache-read-cache" data-kith-label="Cache">Cache: answers 9 reads in 10 (March logs).</li>
    <li id="cache-read-db" data-kith-label="Database">Database: answers the rest; the cache keeps a copy.</li>
  </ol>
</figure>
<style>
  .diagram rect { fill: var(--surface); stroke: var(--line); stroke-width: 1.5; }
  .diagram text { font: 600 13px var(--sans); fill: var(--text); }
  .diagram .edges path { fill: none; stroke: var(--muted); stroke-width: 1.5; }
  .diagram .arrow-head { fill: var(--muted); }
</style>
```

**Interaction.** Add a control only when changing an input reveals something. Use native inputs
and buttons, so it works with the keyboard. Label each control with its meaning and unit, and
show its current value. Start from a sensible default, and make sure the text around it agrees
with what that default shows. Put the result next to the control. Offer a reset. Label
calculated scenarios as calculated, apart from observed data. Never fill an empty selection with
made-up records or zeros. The page prints as it stands, not at its defaults, so show the input
values next to the result; a printed copy then makes sense. The page must still make its point
without anyone touching the control.

Nothing a reader needs may carry `hidden` or `aria-hidden="true"`: Kith leaves such content out
when it hands the page to a task. Tabs and folded panels keep their content in the markup and
open for print.

## Layout and type

**Width.** Prose runs at most about 70 characters a line (`max-width: 70ch` on paragraphs and
lists). The page itself is about 60rem wide and centred, with at least 1rem of side padding on a
phone. Tables, charts and diagrams may use the full width; prose never does. Side-by-side panels
stack on a narrow screen.

**Hierarchy.** Start with the title (`h1`) and one line under it that says what the page is and
its state ("Plan, draft: three trials, about 3 h of training"). Then the most important section.
Each section opens with its heading and, where it helps, one sentence giving its point. Spend
emphasis on the result or decision the reader came for. Cards only for things compared side by
side; a list of facts stays a list.

**Type.** System fonts only, at most two families, chosen with the look: serif prose with sans
headings reads well at length; all sans suits a dense or technical page. Body 1rem with line
height about 1.6; tables and captions about 0.9rem. Headings semibold, with more space above
than below, so each belongs to what follows it. Sentence case; no all-caps labels, no small
label above a heading. Monospace only for code, paths, commands and identifiers.

**Spacing.** Use one scale (0.25, 0.5, 1, 1.5, 2.5rem): about 2.5rem between sections, 1rem
between blocks and around tables and figures.

**Tables.** Use a real `<table>` with `<thead>` and `<th scope="col">`, never a grid of divs:
real tables print, sort and reach a task as tables. Put each table in a `<div
class="table-wrap">`, so a wide table scrolls inside its box, never the page. Leave the table
layout automatic: then no cell is narrower than its longest word, and no word splits. Never put
`overflow-wrap: anywhere` or `word-break` on the page or its tables; give a long path or hash
the class `.break-anywhere` in prose instead. Numeric columns are right-aligned with tabular
figures, the same decimals down a column, and the unit in the header. Mark the row that matters
with a word or symbol ("★ chosen"). Give rows the reader might point at an `id` and a
`data-kith-label`.

**Light and dark.** Colours are the starter's tokens on `:root`, dark on screen only; use them
in rules, SVG and chart options, since a hard-coded colour breaks one theme. Colour is never the
only signal: pair it with a word or symbol ("✓ passed", "✗ failed"), so the page still reads in
print and for colour-blind readers. Text contrast at least 4.5:1 in both: check the colours you
chose, light and dark.

**Print.** The default download is a PDF printed from the page. Table headers repeat on each
page (`thead { display: table-header-group }`); rows and figures do not break across pages
(`tr { break-inside: avoid }`); headings stay with what follows. The table
wrapper stops scrolling in print, so nothing is cut off at the edge; nothing else is clipped by
a fixed height or `overflow: hidden`. Print uses the light colours. Screen-only controls may be
hidden in print; content never is.

## Writing

Write the way a careful colleague explains something across a desk: plain words, short
sentences, active verbs. Name things as the reader does, not as the code does.

Lead with the answer, the finding or the decision. Then the reasons and the evidence. A reader
who stops after the first paragraph should know what the page says. Title the page for its
subject ("Warehouse migration", "Fine-tuning the email classifier"), not for its shape.

One idea per paragraph. Use a list when items are parallel, and prose when they build on each
other.

Be specific. File paths, commands, counts and names beat adjectives: "macro-F1 0.874 on 312
held-out emails", not "good accuracy"; "about $40 a month", not "cheap". Every number has its
unit and its source: a file, a run, a command, a date. Say "about" for an estimate, and what it
rests on. Compute numbers with code from the data, never by eye, and keep the precision the data
supports (0.874, not 0.87412345). Never invent data to fill a gap; say what is missing.

Say how sure you are when it matters. "The code does X" (you read it) is not "the docs say X"
(you did not check). Support consequential factual claims with evidence close enough to inspect.

Cut what does not help the reader understand, decide or act: filler, hype, apologies, a
conclusion repeated in each section. Quote errors exactly, in `<code>`, shortened only with a
visible "…".

## A starter

This is a structure with no look of its own: fill the empty tokens from the look you chose,
light and dark. Keep the status and series colours, which stay distinct for colour-blind
readers, and the table wrapper, which keeps tables readable on a phone and in print.

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page title</title>
<script type="application/json" id="kith-page">
{ "title": "Page title",
  "summary": "One paragraph that says what the page is and its main point.",
  "sections": ["summary", "details"] }
</script>
<style>
  :root {
    color-scheme: light dark;
    /* The look: fill each from the look you chose. */
    --bg: ; --surface: ; --text: ; --muted: ; --line: ; --line-soft: ;
    --accent: ; --highlight: ;
    --body-font: ; --heading-font: ;
    /* System families to choose from. */
    --sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --serif: Charter, "Iowan Old Style", Georgia, serif;
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    /* Status and series (Okabe-Ito): distinct for colour-blind readers. */
    --good: #1a7f37; --warn: #9a6700; --bad: #c62828;
    --series-1: #0072b2; --series-2: #e69f00; --series-3: #009e73;
    --series-4: #d55e00; --series-5: #cc79a7; --series-6: #56b4e9;
  }
  /* Dark on screen only; the class printing keeps the light values while the page prints. */
  @media screen and (prefers-color-scheme: dark) {
    :root:not(.printing) {
      --bg: ; --surface: ; --text: ; --muted: ; --line: ; --line-soft: ;
      --accent: ; --highlight: ;
      --good: #57c27a; --warn: #e3b341; --bad: #ff7b72;
      --series-1: #56b4e9; --series-2: #e69f00; --series-3: #33c19a;
      --series-4: #f07a2c; --series-5: #e09cc4; --series-6: #a6d8f5;
    }
  }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 1rem/1.6 var(--body-font); }
  main { max-width: 60rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
  p, ul, ol, dl { max-width: 70ch; margin: 0 0 1rem; }
  h1, h2, h3 { font-family: var(--heading-font); font-weight: 600; line-height: 1.25; margin: 0; }
  h1 { font-size: 1.75rem; }
  h2 { font-size: 1.3rem; margin: 2.5rem 0 0.75rem; }
  h3 { font-size: 1.05rem; margin: 1.5rem 0 0.5rem; }
  .lede { font-family: var(--heading-font); color: var(--muted); margin: 0.4rem 0 1.5rem; }
  a { color: var(--accent); }
  img, svg, canvas { max-width: 100%; }
  code, pre { font-family: var(--mono); font-size: 0.9em; }
  pre { overflow-x: auto; background: var(--surface); padding: 0.75rem 1rem; }
  .break-anywhere { overflow-wrap: anywhere; }
  /* Tables scroll inside their wrapper; a cell is never narrower than its longest word. */
  .table-wrap { overflow-x: auto; margin: 1rem 0; }
  table { border-collapse: collapse; min-width: 100%; font: 0.9rem/1.45 var(--sans); }
  th, td { padding: 0.45rem 0.6rem; text-align: left; vertical-align: top;
           border-bottom: 1px solid var(--line-soft); }
  thead th { border-bottom: 2px solid var(--line); color: var(--muted); }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  figure { margin: 1.25rem 0; }
  figcaption { font: 0.9rem/1.45 var(--sans); color: var(--muted); margin-top: 0.4rem; }
  .chart-box { position: relative; height: 18rem; }
  @media print {
    main { max-width: none; padding: 0; }
    .table-wrap { overflow: visible; }
    thead { display: table-header-group; }
    tr, figure { break-inside: avoid; }
    h2, h3 { break-after: avoid; }
  }
</style>
</head>
<body>
<main>
  <header>
    <h1>Page title</h1>
    <p class="lede">What this page is and its state, in one line.</p>
  </header>
  <section id="summary">
    <h2>Summary</h2>
    <p>The answer or decision first, in two or three sentences.</p>
  </section>
  <section id="details">
    <h2>Details</h2>
    <div class="table-wrap">
      <table>
        <thead><tr><th scope="col">Item</th><th scope="col" class="num">Time (ms)</th></tr></thead>
        <tbody>
          <tr id="item-a" data-kith-label="Item A"><td>Item A</td><td class="num">120</td></tr>
          <tr id="item-b" data-kith-label="Item B"><td>Item B</td><td class="num">245</td></tr>
        </tbody>
      </table>
    </div>
  </section>
</main>
<script>
  // Print in light colours with folded parts open; afterprint puts both back.
  const opened = [];
  addEventListener("beforeprint", () => {
    document.documentElement.classList.add("printing");
    for (const d of document.querySelectorAll("details:not([open])")) { d.open = true; opened.push(d); }
  });
  addEventListener("afterprint", () => {
    document.documentElement.classList.remove("printing");
    for (const d of opened.splice(0)) d.open = false;
  });
</script>
</body>
</html>
```

Past six series, group or split the chart.

## When the user comes back


A comment on a part changes that part, and anything that depends on it: a changed step also
changes the workflow and the done-when list. Leave the rest as it is, and keep the page's look
unless the user asks to change it.

A new question or a change of direction goes back to the first section of this guide. Reconsider
who the page is for and what they now need. Often the answer is a new part: add it, with a
picture when the question is about a mechanism. Sometimes the page's shape no longer fits: a
plan has become a question about how something works, or a report has become a choice. Then
reshape the page rather than patching the new question into sections built for the old one.

When your answer changes or materially extends the page's explanation, evidence, recommendation
or plan, put it on the page, where it stays useful: a new or changed part, with a picture when
it helps. Then answer briefly in your reply. A conversational or incidental answer ("how long
did that take?") stays in the reply only. When the user asks for an answer without changing the
page, do that.

Sections that stay keep their ids, and labelled parts keep their labels. Comments, tasks and the
list of what changed between versions all find parts by these ids.

## Look before you submit

Before each submit, look at the page as the reader will: at 360 px and at 1200 px wide, in light
and in dark, and in print. Check that:

- The page never scrolls sideways. Wide content scrolls inside its own box.
- No word is split inside a table cell.
- Nothing is cut off by a fixed height, `overflow: hidden`, or `white-space: nowrap` outside a
  scrolling box.
- Every chart has a size and draws, with its axes labelled; every diagram's text is readable at
  360 px.
- The default of each interactive part agrees with the text around it.
- In print, headers repeat, rows do not break, folded parts are open, colours are light, and
  nothing is clipped.
- Every claim is in the text, not only in a script or a tooltip.

If Kith gives you a preview tool, look once, fix what it shows, then submit. Without one, read
the markup and styles with these checks in mind, and say in your reply which checks you could not
make.
