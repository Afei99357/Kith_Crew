import { PageAttachmentSchema, PageRuntimeSchema, type Project } from "@kith/contracts";
import { z } from "zod";
import { createDraftSignal, type DraftSummary } from "./draftSignal.js";
import type { View } from "./types.js";

/**
 * What the New page screen keeps while you are away from it. Pages are not made per project
 * (the project is one of the screen's fields), so there is one page draft, kept like a task
 * draft: in this browser tab's session storage.
 */
export const PageDraftSchema = z.object({
  savedAt: z.number().optional(),
  request: z.string(),
  /** "" is No project. */
  projectId: z.string(),
  folders: z.array(z.string()),
  pointAt: z.array(z.string()),
  /** A "Point it at" path typed but not added yet. */
  pointInput: z.string(),
  runtime: PageRuntimeSchema.nullable(),
  model: z.string().nullable(),
  /** Absent until the user picks a level. */
  reasoning: z.string().nullable().optional(),
  /** Null: the defaults, until the user ticks a skill. */
  tickedSkills: z.array(z.string()).nullable(),
  /** Files already uploaded for the request, as a task draft keeps its attachments. */
  attachments: z.array(PageAttachmentSchema).max(8),
});
export type PageDraft = z.infer<typeof PageDraftSchema>;

export const BLANK_PAGE_DRAFT: PageDraft = {
  request: "",
  projectId: "",
  folders: [],
  pointAt: [],
  pointInput: "",
  runtime: null,
  model: null,
  tickedSkills: null,
  attachments: [],
};

const KEY = "kith.new-page-draft.v1";
const signal = createDraftSignal();
export const subscribePageDrafts = signal.subscribe;
export const pageDraftRevision = signal.revision;

export function readPageDraft(): PageDraft | null {
  try {
    const value = sessionStorage.getItem(KEY);
    return value ? PageDraftSchema.parse(JSON.parse(value)) : null;
  } catch {
    return null;
  }
}

export function savePageDraft(draft: PageDraft | null): void {
  try {
    if (draft) sessionStorage.setItem(KEY, JSON.stringify(draft));
    else sessionStorage.removeItem(KEY);
    signal.notify();
  } catch {
    /* Browser storage may be unavailable. */
  }
}

/**
 * Something the user typed, picked or attached. The project alone is not: the Projects page's
 * New page presets it, as a task draft's project is not its content.
 */
export function hasPageDraftContent(draft: PageDraft): boolean {
  return Boolean(
    draft.request.trim() ||
      draft.folders.length ||
      draft.pointAt.length ||
      draft.pointInput.trim() ||
      draft.attachments.length ||
      draft.runtime ||
      draft.model ||
      draft.reasoning !== undefined ||
      draft.tickedSkills,
  );
}

const TITLE_LENGTH = 80;

export function pageDraftTitle(draft: PageDraft): string {
  const line = draft.request.trim().split("\n")[0]?.trim() ?? "";
  if (!line) return "Untitled draft";
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH)}…` : line;
}

/** The draft's title and its project, for the editing sign, the Pages list and the modal. */
export function pageDraftSummary(
  draft: PageDraft,
  projects: Pick<Project, "id" | "name">[],
): DraftSummary {
  return {
    title: pageDraftTitle(draft),
    where: projects.find((project) => project.id === draft.projectId)?.name ?? "No project",
  };
}

/** New page asks about the unfinished draft first (Resume skips the question). */
export function asksAboutPageDraft(next: View, hasDraft: boolean): boolean {
  return hasDraft && next.name === "page-new" && !next.resume;
}

/**
 * The New page screen's hold on the draft. A blank form saves nothing; once something is typed
 * (or the form was opened from the draft) it saves every change, even back to blank, as the
 * New task form does. `clear` drops the draft and stops saving, for a made or discarded page.
 */
export function createPageDraftSession(resumed: boolean) {
  let owned = resumed;
  let finished = false;
  let lastSaved: string | null = null;
  return {
    owns: () => owned && !finished,
    sync(current: PageDraft): void {
      if (finished || !(owned || hasPageDraftContent(current))) return;
      const signature = JSON.stringify(current);
      if (signature === lastSaved) return;
      lastSaved = signature;
      owned = true;
      savePageDraft({ ...current, savedAt: Date.now() });
    },
    clear(): void {
      finished = true;
      savePageDraft(null);
    },
  };
}
export type PageDraftSession = ReturnType<typeof createPageDraftSession>;
