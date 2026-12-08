import type { TaskIssueLink } from "@kith/contracts";
import { useEffect, useState } from "react";
import { api } from "../api.js";

/** The Linear issue a task came from, and whether Kith's updates reached it. */
export function IssueLink({ taskId, status }: { taskId: string; status: string }) {
  const [link, setLink] = useState<TaskIssueLink | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // Re-read when the task's status changes, since that is when Kith posts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: status is the refresh trigger
  useEffect(() => {
    api
      .taskIssue(taskId)
      .then((result) => {
        setLink(result?.link ?? null);
        setFailed(result?.posts.find((post) => post.status === "failed")?.error ?? null);
      })
      .catch(() => setLink(null));
  }, [taskId, status]);
  if (!link) return null;
  return (
    <a
      className={`badge ${failed ? "badge-warn" : "badge-muted"}`}
      href={link.url}
      target="_blank"
      rel="noreferrer"
      title={
        failed
          ? `An update could not be posted to Linear: ${failed}`
          : `Open ${link.identifier} in Linear`
      }
    >
      Linear {link.identifier}
      {failed ? " · update failed" : ""} ↗
    </a>
  );
}
