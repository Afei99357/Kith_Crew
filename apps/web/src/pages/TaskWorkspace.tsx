import type {
  Interaction,
  InteractionResponse,
  LeadQuestion,
  MergePreflight,
  Project,
  TaskAttachment,
  TaskChangeSet,
  TaskMessage,
  TimelineItem,
  VerificationRun,
} from "@kith/contracts";
import {
  DocumentReadCoverageSchema,
  PermissionCommandSchema,
  permissionsChangeable,
  runtimeProviderInfo,
} from "@kith/contracts";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  api,
  type ChatMessage,
  type CommitPreview,
  errorMessage,
  type InPlaceReview,
  type LeadContext,
  type ProducedChoice,
  type ProducedPlacement,
  selectionLabel,
  type TaskContext,
  type TaskPageLink,
  type TaskPagesList,
  type WorktreeDiscardPreview,
} from "../api.js";
import { checkRunPurpose } from "../checkRunLabel.js";
import { plainCommand } from "../commandDisplay.js";
import { ActionBody, actionResult } from "../components/ActionRow.js";
import { CodeSnippet } from "../components/CodeSnippet.js";
import { CommandSuggestion } from "../components/CommandSuggestion.js";
import { ChatBubble, ChatText } from "../components/chat/ChatBubble.js";
import { ChatComposer, COMPOSER_HINT } from "../components/chat/ChatComposer.js";
import { ChatTranscript, type ChatTranscriptControl } from "../components/chat/ChatTranscript.js";
import { Thinking } from "../components/chat/Thinking.js";
import { helperGroups } from "../components/HelperList.js";
import { HelperWaitBlock, unfinished } from "../components/HelperWaitBlock.js";
import { UiIcon } from "../components/Icons.js";
import { InstructionText } from "../components/InstructionText.js";
import { IssueLink } from "../components/IssueLink.js";
import { JobRow } from "../components/JobsList.js";
import {
  answerOnCardOnly,
  jumpToLeadQuestion,
  type LeadQuestionAnswer,
  LeadQuestionCard,
  composerHint as questionsHint,
} from "../components/LeadQuestionCard.js";
import { LeadPlanHistory, LeadTaskPanel, taskPlace } from "../components/LeadTaskPanel.js";
import { LeftFiles } from "../components/LeftFiles.js";
import { BaseUpdateSummary, ConflictRegions } from "../components/MergeConflicts.js";
import { MergeWorkspaceState } from "../components/MergeWorkspaceState.js";
import { NeedsList } from "../components/NeedsList.js";
import { askingAboutUnplaced, ProducedFiles, unplacedLine } from "../components/ProducedFiles.js";
import { RequestCoverage } from "../components/RequestCoverage";
import { type ReviewDecision, ReviewDecisionBar } from "../components/ReviewDecisionBar.js";
import { SandboxQuestion } from "../components/SandboxQuestion.js";
import { StartedFromPage } from "../components/StartedFromPage.js";
import { Tabs } from "../components/Tabs.js";
import { ChangesPanel, CommitsPanel, FilesPanel } from "../components/TaskCodeView.js";
import {
  pageCardOf,
  pageCommentsOf,
  TaskPageCardView,
  TaskPageCommentsBody,
} from "../components/TaskPageChat.js";
import {
  pagesByStep,
  pagesTabBadge,
  type TaskPageFocus,
  TaskPagesTab,
} from "../components/TaskPagesTab.js";
import { WorkerActivity } from "../components/WorkerActivity.js";
import {
  TaskWorkflowBadge,
  useTaskWorkflow,
  WorkflowControlNote,
} from "../components/WorkflowsPanel.js";
import { revealMessage } from "../historyFeed.js";
import { chatInbox, composerHint, messageStatus } from "../leadInbox.js";
import { useLoadNearEnd } from "../nearEnd.js";
import { NewTaskForm } from "../newTask/NewTaskForm.js";
import { providerChoices, sandboxQuestion } from "../permissions.js";
import { duration, outputTail } from "../readable.js";
import {
  AttachmentCapability,
  AttachmentList,
  AttachmentPicker,
  attachmentRequest,
  messageAttachments,
} from "../TaskAttachments.js";
import { draftFromTask, type TaskDraft } from "../taskDraft.js";
import {
  EMPTY_LISTS,
  interactionsFor,
  type ListsState,
  pagedLead,
  TaskPageSync,
} from "../taskPage.js";
import type { PageProps } from "../types.js";
import {
  EmptyState,
  ErrorText,
  Field,
  formatTime,
  Modal,
  StatusBadge,
  TaskStatusBadge,
} from "../ui.js";
import { usageWaitNote } from "../usageWait.js";
import { type WorkerAction, workerActions } from "../workerActions.js";
import { reviseApproach, sendChatMessage } from "./chatSend.js";
import { TaskUsage } from "./Usage.js";

type Tab = "chat" | "plan" | "pages" | "commits" | "files" | "review" | "settings";

const TABS: readonly Tab[] = ["chat", "plan", "pages", "commits", "files", "review", "settings"];

/** The tab a task opens on, from what was stored for it (older names map to their new tab). */
export function storedTab(stored: string | null): Tab {
  if (stored === "changes") return "review";
  if (stored === "subtasks") return "plan";
  if (stored === "skills") return "settings";
  return stored && (TABS as readonly string[]).includes(stored) ? (stored as Tab) : "chat";
}

function statusLabel(message: TaskMessage): string | null {
  if (message.status === "queued") return "queued";
  if (message.status === "streaming") return "streaming";
  if (message.status === "failed") return "failed";
  if (message.status === "interrupted") return "interrupted";
  return null;
}

export function TaskWorkspace({
  data,
  navigate,
  taskId,
  onOpenInteraction,
  onDuplicate,
}: PageProps & {
  taskId: string;
  onOpenInteraction: (interaction: Interaction) => void;
  /** Opens the New task window with this draft: a copy is a new task, edits are kept as one. */
  onDuplicate: (draft: TaskDraft) => void;
}) {
  const [context, setContext] = useState<TaskContext | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [timelineItems, setTimelineItems] = useState<TimelineItem[]>([]);
  const [olderChat, setOlderChat] = useState(false);
  const [olderTimeline, setOlderTimeline] = useState(false);
  const [lists, setLists] = useState<ListsState>(EMPTY_LISTS);
  /** Questions read again after they stopped waiting (the copy in Chat is older). */
  const [workerActivity, setWorkerActivity] = useState<string | null>(null);
  const [reread, setReread] = useState<Map<string, Interaction>>(() => new Map());
  /** What the page reads and when (no timer: task events prompt it). */
  const sync = useRef<TaskPageSync | null>(null);
  const [diff, setDiff] = useState<TaskChangeSet | null>(null);
  /** Counts "Switch agents…" clicks: each opens How it runs at the worker-switch setting. */
  const [fallbackFocus, setFallbackFocus] = useState(0);
  /** The page version this task started from, if any. */
  const [pageLink, setPageLink] = useState<TaskPageLink | null>(null);
  useEffect(() => {
    setPageLink(null);
    api.taskPage(taskId).then(setPageLink, () => setPageLink(null));
  }, [taskId]);
  /** The page it started from and the pages its agents made (the Pages tab). */
  const [taskPages, setTaskPages] = useState<TaskPagesList | null>(null);
  /** Counts the task's updates while its Pages tab is open: each reads its pages again. */
  const [pagesReads, setPagesReads] = useState(0);
  /** The page a Chat card or a step link opened in the Pages tab. */
  const [pagesFocus, setPagesFocus] = useState<TaskPageFocus | null>(null);
  const latestPagesRead = useRef(0);
  // A new version of one of its pages (or a gap in the live stream) can change the list and the
  // shown page; other task updates cannot, unless the tab is open (a page deleted in Pages).
  const taskEvents = data.eventsByTask.get(taskId);
  const pageVersionEvent = useMemo(
    () => taskEvents?.findLast((event) => event.type === "page.version")?.id ?? 0,
    [taskEvents],
  );
  const pagesRevision = pageVersionEvent + data.streamGaps;
  const pagesOpen = useRef(false);
  const [tab, setTab] = useState<Tab>(() => {
    try {
      return storedTab(localStorage.getItem(`kith.task.${taskId}.tab`));
    } catch {
      return "chat";
    }
  });
  pagesOpen.current = tab === "pages";
  // Opening the Pages tab reads the list again (not leaving it). Leaving it forgets the page a
  // card or step link opened: coming back shows the newest page and version.
  const shownTab = useRef(tab);
  useEffect(() => {
    if (tab === shownTab.current) return;
    if (tab === "pages") setPagesReads((value) => value + 1);
    else setPagesFocus(null);
    shownTab.current = tab;
  }, [tab]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: these say when the list may have changed
  useEffect(() => {
    const id = ++latestPagesRead.current;
    api.taskPages(taskId).then(
      (next) => {
        if (id !== latestPagesRead.current) return;
        // The same list keeps its object: nothing that shows it renders again.
        setTaskPages((current) =>
          current && JSON.stringify(current) === JSON.stringify(next) ? current : next,
        );
      },
      () => {},
    );
  }, [taskId, pagesRevision, pagesReads]);
  /** Shows a page the task made (at a version) in its Pages tab. */
  const openTaskPage = (pageId: string, version: number | null = null) => {
    setPagesFocus({ pageId, version, at: Date.now() });
    setTab("pages");
  };
  const stepPages = useMemo(() => pagesByStep(taskPages), [taskPages]);
  const initialTabApplied = useRef<boolean>(
    Boolean(localStorage.getItem(`kith.task.${taskId}.tab`)),
  );
  const [text, setText] = useState("");
  const [attached, setAttached] = useState<TaskAttachment[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(0);
  const pendingMessage = useRef<{ content: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** The left-out file being included now (Review). */
  const [including, setIncluding] = useState<string | null>(null);
  const workflow = useTaskWorkflow(taskId, data.tasks);
  const [error, setError] = useState<string | null>(null);
  const [destination, setDestination] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  /** The produced files Merge places into the project (phase 3). */
  const [producedChoice, setProducedChoice] = useState<ProducedChoice>({
    paths: [],
    replace: [],
    skip: [],
  });
  /** What Merge's placement of produced files did (failures shown in the list, to retry). */
  const [placement, setPlacement] = useState<ProducedPlacement | null>(null);
  const [preflight, setPreflight] = useState<MergePreflight | null>(null);
  const [mergeDetailsOpen, setMergeDetailsOpen] = useState(false);
  const [discardingWorktree, setDiscardingWorktree] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [filesInitialPath, setFilesInitialPath] = useState<string | null>(null);
  const transcript = useRef<ChatTranscriptControl | null>(null);

  const listedTask = data.tasks.find((entry) => entry.id === taskId);
  const task =
    context?.task.id === taskId && (!listedTask || context.task.revision >= listedTask.revision)
      ? context.task
      : (listedTask ?? null);

  useEffect(() => {
    if (!task || initialTabApplied.current) return;
    if (["awaiting_review", "merge_conflict"].includes(task.status)) {
      initialTabApplied.current = true;
      setTab("review");
      return;
    }
    const currentLead = context?.lead;
    if (currentLead) {
      initialTabApplied.current = true;
      if (currentLead.assignments.length > 0) setTab("plan");
    }
  }, [task, context]);

  const loadDiff = useCallback(async () => {
    try {
      setDiff(await api.diff(taskId));
    } catch {
      setDiff(null);
    }
  }, [taskId]);

  /** Everything now (after one of your own actions): the summary and every page's catch-up. */
  const load = useCallback(async () => {
    await sync.current?.load();
  }, []);

  // The task page reads its bounded state, then its history and lists in pages: the newest page
  // of each, then only what changed whenever a live event for the task (or a stream gap) prompts it.
  useEffect(() => {
    const page = new TaskPageSync({
      fetchContext: () => api.taskContext(taskId),
      fetchList: (name, query) => api.listPage(taskId, name, query),
      fetchChat: (query) => api.messagePage(taskId, query),
      fetchTimeline: (query) => api.timelinePage(taskId, query),
      onContext: (next) => {
        setContext(next);
        if (pagesOpen.current) setPagesReads((value) => value + 1);
        setDestination((previous) => previous || next.project.baseRef || "");
      },
      onLists: setLists,
      onChat: (items, hasOlder) => {
        setMessages(items);
        setOlderChat(hasOlder);
      },
      onTimeline: (items, hasOlder) => {
        setTimelineItems(items);
        setOlderTimeline(hasOlder);
      },
      onError: (caught) => setError(errorMessage(caught)),
    });
    sync.current = page;
    setMessages([]);
    setTimelineItems([]);
    setLists(EMPTY_LISTS);
    setReread(new Map());
    setWorkerActivity(null);
    page.start();
    void loadDiff();
    return () => {
      page.dispose();
      if (sync.current === page) sync.current = null;
    };
  }, [taskId, loadDiff]);

  // Live events prompt a catch-up: pages at once (debounced), the summary at most every 1.5 s.
  // Nothing is read on a timer: Right now's clocks move on their own.
  const events = data.eventsByTask.get(taskId) ?? [];
  const lastEvent = events.at(-1)?.id ?? 0;
  useEffect(() => {
    if (!lastEvent && !data.streamGaps) return;
    sync.current?.prompt();
  }, [lastEvent, data.streamGaps]);

  // A question that stopped waiting is read once more, so its Chat card says how it ended: one
  // that left the open questions, or a card still shown waiting that a newer summary does not
  // list as open (it opened and closed between two summary reads). Once per summary read.
  const openIds = useRef<Set<string>>(new Set());
  const checked = useRef<Map<string, TaskContext>>(new Map());
  useEffect(() => {
    if (!context) return;
    const now = new Set(context.openInteractions.map((interaction) => interaction.id));
    const left = [...openIds.current].filter((id) => !now.has(id));
    openIds.current = now;
    const stale = messages.flatMap((message) => {
      const id = message.interaction?.id;
      if (!id || now.has(id) || checked.current.get(id) === context) return [];
      const shown = reread.get(id) ?? message.interaction!;
      return ["pending", "responding"].includes(shown.status) ? [id] : [];
    });
    for (const id of new Set([...left, ...stale])) {
      checked.current.set(id, context);
      api
        .interaction(id)
        .then((interaction) => setReread((previous) => new Map(previous).set(id, interaction)))
        .catch(() => {});
    }
  }, [context, messages, reread]);

  // Chat shows helper questions among its messages: their list loads back as far as Chat has.
  // One page per pass: each arriving page re-runs this until the helpers reach Chat's oldest
  // message (feeds read one at a time and join a pending older read, so no burst of requests).
  useEffect(() => {
    const from = messages[0]?.createdAt;
    const oldest = lists.helpers[0]?.askedAt;
    if (!from || !oldest || !lists.hasOlder.helpers) return;
    if (Date.parse(oldest) > Date.parse(from)) void sync.current?.loadOlder("helpers");
  }, [messages, lists]);

  // Each list's next older page, when its section is scrolled near its end.
  const loadOlder = useMemo(
    () => ({
      ...(lists.hasOlder.decisions
        ? { decisions: () => void sync.current?.loadOlder("decisions") }
        : {}),
      ...(lists.hasOlder.helpers ? { helpers: () => void sync.current?.loadOlder("helpers") } : {}),
      ...(lists.hasOlder["plan-revisions"]
        ? { planRevisions: () => void sync.current?.loadOlder("plan-revisions") }
        : {}),
    }),
    [lists.hasOlder],
  );
  const leadView = useMemo(
    () => (context ? pagedLead(context.lead, context.counts, lists, loadOlder) : null),
    [context, lists, loadOlder],
  );
  const loadOlderChecks = useMemo(
    () => (lists.hasOlder.checks ? () => void sync.current?.loadOlder("checks") : undefined),
    [lists.hasOlder.checks],
  );

  useEffect(() => {
    if (["review", "commits"].includes(tab)) void loadDiff();
  }, [tab, loadDiff]);

  useEffect(() => {
    if (!["review", "commits"].includes(tab)) return;
    const timer = setInterval(() => void loadDiff(), 3000);
    return () => clearInterval(timer);
  }, [tab, loadDiff]);

  const chatVisible = task !== null && tab === "chat";
  const leadProgress = leadView?.rightNow?.lead;
  const leadActivity = leadProgress?.chatActivity;
  const currentActivity = leadProgress?.currentActivity;
  const leadNarration = leadProgress?.narration;
  const leadThinking = leadProgress?.thinking;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      await loadDiff();
      data.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    const value = text.trim();
    if (!canSubmitMessage) return;
    setBusy(true);
    setError(null);
    transcript.current?.follow();
    try {
      const lead = leadView;
      if (!lead || (lead.active && !lead.workflow)) return;
      const files = attachmentRequest(attached);
      const content = JSON.stringify([taskId, value, files]);
      if (pendingMessage.current?.content !== content)
        pendingMessage.current = { content, id: crypto.randomUUID() };
      await sendChatMessage(api, {
        taskId,
        lead,
        text: value,
        files,
        requestId: pendingMessage.current.id,
      });
      pendingMessage.current = null;
      setText("");
      setAttached([]);
      await load();
      data.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  // Kith checks whether the task can merge whenever you look at the review, and again when the
  // task changes (an update, a merge elsewhere, new work), so the answer is always current.
  const result = context?.lead?.workflow?.completion;
  const existingResult =
    result?.kind === "already_satisfied" && result.status !== "verifying" ? result : null;
  const canMerge =
    !existingResult && ["awaiting_review", "merge_conflict"].includes(task?.status ?? "");
  const reviewActive = context?.lead?.active ?? false;
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are the refresh triggers
  useEffect(() => {
    if (
      tab !== "review" ||
      !destination ||
      !canMerge ||
      reviewActive ||
      !context?.worktreeAvailable
    )
      return;
    let current = true;
    api
      .preflight(taskId, destination)
      .then((result) => {
        if (current) setPreflight(result);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [
    tab,
    destination,
    canMerge,
    reviewActive,
    context?.worktreeAvailable,
    task?.revision,
    diff?.commits.length,
    context?.lead?.workflow?.baseUpdate?.at,
  ]);

  if (!task) return <EmptyState>Task not found.</EmptyState>;

  const lead = leadView;
  const active = lead?.active ?? false;
  // The conflict-resolving step Kith added, while it has not finished.
  // Only while the task is working: if it stops, its status and Chat say why.
  const resolving =
    lead?.workflow?.baseUpdate && ["queued", "preparing", "running"].includes(task.status)
      ? (lead.workflow.plan.findLast(
          (step) => step.id.startsWith("update-from-") && step.status !== "completed",
        ) ?? null)
      : null;
  const workspaceAvailable = !context?.worktree || context.worktreeAvailable;
  // The plan proposal waiting for your approval, as the server lists it for every screen.
  const planNeed = lead?.needs?.find((item) => item.kind === "plan");
  const approvalPending = planNeed ? planNeed.id.slice("plan:".length) : null;
  const inPlace = lead?.workflow?.workspace?.kind === "project";
  // A task in a folder that is not a Git repository: Kith recorded no changes to commit, merge
  // or put back, so review is keeping the files as they are.
  const noVcs = lead?.workflow?.workspace?.vcs === "none";
  // An in-place task is done when its changes are kept; there was no merge.

  const answeredInChat = Boolean(
    lead?.workflow?.answeredInChat && task.status === "done" && !task.archivedAt,
  );
  const leadCanSend = Boolean(
    lead &&
      (!lead.active || lead.workflow) &&
      (lead.active ||
        answeredInChat ||
        [
          "reviewing",
          "working",
          "paused",
          "needs_attention",
          "queued",
          "awaiting_review",
          "awaiting_approval",
        ].includes(lead.run.phase)) &&
      (answeredInChat || !["done", "cancelled", "failed"].includes(task.status)),
  );
  const canSubmitMessage =
    leadCanSend &&
    !busy &&
    uploadingFiles === 0 &&
    (Boolean(text.trim()) || attached.length > 0) &&
    !(context?.worktree && !context.worktreeAvailable);
  const lastAssistantMessage = [...messages]
    .reverse()
    .find((message) => message.role === "assistant" && message.text.trim().length > 0);
  const lastUserMessage = [...messages]
    .reverse()
    .find((message) => message.role === "user" && message.text.trim().length > 0);
  const summaryIsCurrent =
    Boolean(lastAssistantMessage) &&
    (!lastUserMessage || lastAssistantMessage!.seq > lastUserMessage.seq);
  const taskSettled = !["running", "preparing", "queued"].includes(task.status);
  const leadSettled =
    Boolean(lead) &&
    !lead?.active &&
    taskSettled &&
    ["reviewing", "awaiting_review"].includes(lead?.run.phase ?? "");
  const showResult =
    !answeredInChat &&
    summaryIsCurrent &&
    (["awaiting_review", "done"].includes(task.status) || leadSettled);
  // Check runs are read in pages; their totals come from the server's counts.
  const checkTotals = {
    total: context?.counts.verification ?? 0,
    passed: context?.counts.verificationPassed ?? 0,
    failed: context?.counts.verificationFailed ?? 0,
  };
  const enabledVerificationCommands = (context?.project.verificationCommands ?? []).filter(
    (command) => command.enabled !== false,
  );
  const verificationSummary =
    enabledVerificationCommands.length === 0
      ? "skipped — no verification commands configured"
      : checkTotals.total === 0
        ? "configured, no runs yet"
        : `${checkTotals.passed} passed, ${checkTotals.failed} failed`;
  const pendingInteractions = context?.openInteractions ?? [];
  const workers = leadView?.rightNow?.workers ?? [];
  const labelWorker = (worker: (typeof workers)[number]) =>
    `${worker.step === null ? "Worker" : `Step ${worker.step}`} · ${worker.who}`;
  const openRequests = pendingInteractions.filter(
    (interaction) =>
      !["resolved", "expired", "stale"].includes(reread.get(interaction.id)?.status ?? ""),
  );
  // Each permission card's question travels with its Chat item; open ones come with the summary.
  const interactionById = interactionsFor(messages, pendingInteractions, reread);
  const respond = async (interaction: Interaction, response: InteractionResponse) => {
    setBusy(true);
    setError(null);
    try {
      await api.respond(interaction.id, response);
      await load();
      data.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  /** Everything waiting on you, the same element in Chat and in Plan & progress. */
  const needsList = lead ? (
    <NeedsList
      taskId={task.id}
      lead={lead}
      busy={busy}
      onAnswered={() => {
        void load();
        data.refresh();
      }}
      onError={setError}
      onOpenReview={() => setTab("review")}
      onShowQuestion={(questionId) => jumpToLeadQuestion(questionId, () => setTab("chat"))}
    />
  ) : null;
  const openHelper = () => {
    setTab("plan");
    window.setTimeout(() => document.getElementById("helpers")?.scrollIntoView(), 0);
  };
  /** A job's row in Plan & progress (null: the Jobs list), opened and briefly highlighted. */
  const openJob = (jobId: string | null) => {
    setTab("plan");
    const id = jobId ? `job-${jobId}` : "jobs";
    // Once the tab shows (a few frames; at most a second): Chat and Plan & progress both list
    // the jobs, so take the copy that is visible.
    const show = (tries: number) => {
      const target = [...document.querySelectorAll<HTMLElement>(`[id="${id}"]`)].find(
        (element) => element.offsetParent !== null,
      );
      if (!target) {
        if (tries > 0) window.setTimeout(() => show(tries - 1), 50);
        return;
      }
      if (target instanceof HTMLDetailsElement) target.open = true;
      target.scrollIntoView({ block: "center", behavior: "smooth" });
      target.classList.add("just-opened");
      window.setTimeout(() => target.classList.remove("just-opened"), 1600);
    };
    window.setTimeout(() => show(20), 0);
  };
  // Helper questions show in Chat as one live block per group, in time order with the messages.
  const helperNotes = helperGroups(lead?.helpers ?? [], (id) => {
    const index = lead?.workflow?.plan.findIndex((step) => step.id === id) ?? -1;
    return index < 0 ? undefined : index + 1;
  });
  // Kith's own state says the lead is collecting helper answers (it may not decide until they
  // are in), so its thinking meanwhile is polling; the block stands in for it.
  const leadWaitsOnHelpers = helperNotes.some(
    (group) => group.asker === "lead" && group.questions.some(unfinished),
  );
  type ChatJob = NonNullable<NonNullable<NonNullable<typeof lead>["workflow"]>["jobs"]>[number];
  const questions = lead?.workflow?.questions ?? [];
  const openQuestions = questions.filter((question) => question.status === "open");
  // A message that answered a question shows on its card, not again as a message of its own.
  const answerMessages = new Set(
    questions.flatMap((question) =>
      question.answer?.messageId ? [question.answer.messageId] : [],
    ),
  );
  const transcriptItems: Array<
    | { kind: "message"; message: TaskMessage }
    | { kind: "helper"; note: (typeof helperNotes)[number] }
    | { kind: "job"; job: ChatJob }
    | { kind: "question"; question: LeadQuestion }
  > = messages
    .filter((message) => !answerOnCardOnly(message, answerMessages))
    .map((message) => ({ kind: "message" as const, message }));
  // A group older than the messages loaded belongs among older ones: it shows with their page.
  const loadedFrom = olderChat ? messages[0]?.createdAt : undefined;
  // The lead's questions show in Chat where they were asked, as cards.
  for (const question of questions) {
    if (loadedFrom && Date.parse(question.askedAt) < Date.parse(loadedFrom)) continue;
    const index = transcriptItems.findIndex(
      (item) =>
        item.kind === "message" &&
        Date.parse(item.message.createdAt) > Date.parse(question.askedAt),
    );
    const item = { kind: "question" as const, question };
    if (index < 0) transcriptItems.push(item);
    else transcriptItems.splice(index, 0, item);
  }
  /** A question's place among those asked with it (1-based), and how many there were. */
  const questionNumber = (question: LeadQuestion) => {
    const asked = questions.filter((entry) => entry.decisionId === question.decisionId);
    return { index: asked.indexOf(question) + 1, total: asked.length };
  };
  const answerQuestion = (question: LeadQuestion, answer: LeadQuestionAnswer) =>
    act(() => api.answerNeed(taskId, `leadq:${question.id}`, { action: "answer", ...answer }));
  for (const note of helperNotes) {
    if (loadedFrom && Date.parse(note.at) < Date.parse(loadedFrom)) continue;
    const index = transcriptItems.findIndex(
      (item) => item.kind === "message" && Date.parse(item.message.createdAt) > Date.parse(note.at),
    );
    const item = { kind: "helper" as const, note };
    if (index < 0) transcriptItems.push(item);
    else transcriptItems.splice(index, 0, item);
  }
  // A long job shows in Chat where it started, live, with Stop: the conversation explains why
  // the task is quiet while it runs (the same row as the Jobs list in Plan & progress).
  for (const job of lead?.workflow?.jobs ?? []) {
    if (loadedFrom && Date.parse(job.startedAt) < Date.parse(loadedFrom)) continue;
    const index = transcriptItems.findIndex(
      (item) =>
        item.kind === "message" && Date.parse(item.message.createdAt) > Date.parse(job.startedAt),
    );
    const item = { kind: "job" as const, job };
    if (index < 0) transcriptItems.push(item);
    else transcriptItems.splice(index, 0, item);
  }
  const stopJob = async (jobId: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.stopJob(taskId, jobId);
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const implementingStep = lead?.rightNow?.lead?.step ?? null;
  // Chat annotations come from each message's own inbox row, as the server stores it.
  const inbox = chatInbox(messages);
  const permissionCard = (
    interaction: Interaction | undefined,
    summary: string,
    key: string,
    source?: string,
  ) => {
    const allowed = interaction?.allowedResponses ?? [];
    const sandbox = interaction ? sandboxQuestion(interaction) : null;
    const command = PermissionCommandSchema.safeParse(interaction?.details.permissionCommand).data;
    const requested =
      typeof interaction?.details.command === "string" ? interaction.details.command : null;
    // The question itself says whether it can still be answered (a restart retires it).
    const open = interaction?.status === "pending";
    return (
      <div className="chat-event permission-card" key={key} id={key}>
        <div className="chat-meta">
          <span className="badge badge-warn">
            {interaction?.kind === "question" ? "Question" : "Permission"}
          </span>
          {source ? <strong>{source}</strong> : null}
          {interaction && !open ? (
            <span className="badge badge-muted">
              {interaction.status === "resolved"
                ? resolvedLabel(interaction)
                : interaction.status === "responding"
                  ? "sending answer…"
                  : "no longer waiting"}
            </span>
          ) : null}
        </div>
        {interaction && sandbox ? null : (
          <div className="chat-text">
            <InstructionText text={summary} />
          </div>
        )}
        {interaction?.resource && !sandbox && interaction.resource !== requested ? (
          <code>{interaction.resource}</code>
        ) : null}
        {!sandbox && command ? <CommandSuggestion {...command} /> : null}
        {!sandbox && !command && requested ? (
          <CodeSnippet title="Requested command" text={requested} />
        ) : null}
        {interaction && sandbox ? (
          <SandboxQuestion
            interaction={interaction}
            busy={busy}
            answerable={open}
            onRespond={(response) => respond(interaction, response)}
          />
        ) : open && interaction ? (
          <div className="row wrap">
            {interaction.kind === "question" ? (
              <button
                type="button"
                className="primary"
                onClick={() => onOpenInteraction(interaction)}
              >
                Answer question
              </button>
            ) : null}
            {providerChoices(
              interaction.kind === "question" ? allowed.filter((r) => r === "reject") : allowed,
            ).map((choice) => (
              <button
                key={choice.response}
                type="button"
                className={choice.tone === "plain" ? undefined : choice.tone}
                disabled={busy}
                onClick={() =>
                  respond(
                    interaction,
                    choice.response === "reject"
                      ? { response: "reject", message: "Denied in Kith Crew" }
                      : { response: choice.response },
                  )
                }
              >
                {choice.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  const renderMessage = (message: TaskMessage) => {
    const time = new Date(message.createdAt).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    if (message.role === "user") {
      // Comments sent from the task's Pages tab: each quote with its comment.
      const comments = pageCommentsOf(message.payload);
      const waitNote = usageWaitNote(lead?.usageWaits ?? []);
      const status =
        messageStatus(inbox, message.id, implementingStep, lead?.workflow?.plan, waitNote) ??
        // The opening request is not an inbox message: before the lead's first reply it is the
        // message the used-up login keeps it from reading.
        (waitNote &&
        message.id === messages.find((entry) => entry.role === "user")?.id &&
        !messages.some((entry) => entry.role === "assistant")
          ? waitNote
          : null);
      return (
        <ChatBubble
          from="user"
          key={message.id}
          id={message.id}
          meta={
            <>
              You · <time dateTime={message.createdAt}>{time}</time>
              {statusLabel(message) ? (
                <span className={`badge badge-warn`}>{statusLabel(message)}</span>
              ) : null}
            </>
          }
          status={status}
          statusReading={status?.startsWith("✓") ?? false}
        >
          {comments ? (
            <TaskPageCommentsBody comments={comments} />
          ) : message.text ? (
            <ChatText>{message.text}</ChatText>
          ) : null}
          <AttachmentList items={messageAttachments(message.payload)} taskId={taskId} />
        </ChatBubble>
      );
    }
    if (message.role === "assistant") {
      const supervisor =
        message.agentName === "Lead · Supervisor" ||
        Boolean((message as ChatMessage).leadDecisionId);
      const activity = Array.isArray(message.payload.activity)
        ? (message.payload.activity as Array<{ id: string | null; text: string }>).filter(
            ({ text }) => text !== "Using mcp__kith__kith_command" && text !== "Using kith_command",
          )
        : [];
      const coverage = DocumentReadCoverageSchema.array().safeParse(
        message.payload.documentCoverage,
      );
      const withoutReply = supervisor && !message.text;
      if (withoutReply && !message.reasoning && !activity.length) return null;
      const activityDetails = activity.length ? (
        <Activity taskId={taskId} entries={activity} live={message.status === "streaming"} />
      ) : null;
      // The reply's plan revision and the steps it added, from the server's answer facts.
      const planReply = (message as ChatMessage).planReply ?? null;
      const leadModel = (message as ChatMessage).leadModel;
      const streaming = message.status === "streaming";
      return (
        <ChatBubble
          from="assistant"
          key={message.id}
          id={message.id}
          streaming={streaming}
          meta={
            <>
              {supervisor ? "Lead" : (message.agentName ?? "Agent")} ·{" "}
              {leadModel ? (
                <>
                  {runtimeProviderInfo(leadModel.runtime).label} ·{" "}
                  {leadModel.model ?? "default model"} ·{" "}
                </>
              ) : null}
              <time dateTime={message.createdAt}>{time}</time>
            </>
          }
        >
          {coverage.success
            ? coverage.data.map((file) => (
                <p className="muted small" key={file.attachmentId}>
                  {file.filename} · {file.textPages.length} of {file.totalPages} text pages supplied
                  {file.imagePages.length
                    ? ` · ${file.imagePages.length} page images prepared`
                    : ""}
                </p>
              ))
            : null}
          {!supervisor || withoutReply ? activityDetails : null}
          {message.reasoning ? (
            <Thinking
              text={message.reasoning}
              live={message.status === "streaming"}
              folded={message.status === "streaming" && leadWaitsOnHelpers}
            />
          ) : null}
          {withoutReply ? null : (
            <ChatText streaming={streaming}>
              {lead?.run.phase === "inspecting" && streaming ? (
                "Preparing an approach…"
              ) : (
                <InstructionText text={message.text || "…"} />
              )}
            </ChatText>
          )}
          {supervisor && !withoutReply ? activityDetails : null}
          {planReply ? (
            <div className="reply-plan-box">
              <strong>Updated plan</strong> · Revision {planReply.revision}
              {planReply.added.map((step) => (
                <div key={step.id}>
                  + {step.number}. {step.title} <span className="tl-tag">new</span>
                </div>
              ))}
            </div>
          ) : null}
        </ChatBubble>
      );
    }
    if (message.kind === "page_card") {
      const card = pageCardOf(message.payload);
      if (card)
        return (
          <TaskPageCardView
            key={message.id}
            id={message.id}
            card={card}
            time={formatTime(message.createdAt)}
            onOpen={openTaskPage}
          />
        );
    }
    if (message.kind === "permission") {
      const interaction = interactionById.get(String(message.payload.interactionId ?? ""));
      if (lead) {
        // The actionable copy lives by the composer. Chat keeps the same row once it closes.
        if (interaction?.status === "pending" || interaction?.status === "responding") return null;
        return (
          <details className="chat-permission-history" key={message.id} id={message.id}>
            <summary>
              <span>{interaction?.kind === "question" ? "Question" : "Permission"}</span>{" "}
              <span className="muted small">
                {interaction?.status === "resolved"
                  ? resolvedLabel(interaction)
                  : "no longer waiting"}
                {interaction?.reply?.response && typeof interaction.reply.response === "string"
                  ? ` · ${permissionAnswer(interaction.reply.response)}`
                  : ""}
              </span>{" "}
              <time dateTime={message.createdAt} className="muted small">
                {time}
              </time>
            </summary>
            <div className="chat-text">{message.text}</div>
            {interaction?.resource && interaction.resource !== message.text ? (
              <code>{interaction.resource}</code>
            ) : null}
          </details>
        );
      }
      return permissionCard(interaction, message.text, message.id);
    }
    const tone =
      message.kind === "error"
        ? "badge-danger"
        : message.kind === "plan"
          ? "badge-info"
          : message.kind === "verification"
            ? "badge-ok"
            : "badge-muted";
    const payload = message.payload ?? {};
    const subtaskTitle = (payload.title as string | undefined) ?? null;
    const subtaskDescription = (payload.description as string | undefined) ?? null;
    const subtaskAcceptance = Array.isArray(payload.acceptanceCriteria)
      ? (payload.acceptanceCriteria as string[])
      : [];
    const command = typeof payload.commandDisplay === "string" ? payload.commandDisplay : null;
    const stdout = typeof payload.stdoutExcerpt === "string" ? payload.stdoutExcerpt : "";
    const stderr = typeof payload.stderrExcerpt === "string" ? payload.stderrExcerpt : "";
    const hasVerificationDetails =
      message.kind === "verification" &&
      (command || payload.exitCode !== undefined || stdout.trim() || stderr.trim());
    return (
      <ChatBubble
        from="system"
        key={message.id}
        meta={
          <>
            <span className={`badge ${tone}`}>{message.kind}</span>
            <span className="muted small">{formatTime(message.createdAt)}</span>
          </>
        }
      >
        <ChatText>{message.text}</ChatText>
        <details className="chat-details">
          <summary>What happened</summary>
          {message.kind === "subtask" ? (
            <div className="stack small">
              <div className="kv compact">
                <span>Step</span>
                <code>{subtaskTitle ?? String(payload.key ?? message.text)}</code>
                <span>Status</span>
                <code>{String(payload.status ?? "—")}</code>
                {payload.reason ? (
                  <>
                    <span>Reason</span>
                    <code>{String(payload.reason)}</code>
                  </>
                ) : null}
                {subtaskDescription ? (
                  <>
                    <span>What it does</span>
                    <span>{subtaskDescription}</span>
                  </>
                ) : null}
              </div>
              {subtaskAcceptance.length > 0 ? (
                <div>
                  <span className="muted">Acceptance criteria</span>
                  <ul className="list small">
                    {subtaskAcceptance.map((criterion) => (
                      <li key={criterion}>{criterion}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : hasVerificationDetails ? (
            <div className="stack small">
              {command ? (
                <>
                  <CodeSnippet title="Verification command" text={plainCommand(command)} />
                  <div className="kv compact">
                    <span>Exit</span>
                    <code>{String(payload.exitCode ?? "—")}</code>
                    <span>Duration</span>
                    <code>
                      {typeof payload.durationMs === "number" ? `${payload.durationMs} ms` : "—"}
                    </code>
                    {payload.timedOut ? (
                      <>
                        <span>Timed out</span>
                        <code>yes</code>
                      </>
                    ) : null}
                  </div>
                </>
              ) : null}
              {stdout.trim() ? (
                <>
                  <span className="muted">stdout</span>
                  <pre className="code-block small">{stdout}</pre>
                </>
              ) : null}
              {stderr.trim() ? (
                <>
                  <span className="muted">stderr</span>
                  <pre className="code-block small">{stderr}</pre>
                </>
              ) : null}
            </div>
          ) : (
            <pre className="code-block small">
              {JSON.stringify(payload, null, 2).slice(0, 6000)}
            </pre>
          )}
          <div className="row wrap">
            <button type="button" className="link small" onClick={() => setTab("plan")}>
              Open Plan
            </button>
            <button type="button" className="link small" onClick={() => setTab("plan")}>
              Open check runs
            </button>
          </div>
        </details>
      </ChatBubble>
    );
  };

  const checkRunsFold = (
    <CheckRunsFold
      runs={lists.checks}
      totals={checkTotals}
      lead={lead}
      commands={context?.project.verificationCommands ?? []}
      loadOlder={loadOlderChecks}
    />
  );

  return (
    <div className="task-workspace">
      <header className="task-workspace-head">
        <div className="min-w-0">
          <button
            type="button"
            className="link"
            onClick={() => navigate({ name: "project", id: task.projectId })}
          >
            ← {context?.project.name ?? "Project"}
          </button>
          <div className="row wrap">
            <h1>{task.title}</h1>
            <TaskStatusBadge
              // A pause is stored as "interrupted"; say what you did.
              status={
                task.status === "interrupted" && lead?.run.phase === "paused"
                  ? "paused"
                  : task.status
              }
              needs={lead?.needs ?? data.needs[task.id]}
              held={data.held[task.id]}
            />
            <IssueLink taskId={task.id} status={task.status} />
            <TaskWorkflowBadge taskId={task.id} tasks={data.tasks} />
            {context?.worktree && !context.worktreeAvailable ? (
              <span className="badge badge-muted">
                {context.worktreeAvailability === "unknown"
                  ? "Workspace availability unknown"
                  : "Worktree removed"}
              </span>
            ) : null}
            {task.archivedAt ? <span className="badge badge-muted">Archived</span> : null}
            <span className="muted">{selectionLabel(task.selection)}</span>
            {lead ? <span className="badge badge-info">Lead agent</span> : null}
          </div>
          <StartedFromPage link={pageLink} navigate={navigate} />
        </div>
        <div className="row wrap task-workspace-head-actions">
          {!active &&
          !inPlace &&
          context?.worktreeAvailable &&
          // A done task's folder is kept while it holds files never placed; Clean up asks.
          (!lead || ["cancelled", "failed", "awaiting_review", "done"].includes(lead.run.phase)) ? (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  // Produced files never placed: asked first; uncommitted work: asked next.
                  await askingAboutUnplaced(
                    async (removeUnplaced) => {
                      try {
                        await api.cleanup(
                          task.id,
                          task.completion?.kind === "merged",
                          false,
                          removeUnplaced,
                        );
                      } catch (error) {
                        if (
                          error instanceof ApiError &&
                          /uncommitted|untracked|not merged/.test(error.message) &&
                          window.confirm(
                            `${error.message}\nPermanently remove this workspace and discard its unsaved files? The task branch will be kept.`,
                          )
                        ) {
                          await api.cleanup(task.id, false, true, removeUnplaced);
                        } else throw error;
                      }
                    },
                    (question) => window.confirm(question),
                  );
                })
              }
            >
              Clean up worktree
            </button>
          ) : null}
          {lead ? (
            <button
              type="button"
              className="ghost"
              onClick={() =>
                onDuplicate({
                  ...draftFromTask(
                    task,
                    lead.run.policy,
                    data.projects.find((entry) => entry.id === task.projectId),
                  ),
                  title: `${task.title} (copy)`,
                  // A copy starts from the project's current base, not the original's.
                  baseRef: "",
                })
              }
            >
              Duplicate
            </button>
          ) : null}
          {discardingWorktree ? (
            <DiscardWorktreeDialog
              taskId={task.id}
              busy={busy}
              onDiscard={() => {
                setDiscardingWorktree(false);
                void act(() => api.discardLead(task.id));
              }}
              onClose={() => setDiscardingWorktree(false)}
            />
          ) : null}
          <details className="menu" data-dropdown>
            <summary aria-label="Task actions">⋯</summary>
            <div className="menu-panel">
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={async () => {
                  await act(() =>
                    task.archivedAt ? api.unarchiveTask(task.id) : api.archiveTask(task.id),
                  );
                  setNotice(task.archivedAt ? "Task unarchived." : "Task archived.");
                }}
              >
                {task.archivedAt ? "Unarchive task" : "Archive task"}
              </button>
              {!["done", "cancelled"].includes(task.status) ? (
                <button
                  type="button"
                  className="danger ghost"
                  disabled={busy}
                  onClick={() => {
                    if (!window.confirm("Cancel this task? Worktree and conversation are kept."))
                      return;
                    void act(() => api.cancelLead(task.id));
                  }}
                >
                  Cancel task
                </button>
              ) : null}
            </div>
          </details>
        </div>
      </header>

      <ErrorText error={error} onDismiss={() => setError(null)} />
      {lead && !(tab === "review" && lead.run.phase === "awaiting_review") ? (
        <LeadTaskPanel
          projectId={task.projectId}
          navigate={navigate}
          lead={lead}
          prompt={task.prompt}
          onSwitchAgents={
            permissionsChangeable(task) &&
            !(lead.run.policy.agentFallback ?? lead.run.policy.workerFallback).enabled
              ? () => {
                  setFallbackFocus((count) => count + 1);
                  setTab("settings");
                }
              : undefined
          }
          attentionReason={context?.task.lastResultSummary}
          onOpenJob={openJob}
          onRevise={() => {
            const guidance = window.prompt("What should the supervisor change in this approach?");
            if (guidance?.trim())
              void act(() => reviseApproach(api, taskId, lead!, guidance.trim()));
          }}
          showApproach={tab !== "plan"}
          taskStatus={task.status}
          onReview={() => {
            if (lead.run.phase === "awaiting_review") setTab("review");
            else
              void act(async () => {
                await api.requestLeadReview(task.id, lead);
                setTab("review");
              });
          }}
          busy={busy}
          workspaceAvailable={workspaceAvailable}
          onApprove={(decisionId) =>
            void act(() => api.answerNeed(task.id, `plan:${decisionId}`, { action: "approve" }))
          }
          onStart={() => void act(() => api.resumeLead(task.id))}
          onPause={() => void act(() => api.pauseLead(task.id))}
          onBlockerAnswer={(answer, files) =>
            void act(() => api.answerBlocker(task.id, answer, files))
          }
          permissionsChangeable={permissionsChangeable(task)}
          onPermissionChanged={load}
          workflowNote={
            workflow ? (
              <WorkflowControlNote
                taskId={task.id}
                workflow={workflow}
                tasks={data.tasks}
                navigate={navigate}
              />
            ) : undefined
          }
        />
      ) : null}

      {active && inPlace ? (
        <p className="warn-text" role="status">
          Working directly in your project folder. Avoid editing files until it's done.
        </p>
      ) : null}

      {notice ? (
        <p className="notice" role="status">
          {notice}
        </p>
      ) : null}

      <div>
        <Tabs
          ariaLabel="Task workspace"
          active={tab}
          onChange={setTab}
          tabs={[
            {
              id: "chat",
              label: "Chat",
              icon: <UiIcon name="chat" size={16} />,
              // What waits on you (the server's list); without a lead, its open requests.
              badge: (lead ? lead.needs?.length : pendingInteractions.length) || null,
            },
            {
              id: "plan",
              label: "Plan & progress",
              icon: <UiIcon name="config" size={16} />,
              badge: lead?.workflow?.plan.length
                ? `${lead.workflow.plan.filter((step) => step.status === "completed").length}/${lead.workflow.plan.length}`
                : null,
            },
            {
              id: "pages",
              label: "Pages",
              icon: <UiIcon name="file" size={16} />,
              badge: pagesTabBadge(taskPages),
            },
            { id: "review", label: "Review", icon: <UiIcon name="eye" size={16} /> },
            { id: "commits", label: "Commits", icon: <UiIcon name="worktree" size={16} /> },
            { id: "files", label: "Files", icon: <UiIcon name="folder" size={16} /> },
            { id: "settings", label: "Settings", icon: <UiIcon name="settings" size={16} /> },
          ]}
        />

        <div className="task-tabs-body">
          <section className={`conversation-pane ${tab !== "chat" ? "tab-hidden" : ""}`}>
            <ChatTranscript
              control={transcript}
              pinKey={messages}
              followKey={leadProgress?.chatActivity ? leadProgress : null}
              visible={chatVisible}
              onLoadOlder={() => {
                const feed = sync.current?.chat;
                return feed?.hasOlder ? feed.loadOlder() : undefined;
              }}
              live={
                leadActivity ? (
                  <div className="chat-now">
                    <div className="chat-now-label" role="status">
                      <span className="spinner" aria-hidden="true" />
                      {leadActivity}
                    </div>
                    {leadThinking ? (
                      <div className="chat-now-detail chat-now-thinking">{leadThinking}</div>
                    ) : null}
                    {currentActivity ? (
                      <div className="chat-now-detail">{currentActivity}</div>
                    ) : null}
                    {leadNarration ? <div className="chat-now-detail">{leadNarration}</div> : null}
                  </div>
                ) : null
              }
            >
              {messages.length === 0 ? (
                <EmptyState>No conversation yet.</EmptyState>
              ) : (
                transcriptItems.map((item) =>
                  item.kind === "message" ? (
                    renderMessage(item.message)
                  ) : item.kind === "question" ? (
                    <LeadQuestionCard
                      key={`question-${item.question.id}`}
                      question={item.question}
                      {...questionNumber(item.question)}
                      plan={lead?.workflow?.plan ?? []}
                      busy={busy}
                      onAnswer={(answer) => void answerQuestion(item.question, answer)}
                    />
                  ) : item.kind === "job" ? (
                    <div className="chat-event job-chat" key={`job-${item.job.id}`}>
                      <JobRow
                        taskId={taskId}
                        job={item.job}
                        step={(() => {
                          const at =
                            lead?.workflow?.plan.findIndex((step) => step.id === item.job.stepId) ??
                            -1;
                          return at < 0 ? null : at + 1;
                        })()}
                        busy={busy}
                        onStop={() => void stopJob(item.job.id)}
                        paused={lead?.run.phase === "paused"}
                      />
                    </div>
                  ) : (
                    <HelperWaitBlock
                      key={item.note.key}
                      group={item.note}
                      taskId={taskId}
                      onOpenHelpers={openHelper}
                    />
                  ),
                )
              )}
              {existingResult ? (
                <div className="chat-event agent-result">
                  <div className="row spread wrap">
                    <strong>
                      {existingResult.status === "accepted"
                        ? "Closed with no changes"
                        : "Already satisfied · Waiting for your review"}
                    </strong>
                    <button type="button" className="link small" onClick={() => setTab("review")}>
                      View result
                    </button>
                  </div>
                </div>
              ) : showResult && lastAssistantMessage ? (
                <div className="chat-event agent-result">
                  <div className="chat-meta">
                    <span className="badge badge-ok">agent summary</span>
                    <span className="muted small">checks: {verificationSummary}</span>
                  </div>
                  <div className="agent-result-text">{lastAssistantMessage.text}</div>
                  <div className="row wrap">
                    <button type="button" className="link small" onClick={() => setTab("plan")}>
                      Open Plan
                    </button>
                    <button type="button" className="link small" onClick={() => setTab("review")}>
                      Review changes
                    </button>
                  </div>
                </div>
              ) : null}
            </ChatTranscript>

            {!lead && pendingInteractions.length > 0 ? (
              <p className="warn-text small">
                {pendingInteractions.length} pending request(s) are shown inline above.
              </p>
            ) : null}

            {needsList}

            {lead && workers.length > 0 ? (
              <section className="chat-live-work" aria-label="Live work and requests">
                {workers.map((worker) => {
                  const waiting =
                    worker.waitingForUser ||
                    openRequests.some((request) => request.attemptId === worker.attemptId);
                  return (
                    <div className="chat-live-worker" key={worker.attemptId}>
                      <div className="chat-live-worker-status" role="status">
                        {waiting ? (
                          <span className="chat-wait-dot" aria-hidden="true" />
                        ) : (
                          <span className="spinner" aria-hidden="true" />
                        )}
                        <strong>{labelWorker(worker)}</strong>
                        <span className="muted">
                          {waiting
                            ? "Waiting for your response"
                            : (worker.currentActivity ?? "Working…")}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="link small"
                        onClick={() => setWorkerActivity(worker.attemptId)}
                      >
                        View activity
                      </button>
                    </div>
                  );
                })}
              </section>
            ) : null}
            <ChatComposer
              value={text}
              onChange={setText}
              onSend={() => void send()}
              disabled={!leadCanSend}
              busy={busy}
              canSend={canSubmitMessage}
              placeholder={
                lead?.active
                  ? "Message the lead…"
                  : lead?.run.phase === "awaiting_approval"
                    ? "Describe what to change in the plan…"
                    : "Send follow-up instructions to your lead…"
              }
              wrap={(textarea) => (
                <AttachmentPicker
                  projectId={task.projectId}
                  disabled={busy || !leadCanSend}
                  items={attached}
                  onChange={setAttached}
                  onUpload={(delta) => setUploadingFiles((count) => count + delta)}
                >
                  {textarea}
                </AttachmentPicker>
              )}
              after={
                <AttachmentCapability
                  items={attached}
                  selection={task.selection}
                  inventory={data.inventory}
                />
              }
              hint={
                leadCanSend
                  ? [
                      questionsHint(openQuestions.length) ??
                        (lead?.active ? composerHint(implementingStep) : null),
                      COMPOSER_HINT,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : "Use the lead controls above to continue."
              }
              actions={
                active ? (
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    onClick={() => act(() => api.pauseLead(task.id))}
                  >
                    Stop
                  </button>
                ) : null
              }
              sendLabel={approvalPending ? "Send changes" : "Send"}
            />
          </section>

          {tab !== "chat" ? (
            <section className="task-panel-pane">
              <div className="task-panel-body">
                {tab === "plan" ? <TaskUsage key={task.id} taskId={task.id} /> : null}
                {tab === "plan" ? (
                  <div className="stack">
                    {lead ? (
                      <LeadPlanHistory
                        lead={lead}
                        checkRuns={checkRunsFold}
                        timeline={{
                          items: timelineItems,
                          inbox,
                          hasOlder: olderTimeline,
                          onLoadOlder: () => void sync.current?.timeline.loadOlder(),
                        }}
                        workspace={{
                          path: context?.worktree?.path ?? null,
                          branch: context?.worktree?.branch ?? null,
                          baseRef: task.baseRef ?? "default branch",
                        }}
                        agents={context?.agents ?? []}
                        events={events}
                        needs={needsList}
                        onWorkerActivity={setWorkerActivity}
                        stepPages={stepPages}
                        onOpenTaskPage={(pageId) => openTaskPage(pageId)}
                        onOpenPageSection={
                          pageLink
                            ? (section) => navigate({ name: "page", id: pageLink.pageId, section })
                            : undefined
                        }
                        onOpenChat={(id) => {
                          transcript.current?.unfollow();
                          setTab("chat");
                          // A message on an older page loads first, then scrolls as before.
                          const feed = sync.current?.chat;
                          const scroll = (target: string) =>
                            requestAnimationFrame(() =>
                              document.getElementById(target)?.scrollIntoView({ block: "center" }),
                            );
                          if (feed) void revealMessage(feed, id, scroll);
                          else scroll(id);
                        }}
                        onCleanupWorker={(workerId) => {
                          if (
                            !busy &&
                            window.confirm(
                              "Remove this worker workspace? Uncommitted or unmerged files may be lost. Saved reports and bounded tracked diffs remain; they are not full workspace backups.",
                            )
                          )
                            void act(() => api.cleanupWorker(taskId, workerId, true));
                        }}
                      />
                    ) : (
                      <EmptyState>Loading plan…</EmptyState>
                    )}
                  </div>
                ) : null}

                {tab === "pages" ? (
                  <TaskPagesTab
                    data={data}
                    navigate={navigate}
                    list={taskPages}
                    plan={lead?.workflow?.plan ?? []}
                    revision={pagesRevision}
                    focus={pagesFocus}
                  />
                ) : null}

                {tab === "commits" ? (
                  <CommitsPanel taskId={taskId} commits={diff?.commits ?? []} />
                ) : null}

                {tab === "files" ? (
                  context?.worktreeAvailable ? (
                    <FilesPanel taskId={taskId} initialPath={filesInitialPath} />
                  ) : (
                    <EmptyState>
                      Worktree removed. The task's working files are no longer available.
                    </EmptyState>
                  )
                ) : null}

                {tab === "review" && existingResult ? (
                  <section className="plan-card stack" aria-label="Existing result">
                    <ReviewDecisionBar
                      headline={
                        existingResult.status === "accepted"
                          ? "Closed with no changes"
                          : "Already satisfied"
                      }
                      meta={
                        <>
                          Inspected revision <code>{existingResult.head.slice(0, 7)}</code>
                        </>
                      }
                      requestChanges={
                        existingResult.status === "review"
                          ? {
                              label: "Ask for more work",
                              tip: "Describe the new work you want in Chat.",
                              disabled: busy || !leadCanSend,
                              onClick: () => setTab("chat"),
                            }
                          : null
                      }
                      primary={
                        existingResult.status === "review"
                          ? {
                              label: "Close with no changes",
                              tip: "Accept the saved result and close the task.",
                              disabled: busy || active || task.status !== "awaiting_review",
                              onClick: () =>
                                void act(() => api.closeNoChanges(task.id, existingResult.id)),
                            }
                          : null
                      }
                    />
                    <div>
                      <strong>Evidence</strong>
                      <ul>
                        {lead?.workflow?.criteria.map((criterion) => (
                          <li key={criterion.criterion}>
                            {criterion.reason || criterion.criterion}
                            {criterion.evidence.map((item) => (
                              <span key={item}>
                                {" "}
                                · <code>{item}</code>
                              </span>
                            ))}
                          </li>
                        ))}
                      </ul>
                    </div>
                    <p
                      className={
                        lead?.workflow?.verification.status === "passed" ? "ok-text" : "muted"
                      }
                    >
                      {lead?.workflow?.verification.status === "passed"
                        ? "Independent checks passed."
                        : "No check command was configured."}
                    </p>
                  </section>
                ) : tab === "review" ? (
                  <div className="stack">
                    {leadView?.workflow ? (
                      <RequestCoverage workflow={leadView.workflow} prompt={task.prompt} />
                    ) : null}
                    <ProducedFiles
                      taskId={task.id}
                      // Also read again when the task's folder is removed (cleanup).
                      refreshKey={`${task.updatedAt}:${context?.worktreeAvailable}`}
                      onChange={setProducedChoice}
                      placement={placement}
                      settled={Boolean(task.completion)}
                    />
                    <section
                      className="review-toolbar inspection-panel"
                      aria-label="Review controls"
                    >
                      {(() => {
                        const files = diff?.files ?? [];
                        const added = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
                        const removed = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
                        const reviewing =
                          task.status === "awaiting_review" || lead?.run.phase === "reviewing";
                        const requestChanges: ReviewDecision | null = reviewing
                          ? {
                              label: "Request changes",
                              tip: "Send the lead back with notes.",
                              disabled:
                                busy || active || !context?.worktreeAvailable || !leadCanSend,
                              onClick: () => {
                                setTab("chat");
                                setNotice(
                                  "Describe the changes you want in Chat, then send them to the agent.",
                                );
                              },
                            }
                          : null;
                        const meta = (
                          <>
                            {inPlace ? (
                              <code>{diff?.branch ?? context?.worktree?.branch ?? "—"}</code>
                            ) : (
                              <>
                                <code>
                                  {diff?.branch ?? context?.worktree?.branch ?? "No task branch"}
                                </code>
                                {destination ? (
                                  <>
                                    {" → "}
                                    <code>{destination}</code>
                                  </>
                                ) : null}
                              </>
                            )}
                            <span>
                              {" · "}
                              {files.length} file{files.length === 1 ? "" : "s"} changed
                              {added || removed ? ` (+${added} −${removed})` : ""}
                            </span>
                            {!inPlace ? (
                              <>
                                {" · "}
                                <button
                                  type="button"
                                  className="link small"
                                  onClick={() => setTab("commits")}
                                >
                                  {diff?.commits.length ?? 0} commit
                                  {diff?.commits.length === 1 ? "" : "s"}
                                </button>
                              </>
                            ) : null}
                            <span>
                              {" · "}
                              {checkTotals.total
                                ? `Checks: ${verificationSummary}`
                                : "No Kith checks"}
                            </span>
                            {" · "}
                            <button
                              type="button"
                              className="link small"
                              onClick={() => setTab("plan")}
                            >
                              View evidence
                            </button>
                            {!context?.worktreeAvailable ? (
                              <span> · Workspace unavailable · saved history only</span>
                            ) : null}
                          </>
                        );
                        const closedHeadline =
                          task.status === "done" && task.completion ? (
                            task.completion.kind === "kept" ? (
                              "Done. The changes were kept."
                            ) : (
                              "Changes merged."
                            )
                          ) : (
                            <StatusBadge status={task.status} />
                          );
                        if (inPlace)
                          return task.status === "done" || task.status === "cancelled" ? (
                            <ReviewDecisionBar
                              headline={closedHeadline}
                              meta={task.lastResultSummary ?? meta}
                            />
                          ) : (
                            <InPlaceReviewControls
                              taskId={task.id}
                              revision={lead?.run.revision ?? 0}
                              meta={meta}
                              requestChanges={requestChanges}
                              noVcs={noVcs}
                              canKeep={
                                !busy &&
                                !active &&
                                task.status === "awaiting_review" &&
                                Boolean(lead?.workflow?.reviewReady)
                              }
                              canDiscard={!busy && !active && !noVcs}
                              keep={async (commit) => {
                                if (lead) await api.keepLead(task.id, lead, commit);
                              }}
                              onKept={() => void act(async () => undefined)}
                              onDiscard={() => void act(() => api.discardLead(task.id))}
                            />
                          );
                        const mergeable = ["awaiting_review", "merge_conflict"].includes(
                          task.status,
                        );
                        const target = destination || "a destination branch";
                        return (
                          <ReviewDecisionBar
                            headline={mergeable ? `Ready to merge into ${target}.` : closedHeadline}
                            meta={meta}
                            discard={
                              mergeable || reviewing
                                ? {
                                    label: "Discard",
                                    tip: "Removes the task's worktree and branch without merging. The conversation is kept.",
                                    disabled: busy,
                                    onClick: () => setDiscardingWorktree(true),
                                  }
                                : null
                            }
                            requestChanges={requestChanges}
                            beforePrimary={
                              mergeable && diff?.workingTreeDirty ? (
                                <input
                                  className="merge-commit-message"
                                  aria-label="Commit message for the remaining changes"
                                  placeholder={`Commit message (optional): Kith task ${task.title}`}
                                  value={commitMessage}
                                  onChange={(event) => setCommitMessage(event.target.value)}
                                />
                              ) : null
                            }
                            primary={
                              mergeable
                                ? {
                                    label: `Merge into ${destination || "…"}`,
                                    tip: `Merges the task's branch into ${target}.`,
                                    blockedReason: preflight?.conflictPredicted
                                      ? "Resolve the conflicts first"
                                      : preflight?.destinationDirty
                                        ? "Your project folder has uncommitted changes"
                                        : undefined,
                                    disabled:
                                      busy ||
                                      !destination ||
                                      !context?.worktreeAvailable ||
                                      Boolean(
                                        preflight?.destinationDirty || preflight?.conflictPredicted,
                                      ),
                                    onClick: () =>
                                      void act(async () => {
                                        try {
                                          const merged = await api.merge(
                                            task.id,
                                            destination,
                                            commitMessage,
                                            producedChoice,
                                          );
                                          setPlacement(merged.produced ?? null);
                                        } catch (error) {
                                          // Show the conflict side by side, with Update from <branch>.
                                          if (
                                            error instanceof ApiError &&
                                            error.code === "MERGE_CONFLICT"
                                          )
                                            setPreflight(await api.preflight(task.id, destination));
                                          throw error;
                                        }
                                      }),
                                  }
                                : null
                            }
                          />
                        );
                      })()}
                      {(() => {
                        // Clear to merge: the decision bar's headline already says so, and Git
                        // details open from the merge line below.
                        if (!preflight || task.status === "done") return null;
                        const note = preflight.destinationDirty
                          ? `⚠ Your project folder has uncommitted changes. Commit or stash them in ${context?.project.canonicalPath ?? "the project"}, then merge.`
                          : preflight.conflictPredicted
                            ? `⚠ Merging would conflict with ${destination}. See below.`
                            : preflight.projectBranch !== undefined &&
                                preflight.projectBranch !== destination
                              ? `Your project folder is on ${preflight.projectBranch ?? "no branch"}. Kith merges into ${destination} without touching your folder; switch to ${destination} to see the result.`
                              : null;
                        if (!note) return null;
                        return (
                          <div
                            className={`review-readiness ${preflight.destinationDirty || preflight.conflictPredicted ? "blocked" : "clear"}`}
                            role="status"
                          >
                            <span>{note}</span>
                            <button
                              type="button"
                              className="link small"
                              onClick={() => setMergeDetailsOpen((open) => !open)}
                            >
                              {mergeDetailsOpen ? "Hide Git details" : "Git details"}
                            </button>
                          </div>
                        );
                      })()}
                      {preflight?.conflicts.length && task.status !== "done" ? (
                        <section className="base-update conflicted" aria-label="Merge conflict">
                          <strong>
                            ⚠ Merge conflict with {destination}: {preflight.conflicts.length} file
                            {preflight.conflicts.length === 1 ? "" : "s"}
                          </strong>
                          <p className="muted small">
                            Since this task started, other work reached {destination} and edited the
                            same lines. Resolve conflicts brings that work into this task and has an
                            agent combine both sides. Kith then reruns the checks and brings the
                            task back here for you to review. Nothing reaches {destination} until
                            you merge.
                          </p>
                          <ConflictRegions
                            conflicts={preflight.conflicts}
                            incomingLabel={destination}
                          />
                          <div className="row">
                            <button
                              type="button"
                              className="primary"
                              disabled={busy || active || !context?.worktreeAvailable}
                              onClick={() =>
                                act(async () => {
                                  await api.updateFromBase(task.id, destination);
                                  setPreflight(null);
                                  setNotice(
                                    `Resolving the conflicts with ${destination}. The task returns to review when they are resolved and the checks have run.`,
                                  );
                                })
                              }
                            >
                              Resolve conflicts
                            </button>
                          </div>
                        </section>
                      ) : null}
                      {resolving ? (
                        <section className="base-update resolving" aria-live="polite">
                          <div className="row">
                            <span className="spinner" aria-hidden="true" />
                            <strong>
                              {resolving.status === "running"
                                ? `An agent is combining both sides of the conflicts with ${lead?.workflow?.baseUpdate?.destination}…`
                                : `Resolving the conflicts with ${lead?.workflow?.baseUpdate?.destination}: starting…`}
                            </strong>
                          </div>
                          <p className="muted small">
                            Next, Kith reruns the checks on the combined code, and the task comes
                            back here for you to review. You can leave this page; nothing reaches{" "}
                            {lead?.workflow?.baseUpdate?.destination} until you merge.
                          </p>
                          <button
                            type="button"
                            className="link small"
                            onClick={() => setTab("plan")}
                          >
                            Follow it in Plan &amp; progress
                          </button>
                        </section>
                      ) : null}
                      {lead?.workflow?.baseUpdate && task.status !== "done" && !resolving ? (
                        <BaseUpdateSummary
                          taskId={task.id}
                          version={`${lead.workflow.baseUpdate.at}:${task.status}`}
                        />
                      ) : null}
                      {["awaiting_review", "merge_conflict"].includes(task.status) && !inPlace ? (
                        <details
                          className="review-merge-details"
                          open={mergeDetailsOpen}
                          onToggle={(event) => setMergeDetailsOpen(event.currentTarget.open)}
                        >
                          <summary>
                            Merge into <strong>{destination || "a destination branch"}</strong> ·
                            Destination and Git details
                          </summary>
                          <div className="stack">
                            <Field
                              label="Destination branch"
                              hint="Must be checked out in the project checkout."
                            >
                              <input
                                value={destination}
                                disabled={busy}
                                onChange={(event) => {
                                  setDestination(event.target.value);
                                  setPreflight(null);
                                }}
                              />
                            </Field>
                            {preflight ? (
                              <>
                                <div className="review-workspace-grid">
                                  {preflight.taskWorkspace ? (
                                    <MergeWorkspaceState
                                      title="Task worktree"
                                      workspace={preflight.taskWorkspace}
                                    />
                                  ) : null}
                                  {preflight.destinationWorkspace ? (
                                    <MergeWorkspaceState
                                      title="Destination project checkout"
                                      workspace={preflight.destinationWorkspace}
                                    />
                                  ) : null}
                                </div>
                                {preflight.destinationDirty ? (
                                  <p className="muted small">
                                    Task commits do not change the destination checkout. Resolve
                                    those local changes there; Kith checks again automatically.
                                  </p>
                                ) : null}
                                <details>
                                  <summary>Additional Git diagnostics</summary>
                                  <div className="stack">
                                    <div className="kv">
                                      <span>Fast-forward</span>
                                      <code>{preflight.fastForwardPossible ? "yes" : "no"}</code>
                                      <span>Divergent</span>
                                      <code>{preflight.divergent ? "yes" : "no"}</code>
                                      <span>Conflicts predicted</span>
                                      <code>{preflight.conflictPredicted ? "yes" : "no"}</code>
                                    </div>
                                    {preflight.messages.map((message) => (
                                      <p className="muted small" key={message}>
                                        {message}
                                      </p>
                                    ))}
                                  </div>
                                </details>
                              </>
                            ) : (
                              <p className="muted small">Checking whether this task can merge…</p>
                            )}
                          </div>
                        </details>
                      ) : null}
                    </section>
                    {diff?.left?.length && !inPlace ? (
                      <LeftFiles
                        files={diff.left}
                        canInclude={
                          task.status === "awaiting_review" &&
                          Boolean(context?.worktreeAvailable) &&
                          !busy &&
                          !active
                        }
                        including={including}
                        onInclude={(path) => {
                          setIncluding(path);
                          void act(() => api.includeLeft(task.id, [path])).finally(() =>
                            setIncluding(null),
                          );
                        }}
                      />
                    ) : null}
                    <div className="task-review-diff">
                      {diff ? (
                        <ChangesPanel
                          taskId={taskId}
                          changeSet={diff}
                          filesAvailable={Boolean(context?.worktreeAvailable)}
                          onOpenFile={(path) => {
                            setFilesInitialPath(path);
                            setTab("files");
                          }}
                        />
                      ) : (
                        <p className="muted">Loading changes…</p>
                      )}
                    </div>
                  </div>
                ) : null}

                {tab === "plan" && !lead?.workflow ? (
                  <div className="stack plan-bottom">{checkRunsFold}</div>
                ) : null}

                {tab === "settings" ? (
                  <div className="stack">
                    {lead ? (
                      <NewTaskForm
                        key={`${task.id}:${task.status === "draft"}:${fallbackFocus}`}
                        initialStep={fallbackFocus ? 2 : undefined}
                        projects={data.projects}
                        inventory={data.inventory}
                        defaultProjectId={task.projectId}
                        onNavigate={navigate}
                        edit={{
                          draft: {
                            ...draftFromTask(
                              task,
                              lead.run.policy,
                              data.projects.find((entry) => entry.id === task.projectId),
                            ),
                            attachments: messageAttachments(
                              messages.find((item) => item.dedupeKey === "task-prompt")?.payload ??
                                {},
                            ),
                          },
                          attachmentTaskId: task.id,
                          readOnly: task.status !== "draft",
                          focusFallback: fallbackFocus > 0,
                          livePermissions: permissionsChangeable(task)
                            ? {
                                taskId: task.id,
                                level: lead.run.policy.permissionLevel,
                                place: taskPlace(lead),
                                onChanged: load,
                              }
                            : undefined,
                          liveFallback: permissionsChangeable(task)
                            ? {
                                taskId: task.id,
                                value:
                                  lead.run.policy.agentFallback ?? lead.run.policy.workerFallback,
                                onChanged: load,
                              }
                            : undefined,
                          onSave: async (values) => {
                            await api.updateLeadTask(task.id, values);
                            await load();
                            data.refresh();
                          },
                        }}
                      />
                    ) : (
                      <EmptyState>This task has no editable settings.</EmptyState>
                    )}
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}
        </div>
      </div>
      {workerActivity ? (
        <WorkerActivity
          key={workerActivity}
          taskId={taskId}
          attemptId={workerActivity}
          live={workers.some((worker) => worker.attemptId === workerActivity)}
          onClose={() => setWorkerActivity(null)}
        />
      ) : null}
    </div>
  );
}

function permissionAnswer(response: string): string {
  switch (response) {
    case "once":
    case "task":
    case "always":
    case "accept":
      return "allowed";
    case "deny":
    case "always_deny":
    case "reject":
    case "decline":
      return "denied";
    case "answer":
      return "answered";
    default:
      return response;
  }
}

/** A permission question's answered badge: who answered it when it was not you. */
export function resolvedLabel(interaction: Pick<Interaction, "reply">): string {
  return interaction.reply?.permissionChange !== undefined
    ? "resolved · allowed by the new permission"
    : "resolved";
}

/**
 * What the agent is doing, one line per tool call ("Reading src/cli.py", "Running: npm test").
 * While it works the latest line shows; the full list is one click away, and each line opens to
 * its full command and output.
 */
function Activity({
  taskId,
  entries,
  live,
}: {
  taskId: string;
  entries: Array<{ id: string | null; text: string }>;
  live: boolean;
}) {
  const [open, setOpen] = useState(false);
  const latest = entries.at(-1)?.text;
  return (
    <div className="chat-activity">
      <button
        type="button"
        className="link small"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? "▾" : "▸"}{" "}
        {live
          ? `Now: ${latest}`
          : `Activity · ${entries.length} ${entries.length === 1 ? "step" : "steps"}`}
      </button>
      {open ? (
        <ol className="chat-activity-list small">
          {entries.map((entry, index) => (
            <li key={entry.id ?? index}>
              {entry.id ? (
                <ToolCall taskId={taskId} callId={entry.id} text={entry.text} />
              ) : (
                entry.text
              )}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

/** One activity line; opening it reads the call's full command and output from Kith. */
function ToolCall({ taskId, callId, text }: { taskId: string; callId: string; text: string }) {
  const [action, setAction] = useState<WorkerAction | null | undefined>(undefined);
  const [error, setError] = useState("");
  const load = () => {
    api
      .toolCall(taskId, callId)
      .then((events) => setAction(workerActions(events, null)[0] ?? null))
      .catch((caught) => setError(errorMessage(caught)));
  };
  return (
    <details
      className="chat-tool-call"
      onToggle={(event) => {
        if ((event.currentTarget as HTMLDetailsElement).open) load();
      }}
    >
      <summary>
        {text}
        {action ? (
          <span
            className={`small ${action.status === "failed" ? "danger-text" : action.status === "ok" ? "ok-text" : "info-text"}`}
          >
            {" "}
            · {actionResult(action)}
          </span>
        ) : null}
      </summary>
      {error ? <p className="danger-text small">{error}</p> : null}
      {action === undefined && !error ? <p className="muted small">Loading…</p> : null}
      {action === null ? <p className="muted small">No details were recorded.</p> : null}
      {action ? <ActionBody action={action} /> : null}
    </details>
  );
}

/** Plan & progress → Check runs: newest first; older runs load as the list is scrolled. */
export function CheckRunsFold({
  runs,
  totals,
  lead,
  commands,
  loadOlder,
}: {
  /** The runs loaded so far, oldest first. */
  runs: VerificationRun[];
  /** The server's counts (absent: counted from `runs`, every run loaded). */
  totals?: { total: number; passed: number };
  lead: LeadContext | null;
  commands: Project["verificationCommands"];
  loadOlder?: (() => void) | undefined;
}) {
  const total = totals?.total ?? runs.length;
  const passed = totals?.passed ?? runs.filter((run) => run.result === "passed").length;
  const enabled = (commands ?? []).filter((command) => command.enabled !== false);
  const list = useLoadNearEnd<HTMLDivElement>(loadOlder, "end", runs.length);
  return (
    <details id="check-runs">
      <summary>
        Check runs ({total})
        {total > 0 ? (
          <span className="muted">
            {" · "}
            {passed === total ? "all passed" : `${total - passed} failed`}
          </span>
        ) : null}
      </summary>
      {enabled.length === 0 ? (
        <div className="verification-skipped">
          <strong>Skipped — no verification commands configured.</strong>
          <p className="muted small">
            Kith continued automatically without automated verification. Add optional commands in
            Project Settings → Advanced configuration.
          </p>
        </div>
      ) : null}
      {total > 0 ? (
        <div className="check-run-list" ref={list}>
          {[...runs].reverse().map((run) => (
            <CheckRunCard key={run.id} run={run} where={checkRunPurpose(run, lead).label} />
          ))}
        </div>
      ) : enabled.length > 0 ? (
        <EmptyState>No verification runs yet.</EmptyState>
      ) : null}
    </details>
  );
}

function CheckRunCard({ run, where }: { run: VerificationRun; where: string }) {
  const failed = run.result !== "passed";
  const [open, setOpen] = useState(failed);
  const ms = Date.parse(run.endedAt) - Date.parse(run.startedAt);
  const output = [run.stdoutExcerpt, run.stderrExcerpt].filter((part) => part.trim()).join("\n");
  return (
    <div className={`check-run ${failed ? "check-run-failed" : ""}`}>
      <div className="check-run-top">
        <span className={`badge ${failed ? "badge-danger" : "badge-ok"}`}>
          {failed ? "✗" : "✓"} {run.result}
        </span>
        <span className="muted small check-run-meta">
          {formatTime(run.endedAt)}
          {Number.isFinite(ms) ? ` · ${duration(ms)}` : ""} · exit {run.exitCode ?? "—"} · {where}
        </span>
      </div>
      <CodeSnippet title="Verification command" text={plainCommand(run.commandDisplay)} />
      {output ? (
        <>
          {open ? (
            <pre className="tl-output">
              {failed ? outputTail(run.stdoutExcerpt, run.stderrExcerpt, 12) : output}
            </pre>
          ) : null}
          <button type="button" className="link small" onClick={() => setOpen(!open)}>
            {open ? "Hide output" : "Show output ›"}
          </button>
        </>
      ) : null}
    </div>
  );
}

/** Approve / Discard for a task that worked directly in the project folder. Approving always
 * works; a note says when the folder changed after the checks. "Approve & commit" first shows
 * exactly what will be committed; Discard first shows which files it will put back, delete or
 * bring back, both as the server computes them. */
function InPlaceReviewControls({
  taskId,
  revision,
  meta,
  requestChanges,
  noVcs,
  canKeep,
  canDiscard,
  keep,
  onKept,
  onDiscard,
}: {
  taskId: string;
  revision: number;
  meta: ReactNode;
  requestChanges: ReviewDecision | null;
  /** The task ran in a folder that is not a Git repository: nothing to commit or put back. */
  noVcs: boolean;
  canKeep: boolean;
  canDiscard: boolean;
  keep: (commit?: {
    message: string;
    choices: Record<string, "include" | "leave">;
  }) => Promise<void>;
  onKept: () => void;
  onDiscard: () => void;
}) {
  const [committing, setCommitting] = useState(false);
  const [keepError, setKeepError] = useState<string | null>(null);
  const [keeping, setKeeping] = useState(false);
  const approve = async (commit?: Parameters<typeof keep>[0]) => {
    setKeeping(true);
    setKeepError(null);
    try {
      await keep(commit);
      setCommitting(false);
      onKept();
    } catch (caught) {
      setKeepError(errorMessage(caught));
    } finally {
      setKeeping(false);
    }
  };
  const [review, setReview] = useState<InPlaceReview | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const next = await api.inPlaceReview(taskId);
      setReview(next);
      setError(null);
      return next;
    } catch (caught) {
      setError(errorMessage(caught));
      return null;
    }
  }, [taskId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the review revision changes
  useEffect(() => {
    void load();
  }, [load, revision]);
  const discard = review?.discard;
  const total = discard
    ? discard.restore.length + discard.bringBack.length + discard.remove.length
    : 0;
  return (
    <div className="stack">
      {review?.changedSinceChecks ? (
        <p className="warn-text" role="status">
          Your folder changed after Kith's checks, so their result may not match the current files.
        </p>
      ) : null}
      <ReviewDecisionBar
        headline={
          noVcs
            ? "The task's files are already in your project folder. Without Git, Kith recorded no changes and cannot undo them."
            : "These changes are already in your project folder."
        }
        meta={meta}
        discard={
          noVcs
            ? null
            : {
                label: "Discard changes",
                tip: "Puts your folder back to how it was before the task.",
                disabled: !canDiscard,
                onClick: () => {
                  setConfirming(true);
                  void load();
                },
              }
        }
        requestChanges={requestChanges}
        secondary={
          noVcs
            ? null
            : {
                label: "Approve without committing",
                tip: "Keeps the changes in your folder, uncommitted.",
                disabled: !canKeep || keeping,
                onClick: () => void approve(),
              }
        }
        primary={
          noVcs
            ? {
                label: "Keep the changes",
                tip: "The files are already in your folder; Kith commits nothing.",
                disabled: !canKeep || keeping,
                onClick: () => void approve(),
              }
            : {
                label: "Approve & commit",
                tip: "Commits only the task's changes. Your own uncommitted work stays as it is.",
                disabled: !canKeep || keeping,
                onClick: () => {
                  setKeepError(null);
                  setCommitting(true);
                },
              }
        }
      />
      {keepError && !committing ? <ErrorText error={keepError} /> : null}
      {committing ? (
        <CommitDialog
          taskId={taskId}
          busy={keeping}
          canKeep={canKeep}
          error={keepError}
          onCommit={(commit) => void approve(commit)}
          onClose={() => setCommitting(false)}
        />
      ) : null}
      {confirming ? (
        <Modal title="Discard this task's changes?" onClose={() => setConfirming(false)} wide>
          <div className="stack">
            {error ? <ErrorText error={error} /> : null}
            {!discard ? (
              <p className="muted">Working out what will change…</p>
            ) : (
              <>
                {total === 0 ? (
                  <p>
                    Your folder already matches how it was before the task; nothing will change.
                  </p>
                ) : null}
                <PathList
                  title="Put back to how they were before the task"
                  paths={discard.restore}
                />
                <PathList
                  title="New since the task started, will be deleted"
                  paths={discard.remove}
                />
                <PathList
                  title="Removed since the task started, will be brought back"
                  paths={discard.bringBack}
                />
                <p className="small">
                  Any edits you made yourself to these files after the task started will also be
                  lost. Your other files are not touched.
                </p>
                <p className="small">
                  <strong>This can't be undone.</strong>
                </p>
              </>
            )}
            <div className="row wrap">
              <button
                type="button"
                className="danger"
                disabled={!discard || !canDiscard}
                onClick={() => {
                  setConfirming(false);
                  onDiscard();
                }}
              >
                {total === 1 ? "Discard 1 change" : `Discard ${total} changes`}
              </button>
              <button type="button" className="ghost" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

/** Confirms Discard for a task in its own worktree: names the folder, the branch and its
 * commits, which are all removed. */
function DiscardWorktreeDialog({
  taskId,
  busy,
  onDiscard,
  onClose,
}: {
  taskId: string;
  busy: boolean;
  onDiscard: () => void;
  onClose: () => void;
}) {
  const [preview, setPreview] = useState<WorktreeDiscardPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .discardPreview(taskId)
      .then(setPreview)
      .catch((caught) => setError(errorMessage(caught)));
  }, [taskId]);
  return (
    <Modal title="Discard this task?" onClose={onClose} wide>
      <div className="stack">
        {error ? <ErrorText error={error} /> : null}
        {!preview && !error ? <p className="muted">Looking up the task's branch…</p> : null}
        {preview ? (
          <>
            <p>The task is cancelled without merging, and Kith removes:</p>
            <ul className="small">
              <li>
                The task's worktree folder: <code>{preview.path}</code>
              </li>
              <li>
                The branch <code>{preview.branch}</code>
                {preview.commits === 1
                  ? " and its 1 commit"
                  : ` and its ${preview.commits} commits`}
              </li>
              {unplacedLine(preview.unplacedProduced, preview.unplacedBytes) ? (
                <li>{unplacedLine(preview.unplacedProduced, preview.unplacedBytes)}</li>
              ) : null}
            </ul>
            <p className="small">
              The conversation is kept. <strong>This can't be undone.</strong>
            </p>
          </>
        ) : null}
        <div className="row wrap">
          <button type="button" className="danger" disabled={!preview || busy} onClick={onDiscard}>
            Discard task
          </button>
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Confirms "Approve & commit": the branch, what will be committed (a file the user had
 * already changed commits only the task's edits), what stays uncommitted, a choice per file whose
 * edits could not be separated, and the message. */
function CommitDialog({
  taskId,
  busy,
  canKeep,
  error,
  onCommit,
  onClose,
}: {
  taskId: string;
  busy: boolean;
  canKeep: boolean;
  error: string | null;
  onCommit: (commit: { message: string; choices: Record<string, "include" | "leave"> }) => void;
  onClose: () => void;
}) {
  const [preview, setPreview] = useState<CommitPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [choices, setChoices] = useState<Record<string, "include" | "leave">>({});
  useEffect(() => {
    api.commitPreview(taskId).then(
      (next) => {
        setPreview(next);
        setMessage(next.message);
      },
      (caught) => setLoadError(errorMessage(caught)),
    );
  }, [taskId]);
  const count = preview
    ? preview.files.length +
      preview.conflicts.filter((file) => choices[file.path] === "include").length
    : 0;
  const undecided = preview?.conflicts.some((file) => !choices[file.path]) ?? true;
  return (
    <Modal title="Approve and commit this task's changes?" onClose={onClose} wide>
      <div className="stack">
        {loadError ? <ErrorText error={loadError} /> : null}
        {error ? <pre className="error-text small commit-error">{error}</pre> : null}
        {!preview ? (
          loadError ? null : (
            <p className="muted">Working out what will be committed…</p>
          )
        ) : (
          <>
            {preview.blocked ? (
              <p className="warn-text" role="alert">
                {preview.blocked}
              </p>
            ) : (
              <p>
                Commits to branch <strong>{preview.branch}</strong>.
              </p>
            )}
            {preview.files.length || preview.conflicts.length ? null : (
              <p>The task left nothing to commit; approving just finishes it.</p>
            )}
            {preview.files.length ? (
              <section>
                <h3 className="small">Will be committed ({preview.files.length})</h3>
                <ul className="discard-list">
                  {preview.files.map((file) => (
                    <li key={file.path}>
                      <code>{file.path}</code>
                      {file.deleted ? <span className="muted small"> · deleted</span> : null}
                      {file.mixed ? (
                        <span className="muted small">
                          {" "}
                          · only the task's edits; your own edits stay uncommitted
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {preview.conflicts.length ? (
              <section>
                <h3 className="small">
                  You had changed these files too, and the task's edits can't be separated from
                  yours
                </h3>
                <ul className="discard-list">
                  {preview.conflicts.map((file) => (
                    <li key={file.path} className="row wrap">
                      <code>{file.path}</code>
                      {(["include", "leave"] as const).map((choice) => (
                        <label key={choice} className="small">
                          <input
                            type="radio"
                            name={`choice-${file.path}`}
                            checked={choices[file.path] === choice}
                            onChange={() => setChoices({ ...choices, [file.path]: choice })}
                          />{" "}
                          {choice === "include"
                            ? "Include my own edits too"
                            : "Leave this file out"}
                        </label>
                      ))}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <PathList title="Stays uncommitted (your own changes)" paths={preview.uncommitted} />
            <label className="field">
              <span>Commit message</span>
              <textarea
                rows={3}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
              />
            </label>
          </>
        )}
        <div className="row wrap">
          <button
            type="button"
            className="primary"
            disabled={
              busy ||
              !canKeep ||
              !preview ||
              Boolean(preview.blocked) ||
              undecided ||
              !message.trim()
            }
            onClick={() => onCommit({ message, choices })}
          >
            {busy
              ? "Committing…"
              : count === 0
                ? "Approve"
                : count === 1
                  ? "Approve & commit 1 file"
                  : `Approve & commit ${count} files`}
          </button>
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}

function PathList({ title, paths }: { title: string; paths: string[] }) {
  if (!paths.length) return null;
  const shown = paths.slice(0, 20);
  return (
    <section>
      <h3 className="small">
        {title} ({paths.length})
      </h3>
      <ul className="discard-list">
        {shown.map((path) => (
          <li key={path}>
            <code>{path}</code>
          </li>
        ))}
        {paths.length > shown.length ? (
          <li className="muted">and {paths.length - shown.length} more</li>
        ) : null}
      </ul>
    </section>
  );
}
