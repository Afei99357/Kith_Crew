import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HarnessError } from "@kith/contracts";
import { resolveExecutable, runCommand } from "../util/process.js";

let activePdfProcesses = 0;

async function pdfResult(
  program: "pdftoppm" | "pdftotext" | "pdfinfo",
  original: string,
  directory: string,
  args: string[],
) {
  const bwrap = resolveExecutable("bwrap");
  const executable = resolveExecutable(program);
  if (!bwrap || !executable)
    throw new HarnessError(
      "RUNTIME_CAPABILITY_UNAVAILABLE",
      "PDF preparation requires Poppler and bubblewrap.",
    );
  if (activePdfProcesses >= 4)
    throw new HarnessError(
      "RESOURCE_LIMIT_UNAVAILABLE",
      "PDF preparation is busy. Try this page again.",
    );
  let result: Awaited<ReturnType<typeof runCommand>>;
  activePdfProcesses++;
  try {
    result = await runCommand(
      bwrap,
      [
        "--unshare-all",
        "--die-with-parent",
        "--clearenv",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--ro-bind-try",
        "/etc/fonts",
        "/etc/fonts",
        "--ro-bind",
        executable,
        "/poppler",
        "--ro-bind",
        original,
        "/input.pdf",
        "--bind",
        directory,
        "/out",
        "--tmpfs",
        "/tmp",
        "--dev",
        "/dev",
        "--chdir",
        "/tmp",
        "--setenv",
        "LANG",
        "C.UTF-8",
        "--setenv",
        "HOME",
        "/tmp",
        "/poppler",
        ...args,
      ],
      { cwd: directory, timeoutMs: 8000 },
    );
  } finally {
    activePdfProcesses--;
  }
  if (result.code !== 0)
    throw new HarnessError(
      "VALIDATION_ERROR",
      result.timedOut
        ? "PDF preparation timed out."
        : "Kith could not read this PDF page. Check the page number and whether the PDF is encrypted.",
    );
  return result.stdout;
}

export const PDF_TEXT_LIMIT = 72_000;
export const PDF_TEXT_PAGES = 24;
export const PDF_IMAGE_PAGES = 3;

export class PdfReader {
  private info: Promise<number> | undefined;

  constructor(
    private readonly source: string,
    private readonly viewDirectory: string,
  ) {}

  private async run<T>(operation: (scratch: string) => Promise<T>): Promise<T> {
    const scratch = await mkdtemp(join(dirname(this.viewDirectory), "pdf-"));
    try {
      return await operation(scratch);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  pageCount(): Promise<number> {
    this.info ??= this.run(async (scratch) => {
      const info = await pdfResult("pdfinfo", this.source, scratch, ["/input.pdf"]);
      const pages = Number(/^Pages:\s+(\d+)$/m.exec(info)?.[1]);
      if (!Number.isSafeInteger(pages) || pages < 1)
        throw new HarnessError("VALIDATION_ERROR", "Kith could not determine the PDF page count.");
      return pages;
    }).catch((error: unknown) => {
      this.info = undefined;
      throw error;
    });
    return this.info;
  }

  async text(first: number, last: number, budget: number) {
    const result = await this.run((scratch) =>
      pdfResult("pdftotext", this.source, scratch, [
        "-f",
        String(first),
        "-l",
        String(last),
        "-enc",
        "UTF-8",
        "/input.pdf",
        "-",
      ]),
    );
    const rawPages = result.split("\f");
    const pages = [];
    for (let page = first; page <= last && budget > 0; page++) {
      const rawText = rawPages[page - first]?.trim() ?? "";
      const text = rawText.slice(0, budget);
      pages.push({ page, text, truncated: text.length < rawText.length });
      budget -= text.length;
    }
    return pages;
  }

  image(page: number): Promise<string> {
    return this.run(async (scratch) => {
      const name = `page-${page}-${randomUUID()}.png`;
      await pdfResult("pdftoppm", this.source, scratch, [
        "-f",
        String(page),
        "-l",
        String(page),
        "-singlefile",
        "-scale-to",
        "1536",
        "-png",
        "/input.pdf",
        "/out/page",
      ]);
      const path = join(this.viewDirectory, name);
      await copyFile(join(scratch, "page.png"), path);
      await chmod(path, 0o400);
      return path;
    });
  }
}
