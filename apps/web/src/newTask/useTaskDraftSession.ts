import type { Project } from "@kith/contracts";
import { useEffect, useRef } from "react";
import {
  draftKey,
  hasSavedDraft,
  readTaskDraft,
  saveTaskDraft,
  type TaskDraft,
  taskDraftTitle,
} from "../taskDraft.js";

export function useTaskDraftSession(
  current: TaskDraft,
  project: Project | undefined,
  enabled: boolean,
  restored: TaskDraft | undefined,
  meaningful: boolean,
) {
  // A blank form does not own another draft's slot, even if it uses the same project.
  const owner = useRef(enabled ? restored?.projectId : undefined);
  const finished = useRef(false);
  const lastSaved = useRef<string | null>(null);
  const active =
    enabled && Boolean(current.projectId) && (meaningful || owner.current === current.projectId);

  const existing = () => {
    if (!active || finished.current || owner.current === current.projectId) return null;
    const saved = readTaskDraft(draftKey(current.projectId));
    return saved && hasSavedDraft(saved, project) ? saved : null;
  };

  const save = (signature: string) => {
    if (owner.current && owner.current !== current.projectId)
      saveTaskDraft(draftKey(owner.current), null);
    lastSaved.current = signature;
    owner.current = current.projectId;
    saveTaskDraft(draftKey(current.projectId), { ...current, savedAt: Date.now() });
  };

  useEffect(() => {
    if (!active || finished.current || existing()) return;
    const signature = JSON.stringify(current);
    if (lastSaved.current !== signature) save(signature);
  });

  const competingDraft = Boolean(existing());
  useEffect(() => {
    if (!competingDraft) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [competingDraft]);

  return {
    hasDraft: active,
    title: taskDraftTitle(current),
    conflictingDraft: existing,
    keepCurrentDraft: () => save(JSON.stringify(current)),
    clearDraft: () => {
      finished.current = true;
      if (owner.current) saveTaskDraft(draftKey(owner.current), null);
    },
  };
}
