// Pages M0 manual print check: shows tests/fixtures/pages/printable.html the way Kith will, in
// the locked frame of a stand-in app page, so printing can be tried in a real browser.
// The page goes through Kith's own publish step and page server; the app page sends the same
// frame-src policy the browser tests use. Nothing is written outside a new temp folder.
//
// Usage (from the project folder):
//   npx tsx scripts/pages-print-check.mts            app on http://127.0.0.1:8797
//   npx tsx scripts/pages-print-check.mts --port N   app on N, pages on N + 1
// Open the printed address in the browser, press "Print the page", stop with Ctrl+C.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startPageServer } from "../apps/server/src/pages/page-server.js";
import { submitVersion } from "../apps/server/src/pages/page-store.js";

const portFlag = process.argv.indexOf("--port");
const appPort = portFlag > 0 ? Number(process.argv[portFlag + 1]) : 8797;
if (!Number.isInteger(appPort) || appPort < 1 || appPort > 65534) {
  console.error("--port needs a whole number from 1 to 65534 (the pages port is that plus one).");
  process.exit(1);
}
const fixture = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "tests",
  "fixtures",
  "pages",
  "printable.html",
);

const base = mkdtempSync(path.join(os.tmpdir(), "kith-pages-print-"));
const pagesRoot = path.join(base, "pages");
const work = path.join(pagesRoot, "printable", "work");
mkdirSync(work, { recursive: true });
copyFileSync(fixture, path.join(work, "page.html"));
const published = await submitVersion({
  pagesRoot,
  pageId: "printable",
  candidate: path.join(work, "page.html"),
  whatChanged: "manual print check",
  knownSecrets: [],
  allowedSecrets: [],
});
if (!published.ok) throw new Error(JSON.stringify(published.problems));

// The one version here was saved with submitVersion alone: it counts as published.
const pages = await startPageServer({
  host: "127.0.0.1",
  port: appPort + 1,
  pagesRoot,
  appPort,
  published: () => true,
});
const frameSrc = `http://127.0.0.1:${pages.port}`;
const app = createServer((_req, res) => {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": `frame-src ${frameSrc}`,
  });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Kith app (stand-in)</title>
<style>body{font:15px system-ui;margin:16px;background:#eee}iframe{width:100%;height:80vh;border:2px solid #888;background:#fff}</style>
</head><body>
<p><strong>Kith's screen.</strong> This text, this button and the grey background must <em>not</em> appear in the print preview.
<button id="print">Print the page</button></p>
<iframe id="page" sandbox="allow-scripts allow-modals" src="${frameSrc}/p/printable/v/${published.version}"></iframe>
<script>
document.getElementById("print").onclick = function () {
  document.getElementById("page").contentWindow.postMessage({ type: "print" }, "*");
};
</script></body></html>`);
});
await new Promise<void>((resolve) => app.listen(appPort, "127.0.0.1", resolve));
console.log(`Open http://127.0.0.1:${appPort}/ and press "Print the page". Ctrl+C to stop.`);

async function stop() {
  app.close();
  await pages.close();
  rmSync(base, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
