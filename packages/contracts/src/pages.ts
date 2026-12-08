import { z } from "zod";

export const PAGE_LIMITS = { maxBytes: 10 * 1024 * 1024, frameTextMax: 4000 } as const;

/** A section id on a page, as the page summary lists it. */
export const SECTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** One line of text: no control characters (no newlines, tabs or NUL). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
const ONE_LINE = /^[^\u0000-\u001f\u007f]*$/;

const SectionRefSchema = z.string().max(64).nullable();
const PageItemSchema = z.object({
  text: z.string().min(1).max(1000),
  section: SectionRefSchema,
});

/** The summary a page carries in its `<script type="application/json" id="kith-page">`. */
export const PageSummarySchema = z.object({
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(4000),
  doneWhen: z.array(PageItemSchema).max(50).optional(),
  openQuestions: z.array(PageItemSchema).max(50).optional(),
  sections: z
    .array(z.string().regex(SECTION_ID))
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, "section ids must be unique"),
});
export type PageSummary = z.infer<typeof PageSummarySchema>;

/** The most comments one message carries, and the longest comment. */
export const PAGE_COMMENTS_MAX = 20;
export const PAGE_COMMENT_MAX = 4000;

/** The farthest a place the frame reports may lie from its view's corner, in CSS pixels. */
export const FRAME_RECT_MAX = 100_000;

const FrameCoordinate = z.number().finite().min(-FRAME_RECT_MAX).max(FRAME_RECT_MAX);
const FrameSize = z.number().finite().min(0).max(FRAME_RECT_MAX);

/**
 * A box in the frame's view (CSS px from its top-left corner), as the frame reports it: where a
 * selection or a commented part is. Untrusted: Kith only ever clamps it to the frame's box.
 */
export const FrameRectSchema = z.strictObject({
  x: FrameCoordinate,
  y: FrameCoordinate,
  width: FrameSize,
  height: FrameSize,
});
export type FrameRect = z.infer<typeof FrameRectSchema>;

/**
 * What the page frame may send to Kith. Everything from the frame is untrusted: a script error;
 * the part of the page the user chose (its section, its label, the text; never HTML) and where it
 * is; that the choice was dismissed; where the choice moved to (the frame scrolled or resized);
 * and where the comments Kith asked it to follow (`track`) now are.
 */
export const FrameToKithMessageSchema = z.union([
  z.strictObject({
    type: z.literal("error"),
    message: z.string().max(PAGE_LIMITS.frameTextMax),
  }),
  z.strictObject({
    type: z.literal("select"),
    section: z.string().max(64).regex(SECTION_ID).nullable(),
    label: z.string().max(200).regex(ONE_LINE).nullable(),
    text: z.string().min(1).max(PAGE_LIMITS.frameTextMax).regex(ONE_LINE),
    rect: FrameRectSchema.nullable().optional(),
    /** The text of the section's first heading: how Kith names the section (the page's text). */
    heading: z.string().max(120).regex(ONE_LINE).nullable().optional(),
  }),
  z.strictObject({ type: z.literal("deselect") }),
  z.strictObject({ type: z.literal("position"), rect: FrameRectSchema.nullable() }),
  z.strictObject({
    type: z.literal("anchors"),
    items: z
      .array(
        z.strictObject({
          n: z.number().int().min(1).max(PAGE_COMMENTS_MAX),
          rect: FrameRectSchema.nullable(),
        }),
      )
      .max(PAGE_COMMENTS_MAX),
  }),
]);
export type FrameToKithMessage = z.infer<typeof FrameToKithMessageSchema>;

/** A comment the frame follows: its number on the screen and the part it was made on. */
export interface FrameAnchor {
  n: number;
  section: string | null;
  label: string | null;
  text: string;
}

/**
 * What Kith sends to the page frame. Never parsed as input from the frame. `track` asks it to
 * find these parts and report where they are (`anchors`), again on scroll and resize; `reveal`
 * scrolls comment `n`'s part into view; `clear` drops the page's selection.
 */
export type KithToFrameMessage =
  | { type: "print" }
  | { type: "track"; anchors: FrameAnchor[] }
  | { type: "reveal"; n: number }
  | { type: "clear" };

export function parseFrameMessage(data: unknown): FrameToKithMessage | null {
  const parsed = FrameToKithMessageSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

/** The agents that make pages. */
export const PageRuntimeSchema = z.enum(["codex", "claude", "opencode", "pi"]);
export type PageRuntime = z.infer<typeof PageRuntimeSchema>;
/** The agents that make pages, in the order they are offered. */
export const PAGE_RUNTIMES: readonly PageRuntime[] = PageRuntimeSchema.options;

export const PageStatusSchema = z.enum(["idle", "working", "needs_you", "interrupted"]);
export type PageStatus = z.infer<typeof PageStatusSchema>;

/** A model with a context below this many tokens may not fit page work: the create screen warns. */
export const SMALL_CONTEXT_TOKENS = 48_000;

/** A context size as the screens show it: 32768 is "32.8K", 200000 "200K", 1000000 "1M". */
export function formatContextTokens(tokens: number): string {
  const trim = (value: number) => value.toFixed(1).replace(/\.0$/, "");
  if (tokens >= 1_000_000) return `${trim(tokens / 1_000_000)}M`;
  if (tokens >= 1000) return `${trim(tokens / 1000)}K`;
  return String(tokens);
}

/**
 * Which websites the page's agent may open: `ask` asks the user about each new site, `none` reaches
 * only its model service, `any` opens any site without asking (saved deny rules still apply).
 */
export const PageWebsitesModeSchema = z.enum(["ask", "none", "any"]);
export type PageWebsitesMode = z.infer<typeof PageWebsitesModeSchema>;

export const PageSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string().nullable(),
  runtime: PageRuntimeSchema,
  model: z.string(),
  reasoning: z.string().nullable(),
  status: PageStatusSchema,
  /** The last turn did not start or fit: the model's context is too small. Cleared on a switch. */
  needsBiggerModel: z.boolean(),
  /** The task whose agent made the page (it may since be deleted); null for a page from Pages. */
  taskId: z.string().nullable(),
  /** That task's title; null for a page from Pages or when the task was deleted. */
  taskTitle: z.string().nullable(),
  /** The page was made by a task that no longer exists. */
  taskDeleted: z.boolean(),
  /** Which websites its agent may open (a task's page has no agent of its own: unused). */
  websitesMode: PageWebsitesModeSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Page = z.infer<typeof PageSchema>;

/** Which page sections (by id) a version added, removed or changed against the version before. */
export const PageChangesSchema = z.object({
  added: z.array(z.string()),
  removed: z.array(z.string()),
  changed: z.array(z.string()),
  /** What lies outside every section (the head, a shared script or style) changed too. */
  pageWide: z.boolean(),
});
export type PageChanges = z.infer<typeof PageChangesSchema>;

/** A saved version. It never changes, except the script error the user's browser reported. */
export const PageVersionSchema = z.object({
  pageId: z.string(),
  n: z.number().int().positive(),
  whatChanged: z.string(),
  sha256: z.string(),
  summary: PageSummarySchema,
  scriptError: z.string().nullable(),
  createdAt: z.string(),
  /** Null for versions saved before Kith recorded section changes. */
  changes: PageChangesSchema.nullable(),
});
export type PageVersion = z.infer<typeof PageVersionSchema>;

/** The part of a page a message points at. Its text comes from the page: untrusted. */
export const PagePartSchema = z.object({
  section: z.string().max(64).regex(SECTION_ID).nullable(),
  label: z.string().max(200).nullable(),
  text: z.string().max(PAGE_LIMITS.frameTextMax),
  version: z.number().int().positive(),
});
export type PagePart = z.infer<typeof PagePartSchema>;

/** A comment on a part of the page: the part (the page's text) and the user's own words. */
export const PagePartCommentSchema = z.object({
  part: PagePartSchema,
  comment: z
    .string()
    .max(PAGE_COMMENT_MAX)
    .refine((text) => text.trim().length > 0, "write a comment"),
});
export type PagePartComment = z.infer<typeof PagePartCommentSchema>;

export const PageMessageRoleSchema = z.enum(["user", "assistant", "system"]);
export type PageMessageRole = z.infer<typeof PageMessageRoleSchema>;

export const PageMessageStatusSchema = z.enum([
  "queued",
  "reading",
  "streaming",
  "done",
  "failed",
  "interrupted",
]);
export type PageMessageStatus = z.infer<typeof PageMessageStatusSchema>;

/** The most files one message (or a new page's request) carries. */
export const PAGE_ATTACHMENTS_MAX = 8;

/**
 * A file the user attached to a page message: kept in Kith's data folder under a name Kith
 * made; `name` is the uploaded name made safe to show (never used as a path).
 */
export const PageAttachmentSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  mediaType: z.enum(["image/png", "image/jpeg", "text/plain", "application/pdf"]),
  bytes: z.number().int().positive(),
});
export type PageAttachment = z.infer<typeof PageAttachmentSchema>;

/** Uploaded files to send with a message: up to eight, each once. */
export const PageAttachmentIdsSchema = z
  .array(z.string().uuid())
  .max(PAGE_ATTACHMENTS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, "attach each file once");

/** A library id: lowercase letters, digits and hyphens, starting with a letter. */
export const PageLibraryIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/**
 * An agent's request for a library that Kith does not offer yet (`request_library`), shown in the
 * page's Chat with **Add <name>** and **Not now**. Nothing is installed by the request itself.
 * `reason` is the agent's text, shown as plain text.
 */
export const PageLibraryRequestSchema = z.object({
  id: PageLibraryIdSchema,
  name: z.string(),
  reason: z.string(),
  /** `not_now`: the user dismissed it. */
  answer: z.enum(["not_now"]).nullable(),
});
export type PageLibraryRequest = z.infer<typeof PageLibraryRequestSchema>;

/**
 * Kith's card when a turn ended with the work file changed and nothing published: the user
 * previews it, publishes it, or discards it. `sha256`: the draft as the card was made; Publish and
 * Discard refuse once the file differs. `problems`: why the last Publish failed the check.
 * `told`: the agent was told the user's choice (in its next turn).
 */
export const PageDraftCardSchema = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  whatChanged: z.string(),
  state: z.enum(["open", "published", "discarded", "superseded"]),
  version: z.number().int().positive().nullable(),
  problems: z.array(z.string()),
  told: z.boolean(),
});
export type PageDraftCard = z.infer<typeof PageDraftCardSchema>;

export const PageMessageSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  role: PageMessageRoleSchema,
  text: z.string(),
  status: PageMessageStatusSchema,
  /** The comments on parts of the page this message carries; its text is then a general note. */
  parts: z.array(PagePartCommentSchema),
  /** The version this message made, or the version it was written on. */
  versionN: z.number().int().positive().nullable(),
  /** The files the user attached to this message. */
  attachments: z.array(PageAttachmentSchema),
  /** Kith's note that the agent asks for a library; absent on every other message. */
  libraryRequest: PageLibraryRequestSchema.optional(),
  /** Kith's card of a draft the agent left unpublished; absent on every other message. */
  draft: PageDraftCardSchema.optional(),
  /**
   * Kith's note of an "Always" answer: where the rule was saved (a project's settings, or
   * Settings → Pages when `projectId` is null); absent on every other message.
   */
  savedRule: z
    .object({ projectId: z.string().nullable(), projectName: z.string().nullable() })
    .optional(),
  createdAt: z.string(),
});
export type PageMessage = z.infer<typeof PageMessageSchema>;

const AbsolutePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/"), "must be an absolute path");

export const CreatePageInputSchema = z.object({
  request: z.string().min(1).max(20000),
  projectId: z.string().nullable().optional(),
  folders: z.array(AbsolutePathSchema).max(20),
  pointAt: z.array(z.string().min(1).max(4096)).max(20),
  runtime: PageRuntimeSchema,
  model: z.string().min(1).max(200),
  reasoning: z.string().min(1).max(50).nullable().optional(),
  /** Files uploaded before the page existed (`POST /api/pages/attachments`). */
  attachmentIds: PageAttachmentIdsSchema.optional(),
  /** The skills the page's agent gets. Left out: the project's page skills, else the built-in ones. */
  skillIds: z.array(z.string().min(1).max(200)).max(50).optional(),
});
export type CreatePageInput = z.infer<typeof CreatePageInputSchema>;

/** The longest text a user may send a page's Chat. */
export const PAGE_MESSAGE_MAX = 20000;

/**
 * `POST /api/pages/:id/messages`: a message, with comments on parts of the page (`parts`; the
 * text is then an optional general note). `part` is one comment whose text is the comment.
 */
export const PostPageMessageInputSchema = z
  .object({
    text: z.string().max(PAGE_MESSAGE_MAX),
    part: PagePartSchema.nullable().optional(),
    parts: z.array(PagePartCommentSchema).max(PAGE_COMMENTS_MAX).optional(),
    /** Files uploaded for this page (`POST /api/pages/:id/attachments`). */
    attachmentIds: PageAttachmentIdsSchema.optional(),
  })
  .refine((input) => !(input.part && input.parts), "send part or parts, not both")
  .refine(
    (input) =>
      input.text.trim().length > 0 ||
      (input.parts?.length ?? 0) > 0 ||
      (input.attachmentIds?.length ?? 0) > 0,
    "write a message first",
  )
  .refine((input) => !input.part || input.text.length <= PAGE_COMMENT_MAX, "comment too long");
export type PostPageMessageInput = z.infer<typeof PostPageMessageInputSchema>;

/** The comments a posted message carries: `part` is one comment, the text being its comment. */
export function postedComments(input: PostPageMessageInput): PagePartComment[] {
  if (input.parts) return input.parts;
  return input.part ? [{ part: input.part, comment: input.text }] : [];
}

/** `POST /api/pages/:id/agent`: continue the page with another agent. */
export const SetPageAgentInputSchema = z.object({
  runtime: PageRuntimeSchema,
  model: z.string().min(1).max(200),
  reasoning: z.string().min(1).max(50).nullable().optional(),
});
export type SetPageAgentInput = z.infer<typeof SetPageAgentInputSchema>;

/** A website or folder the page's agent may (allow) or may not (deny) use, for this page only. */
export const PageAccessEntrySchema = z.object({
  kind: z.enum(["site", "folder"]),
  value: z.string().min(1).max(4096),
  action: z.enum(["allow", "deny"]),
});
export type PageAccessEntry = z.infer<typeof PageAccessEntrySchema>;

/** What the page's agent may reach beyond its project: the websites mode and the page's lists. */
export const PageAccessSchema = z.object({
  websitesMode: PageWebsitesModeSchema,
  /**
   * Why "Allow any site" is off (Kith uses a proxy, so the sandbox can't check where a connection
   * goes): the page then asks about each new site. Null when it is available.
   */
  anySiteOff: z.string().nullable(),
  sitesAllowed: z.array(z.string()),
  sitesDenied: z.array(z.string()),
  foldersDenied: z.array(z.string()),
});
export type PageAccess = z.infer<typeof PageAccessSchema>;

/** `PATCH /api/pages/:id/access`: the websites mode (applies from the agent's next turn). */
export const SetPageAccessInputSchema = z.object({ websitesMode: PageWebsitesModeSchema });

/** `POST` / `DELETE /api/pages/:id/folders`: a folder the page's agent reads (from its next turn). */
export const PageFolderInputSchema = z.object({ path: z.string().min(1).max(4096) });

/** What was chosen when the page was made, as it is now (the page's settings panel). */
export const PageSettingsSchema = z.object({
  /** The project's name; null with no project (or `projectMissing`: its project is gone). */
  projectName: z.string().nullable(),
  projectMissing: z.boolean(),
  /** "Look here first": paths in the project the agent reads first. */
  pointAt: z.array(z.string()),
  /** The skills chosen, by id; null for a page made before they were kept (see skillNames). */
  skillIds: z.array(z.string()).nullable(),
  /** The names of the page's own copies of its skills. */
  skillNames: z.array(z.string()),
  /** The files sent in the page's Chat (with the first request too). */
  attachments: z.array(
    z.object({ id: z.string(), name: z.string(), mediaType: z.string(), bytes: z.number() }),
  ),
});
export type PageSettings = z.infer<typeof PageSettingsSchema>;

/** `PATCH /api/pages/:id/point-at`: "Look here first", from the agent's next turn. */
export const SetPagePointAtInputSchema = z.object({
  pointAt: z.array(z.string().trim().min(1).max(4096)).max(20),
});

/** `PATCH /api/pages/:id/skills`: the page's skills, from the agent's next turn. */
export const SetPageSkillsInputSchema = z.object({
  skillIds: z.array(z.string().min(1).max(200)).max(200),
});

/** `DELETE /api/pages/:id/access`: remove one entry of the page's lists. */
export const RemovePageAccessInputSchema = PageAccessEntrySchema;

/**
 * A question the page's agent waits on (a website or a folder), shaped like a task's sandbox
 * question so the same box shows it.
 */
export const PageQuestionSchema = z.object({
  id: z.string(),
  kind: z.literal("permission"),
  operation: z.string(),
  resource: z.string().nullable(),
  displaySummary: z.string(),
  details: z.record(z.string(), z.unknown()),
  allowedResponses: z.array(z.string()),
  createdAt: z.string(),
});
export type PageQuestion = z.infer<typeof PageQuestionSchema>;

/** The answers to a page's question: for this page, always, deny, always deny. */
export const PAGE_QUESTION_RESPONSES = ["task", "always", "deny", "always_deny"] as const;

/** `POST /api/pages/:id/question`: the user's answer to the waiting question. */
export const AnswerPageQuestionInputSchema = z.object({
  id: z.string().min(1).max(200),
  response: z.enum(PAGE_QUESTION_RESPONSES),
});

/** `POST /api/pages/:id/secret-override`: the user's answer about the flagged text. */
export const PageSecretOverrideInputSchema = z.object({ allow: z.boolean() });

/**
 * `POST /api/pages/:id/versions/:n/script-error`: what the page's script hit in the user's
 * browser. Kith keeps the first `PAGE_LIMITS.frameTextMax` characters.
 */
export const PageScriptErrorInputSchema = z.object({
  message: z.string().min(1).max(PAGE_MESSAGE_MAX),
});

/** `GET /api/pages/renderer`: whether Kith has its browser (Chromium), and why not if it has not. */
export const PageRendererStatusSchema = z.object({
  available: z.boolean(),
  detail: z.string().nullable(),
});
export type PageRendererStatus = z.infer<typeof PageRendererStatusSchema>;

/**
 * A library in Settings → Pages → Libraries. `built-in`: shipped with Kith, on or off only;
 * `npm`: downloaded by Kith from the npm registry; `file`: added by the user from a file;
 * `available`: offered, not added yet.
 */
export const PageLibraryInfoSchema = z.object({
  id: PageLibraryIdSchema,
  name: z.string(),
  /** Null while not added. */
  version: z.string().nullable(),
  source: z.enum(["built-in", "npm", "file", "available"]),
  license: z.string(),
  use: z.string(),
  installed: z.boolean(),
  /** Off: not offered to page agents; pages that use it keep working. */
  enabled: z.boolean(),
  /** The files Kith keeps and puts in a page, each with its sha256 (none while not added). */
  files: z.array(z.object({ file: z.string(), bytes: z.number().int(), sha256: z.string() })),
  /** Available ones: the npm packages Kith downloads. */
  packages: z.array(z.string()),
  /** How many page versions use it (libraries the user added). */
  versions: z.number().int(),
});
export type PageLibraryInfo = z.infer<typeof PageLibraryInfoSchema>;

/** A file uploaded for Add from file, staged until the user confirms. */
export const PageLibraryUploadSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(["script", "style"]),
  bytes: z.number().int().positive(),
  sha256: z.string(),
});
export type PageLibraryUpload = z.infer<typeof PageLibraryUploadSchema>;

/** `POST /api/pages/libraries/from-file`: add (or, with `replaces`, replace) a library from files. */
export const AddPageLibraryFileInputSchema = z.object({
  name: z.string().trim().min(1).max(60).regex(ONE_LINE, "one line"),
  version: z
    .string()
    .trim()
    .regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/, "letters, digits, dots, plus, hyphens"),
  script: z.string().uuid(),
  style: z.string().uuid().optional(),
  license: z.string().trim().max(200).optional(),
  use: z.string().trim().max(300).optional(),
  replaces: PageLibraryIdSchema.optional(),
});
export type AddPageLibraryFileInput = z.infer<typeof AddPageLibraryFileInputSchema>;

/** `POST /api/pages/libraries/:id/enabled`. */
export const SetPageLibraryEnabledInputSchema = z.object({ enabled: z.boolean() });

/** `DELETE /api/pages/libraries/:id`: removed at once, or kept (hidden) for the versions that use it. */
export const RemovePageLibraryResultSchema = z.object({
  removed: z.boolean(),
  versions: z.number().int(),
});
export type RemovePageLibraryResult = z.infer<typeof RemovePageLibraryResultSchema>;

/** A ticked section in a page's hand-off: how many characters of its Markdown the task gets. */
export const PageHandoffSectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** 0 when the size cap left it out. */
  chars: z.number().int().nonnegative(),
});
export type PageHandoffSection = z.infer<typeof PageHandoffSectionSchema>;

/** The task Kith proposes from a page version; the user edits it in the New task dialog. */
export const PageTaskDraftSchema = z.object({
  title: z.string(),
  /**
   * What comes before the page text in `prompt`: the page's summary, or, with sections left out,
   * a line naming the parts included.
   */
  description: z.string(),
  /** The summary, then the ticked sections' Markdown in a fenced page-text block, then the open questions. */
  prompt: z.string(),
  /** One per line, or null when the page has none for the ticked sections. */
  acceptanceCriteria: z.string().nullable(),
  openQuestions: z.string().nullable(),
});
export type PageTaskDraft = z.infer<typeof PageTaskDraftSchema>;

/** `GET /api/pages/:id/versions/:n/draft?sections=a,b`. */
export const PageDraftResponseSchema = z.object({
  page: PageSchema,
  version: PageVersionSchema,
  sections: z.array(PageHandoffSectionSchema),
  draft: PageTaskDraftSchema,
  /** True when the Markdown was cut at the size cap. */
  cut: z.boolean(),
});
export type PageDraftResponse = z.infer<typeof PageDraftResponseSchema>;

/** One part of a word diff: words both versions have, only the older one, or only the newer. */
export const PageDiffPartSchema = z.object({
  op: z.enum(["same", "add", "del"]),
  text: z.string(),
});
export type PageDiffPart = z.infer<typeof PageDiffPartSchema>;

/** `GET /api/pages/:id/versions/:n/changes`: what each changed section's Markdown differs by. */
export const PageChangesViewSchema = z.object({
  from: z.number().int().positive(),
  to: z.number().int().positive(),
  sections: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      status: z.enum(["changed", "added", "removed"]),
      diff: z.array(PageDiffPartSchema),
    }),
  ),
  /** Something outside every section changed too. */
  pageWide: z.boolean(),
  /** A section was too long to compare word by word, or its Markdown was cut at the size cap. */
  cut: z.boolean(),
});
export type PageChangesView = z.infer<typeof PageChangesViewSchema>;
