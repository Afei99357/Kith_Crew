import type { CreateLeadTasksRequest, PageDraftResponse } from "@kith/contracts";
import { z } from "zod";

/** A New task linked to a page version: what the lead gets from it and which folders it opens. */
export const LinkedPageSchema = z.object({
  pageId: z.string(),
  title: z.string(),
  version: z.number().int().positive(),
  /** Every section of the version, in page order. */
  sections: z.array(z.object({ id: z.string(), title: z.string() })),
  /** The ticked section ids, in page order. */
  ticked: z.array(z.string()),
  /** The page's folders (Kith's record): opened read-only for the task. */
  folders: z.array(z.string()),
  /** The folders the user allowed the task to write to. */
  allowWrite: z.array(z.string()),
  /** The section where the size cap cut the page text, or null. */
  cut: z.string().nullable(),
  /**
   * What the page last put in each field. A field that still holds it was not edited since;
   * null: the page did not fill it (the user had typed it first).
   */
  filled: z.object({
    title: z.string().nullable(),
    prompt: z.string().nullable(),
    acceptance: z.string().nullable(),
  }),
  /** The page-text block (the "The page …" line to the open questions) now in the description. */
  block: z.string(),
});
export type LinkedPage = z.infer<typeof LinkedPageSchema>;

/** The New task fields a page fills. */
export type PageFields = { title: string; prompt: string; acceptance: string };

/** What the create request carries for a task linked to a page. */
export type PageTaskInput = NonNullable<CreateLeadTasksRequest["tasks"][number]["page"]>;

/** The page-text block of a draft's prompt: everything after its description. */
export function pageBlock(response: PageDraftResponse): string {
  const lead = `${response.draft.description}\n\n`;
  const { prompt } = response.draft;
  return prompt.startsWith(lead) ? prompt.slice(lead.length) : prompt;
}

/** The section the size cap cut, from the cut line at the end of the page text. */
export function cutSection(response: PageDraftResponse): string | null {
  if (!response.cut) return null;
  const found = [...response.draft.prompt.matchAll(/…cut: see page v\d+, section ([a-z0-9-]+)/g)];
  return found.at(-1)?.[1] ?? null;
}

/** The `sections` value for the draft route and the create request. */
export function sectionsParam(linked: Pick<LinkedPage, "sections" | "ticked">): string[] | "all" {
  return linked.ticked.length === linked.sections.length ? "all" : [...linked.ticked];
}

/** Ticking or unticking one section, keeping page order; the last ticked section stays. */
export function toggleSection(linked: LinkedPage, id: string, on: boolean): string[] {
  const next = on ? [...linked.ticked, id] : linked.ticked.filter((entry) => entry !== id);
  if (next.length === 0) return linked.ticked;
  return linked.sections.map((section) => section.id).filter((entry) => next.includes(entry));
}

/**
 * Importing a page version (every section) into the form. An empty field takes the page's
 * value; a typed one is kept, and a typed description gets the page text after it, so the lead
 * still receives the page.
 */
export function firstImport(
  fields: PageFields,
  response: PageDraftResponse,
  folders: string[],
): { fields: PageFields; linked: LinkedPage } {
  const { draft, page, version } = response;
  const block = pageBlock(response);
  const typed = (value: string) => value.trim() !== "";
  const title = typed(fields.title) ? fields.title : draft.title;
  const prompt = typed(fields.prompt) ? `${fields.prompt.trimEnd()}\n\n${block}` : draft.prompt;
  const acceptance = typed(fields.acceptance)
    ? fields.acceptance
    : (draft.acceptanceCriteria ?? "");
  const sections = response.sections.map(({ id, title }) => ({ id, title }));
  return {
    fields: { title, prompt, acceptance },
    linked: {
      pageId: page.id,
      title: page.title,
      version: version.n,
      sections,
      ticked: sections.map((section) => section.id),
      folders,
      allowWrite: [],
      cut: cutSection(response),
      filled: {
        title: typed(fields.title) ? null : title,
        prompt: typed(fields.prompt) ? null : prompt,
        acceptance: typed(fields.acceptance) ? null : acceptance,
      },
      block,
    },
  };
}

/**
 * New ticks: a field the user has not edited since the page filled it takes the new draft's
 * value. In an edited description only the page-text block is swapped, so the lead gets the
 * ticked sections while the user's words stay.
 */
export function retick(
  fields: PageFields,
  linked: LinkedPage,
  response: PageDraftResponse,
  ticked: string[],
): { fields: PageFields; linked: LinkedPage; blockKept: boolean } {
  const { draft } = response;
  const block = pageBlock(response);
  const unedited = (key: keyof PageFields) =>
    linked.filled[key] !== null && fields[key] === linked.filled[key];
  // The page text was changed in the description: nothing moves, not even the ticks, so the
  // sections sent keep matching the text (the form asks to put the page text back).
  if (!unedited("prompt") && !pageFenceIntact(fields.prompt, linked.block))
    return { fields, linked, blockKept: true };
  const title = unedited("title") ? draft.title : fields.title;
  const acceptance = unedited("acceptance") ? (draft.acceptanceCriteria ?? "") : fields.acceptance;
  const prompt = unedited("prompt")
    ? draft.prompt
    : fields.prompt.replace(linked.block, () => block);
  const blockKept = false;
  return {
    fields: { title, prompt, acceptance },
    linked: {
      ...linked,
      ticked,
      cut: cutSection(response),
      filled: {
        title: unedited("title") ? title : linked.filled.title,
        prompt: unedited("prompt") ? prompt : linked.filled.prompt,
        acceptance: unedited("acceptance") ? acceptance : linked.filled.acceptance,
      },
      block: blockKept ? linked.block : block,
    },
    blockKept,
  };
}

const OPENING = /^<<<KITH PAGE TEXT [0-9a-f]+$/;
const CLOSING = /^KITH PAGE TEXT [0-9a-f]+>>>$/;

function occurrences(text: string, part: string): number {
  if (!part) return 0;
  let count = 0;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length))
    count += 1;
  return count;
}

/**
 * The page text in the description is whole: exactly one opening and one closing fence line
 * (the block's own, opening first), and the text between them is the block for the current
 * ticks. Only then may a page-linked task be created.
 */
export function pageFenceIntact(prompt: string, block: string): boolean {
  const lines = prompt.split("\n");
  return (
    lines.filter((line) => OPENING.test(line)).length === 1 &&
    lines.filter((line) => CLOSING.test(line)).length === 1 &&
    occurrences(prompt, block) === 1
  );
}

/**
 * Why the page text is not whole, or null when it is. `stray`: a fence line of another block
 * (another hex) is in the description, which Put back does not remove; `changed`: the block
 * itself was edited, so Put back is what repairs it.
 */
export function pageTextIssue(
  prompt: string,
  block: string,
): { stray: boolean; changed: boolean } | null {
  if (pageFenceIntact(prompt, block)) return null;
  const own = block.split("\n").filter((line) => OPENING.test(line) || CLOSING.test(line));
  const lines = prompt.split("\n");
  const isStray = (line: string) =>
    (OPENING.test(line) || CLOSING.test(line)) && !own.includes(line);
  const stray = lines.some(isStray);
  const rest = lines.filter((line) => !isStray(line)).join("\n");
  return { stray, changed: !pageFenceIntact(rest, block) };
}

/** Joins the user's text before and after the removed page text. */
const joinParts = (parts: string[]) =>
  parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");

/**
 * The description without the page text: every exact copy of the block, or, when it was edited,
 * the lines from its "The page …" line (or its fence) to its closing fence and the open
 * questions after it (to the end when the closing fence is gone). The user's own text stays.
 */
export function removePageBlock(prompt: string, block: string): string {
  if (occurrences(prompt, block) > 0) return joinParts(prompt.split(block));
  const own = block.split("\n");
  const opening = own.find((line) => OPENING.test(line));
  const closing = own.find((line) => CLOSING.test(line));
  const header = own[0];
  const closingAt = closing ? own.indexOf(closing) : -1;
  const after = closingAt >= 0 ? own.slice(closingAt + 1) : [];
  const lines = prompt.split("\n");
  const h = header !== undefined && header !== opening ? lines.indexOf(header) : -1;
  const o = opening ? lines.indexOf(opening) : -1;
  const c = closing ? lines.indexOf(closing) : -1;
  const found = [h, o].filter((at) => at >= 0);
  const start = found.length ? Math.min(...found) : c >= 0 ? Math.max(0, c - closingAt) : -1;
  if (start < 0) return prompt;
  let end = lines.length;
  if (c >= start) {
    end = c + 1;
    for (const line of after) if (lines[end] === line) end += 1;
  }
  // Stray fence lines of this block go too: no unbalanced fence is left behind.
  const kept = (part: string[]) =>
    part.filter((line) => line !== opening && line !== closing).join("\n");
  return joinParts([kept(lines.slice(0, start)), kept(lines.slice(end))]);
}

/** "Put the page text back": the fresh block where the old one was (or after the text). */
export function putBackBlock(prompt: string, oldBlock: string, freshBlock: string): string {
  return joinParts([removePageBlock(prompt, oldBlock), freshBlock]);
}

/** "Check the description" after unticking: the page wrote it, from the whole page, and it is unedited. */
export function descriptionHint(linked: LinkedPage, prompt: string): boolean {
  return (
    linked.filled.prompt !== null &&
    prompt === linked.filled.prompt &&
    linked.ticked.length < linked.sections.length
  );
}

/** The page part of the create request. */
export function pageCreateInput(linked: LinkedPage): PageTaskInput {
  const allowWrite = linked.allowWrite.filter((folder) => linked.folders.includes(folder));
  return {
    pageId: linked.pageId,
    version: linked.version,
    sections: sectionsParam(linked),
    ...(allowWrite.length ? { allowWrite } : {}),
  };
}

/** `GET /api/projects/suggest`: the Git repository above a folder and the Kith project there. */
export type ProjectSuggestion = {
  repoRoot: string | null;
  project: { id: string; name: string } | null;
  inProject: boolean;
};

/** What Kith knows about one page folder: still checking, gone, or where it lives. */
export type FolderCheck =
  | { state: "checking" }
  | { state: "missing" }
  | { state: "unknown" }
  | { state: "ok"; suggestion: ProjectSuggestion };

/** How a page folder relates to the dialog's project. */
export type FolderPlace =
  | { kind: "in-project" }
  | { kind: "other-project"; project: { id: string; name: string } }
  | { kind: "add"; repoRoot: string }
  | { kind: "missing" }
  | { kind: "none" };

export function folderPlace(check: FolderCheck | undefined, projectId: string): FolderPlace {
  if (check?.state === "missing") return { kind: "missing" };
  if (check?.state !== "ok") return { kind: "none" };
  const { project, repoRoot, inProject } = check.suggestion;
  if (project && project.id === projectId)
    return inProject ? { kind: "in-project" } : { kind: "none" };
  if (project) return { kind: "other-project", project };
  if (repoRoot) return { kind: "add", repoRoot };
  return { kind: "none" };
}

/** One suggestion per target (a project or a repository), from the first folder that leads there. */
export type ProjectSuggestionNote = {
  key: string;
  folder: string;
  place: Extract<FolderPlace, { kind: "other-project" | "add" }>;
};

export function projectSuggestions(
  folders: string[],
  checks: Record<string, FolderCheck>,
  projectId: string,
  dismissed: string[],
): ProjectSuggestionNote[] {
  const notes: ProjectSuggestionNote[] = [];
  for (const folder of folders) {
    const place = folderPlace(checks[folder], projectId);
    if (place.kind !== "other-project" && place.kind !== "add") continue;
    const key = place.kind === "add" ? `repo:${place.repoRoot}` : `project:${place.project.id}`;
    if (dismissed.includes(key) || notes.some((note) => note.key === key)) continue;
    notes.push({ key, folder, place });
  }
  return notes;
}

/** Page… in Import from: on when some page has a saved version. */
export function hasImportablePages(lists: { latestVersion?: number | null }[][]): boolean {
  return lists.some((list) => list.some((page) => Boolean(page.latestVersion)));
}

/** The New task dialog that "Work on this →" opens: the page's project, the version shown. */
export function taskFormForPage(
  page: { id: string; projectId: string | null },
  version: number,
): { projectId?: string; page: { pageId: string; version: number } } {
  return {
    ...(page.projectId ? { projectId: page.projectId } : {}),
    page: { pageId: page.id, version },
  };
}
