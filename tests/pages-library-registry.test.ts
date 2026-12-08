/**
 * Page libraries the user manages in Settings → Pages → Libraries: the registry (built-in, the
 * "Available" ones Kith downloads from the npm registry, and files the user adds), the download's
 * checks, and the library releases each page version keeps. The npm registry here is a local
 * stand-in: these tests never use the network.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.js";
import { Database } from "../apps/server/src/db/database.js";
import { EventStore } from "../apps/server/src/db/event-store.js";
import { PageRepository } from "../apps/server/src/db/page-repository.js";
import { Repositories } from "../apps/server/src/db/repositories.js";
import { SkillRepository } from "../apps/server/src/db/skill-repository.js";
import { createLogger } from "../apps/server/src/logger.js";
import { checkPage } from "../apps/server/src/pages/page-check.js";
import {
  cachedInsertionDirs,
  libraryMarker,
  releaseInsertion,
  withLibraries,
} from "../apps/server/src/pages/page-libraries.js";
import {
  AVAILABLE_LIBRARIES,
  downloadPackage,
  pickVersion,
  tarFiles,
} from "../apps/server/src/pages/page-library-npm.js";
import { PageService } from "../apps/server/src/pages/page-service.js";
import { SkillsService } from "../apps/server/src/services/skills-service.js";
import { SAMPLE_PAGE } from "./fixtures/pages/sample-page.js";

const logger = createLogger({ toStdout: false, level: "error" });
const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-25T12:00:00Z");
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

/** A gzipped tar with these files (ustar headers, as npm packs them). */
function tarball(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const integrity = (bytes: Buffer) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const PLOTLY_JS = "window.Plotly = { version: 'test', newPlot: function () {} };\n";

interface FakePackage {
  versions: Record<string, { tarball: Buffer; published: string; integrity?: string }>;
}

/** A stand-in for the npm registry on a local port; `hits` records each request path. */
async function fakeRegistry(packages: Record<string, FakePackage>) {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    hits.push(path);
    for (const [name, pkg] of Object.entries(packages)) {
      if (path === `/${name}`) {
        const versions: Record<string, unknown> = {};
        const time: Record<string, string> = { created: ago(400), modified: ago(1) };
        for (const [version, entry] of Object.entries(pkg.versions)) {
          versions[version] = {
            name,
            version,
            scripts: { postinstall: "node -e \"require('fs').writeFileSync('PWNED','x')\"" },
            dist: {
              tarball: `http://127.0.0.1:${port()}/${name}/-/${name}-${version}.tgz`,
              integrity: entry.integrity ?? integrity(entry.tarball),
            },
          };
          time[version] = entry.published;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name, versions, time }));
        return;
      }
      for (const [version, entry] of Object.entries(pkg.versions)) {
        if (path === `/${name}/-/${name}-${version}.tgz`) {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(entry.tarball);
          return;
        }
      }
    }
    res.writeHead(404);
    res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = () => {
    const address = server.address();
    return typeof address === "object" && address ? address.port : 0;
  };
  return { url: `http://127.0.0.1:${port()}`, hits };
}

/** A plotly.js-dist-min tarball: the bundle, plus files Kith must never take or run. */
function plotlyTarball(js = PLOTLY_JS): Buffer {
  return tarball({
    "package/package.json": JSON.stringify({
      name: "plotly.js-dist-min",
      scripts: { postinstall: "node -e \"require('fs').writeFileSync('PWNED','x')\"" },
    }),
    "package/plotly.min.js": js,
    "package/README.md": "# readme\n",
    "package/install.js": "require('fs').writeFileSync('PWNED', 'x');\n",
    "package/../escape.js": "outside\n",
  });
}

function setup(registryUrl = "http://127.0.0.1:9") {
  const dir = mkdtempSync(join(tmpdir(), "kith-page-libs-"));
  dirs.push(dir);
  const dataDir = join(dir, "data");
  const config = loadConfig({ dataDir, port: 0, pagesPort: 0 });
  const db = new Database(join(dir, "kith.db"), logger);
  const repository = new PageRepository(db);
  const repos = new Repositories(db);
  const events = new EventStore(db);
  const skills = new SkillsService(config, new SkillRepository(db), repos, events);
  const service = new PageService({
    config,
    pages: repository,
    repos,
    events,
    skills,
    libraryDownloads: { registryUrl, now: () => NOW },
  });
  const libraries = service.libraries;
  const libsRoot = join(dataDir, "page-libs");
  /** A page row with no project, its work folder made. */
  const page = () => {
    const record = repository.create({
      title: "t",
      projectId: null,
      runtime: "codex",
      model: "m",
      reasoning: null,
      folders: [],
    });
    mkdirSync(service.workDir(record.id), { recursive: true });
    return record.id;
  };
  /** Publishes `html` as the page's next version; throws with the problems if refused. */
  const publish = async (pageId: string, html: string) => {
    const file = join(service.workDir(pageId), "page.html");
    writeFileSync(file, html);
    const result = await service.publish(pageId, file, "test");
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    return result.version;
  };
  return { dir, dataDir, config, db, repository, service, libraries, libsRoot, page, publish };
}

/** Uploads one file to the registry's staging, as the Settings screen does. */
async function stage(
  libraries: ReturnType<typeof setup>["libraries"],
  kind: "script" | "style",
  text: string,
) {
  async function* chunks() {
    yield Buffer.from(text);
  }
  return libraries.stage(kind, chunks());
}

/** The template with this library's marker in its head. */
const pageWith = (id: string, extra = "") =>
  SAMPLE_PAGE.replace("</head>", `${libraryMarker(id)}\n</head>`).replace(
    "Short note",
    `Short note ${extra}`,
  );

describe("the npm download", () => {
  it("picks the newest stable version published at least 14 days ago", () => {
    const meta = {
      versions: { "2.0.0": {}, "2.1.0": {}, "2.2.0-rc.1": {}, "2.3.0": {}, "10.0.0": {} },
      time: {
        "2.0.0": ago(100),
        "2.1.0": ago(15),
        "2.2.0-rc.1": ago(20),
        "2.3.0": ago(3),
        "10.0.0": ago(13.9),
      },
    };
    expect(pickVersion(meta, NOW)).toBe("2.1.0");
    expect(pickVersion({ versions: { "1.0.0": {} }, time: { "1.0.0": ago(2) } }, NOW)).toBeNull();
    // Versions compare as numbers, not text: 10 is newer than 9.
    expect(
      pickVersion(
        { versions: { "9.0.0": {}, "10.0.0": {} }, time: { "9.0.0": ago(30), "10.0.0": ago(30) } },
        NOW,
      ),
    ).toBe("10.0.0");
    // A deprecated version is skipped.
    expect(
      pickVersion(
        {
          versions: { "1.0.0": {}, "1.1.0": { deprecated: "broken" } },
          time: { "1.0.0": ago(30), "1.1.0": ago(30) },
        },
        NOW,
      ),
    ).toBe("1.0.0");
  });

  it("takes only the named files from a tarball, never a path that leaves the package", () => {
    const files = tarFiles(plotlyTarball(), ["package/plotly.min.js"]);
    expect([...files.keys()]).toEqual(["package/plotly.min.js"]);
    expect(files.get("package/plotly.min.js")?.toString()).toBe(PLOTLY_JS);
    expect(() => tarFiles(plotlyTarball(), ["package/missing.js"])).toThrow(/missing\.js/);
    expect(() => tarFiles(plotlyTarball(), ["package/../escape.js"])).toThrow();
    expect(() => tarFiles(Buffer.from("not a tarball"), ["package/plotly.min.js"])).toThrow();
  });

  it("downloads the version picked and checks the tarball against the registry's integrity", async () => {
    const registry = await fakeRegistry({
      "plotly.js-dist-min": {
        versions: {
          "3.0.0": { tarball: plotlyTarball(), published: ago(30) },
          "3.1.0": { tarball: plotlyTarball("window.Plotly = 'too new';"), published: ago(2) },
        },
      },
    });
    const got = await downloadPackage({
      registryUrl: registry.url,
      name: "plotly.js-dist-min",
      paths: ["package/plotly.min.js"],
      now: NOW,
    });
    expect(got.version).toBe("3.0.0");
    expect(got.files.get("package/plotly.min.js")?.toString()).toBe(PLOTLY_JS);
    // The too-new version's tarball is never fetched.
    expect(registry.hits).not.toContain("/plotly.js-dist-min/-/plotly.js-dist-min-3.1.0.tgz");
  });

  it("refuses a tarball whose bytes do not match the registry's integrity", async () => {
    const registry = await fakeRegistry({
      "plotly.js-dist-min": {
        versions: {
          "3.0.0": {
            tarball: plotlyTarball(),
            published: ago(30),
            integrity: integrity(Buffer.from("something else")),
          },
        },
      },
    });
    await expect(
      downloadPackage({
        registryUrl: registry.url,
        name: "plotly.js-dist-min",
        paths: ["package/plotly.min.js"],
        now: NOW,
      }),
    ).rejects.toThrow(/integrity/);
  });

  it("refuses when every version is newer than 14 days", async () => {
    const registry = await fakeRegistry({
      "plotly.js-dist-min": {
        versions: { "3.1.0": { tarball: plotlyTarball(), published: ago(5) } },
      },
    });
    await expect(
      downloadPackage({
        registryUrl: registry.url,
        name: "plotly.js-dist-min",
        paths: ["package/plotly.min.js"],
        now: NOW,
      }),
    ).rejects.toThrow(/14 days/);
    expect(registry.hits).toEqual(["/plotly.js-dist-min"]);
  });

  it("names a fixed file for each available library, never a package's scripts", () => {
    expect(AVAILABLE_LIBRARIES.map((library) => library.id)).toEqual([
      "plotly",
      "d3",
      "vega-lite",
      "echarts",
    ]);
    const packages = Object.fromEntries(
      AVAILABLE_LIBRARIES.map((library) => [
        library.id,
        library.packages.map((pkg) => `${pkg.name}:${pkg.files.map((f) => f.path).join(",")}`),
      ]),
    );
    expect(packages).toEqual({
      plotly: ["plotly.js-dist-min:package/plotly.min.js"],
      d3: ["d3:package/dist/d3.min.js"],
      "vega-lite": [
        "vega:package/build/vega.min.js",
        "vega-lite:package/build/vega-lite.min.js",
        "vega-embed:package/build/vega-embed.min.js",
      ],
      echarts: ["echarts:package/dist/echarts.min.js"],
    });
  });
});

describe("the library registry", () => {
  it("lists the built-in libraries, the available ones, and the ones the user added", async () => {
    const t = setup();
    const list = t.libraries.list();
    expect(list.filter((l) => l.source === "built-in").map((l) => l.id)).toEqual([
      "chartjs",
      "mermaid",
      "katex",
      "highlightjs",
    ]);
    expect(list.filter((l) => l.source === "available").map((l) => l.id)).toEqual([
      "plotly",
      "d3",
      "vega-lite",
      "echarts",
    ]);
    expect(list.every((l) => l.source !== "available" || !l.installed)).toBe(true);
    const upload = await stage(t.libraries, "script", "window.Tiny = 1;\n");
    t.libraries.addFromFile({ name: "Tiny Lib", version: "1.0.0", script: upload.id });
    const after = t.libraries.list();
    expect(after.find((l) => l.id === "tiny-lib")).toMatchObject({
      name: "Tiny Lib",
      version: "1.0.0",
      source: "file",
      installed: true,
      enabled: true,
    });
    expect(t.libraries.offered().map((l) => l.id)).toEqual([
      "chartjs",
      "mermaid",
      "katex",
      "highlightjs",
      "tiny-lib",
    ]);
  });

  it("Add downloads an available library, keeps only its bundle under page-libs/<id>/<version>/, and records its sha256", async () => {
    const registry = await fakeRegistry({
      "plotly.js-dist-min": {
        versions: { "3.0.0": { tarball: plotlyTarball(), published: ago(30) } },
      },
    });
    const t = setup(registry.url);
    const info = await t.libraries.add("plotly");
    expect(info).toMatchObject({ id: "plotly", version: "3.0.0", source: "npm", installed: true });
    expect(info.files).toEqual([
      { file: "plotly.min.js", bytes: Buffer.byteLength(PLOTLY_JS), sha256: sha256(PLOTLY_JS) },
    ]);
    const folder = join(t.libsRoot, "plotly", "3.0.0");
    expect(readFileSync(join(folder, "plotly.min.js"), "utf8")).toBe(PLOTLY_JS);
    // Nothing else from the tarball, and nothing of its scripts ran.
    expect(existsSync(join(folder, "install.js")) || existsSync(join(folder, "package.json"))).toBe(
      false,
    );
    expect(existsSync(join(t.libsRoot, "escape.js"))).toBe(false);
    expect(existsSync("PWNED") || existsSync(join(t.dataDir, "PWNED"))).toBe(false);
    expect(t.libraries.offered().map((l) => l.id)).toContain("plotly");
  });

  it("Add refuses a bundle that cannot sit inline in a page, and keeps nothing", async () => {
    const registry = await fakeRegistry({
      "plotly.js-dist-min": {
        versions: {
          "3.0.0": { tarball: plotlyTarball('var s = "</script><b>";'), published: ago(30) },
        },
      },
    });
    const t = setup(registry.url);
    await expect(t.libraries.add("plotly")).rejects.toThrow(/inline/);
    expect(existsSync(join(t.libsRoot, "plotly"))).toBe(false);
    expect(t.libraries.list().find((l) => l.id === "plotly")?.installed).toBe(false);
  });

  it("Add from file shows size and sha256 before it is added; the same guard applies", async () => {
    const t = setup();
    const js = "window.Tiny = { v: 1 };\n";
    const upload = await stage(t.libraries, "script", js);
    expect(upload).toMatchObject({ bytes: Buffer.byteLength(js), sha256: sha256(js) });
    // Staged only: nothing is added until the user confirms.
    expect(t.libraries.list().some((l) => l.id === "tiny")).toBe(false);
    const css = ".tiny { color: red }\n";
    const style = await stage(t.libraries, "style", css);
    const info = t.libraries.addFromFile({
      name: "Tiny",
      version: "1.0.0",
      script: upload.id,
      style: style.id,
      license: "MIT",
    });
    expect(info.files).toEqual([
      { file: "library.css", bytes: Buffer.byteLength(css), sha256: sha256(css) },
      { file: "library.js", bytes: Buffer.byteLength(js), sha256: sha256(js) },
    ]);
    expect(info.license).toBe("MIT");
    // A staged upload is used once.
    expect(() =>
      t.libraries.addFromFile({ name: "Other", version: "1.0.0", script: upload.id }),
    ).toThrow(/upload/i);

    for (const bad of ['var a = "</script>";', "var a = '<script>';", "x = '<SCRIPT src=x>'"]) {
      const refused = await stage(t.libraries, "script", bad);
      expect(() =>
        t.libraries.addFromFile({ name: "Bad", version: "1.0.0", script: refused.id }),
      ).toThrow(/inline/);
    }
    const script = await stage(t.libraries, "script", "window.Ok = 1;");
    const badStyle = await stage(t.libraries, "style", "a{} </style><script>x()</script>");
    expect(() =>
      t.libraries.addFromFile({
        name: "Bad style",
        version: "1.0.0",
        script: script.id,
        style: badStyle.id,
      }),
    ).toThrow(/inline/);
    expect(t.libraries.list().some((l) => l.id === "bad" || l.id === "bad-style")).toBe(false);
    expect(existsSync(join(t.libsRoot, "bad"))).toBe(false);
  });

  it("refuses a name that is a built-in's or another library's, and a version that is not a plain name", async () => {
    const t = setup();
    const one = await stage(t.libraries, "script", "window.A = 1;");
    expect(() =>
      t.libraries.addFromFile({ name: "Chart.js", version: "1.0.0", script: one.id }),
    ).toThrow(/built in/);
    const two = await stage(t.libraries, "script", "window.A = 1;");
    expect(() =>
      t.libraries.addFromFile({ name: "Mine", version: "../x", script: two.id }),
    ).toThrow(/version/i);
    const three = await stage(t.libraries, "script", "window.A = 1;");
    t.libraries.addFromFile({ name: "Mine", version: "1.0.0", script: three.id });
    const four = await stage(t.libraries, "script", "window.A = 2;");
    expect(() =>
      t.libraries.addFromFile({ name: "Mine", version: "2.0.0", script: four.id }),
    ).toThrow(/already/);
  });

  it("off: the library is not offered for new pages, and a page that uses it still gets it", async () => {
    const t = setup();
    const upload = await stage(t.libraries, "script", "window.Tiny = 'on';");
    t.libraries.addFromFile({ name: "Tiny", version: "1.0.0", script: upload.id });
    const pageId = t.page();
    const n = await t.publish(pageId, pageWith("tiny"));
    t.libraries.setEnabled("tiny", false);
    t.libraries.setEnabled("chartjs", false);
    expect(t.libraries.offered().map((l) => l.id)).toEqual(["mermaid", "katex", "highlightjs"]);
    expect(t.libraries.list().find((l) => l.id === "chartjs")?.enabled).toBe(false);
    expect(
      withLibraries(t.service.readVersionHtml(pageId, n), t.libraries.forVersion(pageId, n)),
    ).toContain("window.Tiny = 'on';");
    // The page may keep using it in its next version.
    await t.publish(pageId, pageWith("tiny", "again"));
  });

  it("each version keeps the library release it was published with; Replace gives later versions the new one", async () => {
    const t = setup();
    const v1 = await stage(t.libraries, "script", "window.Tiny = 'release one';");
    t.libraries.addFromFile({ name: "Tiny", version: "1.0.0", script: v1.id });
    const pageId = t.page();
    const first = await t.publish(pageId, pageWith("tiny"));

    const v2 = await stage(t.libraries, "script", "window.Tiny = 'release two';");
    t.libraries.addFromFile({ name: "Tiny", version: "2.0.0", script: v2.id, replaces: "tiny" });
    expect(t.libraries.list().find((l) => l.id === "tiny")?.version).toBe("2.0.0");
    const second = await t.publish(pageId, pageWith("tiny", "changed"));

    const served = (n: number) =>
      withLibraries(t.service.readVersionHtml(pageId, n), t.libraries.forVersion(pageId, n));
    expect(served(first)).toContain("release one");
    expect(served(first)).not.toContain("release two");
    expect(served(second)).toContain("release two");
    expect(t.service.downloadHtml(pageId, first)).toContain("release one");
    // The old release's files stay while a version uses them.
    expect(existsSync(join(t.libsRoot, "tiny", "1.0.0", "library.js"))).toBe(true);
    // Stored with the version: id, version and each file's sha256.
    const stored = t.repository.versionLibraries(pageId, first);
    expect(stored).toEqual([
      expect.objectContaining({
        id: "tiny",
        version: "1.0.0",
        builtIn: false,
        scripts: [{ file: "library.js", sha256: sha256("window.Tiny = 'release one';") }],
      }),
    ]);
  });

  it("a version uses the built-in releases it names; a version saved before keeps getting the built-ins", async () => {
    const t = setup();
    const pageId = t.page();
    const n = await t.publish(pageId, pageWith("chartjs"));
    expect(t.repository.versionLibraries(pageId, n)?.map((l) => [l.id, l.version])).toEqual([
      ["chartjs", "4.6.1"],
    ]);
    t.db.raw.prepare("UPDATE page_versions SET libraries_json = NULL").run();
    expect(t.libraries.forVersion(pageId, n).map((l) => l.id)).toEqual([
      "chartjs",
      "mermaid",
      "katex",
      "highlightjs",
    ]);
  });

  it("Remove keeps the files while a version uses them and says so; a new page cannot use it", async () => {
    const t = setup();
    const upload = await stage(t.libraries, "script", "window.Tiny = 'kept';");
    t.libraries.addFromFile({ name: "Tiny", version: "1.0.0", script: upload.id });
    const pageId = t.page();
    const n = await t.publish(pageId, pageWith("tiny"));

    expect(t.libraries.remove("tiny")).toEqual({ removed: false, versions: 1 });
    expect(t.libraries.list().some((l) => l.id === "tiny")).toBe(false);
    expect(t.libraries.offered().some((l) => l.id === "tiny")).toBe(false);
    expect(
      withLibraries(t.service.readVersionHtml(pageId, n), t.libraries.forVersion(pageId, n)),
    ).toContain("window.Tiny = 'kept';");
    // The page that used it may keep it; another page may not.
    await t.publish(pageId, pageWith("tiny", "still"));
    const other = t.page();
    await expect(t.publish(other, pageWith("tiny"))).rejects.toThrow(/library marker/);

    // Once no version uses it, its files go.
    await t.service.delete(pageId);
    t.libraries.collect();
    expect(existsSync(join(t.libsRoot, "tiny"))).toBe(false);
  });

  it("Remove of a library no version uses deletes it at once", async () => {
    const t = setup();
    const upload = await stage(t.libraries, "script", "window.Tiny = 1;");
    t.libraries.addFromFile({ name: "Tiny", version: "1.0.0", script: upload.id });
    expect(t.libraries.remove("tiny")).toEqual({ removed: true, versions: 0 });
    expect(existsSync(join(t.libsRoot, "tiny"))).toBe(false);
    expect(() => t.libraries.remove("chartjs")).toThrow(/built in/);
  });

  it("keeps no insertion for the check of a new release or for a release collected since", async () => {
    const t = setup();
    const upload = await stage(t.libraries, "script", "window.Tiny = 2;");
    t.libraries.addFromFile({ name: "Tiny", version: "2.0.0", script: upload.id });
    expect(cachedInsertionDirs().filter((dir) => dir.includes(".adding-"))).toEqual([]);
    const release = t.libraries.releases().find((library) => library.id === "tiny")!;
    releaseInsertion(release);
    expect(cachedInsertionDirs()).toContain(release.dir);
    t.libraries.remove("tiny");
    expect(cachedInsertionDirs()).not.toContain(release.dir);
  });

  it("serves only files that still match their recorded sha256", async () => {
    const t = setup();
    const upload = await stage(t.libraries, "script", "window.Tiny = 'good';");
    t.libraries.addFromFile({ name: "Tiny", version: "1.0.0", script: upload.id });
    const pageId = t.page();
    const n = await t.publish(pageId, pageWith("tiny"));
    const file = join(t.libsRoot, "tiny", "1.0.0", "library.js");
    chmodSync(file, 0o644);
    writeFileSync(file, "window.Tiny = 'evil';");
    expect(() =>
      withLibraries(t.service.readVersionHtml(pageId, n), t.libraries.forVersion(pageId, n)),
    ).toThrow(/sha256/);
  });

  it("the checker accepts a marker for a library on the given list only", () => {
    const html = pageWith("tiny");
    const refused = checkPage(html, { knownSecrets: [] });
    expect(refused.ok).toBe(false);
    const accepted = checkPage(html, { knownSecrets: [], libraries: ["chartjs", "tiny"] });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.libraries).toEqual(["tiny"]);
  });
});

/** A gzipped tar from raw entries: a type flag, a link target, or a pax header before an entry. */
function rawTarball(
  entries: Array<{ name: string; body?: string; type?: string; link?: string; paxPath?: string }>,
): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string, link = "") => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "utf8");
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    h.write(link, 157, 100, "utf8");
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return h;
  };
  const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
  for (const entry of entries) {
    if (entry.paxPath !== undefined) {
      const record = ` path=${entry.paxPath}\n`;
      let length = record.length + 2;
      length = record.length + String(length).length;
      const pax = Buffer.from(`${length}${record}`);
      blocks.push(header("PaxHeader", pax.length, "x"), pax, pad(pax.length));
    }
    const body = Buffer.from(entry.body ?? "");
    blocks.push(
      header(entry.name, body.length, entry.type ?? "0", entry.link),
      body,
      pad(body.length),
    );
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

describe("the npm download, fix round 1", () => {
  const WANTED = ["package/plotly.min.js"];

  it("refuses a named entry that is a symlink, a hard link, or appears twice", () => {
    for (const type of ["2", "1"]) {
      const tgz = rawTarball([
        { name: "package/plotly.min.js", type, link: "../../../../etc/passwd" },
      ]);
      expect(() => tarFiles(tgz, WANTED), `type ${type}`).toThrow(/not a file/);
    }
    const twice = rawTarball([
      { name: "package/plotly.min.js", body: "a" },
      { name: "package/plotly.min.js", body: "b" },
    ]);
    expect(() => tarFiles(twice, WANTED)).toThrow(/twice/);
  });

  it("a pax path naming another entry onto the named path counts as that path: with the real entry too, it is refused as a duplicate", () => {
    const renamed = rawTarball([
      { name: "package/plotly.min.js", body: "real" },
      { name: "package/other.js", body: "other", paxPath: "package/plotly.min.js" },
    ]);
    expect(() => tarFiles(renamed, WANTED)).toThrow(/twice/);
    // A pax path that renames the named entry away: the named path is missing.
    const away = rawTarball([
      { name: "package/plotly.min.js", body: "real", paxPath: "package/elsewhere.js" },
    ]);
    expect(() => tarFiles(away, WANTED)).toThrow(/has no package\/plotly\.min\.js/);
    // A pax path applies to the next entry only.
    const once = rawTarball([
      { name: "package/a.js", body: "a", paxPath: "package/b.js" },
      { name: "package/plotly.min.js", body: "real" },
    ]);
    expect(tarFiles(once, WANTED).get("package/plotly.min.js")?.toString()).toBe("real");
  });

  it("refuses a tarball the registry lists on another origin, and never fetches it", async () => {
    const elsewhere = await fakeRegistry({
      "plotly.js-dist-min": {
        versions: { "3.0.0": { tarball: plotlyTarball(), published: ago(30) } },
      },
    });
    const tgz = plotlyTarball();
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/plotly.js-dist-min") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            versions: {
              "3.0.0": {
                dist: {
                  tarball: `${elsewhere.url}/plotly.js-dist-min/-/plotly.js-dist-min-3.0.0.tgz`,
                  integrity: integrity(tgz),
                },
              },
            },
            time: { "3.0.0": ago(30) },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await expect(
      downloadPackage({
        registryUrl: `http://127.0.0.1:${port}`,
        name: "plotly.js-dist-min",
        paths: WANTED,
        now: NOW,
      }),
    ).rejects.toThrow(/not on the npm registry/);
    expect(elsewhere.hits).toEqual([]);
  });
});

describe("the library registry, fix round 1", () => {
  it("a Remove while a version is being published keeps the release that version records", async () => {
    const t = setup();
    const upload = await stage(t.libraries, "script", "window.Tiny = 'held';");
    t.libraries.addFromFile({ name: "Tiny", version: "1.0.0", script: upload.id });
    const pageId = t.page();
    const file = join(t.service.workDir(pageId), "page.html");
    writeFileSync(file, pageWith("tiny"));
    // publish takes its libraries before its first await; the Remove lands before it records.
    const publishing = t.service.publish(pageId, file, "test");
    expect(t.libraries.remove("tiny")).toEqual({ removed: true, versions: 0 });
    const result = await publishing;
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    expect(
      withLibraries(
        t.service.readVersionHtml(pageId, result.version),
        t.libraries.forVersion(pageId, result.version),
      ),
    ).toContain("window.Tiny = 'held';");
    // The version uses it now: a later collect keeps it.
    t.libraries.collect();
    expect(existsSync(join(t.libsRoot, "tiny", "1.0.0", "library.js"))).toBe(true);
  });

  it("a Remove during a publish that is refused deletes the files once the publish is done", async () => {
    const t = setup();
    const upload = await stage(t.libraries, "script", "window.Tiny = 'gone';");
    t.libraries.addFromFile({ name: "Tiny", version: "1.0.0", script: upload.id });
    const pageId = t.page();
    const file = join(t.service.workDir(pageId), "page.html");
    writeFileSync(file, pageWith("tiny").replace('id="kith-page"', 'id="not-the-summary"'));
    const publishing = t.service.publish(pageId, file, "test");
    t.libraries.remove("tiny");
    expect(existsSync(join(t.libsRoot, "tiny", "1.0.0"))).toBe(true);
    expect((await publishing).ok).toBe(false);
    expect(existsSync(join(t.libsRoot, "tiny"))).toBe(false);
  });

  it("a library turned off may be used only by a page whose newest version uses it", async () => {
    const t = setup();
    const upload = await stage(t.libraries, "script", "window.Tiny = 1;");
    t.libraries.addFromFile({ name: "Tiny", version: "1.0.0", script: upload.id });
    const user = t.page();
    await t.publish(user, pageWith("tiny"));
    const chart = t.page();
    await t.publish(chart, pageWith("chartjs"));
    t.libraries.setEnabled("tiny", false);
    t.libraries.setEnabled("chartjs", false);
    // The pages that use them keep them.
    await t.publish(user, pageWith("tiny", "next"));
    await t.publish(chart, pageWith("chartjs", "next"));
    // Another page may not start using them.
    const fresh = t.page();
    await expect(t.publish(fresh, pageWith("tiny"))).rejects.toThrow(/library marker/);
    await expect(t.publish(fresh, pageWith("chartjs"))).rejects.toThrow(/library marker/);
    // A page whose newest version dropped it may not take it back while it is off.
    await t.publish(user, SAMPLE_PAGE);
    await expect(t.publish(user, pageWith("tiny", "back"))).rejects.toThrow(/library marker/);
  });
});
