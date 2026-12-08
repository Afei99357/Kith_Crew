import type { MergeConflict } from "@kith/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { api, type BaseUpdate } from "../api.js";
import { plural } from "../readable.js";

/**
 * Each place where the branch and this task edited the same lines, folded by file: what each
 * side had, and after the conflicts are resolved, the file as it is now.
 */
export function ConflictRegions({
  conflicts,
  incomingLabel,
  files,
}: {
  conflicts: MergeConflict[];
  incomingLabel: string;
  files?: BaseUpdate["files"];
}) {
  return (
    <div className="stack">
      {conflicts.map((conflict) => {
        const now = files?.find((file) => file.path === conflict.path);
        return (
          <details key={conflict.path} className="conflict-file">
            <summary className="small">
              <code>{conflict.path}</code> · {plural(conflict.regions.length, "place")}
            </summary>
            {conflict.regions.map((region) => (
              <div key={region.line} className="conflict-place">
                <div className="conflict-columns">
                  <div>
                    <span className="muted small">{incomingLabel} had</span>
                    <pre>{region.incoming || "(nothing here)"}</pre>
                  </div>
                  <div>
                    <span className="muted small">This task had</span>
                    <pre>{region.task || "(nothing here)"}</pre>
                  </div>
                </div>
              </div>
            ))}
            {now ? (
              <details className="conflict-now">
                <summary className="small">The file now</summary>
                <pre>{now.now || "(the file was removed)"}</pre>
              </details>
            ) : null}
          </details>
        );
      })}
    </div>
  );
}

/**
 * Shown in the review after conflicts were resolved: what Kith knows for certain, and what
 * the agent says it did. Kith does not judge whether both sides' intent survived; you do.
 */
export function BaseUpdateSummary({ taskId, version }: { taskId: string; version: string }) {
  const [data, setData] = useState<BaseUpdate | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: version is the refresh trigger
  useEffect(() => {
    api
      .baseUpdate(taskId)
      .then(setData)
      .catch(() => setData(null));
  }, [taskId, version]);
  if (!data) return null;
  const { update, facts, explanation, files } = data;
  const branch = update.destination;
  if (!update.conflicts.length)
    return (
      <section className="base-update" aria-label="Update">
        <strong>✓ Brought in the latest {branch}</strong>
        <p className="muted small">
          It merged in without conflicts, and Kith's checks ran again on the combined code.
        </p>
        <Incoming update={update} />
      </section>
    );
  const places = update.conflicts.reduce((sum, conflict) => sum + conflict.regions.length, 0);
  return (
    <section className="base-update" aria-label="Conflicts resolved">
      <strong>
        {plural(places, "conflict")} with {branch} resolved
      </strong>
      <div>
        <span className="muted small">Known for sure</span>
        <ul className="fact-list small">
          <Fact ok={facts.included}>
            {facts.included
              ? `${branch} is included, so merging cannot conflict`
              : `${branch} is not fully included yet`}
          </Fact>
          <Fact ok={!facts.markersLeft.length}>
            {facts.markersLeft.length
              ? `Conflict marks are still in ${facts.markersLeft.join(", ")}`
              : "No leftover conflict marks"}
          </Fact>
          <Fact ok={facts.checks === "passed" ? true : facts.checks === "failed" ? false : null}>
            {facts.checks === "passed"
              ? "The project's checks passed on the combined code"
              : facts.checks === "failed"
                ? "The project's checks failed on the combined code"
                : "No test command is set, so no checks ran"}
          </Fact>
        </ul>
      </div>
      {explanation ? (
        <div>
          <span className="muted small">The agent says</span>
          <blockquote className="agent-explanation small">{explanation}</blockquote>
        </div>
      ) : null}
      <p className="muted small">
        Check that nothing was lost from either side. If something should be different, use Request
        changes and say what.
      </p>
      <Incoming update={update} />
      <ConflictRegions conflicts={update.conflicts} incomingLabel={branch} files={files} />
    </section>
  );
}

function Fact({ ok, children }: { ok: boolean | null; children: ReactNode }) {
  return (
    <li className={ok === null ? "muted" : ok ? "fact-ok" : "fact-bad"}>
      {ok === null ? "–" : ok ? "✓" : "✗"} {children}
    </li>
  );
}

function Incoming({ update }: { update: BaseUpdate["update"] }) {
  if (!update.incoming) return null;
  return (
    <details>
      <summary className="small">What came in from {update.destination}</summary>
      <pre className="small">{update.incoming}</pre>
    </details>
  );
}
