import {
  formatHoldTime,
  type NeedItem,
  type Project,
  type Task,
  type UsageWait,
} from "@kith/contracts";
import { useEffect, useMemo, useState } from "react";
import { api, errorMessage, type TaskSummary } from "../api.js";
import { UiIcon } from "../components/Icons.js";
import { PageHeader } from "../components/PageHeader.js";
import { ProjectModal } from "../forms.js";
import { relativeTime } from "../readable.js";
import {
  type TaskBucket,
  type TaskFilter,
  taskMatchesBucket,
  taskVisible,
} from "../taskFilters.js";
import type { PageProps } from "../types.js";
import { Panel, truncate } from "../ui.js";

/** What a Needs attention row waits for, most urgent first. */
type AttentionKind = "permission" | "question" | "login" | "task";

const NEED_LABEL: Record<NeedItem["kind"], string> = {
  question: "Question",
  permission: "Permission",
  plan: "Plan",
  stop: "Stopped",
  review: "Review",
};

interface AttentionItem {
  id: string;
  taskId: string;
  title: string;
  projectName: string;
  detail: string;
  kind: AttentionKind;
  /** The row's label, from facts Kith already has (the request, the login wait, the status). */
  label: string;
  updatedAt: string;
  need?: NeedItem;
  waits?: UsageWait[];
}

/** Tasks that need attention without a "needs you" item (stops, conflicts and review are items). */
const TASK_LABELS: Partial<Record<Task["status"], string>> = {
  interrupted: "Paused",
  stopped: "Paused",
  failed: "Failed",
};

const KIND_TONE: Record<AttentionKind, string> = {
  permission: "permission",
  question: "permission",
  login: "login",
  task: "stopped",
};

const BUCKETS: Array<{
  id: TaskBucket;
  label: string;
  icon: "play" | "eye" | "agents" | "tasks" | "warning";
  tone: string;
}> = [
  { id: "active", label: "In progress", icon: "play", tone: "active" },
  { id: "attention", label: "Needs attention", icon: "warning", tone: "attention" },
  { id: "review", label: "Awaiting review", icon: "eye", tone: "review" },
  { id: "completed", label: "Completed", icon: "tasks", tone: "completed" },
];

function bucketDelta(entries: ReadonlyArray<{ updatedAt: string }>, days: number): number {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const recentStart = now - days * day;
  const previousStart = recentStart - days * day;
  let recent = 0;
  let previous = 0;
  for (const entry of entries) {
    const updated = Date.parse(entry.updatedAt);
    if (updated >= recentStart) recent += 1;
    else if (updated >= previousStart) previous += 1;
  }
  return recent - previous;
}

function tasksView(filters: TaskFilter[]) {
  return { name: "tasks" as const, filters };
}

/** An item's answers on the Dashboard: the same as on the task page; answers that need text,
 * files or the review open the task. */
function NeedActions({
  item,
  busy,
  onAnswer,
  onOpen,
}: {
  item: NeedItem;
  busy: boolean;
  onAnswer: (action: string) => void;
  onOpen: () => void;
}) {
  const here = item.actions.filter(
    (action) => !action.needsText && !action.needsFiles && action.id !== "open_review",
  );
  return (
    <span className="attention-actions">
      {here.map((action) => (
        <button
          type="button"
          key={action.id}
          className={
            action.tone === "plain" ? undefined : action.tone === "danger" ? "danger" : "primary"
          }
          disabled={busy || Boolean(action.unavailable)}
          title={action.unavailable}
          onClick={() => onAnswer(action.id)}
        >
          {action.label}
        </button>
      ))}
      <button type="button" className="ghost" onClick={onOpen}>
        {here.length < item.actions.length
          ? `${item.actions.find((a) => !here.includes(a))!.label}…`
          : "Open task →"}
      </button>
    </span>
  );
}

function attentionFromNeed(
  taskId: string,
  item: NeedItem,
  tasks: Task[],
  projects: Project[],
): AttentionItem {
  const task = tasks.find((entry) => entry.id === taskId);
  const project = task ? projects.find((entry) => entry.id === task.projectId) : null;
  return {
    id: `${taskId}:${item.id}`,
    taskId,
    title: task?.title ?? taskId,
    projectName: `${project?.name ?? "Project"} · ${item.who}`,
    detail: truncate(`${item.title} ${item.detail}`, 200),
    kind:
      item.kind === "question" ? "question" : item.kind === "permission" ? "permission" : "task",
    label: NEED_LABEL[item.kind],
    updatedAt: item.since,
    need: item,
  };
}

export function Dashboard({ data, navigate }: PageProps) {
  const [contexts, setContexts] = useState<Map<string, TaskSummary>>(new Map());
  const [periodDays, setPeriodDays] = useState(7);
  const [projectMode, setProjectMode] = useState<"create" | "import" | null>(null);
  const [showAllAttention, setShowAllAttention] = useState(false);
  const [answering, setAnswering] = useState<string | null>(null);
  const [answerError, setAnswerError] = useState<string | null>(null);

  const needs = data.needs;

  const visibleTasks = useMemo(
    () => data.tasks.filter((task) => taskVisible(task, false)),
    [data.tasks],
  );
  const activeTasks = useMemo(
    () => visibleTasks.filter((task) => taskMatchesBucket(task, "active", needs)),
    [visibleTasks, needs],
  );
  const reviewTasks = visibleTasks.filter((task) => task.status === "awaiting_review");
  const completedTasks = visibleTasks.filter((task) => task.status === "done");

  const attention = useMemo(() => {
    const activeIds = new Set(
      data.tasks.filter((task) => taskMatchesBucket(task, "active", needs)).map((task) => task.id),
    );
    // Every waiting item of a task that is not shown as in progress; review has its own bucket.
    const requests = Object.entries(needs)
      .filter(([taskId]) => !activeIds.has(taskId))
      .flatMap(([taskId, items]) =>
        items
          .filter((item) => item.kind !== "review")
          .map((item) => attentionFromNeed(taskId, item, data.tasks, data.projects)),
      );
    const projectName = (task: Task) =>
      data.projects.find((project) => project.id === task.projectId)?.name ?? "Project";
    const logins = activeTasks.flatMap((task): AttentionItem[] => {
      const waits = contexts.get(task.id)?.lead?.usageWaits ?? [];
      if (!waits.length) return [];
      const accounts = new Map(waits.map((wait) => [wait.accountKey, wait]));
      const detail = [...accounts.values()]
        .map(
          (wait) =>
            `${wait.login} reached its usage limit.${wait.until ? ` Try again at ${formatHoldTime(wait.until)}.` : ""}`,
        )
        .join(" ");
      return [
        {
          id: task.id,
          taskId: task.id,
          title: task.title,
          projectName: projectName(task),
          detail,
          kind: "login",
          label: "Login used up",
          updatedAt: task.updatedAt,
          waits,
        },
      ];
    });
    const stopped = visibleTasks.flatMap((task): AttentionItem[] => {
      const label = TASK_LABELS[task.status];
      if (!label || needs[task.id]?.length) return [];
      return [
        {
          id: task.id,
          taskId: task.id,
          title: task.title,
          projectName: projectName(task),
          detail: task.lastResultSummary ?? "",
          kind: "task",
          label,
          updatedAt: task.updatedAt,
        },
      ];
    });
    const newestFirst = (left: AttentionItem, right: AttentionItem) =>
      right.updatedAt.localeCompare(left.updatedAt);
    return [
      ...requests.sort(newestFirst),
      ...logins.sort(newestFirst),
      ...stopped.sort(newestFirst),
    ];
  }, [activeTasks, contexts, data.projects, data.tasks, needs, visibleTasks]);
  const bucketItems = {
    active: activeTasks,
    attention,
    review: reviewTasks,
    completed: completedTasks,
  };
  const answer = async (id: string, act: () => Promise<unknown>) => {
    setAnswering(id);
    setAnswerError(null);
    try {
      await act();
      data.refresh();
    } catch (caught) {
      setAnswerError(errorMessage(caught));
    } finally {
      setAnswering(null);
    }
  };

  const answerNeed = (taskId: string, item: NeedItem, action: string) =>
    void answer(`${taskId}:${item.id}`, () => api.answerNeed(taskId, item.id, { action }));

  useEffect(() => {
    if (!activeTasks.length) {
      setContexts(new Map());
      return;
    }
    let mounted = true;
    Promise.all(activeTasks.map((task) => api.taskSummary(task.id).catch(() => null))).then(
      (loaded) => {
        if (!mounted) return;
        const next = new Map<string, TaskSummary>();
        for (const context of loaded) if (context) next.set(context.task.id, context);
        setContexts(next);
      },
    );
    return () => {
      mounted = false;
    };
  }, [activeTasks]);

  const projectStats = useMemo(
    () =>
      data.projects
        .map((project) => {
          const tasks = visibleTasks.filter((task) => task.projectId === project.id);
          const open = tasks.filter((task) =>
            BUCKETS.some(
              (bucket) => bucket.id !== "completed" && taskMatchesBucket(task, bucket.id, needs),
            ),
          ).length;
          const completed = tasks.filter((task) =>
            taskMatchesBucket(task, "completed", needs),
          ).length;
          const lastActivity = tasks.reduce(
            (latest, task) => Math.max(latest, Date.parse(task.updatedAt)),
            0,
          );
          return { project, total: tasks.length, open, completed, lastActivity };
        })
        .sort((left, right) => right.lastActivity - left.lastActivity)
        .slice(0, 6),
    [data.projects, visibleTasks, needs],
  );

  const projectsSection = (
    <section className="dashboard-section dashboard-projects-section">
      <header className="dashboard-section-head">
        <div>
          <h2>
            <UiIcon name="folder" size={18} /> Recent projects
          </h2>
          <p>Your projects and their open work.</p>
        </div>
        <button type="button" className="link small" onClick={() => navigate({ name: "projects" })}>
          View all →
        </button>
      </header>
      {projectStats.length === 0 ? (
        <p className="dashboard-inline-empty">No projects imported yet.</p>
      ) : (
        <div className="dashboard-project-grid">
          {projectStats.map(({ project, total, open, completed }) => (
            <button
              type="button"
              className="dashboard-project-card"
              key={project.id}
              onClick={() => navigate({ name: "project", id: project.id })}
            >
              <span className="dashboard-project-icon">
                <UiIcon name="folder" size={19} />
              </span>
              <span className="dashboard-project-main">
                <span>
                  <strong>{project.name}</strong>
                  <span className="muted small">
                    {" "}
                    · {total} tasks · {open} open · {completed} done
                  </span>
                </span>
                <span className="dashboard-project-bar">
                  <span style={{ width: `${total ? (completed / total) * 100 : 0}%` }} />
                </span>
              </span>
              <UiIcon name="chevron" size={15} />
            </button>
          ))}
        </div>
      )}
    </section>
  );

  if (data.projects.length === 0) {
    return (
      <div className="stack dashboard-page">
        <PageHeader title="Dashboard" subtitle="Your coding workspace" />
        <Panel>
          <div className="stack">
            <h2>Welcome to Kith Crew</h2>
            <p>
              Start by creating or importing a project. Kith will use it to organize your coding
              tasks, agents, and worktrees.
            </p>
            <div className="row wrap">
              <button type="button" className="primary" onClick={() => setProjectMode("create")}>
                Create project
              </button>
              <button type="button" onClick={() => setProjectMode("import")}>
                Import existing
              </button>
            </div>
            <p className="muted">
              After creating a project, you'll be ready to launch your first task.
            </p>
          </div>
        </Panel>
        {projectMode ? (
          <ProjectModal
            initialMode={projectMode}
            onCancel={() => setProjectMode(null)}
            onCreated={(project) => {
              setProjectMode(null);
              data.refresh();
              navigate({ name: "project", id: project.id });
            }}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className="stack dashboard-page">
      <PageHeader
        title="Dashboard"
        subtitle="What your tasks are doing, and what needs you"
        actions={
          <select
            className="dashboard-period"
            value={periodDays}
            onChange={(event) => setPeriodDays(Number(event.target.value))}
            aria-label="Dashboard activity period"
          >
            <option value={7}>Last 7 days</option>
            <option value={14}>Last 14 days</option>
            <option value={30}>Last 30 days</option>
          </select>
        }
      />

      <div className="dashboard-metrics-band">
        {BUCKETS.map((bucket) => {
          const entries = bucketItems[bucket.id];
          const delta = bucketDelta(entries, periodDays);
          const deltaTone =
            bucket.id === "attention"
              ? delta > 0
                ? "negative"
                : delta < 0
                  ? "positive"
                  : "neutral"
              : delta > 0
                ? "positive"
                : delta < 0
                  ? "negative"
                  : "neutral";
          return (
            <button
              type="button"
              className={`dashboard-metric ${bucket.tone}`}
              key={bucket.id}
              onClick={() => {
                if (bucket.id === "attention") {
                  document
                    .getElementById("dashboard-attention")
                    ?.scrollIntoView({ block: "nearest" });
                } else {
                  navigate(tasksView([bucket.id]));
                }
              }}
            >
              <span className="dashboard-metric-icon">
                <UiIcon name={bucket.icon} size={16} />
              </span>
              <span className="dashboard-metric-body">
                <strong>{entries.length}</strong>
                <span className="dashboard-metric-label">{bucket.label}</span>
              </span>
              <span
                className={`dashboard-stat-delta ${deltaTone}`}
                title={`Entries in this section updated in the last ${periodDays} days vs the previous ${periodDays} days.`}
              >
                {delta > 0 ? `↑ +${delta}` : delta < 0 ? `↓ ${Math.abs(delta)}` : "→ 0"} vs prev{" "}
                {periodDays}d
              </span>
            </button>
          );
        })}
      </div>

      {answerError ? (
        <p role="alert" className="error-text small">
          {answerError}
        </p>
      ) : null}
      <div className="dashboard-action-layout">
        <section className="dashboard-section">
          <header className="dashboard-section-head">
            <div>
              <h2>
                <UiIcon name="play" size={18} /> In progress <span>{activeTasks.length}</span>
              </h2>
              <p>Running tasks, with what each one is waiting on.</p>
            </div>
            <button
              type="button"
              className="link small"
              onClick={() => navigate(tasksView(["active"]))}
            >
              View all →
            </button>
          </header>
          {activeTasks.length === 0 ? (
            <p className="dashboard-inline-empty">No tasks in progress.</p>
          ) : null}
          <div className="dashboard-active-grid">
            {activeTasks.slice(0, 5).map((task) => {
              const context = contexts.get(task.id);
              const steps = context?.lead?.workflow?.plan ?? [];
              const completed = steps.filter((step) => step.status === "completed").length;
              const running = steps.filter((step) => step.status === "running").length;
              const waiting = steps.length - completed - running;
              const phase = (context?.lead?.run.phase ?? task.status).replaceAll("_", " ");
              const open = () => navigate({ name: "task", id: task.id });
              const request = (needs[task.id] ?? []).find((item) => item.kind !== "review");
              const waits = context?.lead?.usageWaits ?? [];
              const queueReason = context?.lead?.queueReason ?? data.held[task.id];
              const healthLabel = request
                ? NEED_LABEL[request.kind]
                : waits.length
                  ? "Login used up"
                  : queueReason
                    ? "Waiting"
                    : null;
              return (
                <div className="dashboard-active-card" key={task.id}>
                  <span className="dashboard-active-icon">
                    <UiIcon name="play" size={18} />
                  </span>
                  <div className="dashboard-active-main">
                    <button type="button" className="attention-open" onClick={open}>
                      <span className="row spread">
                        <span className="dashboard-active-title">{task.title}</span>
                        <span className="dashboard-active-status">{phase}</span>
                      </span>
                      <span className="dashboard-active-meta">
                        {data.projects.find((project) => project.id === task.projectId)?.name ??
                          "Project"}{" "}
                        · {task.selection.runtime} / {task.selection.model ?? "runtime default"}
                      </span>
                      {steps.length > 0 ? (
                        <span className="dashboard-child-progress">
                          <span className="dashboard-child-bar">
                            <span
                              style={{
                                width: `${(completed / steps.length) * 100}%`,
                              }}
                            />
                          </span>
                          <span className="muted small">
                            {completed} of {steps.length} steps done · {running} running · {waiting}{" "}
                            waiting
                          </span>
                        </span>
                      ) : null}
                    </button>
                    {healthLabel ? (
                      <div className="dashboard-active-health">
                        <span
                          className={`attention-kind ${request ? "permission" : waits.length ? "login" : "waiting"}`}
                        >
                          {healthLabel}
                        </span>
                        {request ? (
                          <>
                            {`${request.who} · `}
                            {truncate(`${request.title} ${request.detail}`, 200)}
                            <NeedActions
                              item={request}
                              busy={answering === `${task.id}:${request.id}`}
                              onAnswer={(action) => answerNeed(task.id, request, action)}
                              onOpen={open}
                            />
                          </>
                        ) : waits.length ? (
                          <>
                            {waits
                              .map(
                                (wait) =>
                                  `${wait.who === "lead" ? "Lead" : `Step ${wait.stepNumber ?? "worker"}`} · ${wait.agent} waits for ${wait.login}`,
                              )
                              .join("; ")}
                            {" · "}
                            <button
                              type="button"
                              className="link"
                              onClick={() => {
                                if (attention.findIndex((item) => item.taskId === task.id) >= 4)
                                  setShowAllAttention(true);
                                document
                                  .getElementById("dashboard-attention")
                                  ?.scrollIntoView({ block: "nearest" });
                              }}
                            >
                              See Needs attention
                            </button>
                          </>
                        ) : (
                          queueReason?.replace(/^Waiting:\s*/, "")
                        )}
                      </div>
                    ) : null}
                  </div>
                  <span className="dashboard-action-time">{relativeTime(task.updatedAt)}</span>
                </div>
              );
            })}
          </div>
          {activeTasks.length > 5 ? (
            <button
              type="button"
              className="link small dashboard-more"
              onClick={() => navigate(tasksView(["active"]))}
            >
              +{activeTasks.length - 5} more →
            </button>
          ) : null}
        </section>
        <section className="dashboard-section dashboard-attention-section" id="dashboard-attention">
          <header className="dashboard-section-head">
            <div>
              <h2>
                <UiIcon name="warning" size={18} /> Needs attention <span>{attention.length}</span>
              </h2>
              <p>Permissions, used-up logins, and stopped tasks.</p>
            </div>
            {attention.length > 4 && !showAllAttention ? (
              <button
                type="button"
                className="link small"
                onClick={() => setShowAllAttention(true)}
              >
                View all →
              </button>
            ) : null}
          </header>
          {attention.length === 0 ? (
            <p className="dashboard-inline-empty">Nothing needs attention.</p>
          ) : null}
          <div className="dashboard-action-list">
            {(showAllAttention ? attention : attention.slice(0, 4)).map((item) => {
              const open = () => navigate({ name: "task", id: item.taskId });
              const detail = [item.projectName, item.detail].filter(Boolean).join(" · ");
              const tone = item.label === "Paused" ? "paused" : KIND_TONE[item.kind];
              const { need, waits } = item;
              return (
                <div className="dashboard-action-row attention" key={item.id}>
                  <span className="dashboard-action-icon">
                    <UiIcon name="warning" size={16} />
                  </span>
                  <div className="dashboard-action-main">
                    <button type="button" className="attention-open" onClick={open}>
                      <span className="dashboard-action-title">
                        <span className={`attention-kind ${tone}`}>{item.label}</span>
                        {item.title}
                      </span>
                      <span className="dashboard-action-detail" title={detail}>
                        {detail}
                      </span>
                    </button>
                    {need ? (
                      <NeedActions
                        item={need}
                        busy={answering === item.id}
                        onAnswer={(action) => answerNeed(item.taskId, need, action)}
                        onOpen={open}
                      />
                    ) : waits ? (
                      <span className="attention-actions">
                        <button
                          type="button"
                          className="primary"
                          disabled={answering !== null}
                          onClick={() =>
                            void answer(item.id, async () => {
                              const keys = new Set(waits.map((wait) => wait.accountKey));
                              for (const key of keys) await api.clearLoginHold(key);
                            })
                          }
                        >
                          Resume now
                        </button>
                        {waits.some((wait) => wait.who === "worker") ? (
                          <button type="button" onClick={open}>
                            Switch agents…
                          </button>
                        ) : null}
                        <button type="button" className="ghost" onClick={open}>
                          Open task →
                        </button>
                      </span>
                    ) : null}
                  </div>
                  <span className="dashboard-action-time">{relativeTime(item.updatedAt)}</span>
                  <UiIcon name="chevron" size={15} />
                </div>
              );
            })}
          </div>
          {attention.length > 4 ? (
            <button
              type="button"
              className="link small dashboard-more"
              onClick={() => setShowAllAttention(!showAllAttention)}
            >
              {showAllAttention ? "Show fewer" : `+${attention.length - 4} more →`}
            </button>
          ) : null}
        </section>
      </div>
      <div className="dashboard-action-layout">
        <section className="dashboard-section dashboard-review-section">
          <header className="dashboard-section-head">
            <div>
              <h2>
                <UiIcon name="eye" size={18} /> Awaiting review <span>{reviewTasks.length}</span>
              </h2>
              <p>Finished work waiting for your decision.</p>
            </div>
            <button
              type="button"
              className="link small"
              onClick={() => navigate(tasksView(["review"]))}
            >
              View all →
            </button>
          </header>
          {reviewTasks.length === 0 ? (
            <p className="dashboard-inline-empty">No tasks awaiting review.</p>
          ) : null}
          <div className="dashboard-action-list">
            {reviewTasks.slice(0, 5).map((task) => (
              <button
                type="button"
                className="dashboard-action-row review"
                key={task.id}
                onClick={() => navigate({ name: "task", id: task.id })}
              >
                <span className="dashboard-action-icon">
                  <UiIcon name="eye" size={16} />
                </span>
                <span className="dashboard-action-main">
                  <span className="dashboard-action-title">{task.title}</span>
                  <span className="dashboard-action-meta">
                    {data.projects.find((project) => project.id === task.projectId)?.name ??
                      "Project"}
                  </span>
                </span>
                <span className="dashboard-action-time">{relativeTime(task.updatedAt)}</span>
                <UiIcon name="chevron" size={15} />
              </button>
            ))}
          </div>
          {reviewTasks.length > 5 ? (
            <button
              type="button"
              className="link small dashboard-more"
              onClick={() => navigate(tasksView(["review"]))}
            >
              +{reviewTasks.length - 5} more →
            </button>
          ) : null}
        </section>
        {projectsSection}
      </div>
    </div>
  );
}
