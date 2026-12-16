import type {
  ChangeFile,
  CommitDetail,
  CommitEntry,
  DiffFilePatch,
  TaskChangeSet,
  WorktreeFileContent,
  WorktreeFileEntry,
  WorktreeFileListing,
} from "@kith/contracts";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "../api.js";
import { bytes, EmptyState, ErrorText } from "../ui.js";
import { UiIcon } from "./Icons.js";

function fileLanguage(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (["md", "markdown"].includes(ext)) return "markdown";
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs"].includes(ext)) return "javascript";
  if (ext === "py") return "python";
  if (["json", "jsonc"].includes(ext)) return "json";
  if (["sh", "bash", "zsh"].includes(ext)) return "shell";
  return "text";
}

function tokens(line: string, path: string): ReactNode[] {
  const language = fileLanguage(path);
  if (language === "markdown" && /^\s*#{1,6}\s/.test(line)) {
    return [
      <span className="tok-heading" key="heading">
        {line}
      </span>,
    ];
  }
  const pattern =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*$|#.*$|\b(?:const|let|var|function|return|if|else|for|while|class|def|import|from|export|async|await|try|catch|new|this|self|public|private|True|False|None|true|false|null)\b|\b\d+(?:\.\d+)?\b)/g;
  const result: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null = pattern.exec(line);
  let index = 0;
  while (match !== null) {
    if (match.index > last) result.push(line.slice(last, match.index));
    const value = match[0];
    const className = value.startsWith("//")
      ? "tok-comment"
      : value.startsWith("#")
        ? "tok-comment"
        : value.startsWith('"') || value.startsWith("'") || value.startsWith("`")
          ? "tok-string"
          : /^\d/.test(value)
            ? "tok-number"
            : "tok-keyword";
    result.push(
      <span className={className} key={`${index}-${match.index}`}>
        {value}
      </span>,
    );
    last = match.index + value.length;
    index += 1;
    match = pattern.exec(line);
  }
  if (last < line.length) result.push(line.slice(last));
  return result;
}

interface DiffLine {
  type: "context" | "add" | "del" | "meta";
  text: string;
  oldNumber: number | null;
  newNumber: number | null;
}

interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

function parsePatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldNumber = 0;
  let newNumber = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git")) {
      current = null;
      continue;
    }
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (match) {
      oldNumber = Number(match[1]);
      newNumber = Number(match[2]);
      current = { header: line, lines: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("\\ No newline")) continue;
    if (line.startsWith("+")) {
      current.lines.push({ type: "add", text: line.slice(1), oldNumber: null, newNumber });
      newNumber += 1;
    } else if (line.startsWith("-")) {
      current.lines.push({ type: "del", text: line.slice(1), oldNumber, newNumber: null });
      oldNumber += 1;
    } else if (line.startsWith(" ")) {
      current.lines.push({
        type: "context",
        text: line.slice(1),
        oldNumber,
        newNumber,
      });
      oldNumber += 1;
      newNumber += 1;
    }
  }
  return hunks;
}

export function DiffViewer({
  patch,
  path,
  split,
}: {
  patch: string;
  path: string;
  split: boolean;
}) {
  const hunks = useMemo(() => parsePatch(patch), [patch]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  if (!patch.trim()) return <EmptyState>No text diff available.</EmptyState>;
  if (hunks.length === 0) {
    return <pre className="code-block diff-raw">{patch}</pre>;
  }
  return (
    <div className={`diff-viewer ${split ? "split" : "unified"}`}>
      {hunks.map((hunk, hunkIndex) => {
        const key = `${hunkIndex}:${hunk.header}`;
        const isCollapsed = collapsed.has(key);
        const left = hunk.lines.filter((line) => line.type !== "add");
        const right = hunk.lines.filter((line) => line.type !== "del");
        return (
          <div className={`diff-hunk ${isCollapsed ? "collapsed" : ""}`} key={key}>
            <button
              type="button"
              className="diff-hunk-head"
              onClick={() =>
                setCollapsed((current) => {
                  const next = new Set(current);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })
              }
            >
              <UiIcon name="chevron" size={13} />
              <code>{hunk.header}</code>
            </button>
            {!isCollapsed ? (
              split ? (
                <div className="diff-split-body">
                  {Array.from({ length: Math.max(left.length, right.length) }, (_, index) => {
                    const oldLine = left[index];
                    const newLine = right[index];
                    return (
                      // biome-ignore lint/suspicious/noArrayIndexKey: split rows are positional pairs
                      <div className="diff-split-row" key={`${key}:${index}`}>
                        <DiffCodeLine line={oldLine} path={path} side="old" />
                        <DiffCodeLine line={newLine} path={path} side="new" />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="diff-lines">
                  {hunk.lines.map((line) => (
                    <DiffCodeLine
                      line={line}
                      path={path}
                      side="unified"
                      key={`${key}:${line.type}:${line.oldNumber}:${line.newNumber}:${line.text.slice(0, 24)}`}
                    />
                  ))}
                </div>
              )
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function DiffCodeLine({
  line,
  path,
  side,
}: {
  line: DiffLine | undefined;
  path: string;
  side: "old" | "new" | "unified";
}) {
  if (!line) {
    return (
      <div className="diff-line diff-line-empty">
        <span className="diff-no" />
        <span className="diff-no" />
        <span className="diff-sign" />
        <code />
      </div>
    );
  }
  const showOld = side === "new" ? false : line.oldNumber !== null;
  const showNew = side === "old" ? false : line.newNumber !== null;
  return (
    <div className={`diff-line ${line.type}`}>
      <span className="diff-no">{showOld ? line.oldNumber : ""}</span>
      <span className="diff-no">{showNew ? line.newNumber : ""}</span>
      <span className="diff-sign">
        {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
      </span>
      <code>{tokens(line.text, path)}</code>
    </div>
  );
}

function ChangedFileMeta({ file }: { file: ChangeFile | DiffFilePatch }) {
  return (
    <span className="change-meta">
      <span className="additions">+{file.additions ?? (file.binary ? "bin" : 0)}</span>
      <span className="deletions">−{file.deletions ?? 0}</span>
    </span>
  );
}

export function ChangesPanel({
  taskId,
  changeSet,
  onOpenFile,
  filesAvailable = true,
}: {
  taskId: string;
  changeSet: TaskChangeSet | null;
  onOpenFile: (path: string) => void;
  filesAvailable?: boolean;
}) {
  const files = changeSet?.files ?? [];
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [patch, setPatch] = useState<DiffFilePatch | null>(null);
  const [query, setQuery] = useState("");
  const [split, setSplit] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedPath((current) =>
      current && files.some((file) => file.path === current) ? current : (files[0]?.path ?? null),
    );
  }, [files]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh the selected patch when live or saved diff evidence changes
  useEffect(() => {
    if (!selectedPath) {
      setPatch(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    api
      .diffFile(taskId, selectedPath)
      .then((result) => {
        if (active) setPatch(result);
      })
      .catch((caught) => {
        if (active) setError(errorMessage(caught));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedPath, taskId, changeSet?.headSha, changeSet?.patch]);

  const visible = files.filter((file) =>
    `${file.path} ${file.oldPath ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const additions = files.reduce((total, file) => total + (file.additions ?? 0), 0);
  const deletions = files.reduce((total, file) => total + (file.deletions ?? 0), 0);

  return (
    <section className="inspection-panel changes-panel">
      <header className="inspection-head">
        <div className="row">
          <span className="inspection-icon">
            <UiIcon name="code" size={22} />
          </span>
          <div>
            <h2>Changes</h2>
            <p className="muted small">Review all modifications made by this task.</p>
          </div>
        </div>
        <div className="change-total">
          <strong>{files.length} files changed</strong>
          <span className="additions">+{additions}</span>
          <span className="deletions">−{deletions}</span>
        </div>
      </header>
      {changeSet?.warnings.map((warning) => (
        <p className="warn-text" key={warning}>
          {warning}
        </p>
      ))}
      <div className="inspection-toolbar">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Filter changed files…"
          aria-label="Filter changed files"
        />
        <div className="segmented">
          <button type="button" className={!split ? "active" : ""} onClick={() => setSplit(false)}>
            Unified
          </button>
          <button type="button" className={split ? "active" : ""} onClick={() => setSplit(true)}>
            Split
          </button>
        </div>
      </div>
      <ErrorText error={error} />
      <div className="inspection-split">
        <aside className="change-file-list">
          <p className="eyebrow">Changed files ({files.length})</p>
          {visible.length === 0 ? (
            <EmptyState>No files match.</EmptyState>
          ) : (
            visible.map((file) => (
              <button
                type="button"
                key={`${file.status}:${file.path}`}
                className={`change-file ${selectedPath === file.path ? "selected" : ""}`}
                onClick={() => setSelectedPath(file.path)}
              >
                <span>
                  <strong>{file.path.split("/").at(-1)}</strong>
                  <small className="muted">{file.path}</small>
                </span>
                <ChangedFileMeta file={file} />
              </button>
            ))
          )}
        </aside>
        <div className="change-diff-pane">
          {patch ? (
            <>
              <div className="change-diff-head">
                <div>
                  <strong>{patch.path}</strong>
                  <p className="muted small">
                    {patch.status}
                    {patch.oldPath ? ` from ${patch.oldPath}` : ""}
                  </p>
                </div>
                <div className="row">
                  <ChangedFileMeta file={patch} />
                  <button
                    type="button"
                    className="ghost icon-button"
                    title={filesAvailable ? "Open in Files" : "Working files are unavailable"}
                    aria-label="Open in Files"
                    disabled={!filesAvailable}
                    onClick={() => onOpenFile(patch.path)}
                  >
                    <UiIcon name="open" size={15} />
                  </button>
                </div>
              </div>
              {patch.binary ? (
                <EmptyState>Binary file — no text diff available.</EmptyState>
              ) : loading ? (
                <EmptyState>Loading diff…</EmptyState>
              ) : (
                <DiffViewer patch={patch.patch} path={patch.path} split={split} />
              )}
            </>
          ) : loading ? (
            <EmptyState>Loading diff…</EmptyState>
          ) : (
            <EmptyState>Select a changed file.</EmptyState>
          )}
        </div>
      </div>
    </section>
  );
}

export function CommitsPanel({ taskId, commits }: { taskId: string; commits: CommitEntry[] }) {
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedSha((current) =>
      current && commits.some((commit) => commit.sha === current)
        ? current
        : (commits[0]?.sha ?? null),
    );
  }, [commits]);

  useEffect(() => {
    if (!selectedSha) {
      setDetail(null);
      return;
    }
    let active = true;
    api
      .commitDetail(taskId, selectedSha)
      .then((result) => {
        if (active) setDetail(result);
      })
      .catch((caught) => {
        if (active) setError(errorMessage(caught));
      });
    return () => {
      active = false;
    };
  }, [selectedSha, taskId]);

  return (
    <section className="inspection-panel commits-panel">
      <header className="inspection-head">
        <div className="row">
          <span className="inspection-icon">
            <UiIcon name="worktree" size={22} />
          </span>
          <div>
            <h2>Commits</h2>
            <p className="muted small">Task commit history for this branch.</p>
          </div>
        </div>
      </header>
      <ErrorText error={error} />
      {commits.length === 0 ? (
        <EmptyState>No commits have been created for this task yet.</EmptyState>
      ) : (
        <div className="inspection-split">
          <aside className="commit-list">
            <p className="eyebrow">Task commits ({commits.length})</p>
            {commits.map((commit, index) => (
              <button
                type="button"
                key={commit.sha}
                className={`commit-item ${selectedSha === commit.sha ? "selected" : ""}`}
                onClick={() => setSelectedSha(commit.sha)}
              >
                <span className="row spread">
                  <strong>{commit.subject || "(no subject)"}</strong>
                  {index === 0 ? <span className="badge badge-info">Latest</span> : null}
                </span>
                <code>{commit.sha.slice(0, 10)}</code>
                <span className="muted small">
                  {commit.author} · {new Date(commit.committedAt).toLocaleString()}
                </span>
              </button>
            ))}
          </aside>
          <div className="commit-detail">
            {detail ? (
              <>
                <div className="commit-detail-head">
                  <div>
                    <h3>{detail.subject || "(no subject)"}</h3>
                    <div className="row wrap muted small">
                      <code>{detail.sha.slice(0, 10)}</code>
                      <span>{detail.author}</span>
                      <span>{new Date(detail.committedAt).toLocaleString()}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => void navigator.clipboard.writeText(detail.sha)}
                  >
                    <UiIcon name="copy" size={14} />
                    Copy SHA
                  </button>
                </div>
                <div className="change-total">
                  <strong>{detail.files.length} file(s) changed</strong>
                  <span className="additions">+{detail.additions}</span>
                  <span className="deletions">−{detail.deletions}</span>
                </div>
                {detail.body ? <pre className="commit-body">{detail.body}</pre> : null}
                <p className="eyebrow">Changed files in this commit</p>
                <div className="commit-files">
                  {detail.files.map((file) => (
                    <div className="commit-file" key={`${file.status}:${file.path}`}>
                      <span className="row">
                        <UiIcon name="file" size={15} />
                        {file.path}
                      </span>
                      <span className="row">
                        <span className="badge badge-muted">{file.status}</span>
                        <ChangedFileMeta file={file} />
                      </span>
                    </div>
                  ))}
                </div>
                <p className="eyebrow">Commit diff</p>
                <DiffViewer patch={detail.patch} path={detail.files[0]?.path ?? ""} split={false} />
              </>
            ) : (
              <EmptyState>Select a commit.</EmptyState>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function FilesPanel({
  taskId,
  initialPath,
  inFolder = false,
}: {
  taskId: string;
  initialPath: string | null;
  /** The task works in the project folder: these are its files, not a worktree's. */
  inFolder?: boolean;
}) {
  const [root, setRoot] = useState<WorktreeFileListing | null>(null);
  const [children, setChildren] = useState<Record<string, WorktreeFileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [content, setContent] = useState<WorktreeFileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadDirectory = useCallback(
    async (path: string) => {
      try {
        const listing = await api.taskFiles(taskId, path);
        if (path === "") setRoot(listing);
        else setChildren((current) => ({ ...current, [path]: listing.entries }));
        setError(null);
        return listing;
      } catch (caught) {
        setError(errorMessage(caught));
        return null;
      }
    },
    [taskId],
  );

  useEffect(() => {
    setRoot(null);
    setChildren({});
    setExpanded(new Set());
    setSelectedPath(null);
    setContent(null);
    void loadDirectory("");
  }, [loadDirectory]);

  useEffect(() => {
    if (!initialPath) return;
    setSelectedPath(initialPath);
  }, [initialPath]);

  useEffect(() => {
    if (!selectedPath) {
      setContent(null);
      return;
    }
    let active = true;
    setLoading(true);
    api
      .taskFileContent(taskId, selectedPath)
      .then((result) => {
        if (active) {
          setContent(result);
          setError(null);
        }
      })
      .catch((caught) => {
        if (active) {
          setContent(null);
          setError(errorMessage(caught));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedPath, taskId]);

  const toggle = async (path: string) => {
    const next = new Set(expanded);
    if (next.has(path)) next.delete(path);
    else {
      next.add(path);
      if (!children[path]) await loadDirectory(path);
    }
    setExpanded(next);
  };

  const renderEntries = (entries: WorktreeFileEntry[], depth = 0): ReactNode =>
    entries.map((entry) => (
      <div key={entry.path}>
        <button
          type="button"
          className={`file-tree-row ${selectedPath === entry.path ? "selected" : ""}`}
          style={{ paddingLeft: `${10 + depth * 14}px` }}
          onClick={() =>
            entry.type === "directory" ? void toggle(entry.path) : setSelectedPath(entry.path)
          }
        >
          {entry.type === "directory" ? (
            <UiIcon
              name="chevron"
              size={12}
              className={expanded.has(entry.path) ? "expanded" : ""}
            />
          ) : (
            <span className="file-tree-spacer" />
          )}
          <UiIcon name={entry.type === "directory" ? "folder" : "file"} size={15} />
          <span>{entry.name}</span>
        </button>
        {entry.type === "directory" && expanded.has(entry.path) && children[entry.path]
          ? renderEntries(children[entry.path]!, depth + 1)
          : null}
      </div>
    ));

  const lines = content?.content.split("\n") ?? [];
  return (
    <section className="inspection-panel files-panel">
      <header className="inspection-head">
        <div className="row">
          <span className="inspection-icon">
            <UiIcon name="folder" size={22} />
          </span>
          <div>
            <h2>Files</h2>
            <p className="muted small">
              {inFolder
                ? "Browse your project folder (read-only)."
                : "Browse the task worktree and review file contents (read-only)."}
            </p>
          </div>
        </div>
        <button type="button" className="ghost small" onClick={() => void loadDirectory("")}>
          <UiIcon name="refresh" size={14} />
          Refresh
        </button>
      </header>
      <ErrorText error={error} onDismiss={() => setError(null)} />
      <div className="inspection-split files-split">
        <aside className="file-tree">
          {root ? (
            renderEntries(root.entries)
          ) : (
            <EmptyState>
              {inFolder ? "Loading the folder's files…" : "Loading worktree files…"}
            </EmptyState>
          )}
        </aside>
        <div className="file-content-pane">
          {content ? (
            <>
              <div className="file-content-head">
                <div>
                  <h3>{content.path.split("/").at(-1)}</h3>
                  <p className="muted small">
                    {bytes(content.size)}
                    {content.encoding === "binary" ||
                    /\.(pdf|png|jpe?g|gif|webp)$/i.test(content.path)
                      ? ""
                      : ` · ${lines.length} lines`}
                  </p>
                </div>
                <div className="row wrap">
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() =>
                      window.open(api.taskFileRawUrl(taskId, content.path), "_blank", "noreferrer")
                    }
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    title={content.absolutePath}
                    onClick={() =>
                      void navigator.clipboard.writeText(content.absolutePath || content.path)
                    }
                  >
                    <UiIcon name="copy" size={14} />
                    Copy full path
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    title={
                      inFolder
                        ? "The path inside your project folder"
                        : "The path inside the task's worktree"
                    }
                    onClick={() => void navigator.clipboard.writeText(content.path)}
                  >
                    Copy short path
                  </button>
                </div>
              </div>
              {/\.pdf$/i.test(content.path) ? (
                <iframe
                  className="file-preview-frame"
                  title={content.path}
                  src={api.taskFileRawUrl(taskId, content.path)}
                />
              ) : /\.(png|jpe?g|gif|webp)$/i.test(content.path) ? (
                <div className="file-preview-image">
                  <img alt={content.path} src={api.taskFileRawUrl(taskId, content.path)} />
                </div>
              ) : content.encoding === "binary" ? (
                <EmptyState>No preview for this file type. Use Open to download it.</EmptyState>
              ) : (
                <div className="file-code-scroll">
                  <div className="file-code">
                    {lines.map((line, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: source lines are positional
                      <div className="file-code-line" key={`${index}-${line.slice(0, 20)}`}>
                        <span className="file-line-number">{index + 1}</span>
                        <code>{tokens(line, content.path)}</code>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {content.truncated ? (
                <p className="warn-text small">File preview was truncated at 1 MB.</p>
              ) : null}
            </>
          ) : loading ? (
            <EmptyState>Loading file…</EmptyState>
          ) : (
            <EmptyState>Choose a file from the tree to view its contents.</EmptyState>
          )}
        </div>
      </div>
    </section>
  );
}
