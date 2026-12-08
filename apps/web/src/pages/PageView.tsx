import {
  type EventEnvelope,
  type FrameAnchor,
  PAGE_COMMENT_MAX,
  PAGE_COMMENTS_MAX,
  type Page,
  type PageAccessEntry,
  type PageChangesView,
  type PageDraftCard,
  type PageMessage,
  type PagePart,
  type PagePartComment,
  PagePartCommentSchema,
  type PageRuntime,
  type PageVersion,
  type PageWebsitesMode,
  runtimeProviderInfo,
} from "@kith/contracts";
import { type ReactNode, type Ref, useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  ApiError,
  api,
  errorMessage,
  type PageDetail,
  type PageOptions,
  pageDownloadUrl,
} from "../api.js";
import { ChatBubble, ChatText } from "../components/chat/ChatBubble.js";
import { ChatComposer } from "../components/chat/ChatComposer.js";
import { ChatTranscript, type ChatTranscriptControl } from "../components/chat/ChatTranscript.js";
import { SandboxQuestion } from "../components/SandboxQuestion.js";
import {
  clearFrameSelection,
  draftFrameSrc,
  focusFrame,
  frameSrc,
  listenToFrame,
  printFrame,
  revealAnchor,
  trackAnchors,
} from "../pageFrame.js";
import { reasoningLabel } from "../reasoning.js";
import type { PageProps } from "../types.js";
import { ErrorText } from "../ui.js";
import { createFrameStore, type FrameStore } from "./frameStore.js";
import { PageAccessLine, type PageAccessTarget, pageAccessSummary } from "./PageAccess.js";
import {
  AttachButton,
  droppedFiles,
  PageAttachmentCards,
  type PageUploads,
  UploadStatus,
  usePageUploads,
} from "./PageAttachments.js";
import { ChangesPanel } from "./PageChanges.js";
import { FrameOverlay, type FrameSelection, PendingComments } from "./PageComments.js";
import { PageSettingsButton, type PageSettingsFocus, PageSettingsPanel } from "./PageSettings.js";
import { TasksBehind } from "./PageTasksBehind.js";
import { agentLine, changeAgent, levelsOf, type PageAgentChoice } from "./pageAgent.js";
import {
  clampRect,
  composerHint,
  composerPlaceholder,
  frameAnchors,
  hasUnsaved,
  nextEditor,
  sendCommentsLabel,
  visibleArea,
} from "./pageOverlay.js";

/** How many Chat messages one read brings. */
const MESSAGE_PAGE = 50;
/** A task's updates read its shown page again at most this often. */
const REVISION_DEBOUNCE_MS = 500;

/**
 * The version picker's text: "v2 · what changed · changed: a, b · added: c · removed: d ·
 * page-wide changes" (the last when something outside every section changed).
 */
export function versionLabel(version: PageVersion): string {
  const parts = [`v${version.n}`, version.whatChanged];
  const { changes } = version;
  if (changes) {
    for (const [name, ids] of [
      ["changed", changes.changed],
      ["added", changes.added],
      ["removed", changes.removed],
    ] as const) {
      if (ids.length === 0) continue;
      const more = ids.length > 4 ? ` +${ids.length - 4}` : "";
      parts.push(`${name}: ${ids.slice(0, 4).join(", ")}${more}`);
    }
    if (changes.pageWide) parts.push("page-wide changes");
  }
  return parts.join(" · ");
}

/** The version to show: the one picked while it exists, otherwise the newest; null before any. */
export function shownVersion(versions: PageVersion[], picked: number | null): PageVersion | null {
  return (
    (picked !== null ? versions.find((version) => version.n === picked) : undefined) ??
    versions.at(-1) ??
    null
  );
}

/** The line above a message that points at a part of the page. Its text is the page's. */
export function partQuote(part: PagePart): string {
  const where = [part.section, part.label].filter(Boolean).join(" · ");
  return `On v${part.version}${where ? ` · ${where}` : ""}: “${part.text}”`;
}

/** A comment being written on a chosen part of the page. */
export interface PageComment {
  /** The part, with the version that was shown when it was chosen. Its text is the page's. */
  part: PagePart;
  text: string;
  /** Editing this pending comment (Save replaces its words) rather than writing a new one. */
  editId?: string;
  /** The section's heading in the page (its text), to name it; Kith's screen only. */
  title?: string | null;
}

/** The comment box's heading: "<section> · <label>", whichever exist. */
export function commentHeading(part: PagePart): string {
  return [part.section, part.label].filter(Boolean).join(" · ") || "Selected text";
}

/** How long a long quote is ("1,240 characters"), so a long tail is visibly there; null if short. */
export function quoteLength(text: string): string | null {
  return text.length > 280 ? `${text.length.toLocaleString("en-US")} characters` : null;
}

/** A quote from the page, its length first when long. */
function QuoteText({ text, children }: { text: string; children: string }) {
  const length = quoteLength(text);
  return (
    <>
      {length ? <span className="quote-length">{length} · </span> : null}
      {children}
    </>
  );
}

/** A sent message's comments: each quote from the page (its text) with the user's words. */
export function CommentParts({ parts }: { parts: readonly PagePartComment[] }) {
  return (
    <>
      {parts.map(({ part, comment: words }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a sent message's comments never change
        <div className="page-message-part" key={index}>
          <div className="chat-quote">
            <QuoteText text={part.text}>{partQuote(part)}</QuoteText>
          </div>
          <ChatText>{words}</ChatText>
        </div>
      ))}
    </>
  );
}

/** A message's general note: its text, unless it is its one comment's own words. */
export function commentsNote(text: string, parts: readonly PagePartComment[]): string {
  const [only, ...more] = parts;
  return only && more.length === 0 && only.comment === text ? "" : text;
}

/**
 * The request id of a send to a task: the same while the same content is retried (a retry after
 * a lost answer replays it, no second message), a new one for other content.
 */
export function batchRequest(
  current: { content: string; id: string } | null,
  content: string,
  make: () => string = () => crypto.randomUUID(),
): { content: string; id: string } {
  return current?.content === content ? current : { content, id: make() };
}

/** What Send now posts: the typed text with the part; null while nothing is typed. */
export function commentInput(comment: PageComment): { text: string; part: PagePart } | null {
  const text = comment.text.trim();
  return text ? { text, part: comment.part } : null;
}

/** A comment waiting in the list beside the frame until the user sends the list. */
export interface PendingComment extends PagePartComment {
  id: string;
  /** The section's heading when it was made (the page's text), to name it; never sent. */
  title?: string;
}

/** The most comments the list holds (one message carries at most this many). */
export const PENDING_MAX = PAGE_COMMENTS_MAX;

/** Where a page's pending comments are kept in the browser. */
export const pendingKey = (pageId: string) => `kith.page-comments.${pageId}`;

/**
 * The longest stored list Kith writes, with margin: 20 comments, each a quote and a comment of
 * 4000 characters plus a label, every character escaped as \uXXXX (6) in JSON, plus keys and
 * ids. A stored value longer than this is not one Kith wrote.
 */
export const PENDING_STORED_MAX = PENDING_MAX * (PAGE_COMMENT_MAX * 2 + 200 + 64) * 6 + 20_000;

const PendingListSchema = z
  .array(
    PagePartCommentSchema.extend({
      id: z.string().min(1).max(100),
      title: z.string().max(120).optional(),
    }),
  )
  .max(PENDING_MAX);

/** The pending comments a stored value holds; [] for nothing, or anything corrupt or too big. */
export function readPending(raw: string | null): PendingComment[] {
  if (raw === null || raw.length > PENDING_STORED_MAX) return [];
  try {
    const parsed = PendingListSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/**
 * The list another tab stored for this page (a `storage` event), validated as on load; null when
 * the change is not this page's list (another key, or the whole storage cleared).
 */
export function pendingFromStorage(
  pageId: string,
  change: { key: string | null; newValue: string | null },
): PendingComment[] | null {
  return change.key === pendingKey(pageId) ? readPending(change.newValue) : null;
}

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserStorage(): PendingStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** A page's pending comments as stored; [] when there are none or the storage fails. */
export function loadPending(
  pageId: string,
  storage: PendingStorage | null = browserStorage(),
): PendingComment[] {
  try {
    return readPending(storage?.getItem(pendingKey(pageId)) ?? null);
  } catch {
    return [];
  }
}

/** Keeps a page's pending comments (an empty list removes them); a failure is ignored. */
export function storePending(
  pageId: string,
  list: PendingComment[],
  storage: PendingStorage | null = browserStorage(),
): void {
  try {
    if (list.length) storage?.setItem(pendingKey(pageId), JSON.stringify(list));
    else storage?.removeItem(pendingKey(pageId));
  } catch {
    // Not kept for a reload; the list on the screen stays.
  }
}

/** The list with one more comment; the same list when the comment is empty or the list full. */
export function addPending(
  list: PendingComment[],
  part: PagePart,
  comment: string,
  id: string = crypto.randomUUID(),
  title?: string | null,
): PendingComment[] {
  const text = comment.trim().slice(0, PAGE_COMMENT_MAX);
  if (!text || list.length >= PENDING_MAX) return list;
  const heading = title?.trim().slice(0, 120);
  return [...list, { id, part, comment: text, ...(heading ? { title: heading } : {}) }];
}

/** The list with one comment's words changed; the same list when they would be empty. */
export function editPending(list: PendingComment[], id: string, comment: string) {
  const text = comment.trim().slice(0, PAGE_COMMENT_MAX);
  if (!text) return list;
  return list.map((item) => (item.id === id ? { ...item, comment: text } : item));
}

export function removePending(list: PendingComment[], id: string): PendingComment[] {
  return list.filter((item) => item.id !== id);
}

/** What Send N comments to Kith posts: the general note (may be empty) and each comment. */
export function pendingMessage(
  list: PendingComment[],
  note: string,
): { text: string; parts: PagePartComment[] } {
  return { text: note.trim(), parts: list.map(({ part, comment }) => ({ part, comment })) };
}

/** "1 comment", "3 comments". */
export const pendingLabel = (n: number) => `${n} ${n === 1 ? "comment" : "comments"}`;

/** A message's general note: its text, unless it is its one comment's own words. */
function messageNote(message: PageMessage): string {
  return commentsNote(message.text, message.parts);
}

const sameMessage = (a: PageMessage, b: PageMessage) =>
  a.id === b.id &&
  a.text === b.text &&
  a.status === b.status &&
  a.versionN === b.versionN &&
  a.libraryRequest?.answer === b.libraryRequest?.answer &&
  JSON.stringify(a.draft) === JSON.stringify(b.draft);

/**
 * The newest page of messages after the older ones already loaded. When the newest page does
 * not reach back to what was loaded (many messages arrived), it stands alone. When nothing
 * changed it returns `loaded` itself, so the Chat's scroll key changes only with the list.
 */
export function mergeLatest(loaded: PageMessage[], latest: PageMessage[]): PageMessage[] {
  if (!latest.length) return loaded;
  const at = loaded.findIndex((message) => message.id === latest[0]!.id);
  if (at === -1) return latest;
  const merged = [...loaded.slice(0, at), ...latest];
  const same =
    merged.length === loaded.length &&
    merged.every((message, index) => sameMessage(message, loaded[index]!));
  return same ? loaded : merged;
}

/** Whether the newest page of messages reaches back to what was loaded. */
export function reachesLoaded(loaded: PageMessage[], latest: PageMessage[]): boolean {
  return !latest.length || loaded.some((message) => message.id === latest[0]!.id);
}

/** An older page of messages above the loaded ones; `current` itself when it adds nothing. */
export function prependOlder(current: PageMessage[], older: PageMessage[]): PageMessage[] {
  const known = new Set(current.map((message) => message.id));
  const fresh = older.filter((message) => !known.has(message.id));
  return fresh.length ? [...fresh, ...current] : current;
}

/** Whether a draft preview still has its card open (closed by a submit, another tab…). */
export function openDraftShown(messages: readonly PageMessage[], sha256: string): boolean {
  return messages.some(
    (message) => message.draft?.state === "open" && message.draft.sha256 === sha256,
  );
}

/** What picking version `chosen` means: picking the newest follows the newest (null). */
export function pickTarget(chosen: number | null, newestN: number | null): number | null {
  return chosen === null || chosen === newestN ? null : chosen;
}

/** Whether to tell the server about version `n`'s error: once per version, never over one stored. */
export function shouldReport(reported: ReadonlySet<number>, n: number, stored: string | null) {
  return stored === null && !reported.has(n);
}

/** Whether a read's answer may be shown: only the newest read's. */
export function stillCurrent(loadId: number, latestLoadId: number): boolean {
  return loadId === latestLoadId;
}

/** Whether the page reads itself again: a new event for this page, or a new stream gap. */
export function needsReload(
  pageId: string,
  input: {
    eventPageId: unknown;
    eventId: number | null;
    handledEventId: number | null;
    gaps: number;
    handledGaps: number;
  },
): boolean {
  const newEvent =
    input.eventId !== null &&
    input.eventPageId === pageId &&
    input.eventId !== input.handledEventId;
  return newEvent || input.gaps > input.handledGaps;
}

const clock = (value: string) =>
  new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** What the screen's buttons do. */
export interface PageScreenActions {
  back(): void;
  /** Shows version `n`; null follows the newest. */
  pickVersion(n: number | null): void;
  stop(): void;
  print(): void;
  askFix(n: number, text: string): void;
  send(): void;
  setDraft(text: string): void;
  secret(allow: boolean): void;
  /** The user's answer to the website or folder question the agent waits on. */
  answerQuestion?(questionId: string, response: string): void;
  /** The websites mode, from the agent's next turn. */
  setWebsites?(mode: PageWebsitesMode): Promise<boolean>;
  /** Removes one entry of the page's allowed or denied lists. */
  removeAccess?(entry: PageAccessEntry): Promise<boolean>;
  /** Adds or removes a folder the page's agent reads. */
  addFolder?(path: string): Promise<boolean>;
  removeFolder?(path: string): Promise<boolean>;
  /** Page settings: the skills and "Look here first", from the agent's next turn. */
  setSkills?(ids: string[]): Promise<boolean>;
  setPointAt?(paths: string[]): Promise<boolean>;
  /** Opens the page's project. */
  openProject?(projectId: string): void;
  /** Where "Always" answers are kept: the project's settings (or Settings → Pages for none). */
  openRules?(projectId: string | null): void;
  /** The page's agent from the next message on: provider, model and thinking level. */
  switchAgent(runtime: PageRuntime, model: string, reasoning: string | null): void;
  loadOlder(): Promise<unknown> | undefined;
  /** "Work on this →": the New task dialog with the version shown imported. */
  workOnThis?(n: number): void;
  /** Ask Kith beside a selection: opens the editor on it. */
  askKith(): void;
  /** The editor: its text, Send now, Add to list (Save when editing), and ✕ (or Escape). */
  setComment(text: string): void;
  sendComment(): void;
  addComment(): void;
  cancelComment(): void;
  /** The pending list: change or remove one, the general note, and send them all. */
  editPending(id: string, comment: string): void;
  removePending(id: string): void;
  /** Opens the floating editor on a pending comment whose part is in view. */
  openPending(id: string): "floating" | "inline" | "kept";
  /** Scrolls the page to a pending comment's part and outlines it (its version shown first). */
  revealPending(id: string, from?: "marker" | "list"): void;
  /** The page frame finished loading a version. */
  frameLoaded?(): void;
  setNote(text: string): void;
  sendPending(): void;
  /** An agent's library request: Add <name> opens Settings → Pages → Libraries at it. */
  openLibrary(id: string): void;
  /** Not now, on an agent's library request. */
  libraryNotNow(messageId: string): void;
  /** A draft card's Preview: its draft in the frame, by its sha256 (null: the version again). */
  previewDraft?(sha256: string | null): void;
  /** A draft card's Publish and Discard. */
  publishDraft?(messageId: string): void;
  discardDraft?(messageId: string): void;
  /**
   * Open a task: the one that made a task's page, or one from the "running task uses an older
   * version" strip.
   */
  openTask?(taskId: string): void;
  /** Embedded in a task's tab: open the page in Pages. */
  openInPages?(): void;
}

/** A page open: Chat on the left, the page in its locked frame on the right. */
export function PageScreen({
  detail,
  messages,
  options,
  picked,
  frameError,
  draft,
  busy,
  comment,
  pending,
  note,
  actions,
  frameRef,
  transcript,
  section,
  uploads,
  embedded = false,
  selection = null,
  frameStore,
  settingsOpen: initialSettingsOpen = false,
  previewing = null,
  draftBusy = false,
}: {
  /** The open draft card's sha256 whose draft the frame shows instead of a version. */
  previewing?: string | null;
  /** A draft card's Publish or Discard is on its way. */
  draftBusy?: boolean;
  /** What the user chose in the page (the Ask Kith button shows beside it). */
  selection?: FrameSelection | null;
  /** Where things are in the frame (selection, comments, editor, the one revealed). */
  frameStore?: FrameStore;
  /** Start with the Page settings drawer open (tests). */
  settingsOpen?: boolean;
  /** Open the frame scrolled to this section. */
  section?: string;
  /** Inside a task's Pages tab: the page and its comments only, no crumb and no Chat. */
  embedded?: boolean;
  detail: PageDetail;
  messages: PageMessage[];
  options: PageOptions | null;
  /** The version the user picked; null follows the newest. */
  picked: number | null;
  /** The error the frame reported for the version shown, in this load. */
  frameError: string | null;
  draft: string;
  /** Something is being sent. */
  busy: boolean;
  /** The files attached to the next message (the 📎 button, a paste or a drop). */
  uploads?: PageUploads;
  /** The editor, open after Ask Kith on a chosen part (or Edit on a pending comment). */
  comment: PageComment | null;
  /** Comments waiting to be sent together, and the general note sent with them. */
  pending: PendingComment[];
  note: string;
  actions: PageScreenActions;
  frameRef?: Ref<HTMLIFrameElement>;
  transcript?: Ref<ChatTranscriptControl>;
}) {
  const { page, versions, pendingSecret } = detail;
  const question = detail.question ?? null;
  // The Page settings drawer, and the header button focus goes back to when it closes.
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  // The section the permissions line opened it at (each click scrolls there again).
  const [settingsFocus, setSettingsFocus] = useState<PageSettingsFocus | null>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsFocus(null);
    settingsButton.current?.focus();
  }, []);
  const openSettingsAt = (section: PageAccessTarget) => {
    setSettingsFocus((focus) => ({ section, n: (focus?.n ?? 0) + 1 }));
    setSettingsOpen(true);
  };
  const failed = async () => false;
  const settingsActions = {
    setWebsites: actions.setWebsites ?? failed,
    removeAccess: actions.removeAccess ?? failed,
    addFolder: actions.addFolder ?? failed,
    removeFolder: actions.removeFolder ?? failed,
    setSkills: actions.setSkills ?? failed,
    setPointAt: actions.setPointAt ?? failed,
    openRules: (projectId: string | null) => actions.openRules?.(projectId),
    openProject: (projectId: string) => actions.openProject?.(projectId),
    ...(actions.openTask ? { openTask: (taskId: string) => actions.openTask?.(taskId) } : {}),
  };
  const shown = shownVersion(versions, picked);
  const newest = versions.at(-1) ?? null;
  const working = page.status === "working";
  const needsYou = page.status === "needs_you";
  const lastNote = messages.findLast((message) => message.role === "system");
  const error = shown ? (frameError ?? shown.scriptError) : null;
  const previous = shown ? versions.find((version) => version.n === shown.n - 1) : undefined;
  const whatChanged = (n: number) => versions.find((version) => version.n === n)?.whatChanged;
  const pick = (n: number) => actions.pickVersion(pickTarget(n, newest?.n ?? null));
  // The draft shown in the frame: only an open card's.
  const previewed = previewing !== null && openDraftShown(messages, previewing) ? previewing : null;
  // A task's page has no page session: no Chat, no Stop, no other agent; comments go to the task.
  const [ownStore] = useState(createFrameStore);
  const store = frameStore ?? ownStore;
  const taskPage = page.taskId !== null;
  const canComment = !taskPage || !page.taskDeleted;
  const pendingBlock = (withNote: boolean) => (
    <PendingComments
      pending={pending}
      shown={shown?.n ?? null}
      store={store}
      busy={busy}
      actions={actions}
      {...(withNote ? { note } : {})}
    />
  );
  // The changes panel: read when asked for, shown only for the version it was read for.
  const [changes, setChanges] = useState<{ pageId: string; view: PageChangesView } | null>(null);
  const [changesError, setChangesError] = useState<string | null>(null);
  // Only the newest request counts; a version pick or Close drops one still on its way.
  const changesRequest = useRef(0);
  const closeChanges = () => {
    changesRequest.current++;
    setChanges(null);
    setChangesError(null);
  };
  const showChanges = (n: number) => {
    const id = ++changesRequest.current;
    setChangesError(null);
    api.pageChanges(page.id, n).then(
      (view) => {
        if (id === changesRequest.current) setChanges({ pageId: page.id, view });
      },
      (caught) => {
        if (id === changesRequest.current) setChangesError(errorMessage(caught));
      },
    );
  };
  const shownNumber = shown?.n ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the version shown changes
  useEffect(() => {
    changesRequest.current++;
    setChangesError(null);
  }, [shownNumber, page.id]);
  const hasChanges =
    shown !== null &&
    shown.n > 1 &&
    shown.changes !== null &&
    (shown.changes.pageWide ||
      shown.changes.changed.length + shown.changes.added.length + shown.changes.removed.length > 0);
  const openChanges =
    changes && shown && changes.pageId === page.id && changes.view.to === shown.n
      ? changes.view
      : null;

  const renderMessage = (message: PageMessage) => {
    const time = <time dateTime={message.createdAt}>{clock(message.createdAt)}</time>;
    const ended =
      message.status === "failed" ? (
        <span className="badge badge-danger">failed</span>
      ) : message.status === "interrupted" ? (
        <span className="badge badge-warn">stopped</span>
      ) : null;
    if (message.role === "user") {
      const note = messageNote(message);
      const status =
        message.status === "reading"
          ? "✓ Kith is reading now"
          : message.status === "queued"
            ? "Queued"
            : null;
      return (
        <ChatBubble
          from="user"
          key={message.id}
          meta={
            <>
              You · {time}
              {ended}
            </>
          }
          status={status}
          statusReading={message.status === "reading"}
        >
          <CommentParts parts={message.parts} />
          {note ? <ChatText>{note}</ChatText> : null}
          <PageAttachmentCards pageId={page.id} items={message.attachments} />
        </ChatBubble>
      );
    }
    if (message.role === "system" && message.draft) {
      return (
        <ChatBubble from="system" key={message.id} meta={<>Kith · {time}</>}>
          <ChatText>{message.text}</ChatText>
          <DraftCard
            messageId={message.id}
            card={message.draft}
            next={(newest?.n ?? 0) + 1}
            previewing={previewed === message.draft.sha256}
            busy={busy || draftBusy}
            actions={actions}
            pick={pick}
          />
        </ChatBubble>
      );
    }
    if (message.role === "system") {
      const request = message.libraryRequest;
      return (
        <ChatBubble from="system" key={message.id} meta={<>Kith · {time}</>}>
          <ChatText>{message.text}</ChatText>
          {message.savedRule && actions.openRules ? (
            <button
              type="button"
              className="link small"
              onClick={() => actions.openRules?.(message.savedRule?.projectId ?? null)}
            >
              {message.savedRule.projectId !== null
                ? `Open ${message.savedRule.projectName ?? "project"} settings →`
                : "Open Settings → Pages →"}
            </button>
          ) : null}
          {request && request.answer === null ? (
            <div className="row page-library-request">
              <button
                type="button"
                className="primary"
                onClick={() => actions.openLibrary(request.id)}
              >
                Add {request.name}
              </button>
              <button type="button" onClick={() => actions.libraryNotNow(message.id)}>
                Not now
              </button>
            </div>
          ) : request ? (
            <p className="muted small">Not now.</p>
          ) : null}
        </ChatBubble>
      );
    }
    const streaming = message.status === "streaming";
    const made = message.versionN;
    const change = made !== null ? whatChanged(made) : undefined;
    return (
      <ChatBubble
        from="assistant"
        key={message.id}
        meta={
          <>
            Kith · {time}
            {ended}
          </>
        }
        streaming={streaming}
      >
        <ChatText streaming={streaming}>{message.text}</ChatText>
        {made !== null && change !== undefined ? (
          <button type="button" className="chip page-version-chip" onClick={() => pick(made)}>
            ❏ v{made} · {change}
          </button>
        ) : null}
      </ChatBubble>
    );
  };

  const live = (
    <>
      {working ? (
        <div className="chat-event page-working">
          <span className="muted">Kith is working on the page…</span>
        </div>
      ) : null}
      {question && !taskPage ? (
        <section className="chat-event page-question" aria-label="Kith needs your answer">
          <div className="chat-meta">Kith · needs you</div>
          <SandboxQuestion
            interaction={question}
            busy={busy}
            onRespond={({ response }) => actions.answerQuestion?.(question.id, response)}
          />
        </section>
      ) : null}
      {needsYou && pendingSecret ? (
        <div className="chat-event page-secret">
          <div className="chat-meta">Kith · needs you</div>
          <p>
            Kith found what looks like a secret
            {pendingSecret.section ? (
              <>
                {" "}
                in <code>{pendingSecret.section}</code>
              </>
            ) : null}
            . Only you see this text:
          </p>
          <pre className="page-secret-text">{pendingSecret.text}</pre>
          <div className="row">
            <button type="button" className="primary" onClick={() => actions.secret(true)}>
              It's not a secret, save it
            </button>
            <button type="button" onClick={() => actions.secret(false)}>
              Remove it
            </button>
          </div>
        </div>
      ) : null}
    </>
  );

  const frame = (
    <section className="page-view-frame" aria-label="Page">
      <PageFramePane
        page={page}
        shown={shown}
        previous={previous}
        options={options}
        error={error}
        canFix={!taskPage}
        waiting={
          shown
            ? "Opening the page…"
            : needsYou && lastNote
              ? lastNote.text
              : "Kith is working on the first version…"
        }
        comment={comment}
        pending={pending}
        busy={busy}
        actions={actions}
        frameRef={frameRef}
        selection={selection}
        store={store}
        canComment={canComment}
        section={section}
        newest={newest?.n ?? null}
        changesError={hasChanges ? changesError : null}
        openChanges={openChanges}
        closeChanges={closeChanges}
        draft={previewed}
      />
    </section>
  );

  return (
    <div className={`page-view${embedded ? " page-view-embedded" : ""}`}>
      {embedded ? null : (
        <div className="breadcrumb pages-crumb">
          <button type="button" className="link crumb-link" onClick={actions.back}>
            ← Pages
          </button>
        </div>
      )}
      <header className="page-view-head">
        <h1>{page.title}</h1>
        <span className="page-view-spacer" />
        {versions.length ? (
          <select
            className="page-version-picker"
            aria-label="Version"
            // The closed box shows only the start of the label; hovering shows all of it.
            title={shown ? versionLabel(shown) : undefined}
            value={shown?.n ?? ""}
            onChange={(event) => pick(Number(event.target.value))}
          >
            {[...versions].reverse().map((version) => (
              <option key={version.n} value={version.n}>
                {versionLabel(version)}
              </option>
            ))}
          </select>
        ) : null}
        <PageSettingsButton
          open={settingsOpen}
          waiting={question !== null && !taskPage}
          buttonRef={settingsButton}
          onToggle={() => {
            setSettingsFocus(null);
            setSettingsOpen((value) => !value);
          }}
        />
        {shown && hasChanges ? (
          <button type="button" className="link" onClick={() => showChanges(shown.n)}>
            Show changes since v{shown.n - 1}
          </button>
        ) : null}
        {(working || detail.waiting) && !taskPage ? (
          <button type="button" onClick={actions.stop}>
            Stop
          </button>
        ) : null}
        {embedded && actions.openInPages ? (
          <button type="button" onClick={actions.openInPages}>
            Open in Pages ↗
          </button>
        ) : null}
        {shown ? (
          <details className="menu page-download" data-dropdown>
            <summary>Download ▾</summary>
            <div className="menu-panel">
              <button type="button" className="ghost" onClick={actions.print}>
                PDF · for sharing
              </button>
              <span className="muted small page-download-hint">
                Choose “Save as PDF” in the print dialog.
              </span>
              <a className="page-download-link" href={pageDownloadUrl(page.id, shown.n)} download>
                Interactive HTML · runs scripts written by an agent; share it with people who trust
                you
              </a>
            </div>
          </details>
        ) : null}
        {shown && actions.workOnThis && !embedded ? (
          <button type="button" className="primary" onClick={() => actions.workOnThis?.(shown.n)}>
            Work on this →
          </button>
        ) : null}
      </header>
      {settingsOpen ? (
        <PageSettingsPanel
          detail={detail}
          options={options}
          busy={busy}
          actions={settingsActions}
          onClose={closeSettings}
          focus={settingsFocus}
        />
      ) : null}

      {embedded ? (
        <>
          {frame}
          {pendingBlock(true)}
        </>
      ) : (
        <div className="page-view-split">
          {taskPage ? (
            <div className="page-view-task-side">
              <TaskPageNote
                page={page}
                onOpenTask={
                  page.taskId !== null && !page.taskDeleted && actions.openTask
                    ? () => actions.openTask?.(page.taskId!)
                    : undefined
                }
              />
              {pendingBlock(true)}
            </div>
          ) : (
            <section className="conversation-pane page-view-chat" aria-label="Chat">
              <ChatTranscript
                onLoadOlder={actions.loadOlder}
                pinKey={messages}
                followKey={`${page.status}:${pendingSecret ? 1 : 0}:${question?.id ?? ""}`}
                live={live}
                control={transcript}
              >
                {messages.map(renderMessage)}
              </ChatTranscript>
              {pendingBlock(false)}
              <ChatComposer
                value={draft}
                onChange={actions.setDraft}
                onSend={actions.send}
                busy={busy}
                placeholder={composerPlaceholder(pending.length)}
                {...(composerHint(pending.length) ? { hint: composerHint(pending.length) } : {})}
                sendLabel={sendCommentsLabel(pending.length)}
                {...(pending.length ? { canSend: !busy && uploads?.uploading == null } : {})}
                {...(uploads
                  ? {
                      canSend:
                        !busy &&
                        uploads.uploading === null &&
                        (pending.length > 0 || draft.trim().length > 0 || uploads.items.length > 0),
                      before: (
                        <>
                          <PageAttachmentCards
                            pageId={page.id}
                            items={uploads.items}
                            onRemove={busy ? undefined : uploads.remove}
                          />
                          <UploadStatus uploads={uploads} />
                        </>
                      ),
                      actions: (
                        <AttachButton
                          onFiles={uploads.add}
                          disabled={busy || uploads.uploading !== null}
                        />
                      ),
                      wrap: (textarea: ReactNode) => (
                        <fieldset
                          aria-label="Message and attachments"
                          className="page-compose-drop"
                          onPaste={(event) => {
                            const files = droppedFiles(event.clipboardData);
                            if (!files.length || busy) return;
                            event.preventDefault();
                            uploads.add(files);
                          }}
                          onDragOver={(event) => {
                            if (event.dataTransfer.types.includes("Files")) event.preventDefault();
                          }}
                          onDrop={(event) => {
                            const files = droppedFiles(event.dataTransfer);
                            if (!files.length) return;
                            event.preventDefault();
                            if (!busy) uploads.add(files);
                          }}
                        >
                          {textarea}
                        </fieldset>
                      ),
                    }
                  : {})}
              />
              <PageAgentLine
                page={page}
                options={options}
                running={working}
                onChange={(choice) => sendAgentChoice(actions, choice)}
              />
              {detail.access ? (
                <PageAccessLine
                  summary={pageAccessSummary({
                    access: detail.access,
                    folders: detail.folders,
                    projectFolder: detail.projectFolder ?? null,
                    question,
                  })}
                  onOpen={openSettingsAt}
                />
              ) : null}
            </section>
          )}
          {frame}
        </div>
      )}
    </div>
  );
}

/** Where a task's page sends its comments: the task's Chat (or nowhere, once the task is gone). */
function TaskPageNote({ page, onOpenTask }: { page: Page; onOpenTask?: () => void }) {
  const gone = page.taskDeleted || page.taskTitle === null;
  return (
    <section className="page-view-task-note" aria-label="Task">
      {gone ? (
        <p>This page is from a deleted task: comments on it go nowhere.</p>
      ) : (
        <>
          <p>Made in task {page.taskTitle} — comments go to that task’s Chat</p>
          {onOpenTask ? (
            <button type="button" className="link" onClick={onOpenTask}>
              Open task ↗
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

/**
 * The page in its locked frame, with what goes beside it: the script error, the comment box and
 * the pending comments. Shared by the page view and a task's Pages tab.
 */
function PageFramePane({
  page,
  shown,
  previous,
  options,
  error,
  canFix,
  waiting,
  comment,
  pending,
  busy,
  actions,
  frameRef,
  section,
  selection,
  store,
  canComment,
  newest = null,
  changesError = null,
  openChanges = null,
  closeChanges = () => {},
  draft = null,
}: {
  /** An open draft card's sha256: its draft is shown instead of the version, without comments. */
  draft?: string | null;
  page: Page;
  shown: PageVersion | null;
  previous: PageVersion | undefined;
  options: PageOptions | null;
  error: string | null;
  /** Ask Kith to fix posts to the page's own Chat: not for a task's page. */
  canFix: boolean;
  /** What shows before the frame can. */
  waiting: string;
  comment: PageComment | null;
  pending: PendingComment[];
  busy: boolean;
  actions: PageScreenActions;
  frameRef?: Ref<HTMLIFrameElement>;
  section?: string;
  selection: FrameSelection | null;
  store: FrameStore;
  canComment: boolean;
  /** The newest version: a task started from an older one shows a strip. */
  newest?: number | null;
  /** Why the changes could not be read. */
  changesError?: string | null;
  /** The changes panel, when open for the version shown. */
  openChanges?: PageChangesView | null;
  closeChanges?: () => void;
}) {
  if (!options) return <div className="page-view-waiting muted">{waiting}</div>;
  if (draft !== null)
    return (
      <>
        <div className="page-view-framebar page-draft-framebar">
          <span>Draft (not published) · made by an agent</span>
          <button type="button" className="link" onClick={() => actions.previewDraft?.(null)}>
            {shown ? `Back to v${shown.n}` : "Close the preview"}
          </button>
        </div>
        <div className="page-frame-wrap">
          <iframe
            key={`${page.id}:draft:${draft}`}
            ref={frameRef}
            className="page-frame"
            title={`${page.title} · draft`}
            sandbox="allow-scripts allow-modals"
            src={draftFrameSrc(options.pagesOrigin, page.id, draft)}
          />
        </div>
      </>
    );
  if (!shown) return <div className="page-view-waiting muted">{waiting}</div>;
  return (
    <>
      <div className="page-view-framebar">
        <span>Made by an agent · v{shown.n}</span>
      </div>
      {error ? (
        <div className="page-error-notice">
          <span>
            This version has an error: <span className="page-error-text">{error}</span>
          </span>
          <div className="row">
            {canFix ? (
              <button type="button" disabled={busy} onClick={() => actions.askFix(shown.n, error)}>
                Ask Kith to fix
              </button>
            ) : null}
            {previous ? (
              <button type="button" onClick={() => actions.pickVersion(previous.n)}>
                Show v{previous.n}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {newest !== null ? (
        <TasksBehind
          pageId={page.id}
          newest={newest}
          openTask={(taskId) => actions.openTask?.(taskId)}
        />
      ) : null}
      {changesError ? (
        <div className="page-error-notice">
          <span>{changesError}</span>
        </div>
      ) : null}
      {openChanges ? <ChangesPanel changes={openChanges} onClose={closeChanges} /> : null}
      {/* The frame keeps its box whatever Kith shows over it: nothing here moves the page. */}
      <div className="page-frame-wrap">
        <iframe
          key={`${page.id}:${shown.n}`}
          ref={frameRef}
          className="page-frame"
          title={`${page.title} · v${shown.n}`}
          sandbox="allow-scripts allow-modals"
          src={frameSrc(options.pagesOrigin, page.id, shown.n, section)}
          onLoad={() => actions.frameLoaded?.()}
        />
        <FrameOverlay
          store={store}
          selection={selection}
          comment={comment}
          pending={pending}
          shown={shown.n}
          busy={busy}
          canComment={canComment}
          actions={actions}
        />
      </div>
    </>
  );
}

/** The card of a draft the agent left unpublished: Preview, Publish as v<n>, Discard. */
function DraftCard({
  messageId,
  card,
  next,
  previewing,
  busy,
  actions,
  pick,
}: {
  messageId: string;
  card: PageDraftCard;
  /** The version Publish would make. */
  next: number;
  previewing: boolean;
  busy: boolean;
  actions: PageScreenActions;
  pick: (n: number) => void;
}) {
  if (card.state === "published" && card.version !== null) {
    const n = card.version;
    return (
      <p className="muted small page-draft-closed">
        Published as{" "}
        <button type="button" className="link" onClick={() => pick(n)}>
          v{n}
        </button>
        .
      </p>
    );
  }
  if (card.state !== "open")
    return (
      <p className="muted small page-draft-closed">
        {card.state === "discarded" ? "Discarded." : "Replaced by a later change."}
      </p>
    );
  return (
    <div className="page-draft-card">
      {card.problems.length ? (
        <div className="page-draft-problems" role="alert">
          <p>This draft failed Kith's check:</p>
          <ul>
            {card.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="row page-draft-actions">
        <button
          type="button"
          aria-pressed={previewing}
          onClick={() => actions.previewDraft?.(previewing ? null : card.sha256)}
        >
          {previewing ? "Hide preview" : "Preview"}
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => actions.publishDraft?.(messageId)}
        >
          Publish as v{next}
        </button>
        <button type="button" disabled={busy} onClick={() => actions.discardDraft?.(messageId)}>
          Discard
        </button>
      </div>
    </div>
  );
}

/**
 * Whether the agent line's pickers are open after the page's "needs a bigger model" flag may have
 * changed: they open when it turns on, and are left as the user set them otherwise.
 */
export function pickersOpenAfter(open: boolean, wasNeeding: boolean, needs: boolean): boolean {
  return needs && !wasNeeding ? true : open;
}

/** The agent line's choice, for the next message: provider, model and thinking level. */
export function sendAgentChoice(actions: PageScreenActions, choice: PageAgentChoice): void {
  actions.switchAgent(choice.runtime, choice.model, choice.reasoning);
}

/**
 * The page's agent under the Chat box: provider · model · thinking level. Clicking it opens the
 * pickers (enabled providers, their models, the model's levels); a change applies from the next
 * message, and waits while a turn runs.
 */
export function PageAgentLine({
  page,
  options,
  running,
  open: initiallyOpen = false,
  onChange,
}: {
  page: Pick<Page, "runtime" | "model" | "reasoning"> & { needsBiggerModel?: boolean };
  options: PageOptions | null;
  /** A turn is running: the agent can't change until it ends. */
  running: boolean;
  /** Start with the pickers open. */
  open?: boolean;
  onChange(choice: PageAgentChoice): void;
}) {
  const needsBigger = page.needsBiggerModel === true;
  const [open, setOpen] = useState(initiallyOpen || needsBigger);
  // The model's context is too small: the pickers open when the page starts to say so, once.
  const wasNeeding = useRef(needsBigger);
  useEffect(() => {
    setOpen((value) => pickersOpenAfter(value, wasNeeding.current, needsBigger));
    wasNeeding.current = needsBigger;
  }, [needsBigger]);
  const current: PageAgentChoice = {
    runtime: page.runtime,
    model: page.model,
    reasoning: page.reasoning,
  };
  const editing = open && !running && options !== null;
  return (
    <div className="page-agent">
      <button
        type="button"
        className="link page-agent-line"
        aria-expanded={editing}
        aria-label="Agent, model and thinking level"
        disabled={running || options === null}
        title={running ? undefined : "Change the agent, model or thinking level"}
        onClick={() => setOpen((value) => !value)}
      >
        {agentLine(options, current).join(" · ")}
      </button>
      {running ? <span className="muted small">You can change it when this turn ends.</span> : null}
      {editing ? (
        <PageAgentPickers options={options} current={current} onChange={onChange} />
      ) : null}
    </div>
  );
}

/** The provider, model and thinking-level pickers; each change is sent at once. */
export function PageAgentPickers({
  options,
  current,
  onChange,
}: {
  options: PageOptions;
  current: PageAgentChoice;
  onChange(choice: PageAgentChoice): void;
}) {
  const agent = options.agents.find((entry) => entry.runtime === current.runtime);
  const levels = levelsOf(agent, current.model);
  const pick = (change: Parameters<typeof changeAgent>[2]) => {
    const next = changeAgent(options, current, change);
    if (next) onChange(next);
  };
  return (
    <div className="row page-agent-pickers">
      <select
        aria-label="Provider"
        value={agent ? current.runtime : ""}
        onChange={(event) => pick({ runtime: event.target.value as PageRuntime })}
      >
        {agent ? null : (
          <option value="" disabled>
            {runtimeProviderInfo(current.runtime).label} (turned off)
          </option>
        )}
        {options.agents.map((entry) => (
          <option key={entry.runtime} value={entry.runtime}>
            {entry.label}
          </option>
        ))}
      </select>
      {agent ? (
        <select
          aria-label="Model"
          value={current.model}
          onChange={(event) => pick({ model: event.target.value })}
        >
          {agent.models.some((entry) => entry.id === current.model) ? null : (
            <option value={current.model} disabled>
              {current.model} (not offered)
            </option>
          )}
          {agent.models.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.label}
            </option>
          ))}
        </select>
      ) : null}
      {levels.length ? (
        <select
          aria-label="Thinking level"
          value={current.reasoning ?? ""}
          onChange={(event) => pick({ reasoning: event.target.value || null })}
        >
          <option value="">Model default</option>
          {levels.map((level) => (
            <option key={level} value={level}>
              {reasoningLabel(level)}
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}

/** A page that was deleted (or never was). */
export function PageGone({ onBack }: { onBack(): void }) {
  return (
    <div className="page-view-gone">
      <p>This page no longer exists.</p>
      <button type="button" className="link" onClick={onBack}>
        ← Back to Pages
      </button>
    </div>
  );
}

/** A page open beside its Chat. It reads again on each page event for it. */
export function PageView({
  pageId,
  navigate,
  data,
  pageEvent = null,
  section,
  onWorkOnThis,
  embedded = false,
  readOnly = false,
  revision,
  version = null,
}: PageProps & {
  pageId: string;
  /** Inside a task's Pages tab: no crumb, no Chat; Open in Pages instead. */
  embedded?: boolean;
  /** Choosing a part opens no comment box (the page a task started from, shown in its tab). */
  readOnly?: boolean;
  /** Changes when the page may have a new version: it reads again (no page events there). */
  revision?: number;
  /** Show this version (a card or a step link opened it); changing it picks it again. */
  version?: { n: number; at: number } | null;
  /** Opens the New task dialog with this page version imported. */
  onWorkOnThis?: (page: Page, n: number) => void;
  /** Open the page scrolled to this section. */
  section?: string;
  /** The latest page event from the live stream (any page's). */
  pageEvent?: EventEnvelope | null;
}) {
  const [detail, setDetail] = useState<PageDetail | null>(null);
  const [messages, setMessages] = useState<PageMessage[]>([]);
  const [options, setOptions] = useState<PageOptions | null>(null);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(version?.n ?? null);
  // Opened again on a version (Open on a card): that version is shown. Compared by value: the
  // caller makes a new object on each render.
  const versionKey = version ? `${version.n}:${version.at}` : null;
  const seenVersion = useRef(versionKey);
  if (versionKey !== seenVersion.current) {
    seenVersion.current = versionKey;
    if (version) setPicked(version.n);
  }
  const [frameErrors, setFrameErrors] = useState<Record<number, string>>({});
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  // A draft card: the draft shown in the frame (its sha256), and a Publish or Discard on its way.
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [draftBusy, setDraftBusy] = useState(false);
  const [comment, setComment] = useState<PageComment | null>(null);
  /** What the user chose in the page and where it is (the Ask Kith button shows beside it). */
  const [selection, setSelection] = useState<FrameSelection | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  /**
   * Where things are in the frame: kept outside React state, so the frame's messages (which a page
   * can flood) re-render only Kith's layer over the frame, never the Chat.
   */
  const [store] = useState(createFrameStore);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A comment to reveal once the frame finds its part (drawn late, or on another version). */
  const revealWhenFound = useRef<{ id: string; until: number } | null>(null);
  /** What opened the editor: focus goes back there when it closes (else to the page). */
  const opener = useRef<HTMLElement | null>(null);
  /** Counts the frame's loads: each new document is told again which parts to follow. */
  const [frameLoads, setFrameLoads] = useState(0);
  const commentRef = useRef(comment);
  commentRef.current = comment;
  const pendingRef = useRef<PendingComment[]>([]);
  const uploads = usePageUploads(pageId);
  // The pending list belongs to one page: it is read again when another page opens here.
  const [pendingState, setPendingState] = useState(() => ({
    pageId,
    list: loadPending(pageId),
  }));
  if (pendingState.pageId !== pageId) setPendingState({ pageId, list: loadPending(pageId) });
  const pending = pendingState.pageId === pageId ? pendingState.list : [];
  pendingRef.current = pending;
  const setPending = (change: (list: PendingComment[]) => PendingComment[]) =>
    setPendingState((current) =>
      current.pageId === pageId ? { pageId, list: change(current.list) } : current,
    );
  useEffect(() => storePending(pendingState.pageId, pendingState.list), [pendingState]);
  // Another tab on this page changed the list (added, edited, or sent it): take its list, so the
  // tabs do not overwrite each other or send the same comments twice. Writing back the same
  // value fires no event, so the tabs do not echo.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const list = pendingFromStorage(pageId, event);
      if (list) setPendingState({ pageId, list });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [pageId]);
  const [note, setNote] = useState("");
  const frame = useRef<HTMLIFrameElement | null>(null);
  const transcript = useRef<ChatTranscriptControl | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const hasOlder = useRef(false);
  /** Versions whose error was reported in this load (once each). */
  const reported = useRef(new Set<number>());
  const latestLoad = useRef(0);
  /** Set while a message is being sent, before the screen shows it (no double sends). */
  const sending = useRef(false);
  /** The comments being sent to the task, with their request id, until they are sent. */
  const taskRequest = useRef<{ content: string; id: string } | null>(null);
  /** Sends comments to the task's Chat; a retry of the same comments replays the same request. */
  const sendToTask = async (
    taskId: string,
    input: Omit<Parameters<typeof api.sendTaskPageComments>[1], "requestId">,
  ) => {
    taskRequest.current = batchRequest(taskRequest.current, JSON.stringify([taskId, input]));
    await api.sendTaskPageComments(taskId, { ...input, requestId: taskRequest.current.id });
    taskRequest.current = null;
  };

  const back = useCallback(() => navigate({ name: "pages" }), [navigate]);
  const page = detail?.page ?? null;
  /** A task's page sends its comments to the task's Chat; null: the page's own Chat. */
  const commentTask = page && page.taskId !== null && !page.taskDeleted ? page.taskId : null;
  /** Whether choosing a part opens the comment box: not read-only, nor once the task is gone. */
  const canComment = useRef(false);
  canComment.current = !readOnly && page !== null && (page.taskId === null || commentTask !== null);

  const load = useCallback(async () => {
    const id = ++latestLoad.current;
    try {
      // Embedded in a task's tab: no Chat, so no page messages to read (a task page has none).
      const [nextDetail, latest] = await Promise.all([
        api.page(pageId),
        embedded ? Promise.resolve([]) : api.pageMessages(pageId, { limit: MESSAGE_PAGE }),
      ]);
      if (!stillCurrent(id, latestLoad.current)) return;
      setDetail(nextDetail);
      // Against the list as it is now: an older page may have gone in while this read ran.
      setMessages((current) => {
        if (!reachesLoaded(current, latest)) hasOlder.current = latest.length >= MESSAGE_PAGE;
        return mergeLatest(current, latest);
      });
    } catch (caught) {
      if (!stillCurrent(id, latestLoad.current)) return;
      if (caught instanceof ApiError && caught.code === "NOT_FOUND") setGone(true);
      else setError(errorMessage(caught));
    }
  }, [pageId, embedded]);

  useEffect(() => {
    void load();
  }, [load]);
  // A new revision from the task's tab reads the page again, at most every 500 ms (a running
  // task updates often); the first read is the one above. The read-only page the task started
  // from does not change with the task: it is not read again.
  const seenRevision = useRef(revision);
  const revisionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (revision === seenRevision.current || readOnly) return;
    seenRevision.current = revision;
    if (revisionTimer.current) return;
    revisionTimer.current = setTimeout(() => {
      revisionTimer.current = null;
      void load();
    }, REVISION_DEBOUNCE_MS);
  }, [revision, load, readOnly]);
  useEffect(
    () => () => {
      if (revisionTimer.current) clearTimeout(revisionTimer.current);
    },
    [],
  );
  // The agents a page of its project may use (the agent line), once the page is read.
  const optionsProject = detail ? (detail.page.projectId ?? "") : null;
  useEffect(() => {
    if (optionsProject === null) return;
    let live = true;
    api.pageOptions(optionsProject || null).then(
      (next) => {
        if (live) setOptions(next);
      },
      (caught) => {
        if (live) setError(errorMessage(caught));
      },
    );
    return () => {
      live = false;
    };
  }, [optionsProject]);

  // Page events (a reply arriving streams many) and new stream gaps read the page again, batched.
  // What was there when the page opened is covered by the first read.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledEvent = useRef(pageEvent?.id ?? null);
  const handledGaps = useRef(data.streamGaps);
  const eventId = pageEvent?.id ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload on each event for this page
  useEffect(() => {
    const reload = needsReload(pageId, {
      eventPageId: pageEvent?.payload.pageId,
      eventId,
      handledEventId: handledEvent.current,
      gaps: data.streamGaps,
      handledGaps: handledGaps.current,
    });
    handledEvent.current = eventId;
    handledGaps.current = data.streamGaps;
    if (!reload || timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      void load();
    }, 200);
  }, [eventId, data.streamGaps]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  // A preview whose card closed (a submit, another tab…) ends: the version's frame comes back.
  useEffect(() => {
    if (previewing !== null && !openDraftShown(messages, previewing)) setPreviewing(null);
  }, [previewing, messages]);
  const shown = detail ? shownVersion(detail.versions, picked) : null;
  const shownN = shown?.n ?? null;
  const storedError = shown?.scriptError ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new frame for each version shown
  useEffect(() => {
    const element = frame.current;
    // A draft's frame tells nothing to a version: no error reports, no comments.
    if (!element || shownN === null || previewing !== null) return;
    return listenToFrame(element, {
      onError: (text) => {
        setFrameErrors((previous) =>
          previous[shownN] !== undefined ? previous : { ...previous, [shownN]: text },
        );
        if (!shouldReport(reported.current, shownN, storedError)) return;
        reported.current.add(shownN);
        api.reportScriptError(pageId, shownN, text).catch(() => {});
      },
      // A new part shows the Ask Kith button beside it. An open editor never loses its words
      // (`nextEditor`): an edit stays; a new comment with words takes the new part; an empty one
      // closes for the button. Nothing is sent until the user clicks Send now or sends the list.
      onSelect: (chosen, rect, heading) => {
        if (!canComment.current) return;
        const part = { ...chosen, version: shownN };
        const current = commentRef.current;
        const next = nextEditor(current, part, heading);
        if (next !== current) {
          setComment(next);
          if (next) store.freezeEditor(rect);
          else store.freezeEditor(null);
        }
        setSelection({ part, title: heading });
        store.setSelectionRect(rect);
      },
      // Dismissed in the page: the button goes; an open editor stays until the user closes it.
      onDeselect: () => {
        if (commentRef.current || !selectionRef.current) return;
        setSelection(null);
        store.clearSelection();
      },
      onPosition: (rect) => store.queuePosition(rect),
      onAnchors: (items) => {
        store.queueAnchors(items);
        // Go to waiting for its part: revealed once the frame has found it (bounded wait).
        const waiting = revealWhenFound.current;
        if (!waiting) return;
        if (Date.now() > waiting.until) {
          revealWhenFound.current = null;
          return;
        }
        const index = pendingRef.current.findIndex((item) => item.id === waiting.id);
        const item = pendingRef.current[index];
        if (!item || item.part.version !== shownN) return;
        if (!items.some((entry) => entry.n === index + 1 && entry.rect)) return;
        revealWhenFound.current = null;
        revealAnchor(frame.current, index + 1);
        startFlash(index + 1);
      },
    });
  }, [shownN, options?.pagesOrigin, pageId, previewing]);
  // A new version (a new frame): the old choice and places mean nothing there.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the version shown changes
  useEffect(() => {
    setSelection(null);
    store.clearSelection();
    store.track([]);
  }, [shownN, pageId, previewing]);
  // The frame follows the pending comments made on the version it shows, numbered as listed.
  const tracked = JSON.stringify(readOnly ? [] : frameAnchors(pending, shownN));
  // biome-ignore lint/correctness/useExhaustiveDependencies: tracked stands for the anchors
  useEffect(() => {
    if (!frameLoads) return;
    const anchors: FrameAnchor[] = JSON.parse(tracked);
    // The old places are forgotten (renumbered or sent) until the frame answers.
    store.track(anchors.map((anchor) => anchor.n));
    trackAnchors(frame.current, anchors);
  }, [tracked, frameLoads]);
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );
  // Escape in Kith's window drops the Ask Kith button (in the page, the frame says deselect),
  // unless another control or dialog of Kith's handles it.
  useEffect(() => {
    if (!selection || comment) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [role=dialog], dialog, details[open]")) return;
      setSelection(null);
      store.clearSelection();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selection, comment, store]);

  function startFlash(n: number) {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    store.setFlash(n);
    flashTimer.current = setTimeout(() => {
      flashTimer.current = null;
      store.setFlash(null);
    }, 1600);
  }

  if (gone) return <PageGone onBack={back} />;
  if (!detail) return error ? <ErrorText error={error} /> : <p className="muted">Opening page…</p>;

  /** Sends one message to the Chat (one at a time), then follows and reloads. */
  const deliver = async (send: () => Promise<unknown>) => {
    if (sending.current) return false;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await send();
      transcript.current?.follow();
      await load();
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const post = (text: string, part?: PagePart) =>
    deliver(() =>
      commentTask !== null && part
        ? sendToTask(commentTask, {
            pageId,
            version: part.version,
            text: "",
            parts: [{ part, comment: text }],
          })
        : api.sendPageMessage(pageId, part ? { text, part } : { text }),
    );
  /** Closes the editor and gives focus back to what opened it (the page, or ✎ in the list). */
  const closeComment = () => {
    setComment(null);
    store.freezeEditor(null);
    const back = opener.current;
    opener.current = null;
    if (back?.isConnected && back !== frame.current) back.focus();
    else focusFrame(frame.current);
  };
  /**
   * The selection is done with (added or sent): the button goes and the page drops it, unless
   * the user has chosen something else since.
   */
  const doneWithSelection = (part: PagePart) => {
    if (selectionRef.current && selectionRef.current.part !== part) return;
    setSelection(null);
    store.clearSelection();
    clearFrameSelection(frame.current);
  };
  /** Sends the comments in the list with a general note (and, in the Chat, its attachments). */
  const sendList = (text: string, attachmentIds: string[]) => {
    if (!pending.length) return Promise.resolve(false);
    const input = pendingMessage(pending, text);
    if (!canComment.current) {
      setError("These comments have nowhere to go: the task that made this page was deleted.");
      return Promise.resolve(false);
    }
    return deliver(() =>
      commentTask !== null
        ? sendToTask(commentTask, {
            pageId,
            version: shownN ?? Math.max(...input.parts.map(({ part }) => part.version)),
            ...input,
          })
        : api.sendPageMessage(pageId, attachmentIds.length ? { ...input, attachmentIds } : input),
    ).then((sent) => {
      if (!sent) return false;
      // Only the comments that were sent leave the list; ones added meanwhile stay.
      const sentIds = new Set(pending.map((item) => item.id));
      setPending((list) => list.filter((item) => !sentIds.has(item.id)));
      return true;
    });
  };
  /** Runs a Page settings change, then reads the page again: true when it was saved. */
  const save = (action: () => Promise<unknown>): Promise<boolean> => {
    setError(null);
    return action().then(
      async () => {
        await load();
        return true;
      },
      (caught) => {
        setError(errorMessage(caught));
        return false;
      },
    );
  };
  const run = (action: () => Promise<unknown>) => {
    setError(null);
    return action().then(load, (caught) => setError(errorMessage(caught)));
  };

  const draftAction = (action: () => Promise<unknown>) => {
    if (draftBusy) return;
    setDraftBusy(true);
    void run(action).finally(() => setDraftBusy(false));
  };
  const actions: PageScreenActions = {
    back,
    pickVersion: (n) => {
      setPreviewing(null);
      setPicked(n);
    },
    previewDraft: setPreviewing,
    publishDraft: (messageId) =>
      draftAction(async () => {
        const message = await api.publishPageDraft(pageId, messageId);
        // Published: the frame follows the newest, which is the draft now.
        if (message.draft?.state === "published") {
          setPreviewing(null);
          setPicked(null);
        }
      }),
    discardDraft: (messageId) =>
      draftAction(async () => {
        await api.discardPageDraft(pageId, messageId);
        setPreviewing(null);
      }),
    stop: () => void run(() => api.stopPage(pageId)),
    print: () => printFrame(frame.current),
    // The error is the page's text: it goes apart, and the server labels it.
    askFix: (n, text) => void deliver(() => api.askPageFix(pageId, n, text)),
    send: () => {
      const text = draft.trim();
      const files = uploads.items.map((file) => file.id);
      if (uploads.uploading) return;
      // With comments waiting, Send sends them all, the text as their general instruction.
      if (pending.length) {
        void sendList(text, files).then((sent) => {
          if (!sent) return;
          setDraft((current) => (current.trim() === text ? "" : current));
          uploads.clear(files);
        });
        return;
      }
      if (!text && !files.length) return;
      void deliver(() =>
        api.sendPageMessage(pageId, files.length ? { text, attachmentIds: files } : { text }),
      ).then((sent) => {
        if (!sent) return;
        setDraft("");
        uploads.clear(files);
      });
    },
    setDraft,
    askKith: () => {
      if (!selection || !canComment.current) return;
      const rect = store.get().selection;
      opener.current = null;
      store.freezeEditor(rect === "none" ? null : rect);
      setComment({ part: selection.part, title: selection.title, text: "" });
    },
    setComment: (text) => setComment((current) => (current ? { ...current, text } : current)),
    // Send now: this one message with its part, alone; the list stays (an edited comment, sent
    // now, leaves it).
    sendComment: () => {
      const input = comment ? commentInput(comment) : null;
      if (!input || !comment) return;
      const editId = comment.editId;
      void post(input.text, input.part).then((sent) => {
        if (!sent) return;
        if (editId) setPending((list) => removePending(list, editId));
        // Closed only if it is still the comment that was sent.
        if (commentRef.current?.part === input.part) closeComment();
        if (!editId) doneWithSelection(input.part);
      });
    },
    addComment: () => {
      if (!comment?.text.trim()) return;
      const editId = comment.editId;
      if (editId !== undefined) {
        if (!sending.current) setPending((list) => editPending(list, editId, comment.text));
        closeComment();
        return;
      }
      if (pending.length >= PENDING_MAX) return;
      setPending((list) =>
        addPending(list, comment.part, comment.text, crypto.randomUUID(), comment.title),
      );
      closeComment();
      doneWithSelection(comment.part);
    },
    cancelComment: closeComment,
    openPending: (id) => {
      // An editor holding unsaved words stays: the user finishes or closes it first.
      if (hasUnsaved(comment, pending)) {
        document.querySelector<HTMLTextAreaElement>(".page-ask textarea")?.focus();
        return "kept";
      }
      const index = pending.findIndex((entry) => entry.id === id);
      const item = pending[index];
      if (!item || sending.current) return "kept";
      // Floating at its part only when the part is in view; else edited in the list.
      const rect = item.part.version === shownN ? store.get().anchors.get(index + 1) : null;
      const element = frame.current;
      const area = element
        ? visibleArea(element.getBoundingClientRect(), {
            width: window.innerWidth,
            height: window.innerHeight,
          })
        : null;
      if (!rect || !area || !clampRect(rect, area)) return "inline";
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      store.freezeEditor(rect);
      setComment({ part: item.part, title: item.title ?? null, text: item.comment, editId: id });
      return "floating";
    },
    revealPending: (id, from) => {
      const index = pending.findIndex((entry) => entry.id === id);
      const item = pending[index];
      if (!item) return;
      // From a marker: its row comes into view in the list only (Kith's window does not move).
      const row = document.querySelector<HTMLElement>(`[data-pending-id="${CSS.escape(id)}"]`);
      const list = row?.closest<HTMLElement>(".page-pending-list");
      if (from === "marker" && row && list) {
        if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
        else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
          list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
      }
      if (item.part.version !== shownN) {
        // Its version first; revealed once the frame finds the part there.
        revealWhenFound.current = { id, until: Date.now() + 10_000 };
        setPicked(pickTarget(item.part.version, detail.versions.at(-1)?.n ?? null));
        return;
      }
      if (store.get().anchors.get(index + 1)) {
        revealAnchor(frame.current, index + 1);
        startFlash(index + 1);
      } else {
        // Not found yet (drawn after load): the frame looks again and Kith reveals it then.
        revealWhenFound.current = { id, until: Date.now() + 10_000 };
      }
    },
    frameLoaded: () => setFrameLoads((n) => n + 1),
    // Held while a send is in flight: the items being sent leave the list when it succeeds.
    editPending: (id, text) => {
      if (!sending.current) setPending((list) => editPending(list, id, text));
    },
    removePending: (id) => {
      if (!sending.current) setPending((list) => removePending(list, id));
    },
    setNote,
    // Where there is no composer (a task's page): the list's own note and Send.
    sendPending: () => {
      const text = note.trim();
      void sendList(text, []).then((sent) => {
        if (sent) setNote((current) => (current.trim() === text ? "" : current));
      });
    },
    openLibrary: (id) => navigate({ name: "settings", tab: "pages", library: id }),
    openTask: (taskId) => navigate({ name: "task", id: taskId }),
    libraryNotNow: (messageId) => void run(() => api.pageLibraryNotNow(pageId, messageId)),
    secret: (allow) => void run(() => api.pageSecretOverride(pageId, allow)),
    answerQuestion: (questionId, response) =>
      void run(() => api.answerPageQuestion(pageId, questionId, response)),
    setWebsites: (mode) => save(() => api.setPageWebsites(pageId, mode)),
    removeAccess: (entry) => save(() => api.removePageAccess(pageId, entry)),
    addFolder: (path) => save(() => api.addPageFolder(pageId, path)),
    removeFolder: (path) => save(() => api.removePageFolder(pageId, path)),
    setSkills: (ids) => save(() => api.setPageSkills(pageId, ids)),
    setPointAt: (paths) => save(() => api.setPagePointAt(pageId, paths)),
    openProject: (projectId) => navigate({ name: "project", id: projectId }),
    openRules: (projectId) =>
      navigate(
        projectId !== null
          ? { name: "project", id: projectId, tab: "settings" }
          : { name: "settings", tab: "pages" },
      ),
    switchAgent: (runtime, model, reasoning) =>
      void run(() => api.setPageAgent(pageId, { runtime, model, reasoning })),
    workOnThis: onWorkOnThis ? (n) => onWorkOnThis(detail.page, n) : undefined,
    openInPages: () => navigate({ name: "page", id: pageId }),
    loadOlder: () => {
      const first = messagesRef.current[0];
      if (!hasOlder.current || !first) return undefined;
      return api.pageMessages(pageId, { before: first.id, limit: MESSAGE_PAGE }).then((older) => {
        if (older.length < MESSAGE_PAGE) hasOlder.current = false;
        // Nothing new: end the load at once (the list, and so the scroll key, stays).
        if (prependOlder(messagesRef.current, older) === messagesRef.current) return false;
        setMessages((current) => prependOlder(current, older));
        return true;
      });
    },
  };

  return (
    <>
      <ErrorText error={error} onDismiss={() => setError(null)} />
      <PageScreen
        detail={detail}
        messages={messages}
        options={options}
        picked={picked}
        frameError={shownN !== null ? (frameErrors[shownN] ?? null) : null}
        draft={draft}
        busy={busy}
        comment={comment}
        pending={readOnly ? [] : pending}
        note={note}
        selection={readOnly ? null : selection}
        frameStore={store}
        actions={actions}
        frameRef={frame}
        transcript={transcript}
        section={section}
        uploads={detail.page.taskId === null ? uploads : undefined}
        embedded={embedded}
        previewing={previewing}
        draftBusy={draftBusy}
      />
    </>
  );
}
