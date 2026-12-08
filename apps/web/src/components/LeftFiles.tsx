import type { ChangeFile } from "@kith/contracts";

/** What a left-out file or folder is, in a few words. */
function measure(file: ChangeFile): string {
  if (file.path.endsWith("/")) return "folder";
  if (file.binary) return "binary";
  return file.additions === null ? "" : `${file.additions} line${file.additions === 1 ? "" : "s"}`;
}

/**
 * New files in the task's folder that no step committed (design 2026-12-06): shown under the
 * changes, never merged. Include commits one into the task's branch.
 */
export function LeftFiles({
  files,
  canInclude,
  including,
  onInclude,
}: {
  files: readonly ChangeFile[];
  canInclude: boolean;
  /** The path being included now, if any. */
  including: string | null;
  onInclude(path: string): void;
}) {
  if (!files.length) return null;
  return (
    <section className="plan-card produced-files" aria-label="Left in the task's folder">
      <span className="plan-label">Left in the task's folder, not merged</span>
      <p className="muted small">
        No agent committed these, so they are not part of the change. Include one if it belongs to
        the work; caches and generated files can stay out.
      </p>
      {files.slice(0, 200).map((file) => (
        <div className="produced-row" key={file.path}>
          <span />
          <code className="produced-folder">{file.path}</code>
          <span className="muted small">
            {measure(file)}
            {canInclude ? (
              <>
                {measure(file) ? " · " : ""}
                <button
                  type="button"
                  className="link small"
                  aria-label={`Include ${file.path}`}
                  disabled={including !== null}
                  onClick={() => onInclude(file.path)}
                >
                  {including === file.path ? "Including…" : "Include"}
                </button>
              </>
            ) : null}
          </span>
        </div>
      ))}
      {files.length > 200 ? <p className="muted small">and {files.length - 200} more</p> : null}
    </section>
  );
}
