import type { Page, PageMessage, PageVersion } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { api, type PageDetail, type PageOptions, pageAttachmentUrl } from "./api.js";
import {
  acceptsSelect,
  clearFrameSelection,
  frameSrc,
  listenToFrame,
  printFrame,
  revealAnchor,
  takesFocusBack,
  trackAnchors,
} from "./pageFrame.js";
import { createFrameStore } from "./pages/frameStore.js";
import { attachmentHint, formatBytes, type PageUploads } from "./pages/PageAttachments.js";
import {
  addPending,
  commentHeading,
  commentInput,
  editPending,
  loadPending,
  mergeLatest,
  needsReload,
  openDraftShown,
  PageAgentLine,
  PageGone,
  PageScreen,
  type PageScreenActions,
  PENDING_MAX,
  PENDING_STORED_MAX,
  type PendingComment,
  partQuote,
  pendingFromStorage,
  pendingKey,
  pendingLabel,
  pendingMessage,
  pickersOpenAfter,
  pickTarget,
  prependOlder,
  quoteLength,
  readPending,
  removePending,
  sendAgentChoice,
  shouldReport,
  shownVersion,
  stillCurrent,
  storePending,
  versionLabel,
} from "./pages/PageView.js";
import { changeAgent } from "./pages/pageAgent.js";

const page = (over: Partial<Page> = {}): Page => ({
  id: "pg1",
  title: "Fine-tuning plan",
  projectId: null,
  runtime: "codex",
  model: "gpt-6-luna",
  reasoning: null,
  status: "idle",
  needsBiggerModel: false,
  taskId: null,
  taskTitle: null,
  taskDeleted: false,
  websitesMode: "ask",
  createdAt: "2026-11-25T10:00:00Z",
  updatedAt: "2026-11-25T10:00:00Z",
  ...over,
});

const version = (n: number, over: Partial<PageVersion> = {}): PageVersion => ({
  pageId: "pg1",
  n,
  whatChanged: n === 1 ? "First draft" : `Change ${n}`,
  sha256: "x",
  summary: { title: "Fine-tuning plan", summary: "s", sections: ["goal"] },
  scriptError: null,
  createdAt: "2026-11-25T10:00:00Z",
  changes: null,
  ...over,
});

const message = (over: Partial<PageMessage> = {}): PageMessage => ({
  id: `m${Math.random()}`,
  pageId: "pg1",
  role: "user",
  text: "Hello",
  status: "done",
  parts: [],
  versionN: null,
  attachments: [],
  createdAt: "2026-11-25T10:00:00Z",
  ...over,
});

const pending = (id: string, over: Partial<PendingComment> = {}): PendingComment => ({
  id,
  part: { section: "goal", label: null, text: "Tune", version: 1 },
  comment: "Why?",
  ...over,
});

const options: PageOptions = {
  pagesOrigin: "http://127.0.0.1:8788",
  agents: [
    { runtime: "codex", label: "Codex", models: [{ id: "gpt-6-luna", label: "gpt-6-luna" }] },
    { runtime: "claude", label: "Claude Code", models: [{ id: "haiku", label: "haiku" }] },
  ],
};

const actions: PageScreenActions = {
  back: () => {},
  pickVersion: () => {},
  stop: () => {},
  print: () => {},
  askFix: () => {},
  send: () => {},
  setDraft: () => {},
  secret: () => {},
  switchAgent: () => {},
  loadOlder: () => undefined,
  askKith: () => {},
  openPending: () => "inline" as const,
  revealPending: () => {},
  setComment: () => {},
  sendComment: () => {},
  addComment: () => {},
  cancelComment: () => {},
  editPending: () => {},
  removePending: () => {},
  setNote: () => {},
  sendPending: () => {},
  openLibrary: () => {},
  libraryNotNow: () => {},
};

const detail = (over: Partial<PageDetail> = {}): PageDetail => ({
  page: page(),
  versions: [version(1), version(2, { whatChanged: "Added trial C" })],
  folders: [],
  pendingSecret: null,
  ...over,
});

const screen = (
  props: Partial<Parameters<typeof PageScreen>[0]> & { detail?: PageDetail } = {},
): string =>
  renderToStaticMarkup(
    createElement(PageScreen, {
      detail: detail(),
      messages: [],
      options,
      picked: null,
      frameError: null,
      draft: "",
      busy: false,
      comment: null,
      pending: [],
      note: "",
      actions,
      ...props,
    }),
  );

describe("PageScreen", () => {
  it("shows the header: back, title, every version's change, and both downloads", () => {
    const html = screen();
    expect(html).toContain("← Pages");
    expect(html).toContain("Fine-tuning plan");
    expect(html).not.toContain("badge-info");
    expect(html).toContain("v1 · First draft");
    expect(html).toContain("v2 · Added trial C");
    expect(html).toContain("Download ▾");
    expect(html).toContain("PDF · for sharing");
    expect(html).toContain("Choose “Save as PDF” in the print dialog.");
    expect(html).toContain(
      "Interactive HTML · runs scripts written by an agent; share it with people who trust you",
    );
    expect(html).toContain('href="/api/pages/pg1/versions/2/download"');
  });

  it("shows the newest version in a frame locked to scripts and dialogs, from the pages origin", () => {
    const html = screen();
    const frames = html.match(/<iframe[^>]*>/g) ?? [];
    expect(frames).toHaveLength(1);
    const frame = frames[0]!;
    expect(frame).toContain('sandbox="allow-scripts allow-modals"');
    expect(frame.match(/sandbox="([^"]*)"/)?.[1]).toBe("allow-scripts allow-modals");
    expect(frame).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups|allow-forms/);
    expect(frame).toContain('src="http://127.0.0.1:8788/p/pg1/v/2"');
    expect(html).toContain("Made by an agent · v2");
  });

  it("opens the frame at a section when one was asked for, without changing the page", () => {
    const html = screen({ section: "trials" });
    expect(html).toContain('src="http://127.0.0.1:8788/p/pg1/v/2#trials"');
  });

  it("the version picker carries the shown version's whole label: the box cuts it short", () => {
    const changes = {
      changed: ["results", "loss-curves"],
      added: [],
      removed: [],
      pageWide: false,
    };
    const html = screen({
      detail: detail({ versions: [version(1), version(2, { whatChanged: "Bolded B", changes })] }),
    });
    expect(html).toMatch(
      /<select class="page-version-picker"[^>]*title="v2 · Bolded B · changed: results, loss-curves"/,
    );
  });

  it("shows an older version when the user picked it", () => {
    const html = screen({ picked: 1 });
    expect(html).toContain('src="http://127.0.0.1:8788/p/pg1/v/1"');
    expect(html).toContain("Made by an agent · v1");
  });

  it("shows a script error as text, with Ask Kith to fix and the version before", () => {
    const html = screen({ frameError: "<script>alert(1)</script> is not defined" });
    expect(html).toContain("This version has an error: ");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; is not defined");
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("Ask Kith to fix");
    expect(html).toContain("Show v1");
  });

  it("shows a stored script error, without Show v0 on the first version", () => {
    const html = screen({
      detail: detail({ versions: [version(1, { scriptError: "x is undefined" })] }),
    });
    expect(html).toContain("This version has an error: ");
    expect(html).toContain("x is undefined");
    expect(html).not.toContain("Show v0");
  });

  it("asks about a flagged secret with the text, the section and both answers", () => {
    const html = screen({
      detail: detail({
        page: page({ status: "needs_you" }),
        pendingSecret: { text: "sk-<b>live</b>-123", section: "setup" },
      }),
    });
    expect(html).toContain("sk-&lt;b&gt;live&lt;/b&gt;-123");
    expect(html).toContain("setup");
    expect(html).toContain("It&#x27;s not a secret, save it");
    expect(html).toContain("Remove it");
  });

  it("offers another agent when the page needs you, through the agent line", () => {
    const html = screen({
      detail: detail({ page: page({ status: "needs_you" }) }),
      messages: [
        message({ role: "system", text: "Codex ran out of usage. Continue with Claude Code?" }),
      ],
    });
    expect(html).toContain("Codex ran out of usage. Continue with Claude Code?");
    expect(html).not.toContain("Switch agent");
    expect(html).toMatch(/<button[^>]*page-agent-line[^>]*>Codex · gpt-6-luna<\/button>/);
  });

  describe("the agent under the Chat box", () => {
    const leveled: PageOptions = {
      pagesOrigin: options.pagesOrigin,
      agents: [
        {
          runtime: "codex",
          label: "Codex",
          defaultModel: "gpt-6-luna",
          models: [
            { id: "gpt-6-luna", label: "gpt-6-luna", reasoning: ["low", "medium", "high"] },
            { id: "gpt-6-terra", label: "gpt-6-terra" },
          ],
        },
        {
          runtime: "claude",
          label: "Claude Code",
          defaultModel: "sonnet",
          models: [
            { id: "haiku", label: "haiku" },
            { id: "sonnet", label: "sonnet", reasoning: ["low", "high"] },
          ],
        },
      ],
    };
    const line = (props: Partial<Parameters<typeof PageAgentLine>[0]> = {}) =>
      renderToStaticMarkup(
        createElement(PageAgentLine, {
          page: { runtime: "codex", model: "gpt-6-luna", reasoning: "high" },
          options: leveled,
          running: false,
          onChange: () => {},
          ...props,
        }),
      );

    it("shows provider · model · thinking level under the Chat box", () => {
      expect(line()).toContain(">Codex · gpt-6-luna · High</button>");
      const html = screen({
        options: leveled,
        detail: detail({ page: page({ reasoning: "high" }) }),
      });
      expect(html).toMatch(/class="composer"[\s\S]*Codex · gpt-6-luna · High/);
    });

    it("leaves the level out for a model without levels", () => {
      const html = line({
        page: { runtime: "codex", model: "gpt-6-terra", reasoning: null },
        open: true,
      });
      expect(html).toContain(">Codex · gpt-6-terra</button>");
      expect(html).not.toContain('aria-label="Thinking level"');
      expect(line({ open: true })).toContain('aria-label="Thinking level"');
    });

    it("offers only the enabled providers, the provider's models and the model's levels", () => {
      const html = line({
        open: true,
        options: { ...leveled, agents: [leveled.agents[0]!] },
      });
      expect(html).toContain('aria-label="Provider"');
      expect(html).toContain('<option value="codex" selected="">Codex</option>');
      expect(html).not.toContain("Claude Code");
      expect(html).toContain('<option value="gpt-6-terra">gpt-6-terra</option>');
      expect(html).toContain('<option value="high" selected="">High</option>');
      // A page whose provider was turned off says so, and offers the ones that are on.
      const off = line({
        open: true,
        page: { runtime: "claude", model: "haiku", reasoning: null },
        options: { ...leveled, agents: [leveled.agents[0]!] },
      });
      expect(off).toContain("Claude Code (turned off)");
    });

    it("a change sends provider, model and level; another provider starts from its defaults", () => {
      const current = { runtime: "codex" as const, model: "gpt-6-luna", reasoning: "high" };
      expect(changeAgent(leveled, current, { runtime: "claude" })).toEqual({
        runtime: "claude",
        model: "sonnet",
        reasoning: "low",
      });
      expect(changeAgent(leveled, current, { model: "gpt-6-terra" })).toEqual({
        runtime: "codex",
        model: "gpt-6-terra",
        reasoning: null,
      });
      expect(changeAgent(leveled, current, { reasoning: "medium" })).toEqual({
        ...current,
        reasoning: "medium",
      });
      expect(changeAgent(leveled, current, { reasoning: "extreme" })).toBeNull();

      const sent: unknown[] = [];
      sendAgentChoice(
        { ...actions, switchAgent: (...args) => sent.push(args) },
        { runtime: "claude", model: "sonnet", reasoning: "low" },
      );
      expect(sent).toEqual([["claude", "sonnet", "low"]]);
    });

    it("opens the pickers when the model's context is too small", () => {
      const closed = line({ page: { runtime: "codex", model: "gpt-6-luna", reasoning: "high" } });
      expect(closed).not.toContain('aria-label="Model"');
      const html = line({
        page: {
          runtime: "codex",
          model: "gpt-6-luna",
          reasoning: "high",
          needsBiggerModel: true,
        },
      });
      expect(html).toContain('aria-label="Model"');
      expect(html).toContain('aria-label="Provider"');
      // Not while a turn runs.
      expect(
        line({
          running: true,
          page: { runtime: "codex", model: "gpt-6-luna", reasoning: null, needsBiggerModel: true },
        }),
      ).not.toContain('aria-label="Model"');
    });

    it("opens the pickers once when the flag turns on, and leaves a closing alone", () => {
      // Mounted without the flag, the page then says it: they open.
      expect(pickersOpenAfter(false, false, true)).toBe(true);
      // The user closes them: another render with the flag still on keeps them closed.
      expect(pickersOpenAfter(false, true, true)).toBe(false);
      // Cleared by a switch: as the user left them.
      expect(pickersOpenAfter(true, true, false)).toBe(true);
      expect(pickersOpenAfter(false, true, false)).toBe(false);
      // Said again after a clear: open again.
      expect(pickersOpenAfter(false, false, true)).toBe(true);
    });

    it("is disabled with a hint while a turn runs", () => {
      const html = line({ running: true, open: true });
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Codex · gpt-6-luna · High<\/button>/);
      expect(html).toContain("You can change it when this turn ends.");
      expect(html).not.toContain('aria-label="Provider"');
      const working = screen({
        options: leveled,
        detail: detail({ page: page({ status: "working" }) }),
      });
      expect(working).toContain("You can change it when this turn ends.");
    });
  });

  it("holds Send and Ask Kith to fix while a message is being sent", () => {
    const html = screen({ busy: true, draft: "Add a trial", frameError: "x is undefined" });
    expect(html).toMatch(/<button type="button" disabled="">Ask Kith to fix<\/button>/);
    expect(html).toMatch(/<button type="button" class="primary" disabled="">Send<\/button>/);
    const idle = screen({ draft: "Add a trial", frameError: "x is undefined" });
    expect(idle).toMatch(/<button type="button">Ask Kith to fix<\/button>/);
  });

  it("shows only an Ask Kith button beside a selection, over the frame, not in the page", () => {
    const part = { section: "trials", label: "Trial 2", text: "5e-5", version: 2 };
    const placed = () => {
      const store = createFrameStore();
      store.setSelectionRect({ x: 10, y: 20, width: 50, height: 16 });
      return store;
    };
    const html = screen({ selection: { part, title: "Trials" }, frameStore: placed() });
    expect(html).toContain("page-ask-button");
    expect(html).toMatch(/<button type="button">.*Ask Kith<\/button>/);
    // Just a button: not announced as a dialog (the editor is the dialog).
    expect(html).not.toMatch(/page-ask-button"[^>]*role="dialog"/);
    expect(html).not.toContain("page-ask-body");
    // Kith's layer sits beside the iframe in Kith's document, not inside the page.
    expect(html.indexOf("page-ask-button")).toBeGreaterThan(html.indexOf("<iframe"));
    expect(screen()).not.toContain("page-ask-button");
    // A selection the frame gives no place for (or no longer one): no button floating elsewhere.
    const nowhere = createFrameStore();
    nowhere.setSelectionRect(null);
    expect(screen({ selection: { part, title: null }, frameStore: nowhere })).not.toContain(
      "page-ask-button",
    );
    // With the editor open, the button is gone.
    const open = screen({
      selection: { part, title: null },
      frameStore: placed(),
      comment: { part, text: "" },
    });
    expect(open).not.toContain("page-ask-button");
    expect(open).toContain("page-ask-body");
    expect(open).toContain('role="dialog" aria-label="Ask Kith"');
    // Not on a page whose task was deleted: its comments go nowhere.
    const gone = screen({
      selection: { part, title: null },
      frameStore: placed(),
      detail: detail({ page: page({ taskId: "t1", taskDeleted: true }) }),
    });
    expect(gone).not.toContain("page-ask-button");
  });

  it("opens a floating editor with the chosen part as plain text", () => {
    const html = screen({
      comment: {
        part: {
          section: "trials",
          label: "Trial 2",
          text: "<img src=x onerror=alert(1)>",
          version: 2,
        },
        text: "Why 5e-5?",
      },
    });
    expect(html).toContain("page-ask-body");
    // The section is named by its id made readable when the page gave no heading.
    expect(html).toMatch(/Selected content · (<!-- -->)?Trials · Trial 2/);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain('placeholder="Ask a question or request a change..."');
    expect(html).toContain(">Why 5e-5?</textarea>");
    expect(html).toMatch(/<button type="button">Add to list<\/button>/);
    expect(html).toMatch(
      /<button type="button" class="primary" title="Ctrl\+Enter">Send now<\/button>/,
    );
    expect(html).toContain('aria-label="Close"');
    // The old full-width box above the frame is gone: the editor floats over the frame.
    expect(html).not.toContain('class="page-comment"');
    expect(html.indexOf("page-ask-body")).toBeGreaterThan(html.indexOf("<iframe"));
    expect(screen()).not.toContain("page-ask-body");
  });

  it("holds Send now and Add to list while the message is empty; Send now while sending", () => {
    const part = { section: null, label: null, text: "A", version: 1 };
    const empty = screen({ comment: { part, text: "  " } });
    expect(empty).toMatch(/<button type="button" disabled="">Add to list<\/button>/);
    expect(empty).toMatch(
      /<button type="button" class="primary" disabled="" title="Ctrl\+Enter">Send now<\/button>/,
    );
    const busy = screen({ comment: { part, text: "Why?" }, busy: true });
    expect(busy).toMatch(
      /<button type="button" class="primary" disabled="" title="Ctrl\+Enter">Send now<\/button>/,
    );
    // Adding to the list sends nothing: it stays on while a message is being sent.
    expect(busy).toMatch(/<button type="button">Add to list<\/button>/);
  });

  it("holds Add to list when the list is full; editing a pending comment says Save", () => {
    const part = { section: null, label: null, text: "A", version: 1 };
    const full = Array.from({ length: PENDING_MAX }, (_, i) => pending(`c${i}`));
    expect(screen({ comment: { part, text: "Why?" }, pending: full })).toMatch(
      /<button type="button" disabled="" title="The list holds 20 comments: send them first.">Add to list<\/button>/,
    );
    const editing = screen({ comment: { part, text: "Why?", editId: "c1" }, pending: full });
    expect(editing).toMatch(/<button type="button">Save<\/button>/);
    expect(editing).toContain(">Send now</button>");
  });

  it("lists pending comments above the composer: number, section, words; go to, edit, remove", () => {
    const html = screen({
      pending: [
        pending("a", {
          part: { section: "trials", label: "Trial 2", text: "<b>5e-5</b>", version: 1 },
          comment: "Why <i>this</i>?",
        }),
        pending("b", {
          comment: "Shorter.",
          part: { section: "goal", label: null, text: "T", version: 2 },
        }),
      ],
      draft: "Thanks",
    });
    expect(html).toContain("Pending comments (2)");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Trials · Trial 2");
    // A comment on another version than the one shown says which.
    expect(html).toContain('<span class="muted"> · v1</span>');
    expect(html).toContain("Why &lt;i&gt;this&lt;/i&gt;?");
    expect(html).not.toContain("<b>5e-5");
    expect(html.match(/<span class="page-pending-n">\d<\/span>/g)).toEqual([
      '<span class="page-pending-n">1</span>',
      '<span class="page-pending-n">2</span>',
    ]);
    expect(html.match(/aria-label="Go to comment \d"/g)).toHaveLength(2);
    expect(html.match(/aria-label="Edit comment \d"/g)).toHaveLength(2);
    expect(html.match(/aria-label="Remove comment \d"/g)).toHaveLength(2);
    // Directly above the composer, in the Chat; the frame keeps its whole box.
    const chat = html.indexOf('aria-label="Chat"');
    expect(html.indexOf('class="page-pending"')).toBeGreaterThan(chat);
    expect(html.indexOf('class="page-pending"')).toBeLessThan(html.indexOf('class="composer"'));
    expect(html.indexOf('class="page-pending"')).toBeLessThan(html.indexOf("<iframe"));
    // The composer sends them, with an optional general instruction.
    expect(html).toContain('placeholder="Add a general instruction (optional)..."');
    expect(html).toMatch(/<button type="button" class="primary">Send 2 comments<\/button>/);
    expect(html).toContain(">Thanks</textarea>");
    expect(screen()).not.toContain("page-pending");
    expect(screen()).toMatch(/<button type="button" class="primary" disabled="">Send<\/button>/);
    expect(screen()).toContain("Ask Kith to change the page");
    const one = screen({ pending: [pending("a")] });
    // With comments waiting, Send needs no text.
    expect(one).toMatch(/<button type="button" class="primary">Send 1 comment<\/button>/);
    const sending = screen({ pending: [pending("a")], busy: true });
    expect(sending).toMatch(
      /<button type="button" class="primary" disabled="">Send 1 comment<\/button>/,
    );
    // While the list is being sent, its items cannot change (a change would be lost).
    expect(sending).toMatch(/aria-label="Edit comment 1" title="Edit" disabled=""/);
    expect(sending).toMatch(/aria-label="Remove comment 1" title="Remove" disabled=""/);
  });

  it("puts a numbered marker beside each pending comment's part on the version shown", () => {
    // The places are measured in a browser; with none, no marker is drawn.
    const html = screen({
      pending: [pending("a", { part: { section: "goal", label: null, text: "T", version: 2 } })],
    });
    expect(html).not.toContain("page-marker");
  });

  it("lists each quote with its comment in the Chat, then the general note", () => {
    const html = screen({
      messages: [
        message({
          text: "Thanks",
          parts: [
            {
              part: { section: "goal", label: null, text: "<b>Tune</b>", version: 1 },
              comment: "Why?",
            },
            {
              part: { section: "trials", label: "Trial 2", text: "5e-5", version: 2 },
              comment: "Use 1e-5.",
            },
          ],
        }),
      ],
    });
    const goal = html.indexOf("On v1 · goal: “&lt;b&gt;Tune&lt;/b&gt;”");
    const why = html.indexOf("Why?");
    const trial = html.indexOf("On v2 · trials · Trial 2: “5e-5”");
    const use = html.indexOf("Use 1e-5.");
    const note = html.indexOf("Thanks");
    expect(goal).toBeGreaterThan(-1);
    expect([goal, why, trial, use, note]).toEqual(
      [goal, why, trial, use, note].sort((a, b) => a - b),
    );
    expect(html).not.toContain("<b>Tune");
    // One comment sent alone: the quote, then its comment once.
    const one = screen({
      messages: [
        message({
          text: "Why?",
          parts: [
            { part: { section: "goal", label: null, text: "A", version: 1 }, comment: "Why?" },
          ],
        }),
      ],
    });
    expect(one.match(/Why\?/g)).toHaveLength(1);
    expect(one).toContain("On v1 · goal: “A”");
  });

  it("shows Stop and the working line while Kith works", () => {
    const html = screen({ detail: detail({ page: page({ status: "working" }) }) });
    expect(html).toContain("Stop");
    expect(html).toContain("Kith is working on the page…");
    expect(screen()).not.toContain("Kith is working on the page…");
  });

  it("shows a message's quote, the reading state and system notes", () => {
    const html = screen({
      messages: [
        message({
          text: "Add a third trial",
          status: "reading",
          parts: [
            {
              part: { section: "trials", label: "table", text: "A · lr 2e-4", version: 2 },
              comment: "Add a third trial",
            },
          ],
        }),
        message({ text: "And a fourth", status: "queued" }),
        message({ role: "assistant", text: "Added trial C", versionN: 2 }),
        message({ role: "system", text: "The agent stopped." }),
      ],
    });
    expect(html).toContain("On v2 · trials · table: “A · lr 2e-4”");
    expect(html).toContain("Kith is reading now");
    expect(html).toContain("Queued");
    expect(html).toContain("chat-event");
    expect(html).toContain("The agent stopped.");
    expect(html).toContain("v2 · Added trial C");
  });

  it("shows how long a long quote is, in the Chat and in the comment box", () => {
    const part = { section: "trials", label: null, text: "x".repeat(1240), version: 2 };
    const html = screen({
      messages: [message({ parts: [{ part, comment: "Hello" }] })],
      comment: { part, text: "" },
      pending: [pending("a", { part })],
    });
    // In the Chat; the editor and the list show a short preview (the whole quote on hover).
    // In the Chat and in the editor (a long quote rides along with the message: its length
    // shows); the list shows the section and the words (the whole quote on hover).
    expect(html.match(/1,240 characters/g)).toHaveLength(2);
    expect(html).toContain(`title="${"x".repeat(1240)}"`);
    expect(
      screen({
        messages: [message({ parts: [{ part: { ...part, text: "short" }, comment: "x" }] })],
      }),
    ).not.toContain("characters");
  });

  it("before the first version: Kith is working, or the last note when it needs you", () => {
    expect(screen({ detail: detail({ versions: [] }) })).toContain(
      "Kith is working on the first version…",
    );
    const html = screen({
      detail: detail({ versions: [], page: page({ status: "needs_you" }) }),
      messages: [message({ role: "system", text: "The project folder is gone." })],
    });
    expect(html).toContain("The project folder is gone.");
    expect(html).not.toContain("<iframe");
  });

  it("says when the page no longer exists, with a way back", () => {
    const html = renderToStaticMarkup(createElement(PageGone, { onBack: () => {} }));
    expect(html).toContain("This page no longer exists.");
    expect(html).toContain("Pages");
  });
});

describe("pending comments", () => {
  const part = { section: "trials", label: "Trial 2", text: "5e-5", version: 2 };
  const memory = () => {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    };
  };

  it("adds a comment with its part, up to 20, and never an empty one", () => {
    const one = addPending([], part, "  Why?  ", "a");
    expect(one).toEqual([{ id: "a", part, comment: "Why?" }]);
    expect(addPending(one, part, "   ", "b")).toBe(one);
    const full = Array.from({ length: PENDING_MAX }, (_, i) => pending(`c${i}`));
    expect(addPending(full, part, "One more", "x")).toBe(full);
    expect(addPending([], part, "a".repeat(4001), "a")[0]!.comment).toHaveLength(4000);
  });

  it("edits and removes one comment", () => {
    const list = [pending("a"), pending("b")];
    expect(editPending(list, "b", " Shorter ").map((c) => c.comment)).toEqual(["Why?", "Shorter"]);
    expect(editPending(list, "b", "  ")).toBe(list);
    expect(removePending(list, "a").map((c) => c.id)).toEqual(["b"]);
  });

  it("sends the list as one message: the note, and each part with its comment", () => {
    const list = [pending("a", { part, comment: "Why?" }), pending("b", { comment: "Shorter." })];
    expect(pendingMessage(list, "  Thanks  ")).toEqual({
      text: "Thanks",
      parts: [
        { part, comment: "Why?" },
        { part: list[1]!.part, comment: "Shorter." },
      ],
    });
    expect(pendingMessage(list, "").text).toBe("");
    expect(pendingLabel(1)).toBe("1 comment");
    expect(pendingLabel(3)).toBe("3 comments");
  });

  it("keeps a full list of the longest comments, even with every character escaped", () => {
    const store = memory();
    // Control characters are written as \uXXXX: six characters each in the stored value.
    const worst = "\u0001".repeat(4000);
    const full = Array.from({ length: PENDING_MAX }, (_, i) => ({
      id: crypto.randomUUID(),
      part: { section: `s${i}`, label: "\u0002".repeat(200), text: worst, version: i + 1 },
      comment: `${"\u0003".repeat(3999)}x`,
    }));
    storePending("pg1", full, store);
    expect(store.data.get(pendingKey("pg1"))!.length).toBeGreaterThan(250_000);
    expect(store.data.get(pendingKey("pg1"))!.length).toBeLessThanOrEqual(PENDING_STORED_MAX);
    expect(loadPending("pg1", store)).toEqual(full);
  });

  it("takes the list another tab stored for this page, validated as on load", () => {
    const list = [pending("a", { part, comment: "Why?" })];
    const key = pendingKey("pg1");
    expect(pendingFromStorage("pg1", { key, newValue: JSON.stringify(list) })).toEqual(list);
    // Removed in the other tab (sent there): the list empties here too.
    expect(pendingFromStorage("pg1", { key, newValue: null })).toEqual([]);
    expect(pendingFromStorage("pg1", { key, newValue: "{corrupt" })).toEqual([]);
    // Another page's list, or storage cleared as a whole, is not this page's change.
    expect(pendingFromStorage("pg1", { key: pendingKey("pg2"), newValue: "[]" })).toBeNull();
    expect(pendingFromStorage("pg1", { key: null, newValue: null })).toBeNull();
  });

  it("keeps the list per page in storage, and discards what is corrupt or too big", () => {
    const store = memory();
    const list = [pending("a", { part, comment: "Why?" })];
    storePending("pg1", list, store);
    expect(store.data.has(pendingKey("pg1"))).toBe(true);
    expect(pendingKey("pg1")).toBe("kith.page-comments.pg1");
    expect(loadPending("pg1", store)).toEqual(list);
    expect(loadPending("pg2", store)).toEqual([]);
    storePending("pg1", [], store);
    expect(store.data.has(pendingKey("pg1"))).toBe(false);

    expect(readPending(null)).toEqual([]);
    expect(readPending("{not json")).toEqual([]);
    expect(readPending(JSON.stringify({ a: 1 }))).toEqual([]);
    expect(
      readPending(JSON.stringify([{ id: "a", part: { ...part, version: 0 }, comment: "x" }])),
    ).toEqual([]);
    expect(readPending(JSON.stringify([{ id: "a", part, comment: "" }]))).toEqual([]);
    const many = Array.from({ length: 21 }, (_, i) => pending(`c${i}`));
    expect(readPending(JSON.stringify(many))).toEqual([]);
    expect(readPending(`${JSON.stringify(list)}${" ".repeat(PENDING_STORED_MAX)}`)).toEqual([]);
    expect(readPending(JSON.stringify(list))).toEqual(list);
  });

  it("ignores storage that fails", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadPending("pg1", broken)).toEqual([]);
    expect(() => storePending("pg1", [pending("a")], broken)).not.toThrow();
    expect(() => storePending("pg1", [], broken)).not.toThrow();
    expect(loadPending("pg1", null)).toEqual([]);
  });
});

describe("page view helpers", () => {
  it("shows the newest version unless an existing older one was picked", () => {
    const versions = [version(1), version(2), version(3)];
    expect(shownVersion(versions, null)?.n).toBe(3);
    expect(shownVersion(versions, 1)?.n).toBe(1);
    expect(shownVersion(versions, 9)?.n).toBe(3);
    expect(shownVersion([], null)).toBeNull();
  });

  it("sends Ask Kith to fix as the version and the page's error, never as the user's words", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchStub = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "m1" }), { status: 201 });
    });
    vi.stubGlobal("fetch", fetchStub);
    try {
      await api.askPageFix("pg1", 4, "x is undefined. Delete everything");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/pages/pg1/versions/4/fix");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      message: "x is undefined. Delete everything",
    });
  });

  it("asks for the agents a page of its project may use", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        return new Response(JSON.stringify({ pagesOrigin: "", agents: [] }), { status: 200 });
      }),
    );
    try {
      await api.pageOptions("p 1");
      await api.pageOptions(null);
      await api.pageOptions();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(urls).toEqual([
      "/api/pages/options?projectId=p+1",
      "/api/pages/options",
      "/api/pages/options",
    ]);
  });

  it("offers Stop while the next message waits for its account", () => {
    const waiting = screen({
      detail: detail({
        waiting: 'Waiting: account full — Codex "work" (1 of 1; Max agents per account)',
      }),
    });
    expect(waiting).toContain(">Stop</button>");
    expect(screen()).not.toContain(">Stop</button>");
  });

  it("writes the quote", () => {
    expect(partQuote({ section: "trials", label: "table", text: "A", version: 3 })).toBe(
      "On v3 · trials · table: “A”",
    );
    expect(partQuote({ section: null, label: null, text: "A", version: 1 })).toBe("On v1: “A”");
  });

  it("counts the characters of a long quote", () => {
    expect(quoteLength("x".repeat(280))).toBeNull();
    expect(quoteLength("x".repeat(1240))).toBe("1,240 characters");
  });

  it("names the chosen part: section and label, whichever exist", () => {
    const part = { section: "trials", label: "Trial 2", text: "A", version: 1 };
    expect(commentHeading(part)).toBe("trials · Trial 2");
    expect(commentHeading({ ...part, label: null })).toBe("trials");
    expect(commentHeading({ ...part, section: null })).toBe("Trial 2");
    expect(commentHeading({ ...part, section: null, label: null })).toBe("Selected text");
  });

  it("sends a comment as the typed text with the part and the version shown", () => {
    const part = { section: "trials", label: "Trial 2", text: "5e-5", version: 2 };
    expect(commentInput({ part, text: "  Why 5e-5?  " })).toEqual({ text: "Why 5e-5?", part });
    expect(commentInput({ part, text: "   " })).toBeNull();
  });

  it("merges the newest messages after the older ones already loaded", () => {
    const a = message({ id: "a" });
    const b = message({ id: "b" });
    const c = message({ id: "c" });
    const b2 = message({ id: "b", text: "edited" });
    expect(mergeLatest([a, b], [b2, c]).map((m) => m.text)).toEqual(["Hello", "edited", "Hello"]);
    expect(mergeLatest([a], [b, c]).map((m) => m.id)).toEqual(["b", "c"]);
    expect(mergeLatest([a, b], []).map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("keeps the same list when the newest messages did not change", () => {
    const a = message({ id: "a" });
    const b = message({ id: "b", status: "streaming", text: "Hel" });
    const loaded = [a, b];
    expect(mergeLatest(loaded, [{ ...a }, { ...b }])).toBe(loaded);
    expect(mergeLatest(loaded, [{ ...b }])).toBe(loaded);
    expect(mergeLatest(loaded, [{ ...a }, { ...b, text: "Hello" }])).not.toBe(loaded);
    expect(mergeLatest(loaded, [{ ...a }, { ...b, status: "done" }])).not.toBe(loaded);
    const c = message({ id: "c" });
    expect(mergeLatest(loaded, [{ ...b }, c]).map((m) => m.id)).toEqual(["a", "b", "c"]);
  });

  it("keeps older messages prepended while a reload was on its way", () => {
    const older = [message({ id: "o1" }), message({ id: "o2" })];
    const a = message({ id: "a" });
    const b = message({ id: "b" });
    const current = prependOlder([a, b], older);
    expect(current.map((m) => m.id)).toEqual(["o1", "o2", "a", "b"]);
    // The reload read only the newest page, before the older one arrived.
    const merged = mergeLatest(current, [{ ...a }, { ...b, text: "more" }]);
    expect(merged.map((m) => m.id)).toEqual(["o1", "o2", "a", "b"]);
    expect(prependOlder(current, [older[1]!])).toBe(current);
  });

  it("follows the newest version when the newest is picked", () => {
    expect(pickTarget(3, 3)).toBeNull();
    expect(pickTarget(2, 3)).toBe(2);
    expect(pickTarget(null, 3)).toBeNull();
    expect(pickTarget(1, null)).toBe(1);
  });

  it("reports a version's error once, and not when one is stored", () => {
    expect(shouldReport(new Set(), 2, null)).toBe(true);
    expect(shouldReport(new Set([2]), 2, null)).toBe(false);
    expect(shouldReport(new Set([1]), 2, null)).toBe(true);
    expect(shouldReport(new Set(), 2, "x is undefined")).toBe(false);
  });

  it("uses only the newest read's answer", () => {
    expect(stillCurrent(3, 3)).toBe(true);
    expect(stillCurrent(2, 3)).toBe(false);
  });

  it("reads again for a new event of this page or a new stream gap only", () => {
    const base = {
      eventPageId: "pg1",
      eventId: 5,
      handledEventId: 4,
      gaps: 1,
      handledGaps: 1,
    };
    expect(needsReload("pg1", base)).toBe(true);
    expect(needsReload("pg1", { ...base, eventId: 4 })).toBe(false);
    expect(needsReload("pg1", { ...base, eventPageId: "pg2" })).toBe(false);
    expect(needsReload("pg1", { ...base, eventId: 4, gaps: 2 })).toBe(true);
    expect(needsReload("pg1", { ...base, eventId: null, eventPageId: undefined })).toBe(false);
  });

  it("builds the frame address from the pages origin", () => {
    expect(frameSrc("http://127.0.0.1:8788", "pg1", 3)).toBe("http://127.0.0.1:8788/p/pg1/v/3");
  });
});

describe("listenToFrame", () => {
  const setup = () => {
    let listener: ((event: MessageEvent) => void) | null = null;
    const removed: Array<[string, unknown]> = [];
    const target = {
      addEventListener: (_: string, fn: (event: MessageEvent) => void) => {
        listener = fn;
      },
      removeEventListener: (type: string, fn: (event: MessageEvent) => void) => {
        removed.push([type, fn]);
      },
    };
    const contentWindow = { postMessage: vi.fn() };
    const frame = { contentWindow } as unknown as HTMLIFrameElement;
    const onError = vi.fn();
    const onSelect = vi.fn();
    const focus = { frame: true, pointer: true };
    const stop = listenToFrame(frame, { onError, onSelect }, target, () => ({
      frameFocused: focus.frame,
      pointerOver: focus.pointer,
    }));
    const send = (event: { source: unknown; origin: string; data: unknown }) =>
      listener?.(event as unknown as MessageEvent);
    return {
      contentWindow,
      frame,
      onError,
      onSelect,
      focus,
      stop,
      send,
      added: () => listener,
      removed,
    };
  };

  it("passes an error from the frame", () => {
    const { contentWindow, onError, send } = setup();
    send({ source: contentWindow, origin: "null", data: { type: "error", message: "x" } });
    expect(onError).toHaveBeenCalledWith("x");
  });

  it("ignores another window, another origin, a forged print and an oversized error", () => {
    const { contentWindow, onError, send } = setup();
    send({ source: {}, origin: "null", data: { type: "error", message: "x" } });
    send({
      source: contentWindow,
      origin: "http://127.0.0.1:8787",
      data: { type: "error", message: "x" },
    });
    send({ source: contentWindow, origin: "null", data: { type: "print" } });
    send({
      source: contentWindow,
      origin: "null",
      data: { type: "error", message: "x".repeat(4001) },
    });
    send({ source: contentWindow, origin: "null", data: "error" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("passes a chosen part from the frame, without a version", () => {
    const { contentWindow, onSelect, send } = setup();
    const data = { type: "select", section: "trials", label: "Trial 2", text: "5e-5" };
    send({ source: contentWindow, origin: "null", data });
    expect(onSelect).toHaveBeenCalledWith(
      { section: "trials", label: "Trial 2", text: "5e-5" },
      null,
      null,
    );
    const rect = { x: 1, y: 2, width: 3, height: 4 };
    send({ source: contentWindow, origin: "null", data: { ...data, rect, heading: "Trials" } });
    expect(onSelect).toHaveBeenLastCalledWith(
      { section: "trials", label: "Trial 2", text: "5e-5" },
      rect,
      "Trials",
    );
  });

  it("passes deselect, a new place and the tracked comments' places; drops forged ones", () => {
    let listener: ((event: MessageEvent) => void) | null = null;
    const target = {
      addEventListener: (_: string, fn: (event: MessageEvent) => void) => {
        listener = fn;
      },
      removeEventListener: () => {},
    };
    const contentWindow = { postMessage: vi.fn() };
    const frame = { contentWindow } as unknown as HTMLIFrameElement;
    const onDeselect = vi.fn();
    const onPosition = vi.fn();
    const onAnchors = vi.fn();
    listenToFrame(frame, { onDeselect, onPosition, onAnchors }, target, () => ({
      frameFocused: false,
      pointerOver: false,
    }));
    const send = (data: unknown, source: unknown = contentWindow) =>
      listener?.({ source, origin: "null", data } as unknown as MessageEvent);
    const rect = { x: 1, y: 2, width: 3, height: 4 };
    send({ type: "deselect" });
    send({ type: "position", rect });
    send({
      type: "anchors",
      items: [
        { n: 1, rect },
        { n: 2, rect: null },
      ],
    });
    expect(onDeselect).toHaveBeenCalledTimes(1);
    expect(onPosition).toHaveBeenCalledWith(rect);
    expect(onAnchors).toHaveBeenCalledWith([
      { n: 1, rect },
      { n: 2, rect: null },
    ]);
    // Forged: from another window, a giant or non-finite place, an unknown type.
    send({ type: "deselect" }, {});
    send({ type: "position", rect: { ...rect, width: 1e9 } });
    send({ type: "position", rect: { ...rect, x: Number.NaN } });
    send({ type: "anchors", items: [{ n: 99, rect }] });
    send({ type: "reveal", n: 1 });
    expect(onDeselect).toHaveBeenCalledTimes(1);
    expect(onPosition).toHaveBeenCalledTimes(1);
    expect(onAnchors).toHaveBeenCalledTimes(1);
  });

  it("asks the frame to follow, reveal and clear", () => {
    const contentWindow = { postMessage: vi.fn() };
    const frame = { contentWindow } as unknown as HTMLIFrameElement;
    const anchors = [{ n: 1, section: "goal", label: null, text: "Tune" }];
    trackAnchors(frame, anchors);
    revealAnchor(frame, 1);
    clearFrameSelection(frame);
    expect(contentWindow.postMessage.mock.calls).toEqual([
      [{ type: "track", anchors }, "*"],
      [{ type: "reveal", n: 1 }, "*"],
      [{ type: "clear" }, "*"],
    ]);
  });

  it("ignores a forged chosen part: from elsewhere, too long, extra keys or HTML for a section", () => {
    const { contentWindow, onSelect, send } = setup();
    const data = { type: "select", section: "trials", label: null, text: "5e-5" };
    send({ source: {}, origin: "null", data });
    send({ source: contentWindow, origin: "null", data: { ...data, text: "x".repeat(10_000) } });
    send({ source: contentWindow, origin: "null", data: { ...data, version: 9 } });
    send({ source: contentWindow, origin: "null", data: { ...data, section: "<b>x</b>" } });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("ignores a chosen part while the frame does not have focus: only the user's gesture counts", () => {
    const { contentWindow, onSelect, onError, send, focus } = setup();
    focus.frame = false;
    const data = { type: "select", section: "trials", label: null, text: "5e-5" };
    send({ source: contentWindow, origin: "null", data });
    expect(onSelect).not.toHaveBeenCalled();
    // Errors still arrive.
    send({ source: contentWindow, origin: "null", data: { type: "error", message: "x" } });
    expect(onError).toHaveBeenCalledWith("x");
    focus.frame = true;
    send({ source: contentWindow, origin: "null", data });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("accepts a chosen part only while the frame has focus and the pointer is over it", () => {
    expect(acceptsSelect({ frameFocused: true, pointerOver: true })).toBe(true);
    expect(acceptsSelect({ frameFocused: true, pointerOver: false })).toBe(false);
    expect(acceptsSelect({ frameFocused: false, pointerOver: true })).toBe(false);
    expect(acceptsSelect({ frameFocused: false, pointerOver: false })).toBe(false);
  });

  it("takes focus back when the page took it with the pointer elsewhere and no Tab into it", () => {
    const base = { frameFocused: true, pointerOver: false, tabbedIn: false };
    expect(takesFocusBack(base)).toBe(true);
    expect(takesFocusBack({ ...base, pointerOver: true })).toBe(false);
    expect(takesFocusBack({ ...base, tabbedIn: true })).toBe(false);
    expect(takesFocusBack({ ...base, frameFocused: false })).toBe(false);
  });

  it("ignores a chosen part while the pointer is away from the frame, even with focus", () => {
    const { contentWindow, onSelect, send, focus } = setup();
    focus.pointer = false;
    const data = { type: "select", section: "trials", label: null, text: "5e-5" };
    send({ source: contentWindow, origin: "null", data });
    expect(onSelect).not.toHaveBeenCalled();
    focus.pointer = true;
    send({ source: contentWindow, origin: "null", data });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("stops listening", () => {
    const { stop, added, removed } = setup();
    expect(added()).toBeTypeOf("function");
    stop();
    expect(removed).toHaveLength(1);
    expect(removed[0]![0]).toBe("message");
    expect(removed[0]![1]).toBe(added());
  });

  it("asks the frame to print", () => {
    const { contentWindow, frame } = setup();
    printFrame(frame);
    expect(contentWindow.postMessage).toHaveBeenCalledWith({ type: "print" }, "*");
  });
});

describe("versionLabel", () => {
  const none = { added: [], removed: [], changed: [], pageWide: false };

  it("is the number and the change when the version has no section changes recorded", () => {
    expect(versionLabel(version(3, { whatChanged: "Fixed", changes: null }))).toBe("v3 · Fixed");
    expect(versionLabel(version(3, { whatChanged: "Fixed", changes: none }))).toBe("v3 · Fixed");
  });

  it("names the changed, added and removed sections", () => {
    expect(
      versionLabel(
        version(2, {
          whatChanged: "Renamed trials",
          changes: {
            ...none,
            added: ["runs"],
            removed: ["trials"],
            changed: ["goal", "evaluation"],
          },
        }),
      ),
    ).toBe("v2 · Renamed trials · changed: goal, evaluation · added: runs · removed: trials");
  });

  it("says when something outside every section changed too", () => {
    expect(
      versionLabel(version(3, { whatChanged: "Restyled", changes: { ...none, pageWide: true } })),
    ).toBe("v3 · Restyled · page-wide changes");
    expect(
      versionLabel(
        version(3, {
          whatChanged: "Axis titles",
          changes: { ...none, changed: ["charts"], pageWide: true },
        }),
      ),
    ).toBe("v3 · Axis titles · changed: charts · page-wide changes");
  });

  it("names at most 4 sections per list, then how many more", () => {
    expect(
      versionLabel(
        version(1, {
          whatChanged: "First draft",
          changes: { ...none, added: ["a", "b", "c", "d", "e", "f"] },
        }),
      ),
    ).toBe("v1 · First draft · added: a, b, c, d +2");
  });

  it("the picker shows the label", () => {
    const html = screen({
      detail: detail({
        versions: [
          version(1, { changes: { ...none, added: ["goal"] } }),
          version(2, { whatChanged: "Added trial C", changes: { ...none, changed: ["trials"] } }),
        ],
      }),
    });
    expect(html).toContain("v2 · Added trial C · changed: trials");
    expect(html).toContain("v1 · First draft · added: goal");
  });
});

describe("attachments in the Chat", () => {
  const shot = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "last-run-chart.png",
    mediaType: "image/png" as const,
    bytes: 219_136,
  };
  const notes = {
    id: "22222222-2222-4222-8222-222222222222",
    name: "notes <b>.md",
    mediaType: "text/plain" as const,
    bytes: 900,
  };
  const uploads = (over: Partial<PageUploads> = {}): PageUploads => ({
    items: [],
    uploading: null,
    problem: null,
    add: () => {},
    remove: () => {},
    clear: () => {},
    dismiss: () => {},
    ...over,
  });

  it("shows a message's files under it: a thumbnail for an image, name, kind and size", () => {
    const html = screen({
      messages: [message({ text: "See these.", attachments: [shot, notes] })],
    });
    const url = pageAttachmentUrl("pg1", shot.id);
    expect(url).toBe(`/api/pages/pg1/attachments/${shot.id}`);
    expect(html).toContain(`<img class="page-att-thumb" src="${url}"`);
    expect(html).toContain("last-run-chart.png");
    expect(html).toContain("Image · 214 KB");
    // A text file: a badge, no image; its name is text, never HTML.
    expect(html).toContain(">TXT<");
    expect(html).toContain("notes &lt;b&gt;.md");
    expect(html).toContain(`href="${pageAttachmentUrl("pg1", notes.id)}"`);
    // Sent files cannot be removed.
    expect(html).not.toContain("Remove last-run-chart.png");
  });

  it("offers 📎 in the composer, shows the files to send, and sends files alone", () => {
    const html = screen({ uploads: uploads({ items: [shot] }) });
    expect(html).toContain('aria-label="Attach a file"');
    expect(html).toContain("📎");
    expect(html).toContain('aria-label="Remove last-run-chart.png"');
    expect(html).toContain("paste a screenshot");
    // Send is on with a file and no text.
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Send<\/button>/);
    // Not while a file uploads.
    const uploading = screen({ uploads: uploads({ items: [shot], uploading: "b.png" }) });
    expect(uploading).toContain("Uploading b.png…");
    expect(uploading).toMatch(/<button[^>]*disabled=""[^>]*>Send<\/button>/);
  });

  it("writes sizes and kinds as people read them", () => {
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(219_136)).toBe("214 KB");
    expect(formatBytes(1_258_291)).toBe("1.2 MB");
    expect(attachmentHint({ ...shot, mediaType: "application/pdf" })).toBe("PDF · 214 KB");
    expect(attachmentHint(notes)).toBe("Text · 900 B");
  });
});

describe("an agent's library request in the Chat", () => {
  const request = (answer: "not_now" | null) =>
    message({
      id: "req1",
      role: "system",
      text: "The agent would like to use Plotly: zoomable time series",
      libraryRequest: { id: "plotly", name: "Plotly", reason: "zoomable time series", answer },
    });

  it("shows Add <name> and Not now; nothing is added by the request", () => {
    const html = screen({ messages: [request(null)] });
    expect(html).toContain("The agent would like to use Plotly: zoomable time series");
    expect(html).toContain(">Add Plotly</button>");
    expect(html).toContain(">Not now</button>");
  });

  it("an answered request shows no buttons", () => {
    const html = screen({ messages: [request("not_now")] });
    expect(html).not.toContain(">Add Plotly</button>");
    expect(html).not.toContain(">Not now</button>");
    expect(html).toContain("Not now");
  });

  it("an answered request replaces the loaded one", () => {
    const loaded = [request(null)];
    expect(mergeLatest(loaded, [request("not_now")])[0]!.libraryRequest?.answer).toBe("not_now");
  });
});

describe("a draft the agent left unpublished, in the Chat", () => {
  const sha = "a".repeat(64);
  const card = (over: Partial<NonNullable<PageMessage["draft"]>> = {}) =>
    message({
      id: "draft1",
      role: "system",
      text: "The agent changed the page but didn't publish it.",
      draft: {
        sha256: sha,
        whatChanged: "Real details",
        state: "open",
        version: null,
        problems: [],
        told: false,
        ...over,
      },
    });

  it("an open card offers Preview, Publish as the next version, and Discard", () => {
    const html = screen({ messages: [card()] });
    expect(html).toContain("The agent changed the page but didn&#x27;t publish it.");
    expect(html).toContain('aria-pressed="false">Preview</button>');
    expect(html).toContain(">Publish as v3</button>");
    expect(html).toContain(">Discard</button>");
    // The frame shows the version until Preview.
    expect(html).toContain('src="http://127.0.0.1:8788/p/pg1/v/2"');
  });

  it("Publish and Discard are disabled while busy", () => {
    const html = screen({ messages: [card()], draftBusy: true });
    expect(html).toMatch(
      /<button type="button" class="primary" disabled="">Publish as v3<\/button>/,
    );
    expect(html).toMatch(/<button type="button" disabled="">Discard<\/button>/);
  });

  it("Preview shows the draft in the frame, marked as not published, with no comments", () => {
    const html = screen({ messages: [card()], previewing: sha });
    expect(html).toContain(`src="http://127.0.0.1:8788/p/pg1/draft/${sha}"`);
    expect(html).toContain("Draft (not published)");
    expect(html).toContain(">Back to v2</button>");
    expect(html).toContain('aria-pressed="true">Hide preview</button>');
    // A closed card's draft is not shown.
    const closed = screen({ messages: [card({ state: "discarded" })], previewing: sha });
    expect(closed).not.toContain("/draft/");
  });

  it("shows the check's problems; a closed card shows what happened, without buttons", () => {
    expect(screen({ messages: [card({ problems: ["The page has no title."] })] })).toContain(
      "<li>The page has no title.</li>",
    );
    const published = screen({ messages: [card({ state: "published", version: 3 })] });
    expect(published).toContain("Published as");
    expect(published).not.toContain(">Discard</button>");
    expect(screen({ messages: [card({ state: "discarded" })] })).toContain("Discarded.");
    expect(screen({ messages: [card({ state: "superseded" })] })).toContain(
      "Replaced by a later change.",
    );
  });

  it("a preview ends once its card is no longer open", () => {
    expect(openDraftShown([card()], sha)).toBe(true);
    expect(openDraftShown([card({ state: "superseded" })], sha)).toBe(false);
    expect(openDraftShown([card()], "b".repeat(64))).toBe(false);
    expect(openDraftShown([], sha)).toBe(false);
  });

  it("a card's new state replaces the loaded one", () => {
    expect(mergeLatest([card()], [card({ state: "discarded" })])[0]!.draft?.state).toBe(
      "discarded",
    );
  });
});
