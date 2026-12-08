import type { EnginePolicy, Project, ProjectAgent, RuntimeSelection, Task } from "@kith/contracts";
import {
  AgentFallbackSchema,
  LinearIssueSchema,
  RuntimeSelectionSchema,
  TaskAttachmentSchema,
  TaskSchema,
  TaskWorkflowSchema,
  WorkerModelSchema,
} from "@kith/contracts";
import { z } from "zod";
import { createDraftSignal } from "./draftSignal.js";
import { LinkedPageSchema } from "./newTask/pageImport.js";
import { ADVANCED_DEFAULTS, type AdvancedKey } from "./taskSettingsDefaults.js";

export const TaskDraftSchema = z.object({
  projectId: z.string(),
  savedAt: z.number().optional(),
  title: z.string(),
  prompt: z.string(),
  acceptance: z.string(),
  attachments: z.array(TaskAttachmentSchema).max(8).optional(),
  continueAutomatically: z.boolean().optional(),
  permissionLevel: z.enum(["ask", "workspace", "full"]).nullable().optional(),
  /** "Allow local sockets" for this task; null or absent follows the project's default. */
  allowLocalSockets: z.boolean().nullable().optional(),
  workspace: z.enum(["isolated", "project"]).optional(),
  maxRepairs: z.number().int().min(0).max(30).optional(),
  maxNoProgress: z.number().int().min(1).max(10).optional(),
  maxWallClockMinutes: z.number().min(1).max(1440).optional(),
  allowMultipleAgents: z.boolean().optional(),
  workerAgentIds: z.array(z.string()).optional(),
  workerModels: z.record(z.string(), WorkerModelSchema).optional(),
  agentFallback: AgentFallbackSchema.optional(),
  workerFallback: z.object({ enabled: z.boolean(), order: z.array(z.string()) }).optional(),
  helpersEnabled: z.boolean().optional(),
  helperAgents: z.array(RuntimeSelectionSchema).max(16).optional(),
  maxHelperAgents: z.number().int().min(1).max(16).optional(),
  maxHelperSteps: z.number().int().min(5).max(200).optional(),
  helperHangMinutes: z.number().int().min(1).max(120).optional(),
  selection: RuntimeSelectionSchema,
  /** The user picked the lead's reasoning effort; otherwise it follows the model's default. */
  effortChosen: z.boolean().optional(),
  agentId: z.string().nullable(),
  baseRef: z.string(),
  selectedSkillIds: z.array(z.string()),
  /** What Create already made but could not start: Create then only retries the start. */
  created: z
    .object({ tasks: z.array(TaskSchema), workflow: TaskWorkflowSchema.nullable() })
    .nullable(),
  /** The New task step the form was on. */
  step: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  /** The Linear issue the task was filled from; Kith posts progress there. */
  linkedIssue: LinearIssueSchema.nullable().optional(),
  /** The page version the task was filled from: its ticked sections and folders. */
  linkedPage: LinkedPageSchema.nullable().optional(),
  /** Several tasks, one per row; a row without an issue is the task typed before importing. */
  imported: z
    .array(
      z.object({
        /** The row's id, which `runsAfter` refers to. */
        id: z.string(),
        issue: LinearIssueSchema.nullable(),
        title: z.string(),
        prompt: z.string(),
        acceptance: z.string(),
        attachments: z.array(TaskAttachmentSchema).max(8).optional(),
      }),
    )
    .optional(),
  /** For each row id, the row ids it runs after. */
  runsAfter: z.record(z.string(), z.array(z.string())).optional(),
  runAs: z.enum(["workflow", "separate"]).optional(),
  workflowName: z.string().optional(),
});
export type TaskDraft = z.infer<typeof TaskDraftSchema>;
export function draftKey(projectId?: string): string {
  return `kith.new-task-draft.v1.${projectId ?? "all"}`;
}
function readStored(key: string): TaskDraft | null {
  try {
    const value = sessionStorage.getItem(key);
    return value ? TaskDraftSchema.parse(JSON.parse(value)) : null;
  } catch {
    return null;
  }
}
export function readTaskDraft(key: string): TaskDraft | null {
  const saved = readStored(key);
  if (saved) return saved;
  // Older versions kept the Tasks-page draft only under the all-projects key.
  const recent = readStored(draftKey());
  return recent && key === draftKey(recent.projectId) ? recent : null;
}
const taskDraftSignal = createDraftSignal();
export const subscribeTaskDrafts = taskDraftSignal.subscribe;
export const taskDraftRevision = taskDraftSignal.revision;

export function hasDraftContent(draft: TaskDraft): boolean {
  return Boolean(
    draft.title.trim() ||
      draft.prompt.trim() ||
      draft.acceptance.trim() ||
      draft.attachments?.length ||
      draft.linkedIssue ||
      draft.linkedPage ||
      draft.imported?.length ||
      draft.created,
  );
}

type DraftProject = Pick<
  Project,
  | "id"
  | "folderMissing"
  | "baseRef"
  | "skillDefaults"
  | "helpersEnabled"
  | "helperAgents"
  | "agentFallback"
  | "defaultSelection"
>;

export function hasSavedDraft(draft: TaskDraft, project: DraftProject | undefined): boolean {
  return Boolean(
    draft.savedAt !== undefined ||
      hasDraftContent(draft) ||
      draft.effortChosen ||
      draft.continueAutomatically ||
      draft.permissionLevel ||
      typeof draft.allowLocalSockets === "boolean" ||
      draft.workspace === "project" ||
      draft.allowMultipleAgents ||
      Object.keys(draft.workerModels ?? {}).length ||
      Object.entries(ADVANCED_DEFAULTS).some(([key, value]) => {
        const saved = draft[key as AdvancedKey];
        return saved !== undefined && saved !== value;
      }) ||
      (project && !sameDraftSettings(draft, project)) ||
      (project?.baseRef && draft.baseRef && draft.baseRef !== project.baseRef) ||
      (draft.agentFallback &&
        project?.agentFallback &&
        JSON.stringify(draft.agentFallback) !== JSON.stringify(project.agentFallback)),
  );
}

function sameDraftSettings(draft: TaskDraft, project: DraftProject): boolean {
  const leadModelChanged =
    draft.selection.model !== null &&
    (draft.selection.model !== project.defaultSelection.model ||
      draft.selection.provider !== project.defaultSelection.provider);
  return (
    !leadModelChanged &&
    JSON.stringify(draft.selectedSkillIds) === JSON.stringify(project.skillDefaults) &&
    (draft.helpersEnabled === undefined || draft.helpersEnabled === project.helpersEnabled) &&
    (!draft.helpersEnabled ||
      !draft.helperAgents ||
      JSON.stringify(draft.helperAgents) === JSON.stringify(project.helperAgents))
  );
}

export function listTaskDrafts(projects: DraftProject[]): TaskDraft[] {
  const recent = readTaskDraft(draftKey());
  const drafts = projects.flatMap((project) => {
    if (project.folderMissing) return [];
    const draft = readTaskDraft(draftKey(project.id));
    return draft && hasSavedDraft(draft, project) ? [draft] : [];
  });
  return drafts.sort((left, right) => {
    const priority =
      Number(right.projectId === recent?.projectId) - Number(left.projectId === recent?.projectId);
    return priority || (right.savedAt ?? 0) - (left.savedAt ?? 0);
  });
}

export type TaskDraftSummary = { projectId: string; projectName: string; title: string };

export function taskDraftTitle(draft: TaskDraft): string {
  const rows = draft.imported ?? [];
  if (rows.length > 1) return draft.workflowName?.trim() || `${rows.length} tasks`;
  return (rows[0]?.title ?? draft.title).trim() || "Untitled draft";
}

export function saveTaskDraft(key: string, draft: TaskDraft | null): void {
  try {
    if (draft) {
      // Project identity, not the page that opened the form, owns the draft.
      sessionStorage.setItem(draftKey(draft.projectId), JSON.stringify(draft));
      // Opening an empty project form must not hide another project's typed draft.
      const recent = readStored(draftKey());
      if (
        key === draftKey() ||
        !recent ||
        recent.projectId === draft.projectId ||
        draft.title ||
        draft.prompt ||
        draft.acceptance ||
        draft.imported?.length ||
        draft.created ||
        draft.savedAt !== undefined
      ) {
        sessionStorage.setItem(draftKey(), JSON.stringify(draft));
      }
    } else {
      const previous = readTaskDraft(key);
      sessionStorage.removeItem(key);
      if (previous) {
        sessionStorage.removeItem(draftKey(previous.projectId));
        const recent = readStored(draftKey());
        if (recent?.projectId === previous.projectId) sessionStorage.removeItem(draftKey());
      }
    }
    taskDraftSignal.notify();
  } catch {
    /* Browser storage may be unavailable. */
  }
}

/**
 * A task's saved settings in the New task form's shape, so the same form can show and edit
 * them. The permission level counts as "project default" when it equals the project's.
 */
export function draftFromTask(
  task: Task,
  policy: EnginePolicy,
  project: Project | undefined,
): TaskDraft {
  return {
    projectId: task.projectId,
    title: task.title,
    prompt: task.prompt,
    acceptance: task.acceptanceCriteria ?? "",
    continueAutomatically: policy.continueAutomatically,
    permissionLevel:
      project && policy.permissionLevel === project.permissionLevel ? null : policy.permissionLevel,
    allowLocalSockets:
      policy.allowLocalSockets === undefined ||
      (project && policy.allowLocalSockets === (project.agentAccess?.localSockets ?? false))
        ? null
        : policy.allowLocalSockets,
    workspace: policy.workspace,
    maxRepairs: policy.maxRepairs,
    maxNoProgress: policy.maxNoProgress,
    maxWallClockMinutes: Math.max(1, Math.round(policy.maxWallClockMs / 60000)),
    allowMultipleAgents: policy.allowMultipleAgents,
    workerAgentIds: policy.workerAgentIds,
    workerModels: policy.workerModels,
    agentFallback: policy.agentFallback ?? policy.workerFallback,
    helpersEnabled: policy.helpersEnabled,
    helperAgents: policy.helperAgents,
    maxHelperAgents: policy.maxHelperAgents,
    maxHelperSteps: policy.maxHelperSteps,
    helperHangMinutes: policy.helperHangMinutes,
    selection: policy.leadSelection ?? task.selection,
    // A saved task keeps its saved effort.
    effortChosen: true,
    agentId: policy.leadAgentId,
    baseRef: task.baseRef ?? "",
    selectedSkillIds: task.selectedSkillIds,
    created: null,
  };
}

export type LeadChoice = {
  agentId: string | null;
  /** null: no enabled agent; the form picks a runtime itself. */
  selection: RuntimeSelection | null;
  workerAgentIds: string[];
};

/**
 * The lead, its model and the workers the New task form uses once the project's enabled agents
 * are known. A restored draft keeps its lead only while that agent is still enabled (and still
 * on the draft's runtime); otherwise the form starts from the preferred agent, as a fresh form
 * does. Workers that are no longer enabled are dropped.
 */
export function leadForAgents(
  enabled: ProjectAgent[],
  restored: {
    agentId: string | null;
    selection: RuntimeSelection;
    workerAgentIds: string[];
  } | null,
): LeadChoice {
  const workerAgentIds = (restored?.workerAgentIds ?? []).filter((id) =>
    enabled.some((agent) => agent.id === id),
  );
  const kept = enabled.find((agent) => agent.id === restored?.agentId);
  if (restored && kept && kept.runtime === restored.selection.runtime)
    return { agentId: kept.id, selection: restored.selection, workerAgentIds };
  const preferred = enabled.find((agent) => agent.isDefault) ?? enabled[0] ?? null;
  return {
    agentId: preferred?.id ?? null,
    selection: preferred
      ? {
          runtime: preferred.runtime,
          profileId: preferred.profileId,
          provider: preferred.provider,
          model: preferred.model,
          reasoningEffort: preferred.reasoningEffort,
        }
      : null,
    workerAgentIds: workerAgentIds.filter((id) => id !== preferred?.id),
  };
}

/**
 * The fallback order for the task's workers: the saved order kept for workers still selected,
 * then newly selected workers appended in `selectedIds` order.
 */
export function fallbackOrder(order: string[], selectedIds: string[]): string[] {
  const kept = order.filter((id, at) => selectedIds.includes(id) && order.indexOf(id) === at);
  return [...kept, ...selectedIds.filter((id) => !kept.includes(id))];
}
