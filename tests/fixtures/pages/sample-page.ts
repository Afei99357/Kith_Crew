/** A complete valid test page (not a template): tests edit it with replace(...). */
export const SAMPLE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page title</title>
<script type="application/json" id="kith-page">
{
  "title": "Page title",
  "summary": "One paragraph that says what this page is and what it concludes.",
  "sections": ["overview", "details"]
}
</script>
<style>
  /* Colours and fonts: the names Kith's page skill uses. Dark on screen only; a page script that
     redraws a canvas chart for print adds the class printing to <html> on beforeprint (and
     removes it on afterprint), which keeps the light values while it draws. */
  :root {
    color-scheme: light dark;
    --bg: #fbfaf7; --surface: #ffffff; --text: #1f2328; --muted: #5f6670;
    --line: #d9d4c7; --line-soft: #ebe7dd; --accent: #1d5fbf;
    --good: #1a7f37; --warn: #9a6700; --bad: #c62828; --highlight: #fff4d6;
    --series-1: #0072b2; --series-2: #e69f00; --series-3: #009e73;
    --series-4: #d55e00; --series-5: #cc79a7; --series-6: #56b4e9;
    --sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    --serif: Charter, "Iowan Old Style", Georgia, serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media screen and (prefers-color-scheme: dark) {
    :root:not(.printing) {
      --bg: #16181d; --surface: #1e2128; --text: #e6e6e3; --muted: #a3a9b2;
      --line: #3a3f4a; --line-soft: #2a2e36; --accent: #8ab4f8;
      --good: #57c27a; --warn: #e3b341; --bad: #ff7b72; --highlight: #3a3220;
      --series-1: #56b4e9; --series-2: #e69f00; --series-3: #33c19a;
      --series-4: #f07a2c; --series-5: #e09cc4; --series-6: #a6d8f5;
    }
  }
  *, *::before, *::after { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 16px/1.6 var(--sans);
    overflow-wrap: anywhere;
  }
  main { max-width: 860px; margin: 0 auto; padding: 32px 16px 64px; }
  h1, h2, h3 { line-height: 1.25; margin: 1.6em 0 0.5em; }
  h1 { font-size: 1.9rem; margin-top: 0; }
  h2 { font-size: 1.35rem; padding-bottom: 0.25em; border-bottom: 1px solid var(--line); }
  h3 { font-size: 1.1rem; }
  p, ul, ol { margin: 0 0 1em; }
  a { color: var(--accent); }
  .lede { color: var(--muted); font-size: 1.1rem; }
  section { margin-bottom: 2.5em; }
  img, svg, canvas { max-width: 100%; height: auto; }
  code, pre { font-family: var(--mono); font-size: 0.9em; }
  pre { background: var(--surface); border: 1px solid var(--line-soft); padding: 12px; border-radius: 6px; overflow-x: auto; }
  .table-wrap { overflow-x: auto; margin: 0 0 1.25em; border: 1px solid var(--line); border-radius: 6px; }
  table { border-collapse: collapse; width: 100%; font-size: 0.95rem; }
  th, td { padding: 8px 12px; text-align: left; border-bottom: 1px solid var(--line-soft); vertical-align: top; }
  th { background: var(--surface); font-weight: 600; }
  tbody tr:last-child td { border-bottom: 0; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .note { background: var(--surface); border-left: 3px solid var(--accent); padding: 10px 14px; border-radius: 4px; }
  @media (min-width: 720px) {
    main { padding: 48px 32px 80px; }
  }
  @media print {
    body { font-size: 11pt; background: #ffffff; }
    main { max-width: none; padding: 0; }
    .table-wrap { overflow: visible; border: 0; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    h1, h2, h3 { break-after: avoid; }
    img, svg, canvas, pre, .note { break-inside: avoid; }
    a { color: inherit; }
  }
</style>
</head>
<body>
<main>
  <header>
    <h1>Page title</h1>
    <p class="lede">One sentence that says what the reader will find here.</p>
  </header>
  <section id="overview">
    <h2>Overview</h2>
    <p>Start with the answer, then the reasons. Keep paragraphs short.</p>
    <ul>
      <li>One point per item.</li>
      <li>Another point.</li>
    </ul>
  </section>
  <section id="details">
    <h2>Details</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Item</th><th class="num">Value</th><th>Note</th></tr>
        </thead>
        <tbody>
          <tr id="first-item" data-kith-label="First item"><td>First</td><td class="num">1</td><td>Short note</td></tr>
          <tr id="second-item" data-kith-label="Second item"><td>Second</td><td class="num">2</td><td>Short note</td></tr>
        </tbody>
      </table>
    </div>
    <p class="note">A note the reader should not miss.</p>
  </section>
</main>
</body>
</html>
`;
