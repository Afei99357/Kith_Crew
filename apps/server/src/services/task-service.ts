import type { CreateTaskInput, RuntimeSelection, Task, TaskPatch } from "@kith/contracts";
import { HarnessError } from "@kith/contracts";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import type { AgentService } from "./agent-service.js";
import { assertFolderPresent } from "./project-service.js";
import type { RuntimeRegistry } from "./runtime-registry.js";
import type { SkillsService } from "./skills-service.js";
import type { TranscriptService } from "./transcript-service.js";

export class TaskService {
  constructor(
    private readonly repos: Repositories,
    private readonly events: EventStore,
    private readonly runtimes: RuntimeRegistry,
    private readonly skills: SkillsService,
    private readonly transcript?: TranscriptService,
    private readonly agents?: AgentService,
  ) {}

  createTask(input: CreateTaskInput): Task {
    const project = this.repos.getProject(input.projectId);
    if (!project) throw new HarnessError("NOT_FOUND", `Project ${input.projectId} not found`);
    assertFolderPresent(project);
    const requestedAgent = input.agentId ? (this.agents?.get(input.agentId) ?? null) : null;
    if (input.agentId && (!requestedAgent || requestedAgent.projectId !== input.projectId)) {
      throw new HarnessError(
        "MODEL_NOT_AVAILABLE",
        "Selected agent does not belong to this project.",
      );
    }
    if (requestedAgent && !requestedAgent.enabled) {
      throw new HarnessError("MODEL_NOT_AVAILABLE", "Selected agent is disabled.");
    }
    // Explicit custom runtime/model selections must not be replaced by the project default agent.
    // Agent resolution only applies when the client explicitly chose a project agent.
    const agent = requestedAgent;
    const requestedSelection = agent
      ? this.agents!.selectionOf(agent)
      : this.mergeSelection(project.defaultSelection, input.selection);
    const selection =
      this.agents?.modelAccess.resolve(requestedSelection, project.id) ?? requestedSelection;
    this.runtimes.assertSelectionKnown(selection);
    let skillIds = input.selectedSkillIds;
    if (skillIds === undefined) {
      if (input.selectedSkills.length > 0) {
        const resolved = this.skills.resolveLegacyNames(input.projectId, input.selectedSkills);
        if (resolved.unmatched.length > 0) {
          throw new HarnessError(
            "VALIDATION_ERROR",
            `Legacy skill names could not be matched to Kith skills: ${resolved.unmatched.join(", ")}`,
            false,
            { unmatched: resolved.unmatched },
          );
        }
        skillIds = resolved.ids;
      } else {
        skillIds = project.skillDefaults;
      }
    }
    this.skills.resolveSelected(input.projectId, skillIds);
    const task = this.repos.createTask({
      projectId: input.projectId,
      title: input.title,
      prompt: input.prompt,
      acceptanceCriteria: input.acceptanceCriteria ?? null,
      baseRef: input.baseRef ?? project.baseRef ?? null,
      selection,
      mode: "direct",
      supervisionEnabled: false,
      agentId: agent?.id ?? null,
      selectedSkillIds: skillIds,
      selectedSkills: [],
      priority: input.priority,
    });
    try {
      this.skills.snapshotTask(task.id, input.projectId, skillIds);
    } catch (error) {
      this.repos.removeTask(task.id);
      throw error;
    }
    this.transcript?.addUserMessage(task.id, input.prompt, {
      dedupeKey: "task-prompt",
      status: "delivered",
    });
    this.events.append("task.created", {
      taskId: task.id,
      projectId: task.projectId,
      payload: { title: task.title, status: task.status, skills: skillIds.length },
    });
    return this.getTask(task.id);
  }

  archiveTask(id: string): Task {
    const task = this.getTask(id);
    if (task.archivedAt) return task;
    const archived = this.repos.setTaskArchivedAt(id, new Date().toISOString());
    this.events.append("task.archived", {
      taskId: id,
      projectId: task.projectId,
      payload: { archivedAt: archived.archivedAt },
    });
    return archived;
  }

  unarchiveTask(id: string): Task {
    const task = this.getTask(id);
    if (!task.archivedAt) return task;
    const unarchived = this.repos.setTaskArchivedAt(id, null);
    this.events.append("task.unarchived", {
      taskId: id,
      projectId: task.projectId,
      payload: {},
    });
    return unarchived;
  }

  listTasks(projectId?: string, includeArchived = false): Task[] {
    return this.repos.listTasks(projectId, includeArchived);
  }

  getTask(id: string): Task {
    const task = this.repos.getTask(id);
    if (!task) throw new HarnessError("NOT_FOUND", `Task ${id} not found`);
    return task;
  }

  updateTask(id: string, patch: TaskPatch): Task {
    const task = this.getTask(id);
    if (task.status !== "draft") {
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Only draft tasks can be edited. Use a follow-up message for review-stage changes.",
        false,
        { status: task.status },
      );
    }
    if (patch.selection) {
      this.runtimes.assertSelectionKnown(patch.selection);
      patch = {
        ...patch,
        selection:
          this.agents?.modelAccess.resolve(patch.selection, task.projectId) ?? patch.selection,
      };
    }
    let effectivePatch = patch;
    if (patch.agentId !== undefined) {
      if (patch.agentId !== null) {
        const agent = this.agents?.get(patch.agentId);
        if (!agent || agent.projectId !== task.projectId || !agent.enabled) {
          throw new HarnessError(
            "MODEL_NOT_AVAILABLE",
            "Selected agent is not available for this project.",
          );
        }
        effectivePatch = {
          ...effectivePatch,
          selection: this.agents!.selectionOf(agent),
        };
      }
    }
    if (patch.selectedSkillIds !== undefined) {
      this.skills.resolveSelected(task.projectId, patch.selectedSkillIds);
      this.skills.snapshotTask(id, task.projectId, patch.selectedSkillIds);
    } else if (patch.selectedSkills !== undefined && patch.selectedSkills.length > 0) {
      const resolved = this.skills.resolveLegacyNames(task.projectId, patch.selectedSkills);
      if (resolved.unmatched.length > 0) {
        throw new HarnessError(
          "VALIDATION_ERROR",
          `Legacy skill names could not be matched: ${resolved.unmatched.join(", ")}`,
        );
      }
      this.skills.snapshotTask(id, task.projectId, resolved.ids);
      effectivePatch = { ...patch, selectedSkillIds: resolved.ids, selectedSkills: [] };
    }
    const updated = this.repos.updateTaskFields(id, effectivePatch);
    if (updated.prompt !== task.prompt || updated.acceptanceCriteria !== task.acceptanceCriteria)
      this.transcript?.updateOpeningDraft(updated);
    this.events.append("task.updated", {
      taskId: id,
      projectId: task.projectId,
      payload: { fields: Object.keys(patch) },
    });
    return updated;
  }

  removeTask(id: string): void {
    const task = this.getTask(id);
    if (task.status !== "draft") {
      throw new HarnessError(
        "INVALID_STATE_TRANSITION",
        "Only draft tasks can be removed. Cancel/complete the task and clean up its worktree instead.",
        false,
        { status: task.status },
      );
    }
    this.repos.removeTask(id);
    this.events.append("task.removed", { taskId: id, projectId: task.projectId });
  }

  private mergeSelection(
    projectDefault: RuntimeSelection,
    override?: RuntimeSelection,
  ): RuntimeSelection {
    if (!override) return projectDefault;
    return {
      runtime: override.runtime ?? projectDefault.runtime,
      profileId: override.profileId ?? projectDefault.profileId,
      provider: override.provider ?? projectDefault.provider,
      model: override.model ?? projectDefault.model,
      reasoningEffort: override.reasoningEffort ?? projectDefault.reasoningEffort,
    };
  }
}
