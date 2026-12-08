import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  openedInside,
  publishFile,
  readVersion,
  submitVersion,
} from "../apps/server/src/pages/page-store.js";

const SUMMARY = { title: "Plan", summary: "What we will do.", sections: ["goal"] };

function page(text = "Goal"): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script type="application/json" id="kith-page">${JSON.stringify(SUMMARY)}</script><section id="goal"><h1>${text}</h1></section></body></html>`;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kith-pages-store-"));
  dirs.push(dir);
  const pagesRoot = join(dir, "pages");
  const work = join(pagesRoot, "p1", "work");
  mkdirSync(work, { recursive: true });
  const candidate = join(work, "page.html");
  const submit = (overrides: { candidate?: string; whatChanged?: string } = {}) =>
    submitVersion({
      pagesRoot,
      pageId: "p1",
      candidate: overrides.candidate ?? candidate,
      whatChanged: overrides.whatChanged ?? "first",
      knownSecrets: [],
      allowedSecrets: [],
    });
  const versionsDir = join(pagesRoot, "p1", "versions");
  const htmlVersions = () =>
    existsSync(versionsDir) ? readdirSync(versionsDir).filter((f) => f.endsWith(".html")) : [];
  return { dir, pagesRoot, work, candidate, submit, versionsDir, htmlVersions };
}

describe("page store", () => {
  it("publishes a checked candidate as v1, read-only", async () => {
    const { candidate, submit, versionsDir } = setup();
    writeFileSync(candidate, page());
    const result = await submit();
    expect(result).toMatchObject({ ok: true, version: 1, duplicate: false });
    const v1 = join(versionsDir, "1.html");
    expect(statSync(v1).mode & 0o222).toBe(0);
    const meta = JSON.parse(readFileSync(join(versionsDir, "1.json"), "utf8"));
    expect(meta).toMatchObject({ n: 1, whatChanged: "first" });
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof meta.createdAt).toBe("string");
  });

  it("a second identical submit makes no new version", async () => {
    const { candidate, submit, htmlVersions } = setup();
    writeFileSync(candidate, page());
    await submit();
    const again = await submit({ whatChanged: "nothing" });
    expect(again).toMatchObject({ ok: true, version: 1, duplicate: true });
    expect(htmlVersions()).toEqual(["1.html"]);
  });

  it("two concurrent different submits get v1 and v2", async () => {
    const { work, submit, pagesRoot } = setup();
    const a = join(work, "a.html");
    const b = join(work, "b.html");
    writeFileSync(a, page("A"));
    writeFileSync(b, page("B"));
    const results = await Promise.all([submit({ candidate: a }), submit({ candidate: b })]);
    const versions = results.map((r) => (r.ok ? r.version : 0)).sort();
    expect(versions).toEqual([1, 2]);
    const texts = [1, 2].map((n) => readVersion(pagesRoot, "p1", n).toString("utf8"));
    expect(texts.some((t) => t.includes("<h1>A</h1>"))).toBe(true);
    expect(texts.some((t) => t.includes("<h1>B</h1>"))).toBe(true);
  });

  it("changing the candidate after submit does not change the version", async () => {
    const { candidate, submit, pagesRoot } = setup();
    const first = page("First");
    writeFileSync(candidate, first);
    await submit();
    writeFileSync(candidate, page("Changed"));
    expect(readVersion(pagesRoot, "p1", 1).equals(Buffer.from(first))).toBe(true);
  });

  it("refuses a candidate outside work/ or a symlink to a project file", async () => {
    const { dir, candidate, submit, htmlVersions } = setup();
    const project = join(dir, "project");
    mkdirSync(project);
    const projectFile = join(project, "page.html");
    writeFileSync(projectFile, page());

    const outside = await submit({ candidate: projectFile });
    expect(outside.ok).toBe(false);

    symlinkSync(projectFile, candidate);
    const linked = await submit();
    expect(linked.ok).toBe(false);

    // A work folder that is itself a link into the project is refused too.
    const { pagesRoot } = setup();
    mkdirSync(join(pagesRoot, "p2"), { recursive: true });
    symlinkSync(project, join(pagesRoot, "p2", "work"));
    const linkedWork = await submitVersion({
      pagesRoot,
      pageId: "p2",
      candidate: join(pagesRoot, "p2", "work", "page.html"),
      whatChanged: "x",
      knownSecrets: [],
      allowedSecrets: [],
    });
    expect(linkedWork.ok).toBe(false);
    expect(existsSync(join(pagesRoot, "p2", "versions"))).toBe(false);

    expect(readFileSync(projectFile, "utf8")).toBe(page());
    expect(htmlVersions()).toEqual([]);
  });

  it("refuses a failing page and publishes nothing", async () => {
    const { candidate, submit, htmlVersions } = setup();
    writeFileSync(candidate, page().replace('<section id="goal">', '<section id="other">'));
    const result = await submit();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.map((p) => p.rule)).toContain("sections");
    expect(htmlVersions()).toEqual([]);
  });

  it("refuses a candidate in a work subfolder that links into the project, accepts a real one", async () => {
    const { dir, work, submit, htmlVersions } = setup();
    const project = join(dir, "project");
    mkdirSync(project);
    writeFileSync(join(project, "page.html"), page("Project"));
    symlinkSync(project, join(work, "a"));
    const linked = await submit({ candidate: join(work, "a", "page.html") });
    expect(linked.ok).toBe(false);
    expect(htmlVersions()).toEqual([]);

    mkdirSync(join(work, "b"));
    writeFileSync(join(work, "b", "page.html"), page("Sub"));
    expect(await submit({ candidate: join(work, "b", "page.html") })).toMatchObject({
      ok: true,
      version: 1,
    });
  });

  it("checks the file actually opened, not the path checked before (folder swap)", async () => {
    const { dir, work } = setup();
    const project = join(dir, "project");
    mkdirSync(project);
    writeFileSync(join(project, "page.html"), page("Project"));
    mkdirSync(join(work, "a"));
    writeFileSync(join(work, "a", "page.html"), page());
    const workReal = await realpath(work);
    const checked = join(workReal, "a", "page.html");

    // As if work/a was swapped for a link to the project between the check and the open.
    const swapped = await open(join(project, "page.html"), "r");
    try {
      expect(await openedInside(swapped, checked, workReal)).toBe(false);
    } finally {
      await swapped.close();
    }
    const honest = await open(checked, "r");
    try {
      expect(await openedInside(honest, checked, workReal)).toBe(true);
    } finally {
      await honest.close();
    }
  });

  it("refuses a hard link to a project file", async () => {
    const { dir, candidate, submit, htmlVersions } = setup();
    const project = join(dir, "project");
    mkdirSync(project);
    const projectFile = join(project, "page.html");
    writeFileSync(projectFile, page("Project"));
    linkSync(projectFile, candidate);
    const result = await submit();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.map((p) => p.rule)).toEqual(["candidate"]);
    expect(readFileSync(projectFile, "utf8")).toBe(page("Project"));
    expect(htmlVersions()).toEqual([]);
  });

  it("never overwrites an existing version file: a taken number is skipped", async () => {
    const { candidate, submit, versionsDir } = setup();
    writeFileSync(candidate, page("One"));
    expect(await submit()).toMatchObject({ ok: true, version: 1 });
    writeFileSync(join(versionsDir, "2.html"), "planted");
    writeFileSync(join(versionsDir, "3.json"), "planted");
    writeFileSync(candidate, page("Two"));
    expect(await submit()).toMatchObject({ ok: true, version: 4, duplicate: false });
    expect(readFileSync(join(versionsDir, "2.html"), "utf8")).toBe("planted");
    expect(readFileSync(join(versionsDir, "3.json"), "utf8")).toBe("planted");
    expect(statSync(join(versionsDir, "4.json")).mode & 0o222).toBe(0);
  });

  it("publishFile refuses a name that is taken and leaves it as it was", async () => {
    const { dir } = setup();
    const target = join(dir, "5.html");
    writeFileSync(target, "existing");
    await expect(publishFile(target, Buffer.from("new"))).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(target, "utf8")).toBe("existing");
    expect(existsSync(`${target}.tmp`)).toBe(false);
    await publishFile(join(dir, "6.html"), Buffer.from("fresh"));
    expect(statSync(join(dir, "6.html")).mode & 0o777).toBe(0o444);
  });
});

describe("page store, secrets the user allowed", () => {
  it("publishes a page whose flagged text is allowed by its sha256", async () => {
    const { pagesRoot, candidate } = setup();
    const key = `AKIA${"ABCDEFGHIJKLMNOP"}`;
    writeFileSync(candidate, page(key));
    const base = { pagesRoot, pageId: "p1", candidate, whatChanged: "first", knownSecrets: [] };
    const refused = await submitVersion(base);
    expect(refused.ok).toBe(false);
    const hash = createHash("sha256").update(key).digest("hex");
    const allowed = await submitVersion({ ...base, allowedSecretHashes: [hash] });
    expect(allowed).toMatchObject({ ok: true, version: 1 });
  });
});
