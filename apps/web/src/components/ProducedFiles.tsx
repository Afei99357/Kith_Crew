import { useEffect, useState } from "react";
import {
  ApiError,
  api,
  errorMessage,
  type ProducedChoice,
  type ProducedList,
  type ProducedPlacement,
} from "../api.js";
import { bytes } from "../ui.js";

type File = ProducedList["files"][number];
const folderOf = (path: string) => (path.includes("/") ? path.split("/")[0]! : ".");

/**
 * The choice as Kith places it: a top folder by its path (less the files left out of it), or
 * its chosen files one by one when that is shorter. A folder of any size is one path.
 */
export function choiceOf(
  files: ReadonlyArray<Pick<File, "path" | "destination">>,
  chosen: ReadonlySet<string>,
): ProducedChoice {
  const choice: ProducedChoice = { paths: [], replace: [], skip: [] };
  const groups = new Map<string, Array<Pick<File, "path" | "destination">>>();
  for (const file of files)
    groups.set(folderOf(file.path), [...(groups.get(folderOf(file.path)) ?? []), file]);
  for (const [folder, group] of groups) {
    const placing = group.filter((file) => file.destination !== "same");
    const kept = placing.filter((file) => chosen.has(file.path));
    if (!kept.length) continue;
    const left = placing.filter((file) => !chosen.has(file.path));
    if (folder !== "." && left.length < kept.length) {
      choice.paths.push(folder);
      choice.skip.push(...left.map((file) => file.path));
    } else choice.paths.push(...kept.map((file) => file.path));
    choice.replace.push(
      ...kept.filter((file) => file.destination === "different").map((file) => file.path),
    );
  }
  return choice;
}

const TAG: Record<File["destination"], string> = {
  new: "new",
  same: "same as yours",
  different: "replaces your file",
  here: "in your project",
};

/**
 * Ticked when the list first shows. Before the merge: every new output, never a tool cache
 * (tools recreate those) and never a file that replaces yours. After the task is done: nothing,
 * so placing more is always the user's own pick.
 */
export function initialChosen(list: ProducedList, settled: boolean): Set<string> {
  if (settled) return new Set();
  return new Set(
    list.files
      .filter((file) => file.destination === "new" && file.cache === null)
      .map((file) => file.path),
  );
}

/** What a cleaned-up task's list says instead of its files. */
export function cleanedUpText(at: string | null): string {
  return at
    ? `The task's folder was cleaned up on ${new Date(at).toLocaleDateString()}; files not placed are gone.`
    : "The task's folder was cleaned up; files not placed are gone.";
}

/** The question before removing a folder that holds outputs never placed (from the 400's details). */
export function unplacedQuestion(details: Record<string, unknown> | undefined): string | null {
  if (details?.unplacedUnknown === true)
    return "Kith couldn't check for files never placed. Remove anyway?";
  const count = details?.unplacedProduced;
  if (typeof count !== "number" || count <= 0) return null;
  const size = typeof details?.unplacedBytes === "number" ? details.unplacedBytes : 0;
  return `${count} produced ${count === 1 ? "file was" : "files were"} never placed (${bytes(size)}). Remove anyway?`;
}

/**
 * Discard's line for produced files that never reached the project, or null when there are none.
 * `null` count: Kith couldn't check.
 */
export function unplacedLine(
  count: number | null | undefined,
  size: number | null | undefined,
): string | null {
  if (count === null) return "Kith couldn't check for files never placed";
  if (!count || count <= 0) return null;
  return `${count} produced ${count === 1 ? "file that was" : "files that were"} never placed (${bytes(size ?? 0)})`;
}

/**
 * Removes a task's folder (`remove(false)`); when Kith answers that produced files were never
 * placed, asks `confirm` and, on OK, removes it with them (`remove(true)`). Null when the user
 * keeps the folder; any other refusal is thrown to the caller.
 */
export async function askingAboutUnplaced<T>(
  remove: (removeUnplaced: boolean) => Promise<T>,
  confirm: (question: string) => boolean,
): Promise<T | null> {
  try {
    return await remove(false);
  } catch (error) {
    const question = error instanceof ApiError ? unplacedQuestion(error.details) : null;
    if (!question) throw error;
    if (!confirm(question)) return null;
    return await remove(true);
  }
}

/** Files by their group: outputs by top folder, caches by their cache folder; sorted. */
function grouped(files: File[], key: (file: File) => string): Array<[string, File[]]> {
  const map = new Map<string, File[]>();
  for (const file of files) map.set(key(file), [...(map.get(key(file)) ?? []), file]);
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * What the task made outside Git (reports, models, data), grouped by folder with sizes; tool
 * caches in their own closed group, unticked. In a worktree task the user picks what Merge
 * places into the project (the choice goes to `onChange`); once the task is done (`settled`),
 * placed files say so and the rest can be placed with Place selected while the folder is kept.
 * In a project-folder task the files are already there and only listed.
 */
export function ProducedFiles({
  taskId,
  refreshKey,
  onChange,
  placement,
  settled = false,
}: {
  taskId: string;
  refreshKey: unknown;
  onChange?: (choice: ProducedChoice) => void;
  /** What Merge's placement did: files that didn't arrive are shown, to place again. */
  placement?: ProducedPlacement | null;
  /** The task is done (merged, kept, already satisfied): no later Merge places anything. */
  settled?: boolean;
}) {
  const [retried, setRetried] = useState<ProducedPlacement | null>(null);
  const [placing, setPlacing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  // The list couldn't be read again (after placing, or when the task changed): it may be old.
  const [stale, setStale] = useState(false);
  const lastPlacement = retried ?? placement ?? null;
  const [list, setList] = useState<ProducedList | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<Set<string>>(new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetched when the task changes.
  useEffect(() => {
    let live = true;
    api
      .produced(taskId)
      .then((next) => {
        if (!live) return;
        setList(next);
        setChosen(initialChosen(next, settled));
        setStale(false);
      })
      .catch(() => {
        if (live) setStale(true);
      });
    return () => {
      live = false;
    };
  }, [taskId, refreshKey, settled, reload]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reports the choice when it changes.
  useEffect(() => {
    if (list?.kind !== "worktree" || settled) return;
    onChange?.(choiceOf(list.files, chosen));
  }, [chosen, list]);
  if (!list) return null;
  const place = async (choice: ProducedChoice, refetch: boolean) => {
    setPlacing(true);
    setError(null);
    try {
      setRetried(await api.placeProduced(taskId, choice));
      if (refetch) {
        // Cleared now, not when the list comes back: a quick second click can't place it again.
        setChosen(new Set());
        setReload((count) => count + 1);
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPlacing(false);
    }
  };
  return (
    <ProducedFilesView
      list={list}
      settled={settled}
      chosen={chosen}
      open={open}
      placing={placing}
      lastPlacement={lastPlacement}
      error={error}
      stale={stale}
      onToggle={(paths, on) =>
        setChosen((current) => {
          const next = new Set(current);
          for (const path of paths) {
            if (on) next.add(path);
            else next.delete(path);
          }
          return next;
        })
      }
      onOpen={(folder) =>
        setOpen((current) => {
          const next = new Set(current);
          if (next.has(folder)) next.delete(folder);
          else next.add(folder);
          return next;
        })
      }
      // Only what didn't arrive, each by its path.
      onPlaceAgain={() =>
        void place(
          {
            paths: (lastPlacement?.failed ?? []).map((entry) => entry.path),
            replace: choiceOf(list.files, chosen).replace,
            skip: [],
          },
          settled,
        )
      }
      onPlaceSelected={() => void place(choiceOf(list.files, chosen), true)}
    />
  );
}

/** The Files produced section for a list and a choice (no fetching: see `ProducedFiles`). */
export function ProducedFilesView({
  list,
  settled,
  chosen,
  open,
  placing,
  lastPlacement,
  error = null,
  stale = false,
  onToggle,
  onOpen,
  onPlaceAgain,
  onPlaceSelected,
}: {
  list: ProducedList;
  settled: boolean;
  chosen: ReadonlySet<string>;
  open: ReadonlySet<string>;
  placing: boolean;
  lastPlacement: ProducedPlacement | null;
  /** A placement that failed as a whole (the request itself). */
  error?: string | null;
  /** The list couldn't be read again, so it may be out of date. */
  stale?: boolean;
  onToggle(paths: string[], on: boolean): void;
  onOpen(folder: string): void;
  onPlaceAgain(): void;
  onPlaceSelected(): void;
}) {
  if (list.cleanedUp)
    return (
      <section className="plan-card produced-files" aria-label="Files produced">
        <span className="plan-label">Files produced</span>
        <p className="muted small">{cleanedUpText(list.cleanedUpAt)}</p>
      </section>
    );
  const notCarried = list.notCarried;
  const failed = lastPlacement?.failed ?? [];
  if (!list.files.length && !notCarried.length && !failed.length) return null;
  const editable = list.kind === "worktree";
  // After the task is done, a file already in your project is placed; only the rest can be ticked.
  const placed = (file: File) => settled && file.destination === "same";
  const total = list.files.reduce((sum, file) => sum + file.size, 0);
  const outputs = grouped(
    list.files.filter((file) => file.cache === null),
    (file) => folderOf(file.path),
  );
  const cacheFiles = list.files.filter((file) => file.cache !== null);
  const caches = grouped(cacheFiles, (file) => file.cache!);
  const tag = (file: File) => (placed(file) ? "placed ✓" : TAG[file.destination]);
  const group = (key: string, folder: string, files: File[]) => {
    const size = files.reduce((sum, file) => sum + file.size, 0);
    const tickable = settled ? files.filter((file) => !placed(file)) : files;
    const picked = tickable.filter((file) => chosen.has(file.path)).length;
    const expanded = open.has(key) || files.length === 1;
    return (
      <div className="produced-group" key={key}>
        <div className="produced-row">
          {editable && tickable.length ? (
            <input
              type="checkbox"
              aria-label={`Keep ${files.length === 1 ? files[0]!.path : folder}`}
              checked={picked === tickable.length}
              ref={(box) => {
                if (box) box.indeterminate = picked > 0 && picked < tickable.length;
              }}
              onChange={(event) =>
                onToggle(
                  tickable.map((file) => file.path),
                  event.target.checked,
                )
              }
            />
          ) : (
            <span />
          )}
          <button
            type="button"
            className="link produced-folder"
            aria-expanded={files.length > 1 ? expanded : undefined}
            onClick={() => onOpen(key)}
          >
            {files.length === 1 ? files[0]!.path : `${folder}/`}
          </button>
          <span className="muted small">
            {files.length > 1 ? `${files.length} files · ` : ""}
            {bytes(size)}
            {files.length === 1 ? ` · ${tag(files[0]!)}` : ""}
          </span>
        </div>
        {expanded && files.length > 1
          ? files.slice(0, 200).map((file) => (
              <div className="produced-row produced-file" key={file.path}>
                {editable && !placed(file) ? (
                  <input
                    type="checkbox"
                    aria-label={`Keep ${file.path}`}
                    checked={chosen.has(file.path)}
                    disabled={file.destination === "same"}
                    onChange={(event) => onToggle([file.path], event.target.checked)}
                  />
                ) : (
                  <span />
                )}
                <code>{file.path}</code>
                <span className="muted small">
                  {bytes(file.size)} ·{" "}
                  <span className={file.destination === "different" ? "warn-text" : undefined}>
                    {tag(file)}
                  </span>
                </span>
              </div>
            ))
          : null}
      </div>
    );
  };
  return (
    <section className="plan-card produced-files" aria-label="Files produced">
      <div className="row spread wrap">
        <span className="plan-label">
          Files produced · {list.files.length} · {bytes(total)}
        </span>
        <span className="muted small">
          {!editable
            ? "Made outside Git, already in your project folder."
            : settled
              ? "Made outside Git. Tick more and place them while the task's folder is kept."
              : "Made outside Git (reports, models, data). Merge places the ticked ones into your project."}
        </span>
      </div>
      {notCarried.length ? (
        <div className="produced-problem" role="alert">
          <strong className="warn-text">
            {notCarried[0]!.path === "."
              ? "Some files a step made haven't reached this task yet."
              : `${notCarried.length} ${notCarried.length === 1 ? "file a step made hasn't" : "files steps made haven't"} reached this task yet.`}
          </strong>{" "}
          They're kept in the worker's folder, and Kith tries again each time this review opens.
          <ul>
            {notCarried.slice(0, 10).map((entry) => (
              <li key={`${entry.folder}:${entry.path}`}>
                <code>{entry.path === "." ? entry.folder : `${entry.folder}/${entry.path}`}</code>
                <span className="muted small"> · {entry.reason}</span>
              </li>
            ))}
          </ul>
          {notCarried.length > 10 ? (
            <span className="muted small">and {notCarried.length - 10} more</span>
          ) : null}
        </div>
      ) : null}
      {stale ? (
        <p className="muted small warn-text" role="status">
          Couldn't read the list again; it may be out of date.
        </p>
      ) : null}
      {error ? (
        <p className="produced-problem warn-text" role="alert">
          {error}
        </p>
      ) : null}
      {failed.length ? (
        <div className="produced-problem" role="alert">
          <strong className="warn-text">
            {failed.length === 1 ? "1 file" : `${failed.length} files`} didn't reach your project.
          </strong>{" "}
          The task still has {failed.length === 1 ? "it" : "them"}.
          <ul>
            {failed.slice(0, 10).map((entry) => (
              <li key={entry.path}>
                <code>{entry.path}</code>
                <span className="muted small"> · {entry.reason}</span>
              </li>
            ))}
          </ul>
          <button type="button" disabled={placing} onClick={onPlaceAgain}>
            {placing ? "Placing…" : "Place them again"}
          </button>
        </div>
      ) : lastPlacement?.placed.length ? (
        <p className="muted small" role="status">
          {lastPlacement.placed.length} {lastPlacement.placed.length === 1 ? "file" : "files"}{" "}
          placed into your project.
        </p>
      ) : null}
      {outputs.map(([folder, files]) => group(folder, folder, files))}
      {caches.length ? (
        <details className="produced-caches">
          <summary className="muted small">
            Caches — tools recreate these; not placed unless you tick them · {cacheFiles.length}{" "}
            {cacheFiles.length === 1 ? "file" : "files"} ·{" "}
            {bytes(cacheFiles.reduce((sum, file) => sum + file.size, 0))}
          </summary>
          {caches.map(([folder, files]) => group(`cache:${folder}`, folder, files))}
        </details>
      ) : null}
      {editable && settled ? (
        <div className="row">
          <button type="button" disabled={!chosen.size || placing} onClick={onPlaceSelected}>
            Place selected
          </button>
        </div>
      ) : null}
    </section>
  );
}
