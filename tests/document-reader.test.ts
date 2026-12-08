import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionAttachments } from "../apps/server/src/services/session-attachments.js";
import { resolveExecutable, runCommand } from "../apps/server/src/util/process.js";
import { textPdf } from "./fixtures/text-pdf.js";

it("supplies a short PDF in full and returns bounded, authorized page ranges for larger documents", async (t) => {
  const bwrap = resolveExecutable("bwrap");
  if (!bwrap || !["pdfinfo", "pdftotext", "pdftoppm"].every((name) => resolveExecutable(name)))
    return t.skip();
  if ((await runCommand(bwrap, ["--unshare-all", "--ro-bind", "/", "/", "/bin/true"])).code !== 0)
    return t.skip();
  const root = await mkdtemp(join(tmpdir(), "kith-document-reader-"));
  const make = async (name: string, count: number) => {
    const path = join(root, name);
    const contents = textPdf(
      Array.from({ length: count }, (_, index) => `Marker for page ${index + 1}`),
    );
    await writeFile(path, contents);
    return {
      id: randomUUID(),
      name,
      path,
      bytes: contents.length,
      mediaType: "application/pdf" as const,
      messageId: "intro",
    };
  };
  try {
    const short = await make("short.pdf", 11);
    const long = await make("long.pdf", 30);
    const view = (await SessionAttachments.project(root, [short, long]))!;
    try {
      const activity: string[] = [];
      view.onRead = (line) => activity.push(line);
      const input = await view.input(new Set(["intro"]), false);
      expect(input.prompt).toContain('PDF page 11: "Marker for page 11"');
      expect(input.prompt).toContain("PDF text coverage: 4 of 30 pages.");
      expect(activity).toContain("Read short.pdf · pages 1–11 of 11");
      const next = await view.read(long.id, undefined, "text", false);
      expect(next.pages[0]).toMatchObject({ page: 5, text: "Marker for page 5" });
      expect(next.nextPage).toBe(29);
      const final = await view.read(long.id, undefined, "text", false);
      expect(final.coveredPages).toHaveLength(30);
      expect(final.nextPage).toBeNull();
      const visual = await view.read(short.id, 7, "image", true, 11);
      expect(visual.pages.map(({ page }) => page)).toEqual([7, 8, 9]);
      expect(visual.nextPage).toBe(10);
      expect(visual.pages.every((page) => page.path && view.canRead(page.path))).toBe(true);
      const native = view.nativeReply({ ok: true, result: visual });
      expect(native.images?.map((image) => image.path)).toEqual(
        visual.pages.map(({ path }) => path),
      );
      expect(JSON.parse(native.text).result.pages).toEqual([
        { page: 7, image: 1, path: visual.pages[0]!.path },
        { page: 8, image: 2, path: visual.pages[1]!.path },
        { page: 9, image: 3, path: visual.pages[2]!.path },
      ]);

      await expect(view.read(randomUUID(), 1, "text", false)).rejects.toThrow("not available");
    } finally {
      await view.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
