import { useRef, useState } from "react";
import type { TaskPagesList } from "../api.js";
import { PagePreview } from "../pages/Pages.js";
import { PageView } from "../pages/PageView.js";
import type { PageProps } from "../types.js";
import { EmptyState } from "../ui.js";

/** A page to show in the task's Pages tab, from a Chat card or a step link. */
export interface TaskPageFocus {
  pageId: string;
  /** The version to show; null: the newest. */
  version: number | null;
  /** When it was asked for: opening the same page again picks it again. */
  at: number;
}

/**
 * The pages each plan step made ("❏ <title>" on the step), newest first, by step id. Pages the
 * lead made outside a step are not on any step (they are in the tab and the Chat).
 */
export function pagesByStep(
  list: TaskPagesList | null,
): ReadonlyMap<string, ReadonlyArray<{ pageId: string; title: string }>> {
  const byStep = new Map<string, Array<{ pageId: string; title: string }>>();
  for (const page of list?.made ?? []) {
    if (page.stepId === null) continue;
    const pages = byStep.get(page.stepId) ?? [];
    pages.push({ pageId: page.id, title: page.title });
    byStep.set(page.stepId, pages);
  }
  return byStep;
}

/** The Pages tab's count: the page the task started from and the pages it made; null for none. */
export function pagesTabBadge(list: TaskPagesList | null): number | null {
  if (!list) return null;
  return list.made.length + (list.startedFrom ? 1 : 0) || null;
}

/** "Made in step 3 · Evaluate the saved model"; null without a step, or one no longer planned. */
export function stepLabel(
  plan: ReadonlyArray<{ id: string; title: string }>,
  stepId: string | null,
): string | null {
  if (stepId === null) return null;
  const index = plan.findIndex((step) => step.id === stepId);
  return index === -1 ? null : `Made in step ${index + 1} · ${plan[index]!.title}`;
}

/** The list beside the page: the page the task started from, then the pages its agents made. */
export function TaskPagesListView({
  list,
  plan,
  selected,
  onSelect,
  onOpenPage,
}: {
  list: TaskPagesList;
  plan: ReadonlyArray<{ id: string; title: string }>;
  /** The page shown beside the list. */
  selected: string | null;
  onSelect(pageId: string): void;
  onOpenPage(pageId: string): void;
}) {
  const source = list.startedFrom;
  return (
    <div className="task-pages-list">
      {source ? (
        <div className={`task-pages-item${selected === source.pageId ? " on" : ""}`}>
          <span className="muted small">Started from</span>
          {source.deleted || source.title === null ? (
            <strong>Page v{source.version} (deleted since)</strong>
          ) : (
            <>
              <button
                type="button"
                className="task-pages-open"
                aria-pressed={selected === source.pageId}
                onClick={() => onSelect(source.pageId)}
              >
                <strong>{`${source.title} · v${source.version}`}</strong>
                <span className="muted small">The request this task started from</span>
              </button>
              <button
                type="button"
                className="link small"
                onClick={() => onOpenPage(source.pageId)}
              >
                Open page ↗
              </button>
            </>
          )}
        </div>
      ) : null}
      {list.made.map((page) => {
        const step = stepLabel(plan, page.stepId);
        return (
          <div className={`task-pages-item${selected === page.id ? " on" : ""}`} key={page.id}>
            <button
              type="button"
              className="task-pages-open"
              aria-pressed={selected === page.id}
              onClick={() => onSelect(page.id)}
            >
              <strong>
                {page.latestVersion ? `${page.title} · v${page.latestVersion}` : page.title}
              </strong>
              <span className="muted small task-pages-meta">
                {step ? <span>{step}</span> : null}
              </span>
              <PagePreview page={page} />
            </button>
          </div>
        );
      })}
      {list.made.length ? (
        <p className="callout small">
          Comments here go to <b>this task’s Chat</b>, with the part you selected attached. The lead
          (or the step’s agent) revises the page as a new version.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The task's Pages tab: the list, and the chosen page beside it in the page view's frame with
 * its version picker and comments. A page the task made sends comments to the task's Chat; the
 * page it started from is shown read-only (its own Chat is in Pages).
 */
export function TaskPagesTab({
  data,
  navigate,
  list,
  plan,
  revision,
  focus = null,
}: PageProps & {
  list: TaskPagesList | null;
  plan: ReadonlyArray<{ id: string; title: string }>;
  /** Changes when the task's pages may have changed: the shown page reads again. */
  revision: number;
  /** The page (and version) a Chat card or a step link opened; `at` tells two opens apart. */
  focus?: TaskPageFocus | null;
}) {
  const [picked, setPicked] = useState<string | null>(focus?.pageId ?? null);
  // A card or a step link opened a page: it is the one shown.
  const seenFocus = useRef(focus);
  if (focus !== seenFocus.current) {
    seenFocus.current = focus;
    if (focus) setPicked(focus.pageId);
  }
  if (!list) return <EmptyState>Loading pages…</EmptyState>;
  const source = list.startedFrom;
  const sourceShown = source && !source.deleted && source.title !== null ? source.pageId : null;
  const ids = [...list.made.map((page) => page.id), ...(sourceShown ? [sourceShown] : [])];
  if (!source && ids.length === 0) return <EmptyState>This task has not made a page.</EmptyState>;
  // The page picked while it is listed; else the newest page the task made, else its source.
  const selected = picked && ids.includes(picked) ? picked : (ids[0] ?? null);
  return (
    <div className="task-pages">
      <TaskPagesListView
        list={list}
        plan={plan}
        selected={selected}
        onSelect={setPicked}
        onOpenPage={(id) => navigate({ name: "page", id })}
      />
      <div className="task-pages-frame">
        {selected ? (
          <PageView
            key={selected}
            data={data}
            navigate={navigate}
            pageId={selected}
            embedded
            readOnly={selected === sourceShown}
            revision={revision}
            version={
              focus && focus.pageId === selected && focus.version !== null
                ? { n: focus.version, at: focus.at }
                : null
            }
          />
        ) : null}
      </div>
    </div>
  );
}
