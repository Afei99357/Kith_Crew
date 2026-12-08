import {
  compareTimelinePosition,
  type LeadInboxMessage,
  type PermissionLevel,
  type ProjectAgent,
  permissionLabel,
  renderTimelineTitle,
  type TimelineItem,
} from "@kith/contracts";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import type { LeadContext } from "../api.js";
import { plainCommand } from "../commandDisplay.js";
import { criteriaSummary } from "../criteriaSummary.js";
import { duration, firstSentence, hasMore, paragraphs } from "../readable.js";
import { CodeSnippet } from "./CodeSnippet.js";
import { InstructionText } from "./InstructionText.js";
import { withCode } from "./StepDetails.js";

type Workflow = NonNullable<LeadContext["workflow"]>;
type Tone = "plan" | "ok" | "fail" | "warn" | "live" | "wait" | "you";

/** What the task page passes down for "What happened". */
export interface TimelineFeedProps {
  items: TimelineItem[];
  inbox?: LeadInboxMessage[];
  hasOlder?: boolean;
  onLoadOlder?: () => void;
}

export type TimelineEntry = {
  key: string;
  at: string | null;
  tone: Tone;
  title: ReactNode;
  who?: string;
  short?: string;
  full?: string;
  fullLabel?: string;
  tags?: string[];
  extra?: ReactNode;
};

const OUTCOME_MARK: Record<string, { mark: string; tone: string; label: string }> = {
  met: { mark: "✓", tone: "ok", label: "Met" },
  unmet: { mark: "✗", tone: "fail", label: "Not met" },
  unverified: {
    mark: "✓",
    tone: "judged",
    label: "The lead judged this met; Kith had no checks to confirm it",
  },
  not_assessed: { mark: "–", tone: "warn", label: "Not assessed" },
};

const FINISHED_PHASES = ["awaiting_review", "cancelled", "failed"];

export function Readable({ text }: { text: string }) {
  return (
    <InstructionText
      text={text}
      prose={(content) =>
        paragraphs(content).map((paragraph, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static text split
          <p key={index}>{withCode(paragraph)}</p>
        ))
      }
    />
  );
}

function Criteria({ workflow }: { workflow: Workflow }) {
  return (
    <div className="tl-criteria">
      {workflow.criteria.map((entry) => {
        const outcome = OUTCOME_MARK[entry.outcome] ?? { mark: "○", tone: "wait", label: "" };
        return (
          <div className="tl-criterion" key={entry.criterion}>
            <span className={`tl-mark tl-mark-${outcome.tone}`} title={outcome.label}>
              {outcome.mark}
            </span>
            <div>
              <div className="tl-criterion-name">{withCode(entry.criterion)}</div>
              {entry.warning ? <p className="criterion-warning">⚠ {entry.warning}</p> : null}
              {entry.reason ? <Readable text={entry.reason} /> : null}
              {entry.note ? <p className="criterion-note">{entry.note}</p> : null}
              {entry.evidence.length ? (
                <details>
                  <summary className="link">Evidence</summary>
                  <ul>
                    {entry.evidence.map((reference) => (
                      <li key={reference}>
                        <code>{reference}</code>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          </div>
        );
      })}
      {workflow.verification.status === "skipped" &&
      workflow.criteria.some((entry) => entry.outcome === "unverified") ? (
        <p className="criteria-hint">
          <strong>Why “not checked by Kith”?</strong> This project has no verification command, so
          Kith only has the lead's word. Add one in the project's Settings → Verification commands
          to have Kith confirm the work.
        </p>
      ) : null}
    </div>
  );
}

/** "Done · …" headline for the lead's final answer, tagged when only the lead judged it. */
function FinishTitle({ workflow }: { workflow: Workflow }) {
  const summary = criteriaSummary(workflow);
  if (!summary) return null;
  return (
    <>
      {summary.title}
      {summary.notCheckedByKith ? <span className="tl-tag">not checked by Kith</span> : null}
    </>
  );
}

/** A turn's title, tagged with the level it ran under when that is not the task's starting level. */
function withLevel(title: string, level: PermissionLevel | undefined, starting: PermissionLevel) {
  if (!level || level === starting) return title;
  return (
    <>
      {title}
      <span className="tl-tag tl-level">{permissionLabel[level]}</span>
    </>
  );
}

const LEVEL_LABELS = new Set<string>(Object.values(permissionLabel));

/** A server row's title as the page shows it: step tokens resolved, tags appended. */
function itemTitle(item: TimelineItem, workflow: Workflow): ReactNode {
  const title = renderTimelineTitle(item.title, workflow.plan);
  const tags = item.titleTags ?? [];
  if (!tags.length) return title;
  return (
    <>
      {title}
      {tags.map((tag) =>
        LEVEL_LABELS.has(tag) ? (
          <span key={tag} className="tl-tag tl-level">
            {tag}
          </span>
        ) : tag.startsWith("Revision ") ? (
          <Fragment key={tag}>
            {" "}
            <span className="tl-tag">{tag}</span>
          </Fragment>
        ) : (
          <span key={tag} className="tl-tag">
            {tag}
          </span>
        ),
      )}
    </>
  );
}

/** The extra block under a server row, and its Open in Chat link. */
function itemExtra(
  item: TimelineItem,
  workflow: Workflow,
  onOpenChat?: (id: string) => void,
): ReactNode {
  const extra = item.extra;
  const openChat =
    item.chatMessageId && onOpenChat ? (
      <button type="button" className="link small" onClick={() => onOpenChat(item.chatMessageId!)}>
        Open in Chat ›
      </button>
    ) : null;
  if (!extra) return openChat ?? undefined;
  const block =
    extra.kind === "helper_count" ? (
      <div className="tl-short muted small">
        Based on {extra.count} helper {extra.count === 1 ? "answer" : "answers"}
      </div>
    ) : extra.kind === "criteria" ? (
      <Criteria workflow={workflow} />
    ) : (
      <>
        <div className="tl-short">
          Exit {extra.exitCode ?? "—"}
          {extra.durationMs !== null ? ` · ${duration(extra.durationMs)}` : ""}
        </div>
        <CodeSnippet title="Verification command" text={plainCommand(extra.command)} />
        {extra.outputTail ? <pre className="tl-output">{extra.outputTail}</pre> : null}
      </>
    );
  return openChat ? (
    <>
      {block}
      {openChat}
    </>
  ) : (
    block
  );
}

/** A server row as an entry. A final answer's headline follows the criteria as they are now. */
function fromItem(
  item: TimelineItem,
  workflow: Workflow,
  onOpenChat?: (id: string) => void,
): TimelineEntry {
  const summary = item.extra?.kind === "criteria" ? criteriaSummary(workflow) : null;
  return {
    key: item.id,
    at: item.at,
    tone: summary ? (summary.tone === "warn" ? "warn" : "ok") : (item.tone ?? "plan"),
    title: summary ? <FinishTitle workflow={workflow} /> : itemTitle(item, workflow),
    ...(item.who !== undefined ? { who: item.who } : {}),
    ...(item.short !== undefined ? { short: item.short } : {}),
    ...(item.full !== undefined ? { full: item.full } : {}),
    ...(item.fullLabel !== undefined ? { fullLabel: item.fullLabel } : {}),
    ...(item.tags !== undefined ? { tags: item.tags } : {}),
    extra: itemExtra(item, workflow, onOpenChat),
  };
}

/**
 * "What happened": the server's durable rows (one per stable key, read in pages) in time order,
 * then the rows that describe this moment, computed here from the task's current state (a worker
 * or the lead working, the lead reading your message), then what is still to come. A live row
 * wins over a server row with the same key (a worker's previous attempt, now retried).
 */
export function timelineView({
  items,
  lead,
  agents,
  inbox = [],
  onOpenChat,
}: {
  items: TimelineItem[];
  lead: LeadContext;
  agents: Array<Pick<ProjectAgent, "id" | "name">>;
  /** The task's inbox rows (per message), for "Lead is reading your message". */
  inbox?: LeadInboxMessage[];
  onOpenChat?: (id: string) => void;
}): TimelineEntry[] {
  const workflow = lead.workflow;
  if (!workflow) return [];
  const plan = workflow.plan;
  const numberOf = new Map(plan.map((step, index) => [step.id, index + 1]));
  const name = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id;
  const stepOf = (id?: string | null) => (id ? numberOf.get(id) : undefined);
  // The level the task started with: before its first change, or now when it never changed.
  const startingLevel = lead.permissionChanges[0]?.from ?? lead.run.policy.permissionLevel;
  const attemptLevel = new Map(lead.turnLevels.map((turn) => [turn.attemptId, turn.level]));
  /** The lead's own latest writing session: the step it is working on now. */
  const leadLevel = lead.turnLevels.findLast((turn) => turn.workerId === null)?.level;
  const live: TimelineEntry[] = [];

  // Workers working now, numbered per step.
  const attemptsPerStep = new Map<string, number>();
  for (const assignment of lead.assignments) {
    const step = assignment.input.stepIds?.[0] ?? assignment.input.id;
    const attempt = (attemptsPerStep.get(step) ?? 0) + 1;
    attemptsPerStep.set(step, attempt);
    if (!assignment.startedAt) continue;
    if (assignment.finishedAt || assignment.dispatchState !== "running") continue;
    const label = stepOf(step) ? `Step ${stepOf(step)}` : "Worker task";
    const who = `${name(assignment.input.agentId)} (worker)`;
    const report = assignment.report;
    const numbered = attempt > 1 ? ` · attempt ${attempt}` : "";
    live.push({
      key: `assignment:${assignment.input.id}`,
      at: null,
      tone: "live",
      title: withLevel(
        `${label}${numbered} · working`,
        assignment.attemptId ? attemptLevel.get(assignment.attemptId) : undefined,
        startingLevel,
      ),
      who: `${who} · started ${new Date(assignment.startedAt).toLocaleTimeString()}`,
      short: report ? firstSentence(report.failure ?? report.summary) : undefined,
      full: report ? [report.failure, report.summary].filter(Boolean).join("\n\n") : undefined,
      fullLabel: "Worker's report",
      tags: assignment.snapshot?.paths.slice(0, 8),
    });
  }

  // Steps the lead does itself have no assignment; show the one it is on.
  for (const step of plan)
    if (
      step.status === "running" &&
      !lead.assignments.some((entry) => entry.input.stepIds?.includes(step.id))
    )
      live.push({
        key: `lead-step:${step.id}`,
        at: null,
        tone: "live",
        title: withLevel(`Step ${numberOf.get(step.id)} · lead working`, leadLevel, startingLevel),
        short: step.title,
      });

  // What you told the lead, being read now.
  const reading = inbox.filter(({ status }) => status === "reading");
  if (reading.length)
    live.push({
      key: `reading:${reading[0]!.id}`,
      at: null,
      tone: "live",
      title: "Lead is reading your message",
      short: reading.map(({ text }) => `“${text}”`).join(" · "),
    });

  const liveKeys = new Set(live.map((entry) => entry.key));
  const rows = items
    .filter((item) => !liveKeys.has(item.id))
    .map((item) => ({ item, entry: fromItem(item, workflow, onOpenChat) }));
  const timed = rows
    .filter(({ entry }) => entry.at)
    .sort((a, b) => compareTimelinePosition(a.item, b.item))
    .map(({ entry }) => entry);
  const untimed = rows.filter(({ entry }) => !entry.at).map(({ entry }) => entry);

  // What is still to come, while the task is open.
  const upcoming: TimelineEntry[] = [];
  if (!FINISHED_PHASES.includes(lead.run.phase) && lead.run.phase !== "paused") {
    for (const step of plan)
      if (step.status === "pending") {
        const after = step.dependsOn
          .map((id) => numberOf.get(id))
          .filter((entry) => entry !== undefined);
        upcoming.push({
          key: `upcoming:${step.id}`,
          at: null,
          tone: "wait",
          title: `Step ${numberOf.get(step.id)} · ${after.length ? `waiting for step ${after.join(", ")}` : "waiting to start"}`,
          short: step.title,
        });
      }
    if (workflow.verification.status === "not_run" || !workflow.criteria.length)
      upcoming.push({
        key: "upcoming:finish",
        at: null,
        tone: "wait",
        title: "Then: Kith runs the checks, and the lead marks each acceptance criterion",
      });
  }
  return [...timed, ...untimed, ...live, ...upcoming];
}

function Entry({
  entry,
  observe,
}: {
  entry: TimelineEntry;
  observe?: ((element: HTMLLIElement | null) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const more = entry.full && entry.full.trim() !== entry.short?.trim() && hasMore(entry.full);
  return (
    <li className={`tl-entry tl-${entry.tone}`} ref={observe}>
      <span className="tl-when">
        {entry.tone === "live"
          ? "now"
          : entry.at
            ? new Date(entry.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
            : ""}
      </span>
      <span className="tl-rail">
        <span className="tl-dot" />
      </span>
      <div className="tl-body">
        <div className="tl-title">
          {typeof entry.title === "string" ? withCode(entry.title) : entry.title}
          {entry.who ? <span className="tl-who">{entry.who}</span> : null}
        </div>
        {entry.short ? <div className="tl-short">{withCode(entry.short)}</div> : null}
        {entry.extra}
        {entry.tags?.length ? (
          <div className="tl-tags">
            {entry.tags.map((tag) => (
              <span key={tag} className="tl-tag">
                {tag}
              </span>
            ))}
          </div>
        ) : null}
        {more ? (
          <>
            <button type="button" className="link tl-more" onClick={() => setOpen(!open)}>
              {entry.fullLabel ?? "More"} {open ? "⌄" : "›"}
            </button>
            {open ? (
              <div className="tl-full">
                <Readable text={entry.full!} />
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </li>
  );
}

const ORDER_KEY = "kith.timeline.newestFirst";

export function TaskTimeline({
  items,
  lead,
  agents,
  inbox,
  onOpenChat,
  hasOlder = false,
  onLoadOlder,
}: {
  /** The server's "What happened" rows loaded so far. */
  items: TimelineItem[];
  lead: LeadContext;
  agents: ProjectAgent[];
  inbox?: LeadInboxMessage[];
  onOpenChat?: (id: string) => void;
  /** Older rows remain on the server: they load when the oldest row scrolls into view. */
  hasOlder?: boolean;
  onLoadOlder?: () => void;
}) {
  const [newestFirst, setNewestFirst] = useState(() => {
    try {
      return localStorage.getItem(ORDER_KEY) === "1";
    } catch {
      return false;
    }
  });
  const entries = timelineView({
    items,
    lead,
    agents,
    ...(inbox ? { inbox } : {}),
    ...(onOpenChat ? { onOpenChat } : {}),
  });
  const shown = newestFirst ? [...entries].reverse() : entries;
  // Older rows load, with no control of their own, when the oldest row loaded comes into view.
  const oldestKey = items.length ? entries.find((entry) => entry.at)?.key : undefined;
  const [oldest, setOldest] = useState<HTMLLIElement | null>(null);
  const loadOlder = useRef(onLoadOlder);
  loadOlder.current = onLoadOlder;
  useEffect(() => {
    if (!oldest || !hasOlder || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((seen) => {
      if (seen.some((entry) => entry.isIntersecting)) loadOlder.current?.();
    });
    observer.observe(oldest);
    return () => observer.disconnect();
  }, [oldest, hasOlder]);
  return (
    <section className="plan-card">
      <div className="row spread">
        <span className="plan-label">
          What happened · {newestFirst ? "newest" : "oldest"} first
        </span>
        <button
          type="button"
          className="link small"
          onClick={() => {
            const next = !newestFirst;
            setNewestFirst(next);
            try {
              localStorage.setItem(ORDER_KEY, next ? "1" : "0");
            } catch {}
          }}
        >
          {newestFirst ? "Oldest first" : "Newest first"} ⇅
        </button>
      </div>
      {shown.length ? (
        <ol className="tl">
          {shown.map((entry) => (
            <Entry
              key={entry.key}
              entry={entry}
              observe={entry.key === oldestKey ? setOldest : undefined}
            />
          ))}
        </ol>
      ) : (
        <p className="muted small">The lead will look at the project and save a plan first.</p>
      )}
    </section>
  );
}
