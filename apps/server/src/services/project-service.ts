import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  CreateProjectInput,
  GitStatus,
  ImportProjectInput,
  Project,
  ProjectPatch,
  RuntimeSelection,
} from "@kith/contracts";
import { HarnessError, OFFERED_PROVIDERS } from "@kith/contracts";
import type { HarnessConfig } from "../config.js";
import type { EventStore } from "../db/event-store.js";
import type { Repositories } from "../db/repositories.js";
import type { Logger } from "../logger.js";
import type { GitService } from "./git-service.js";
import type { RuntimeRegistry } from "./runtime-registry.js";

const DEFAULT_SELECTION: RuntimeSelection = {
  runtime: "codex",
  profileId: null,
  provider: null,
  model: null,
  reasoningEffort: null,
};

export interface ProjectWithGit {
  project: Project;
  gitStatus: GitStatus;
  warnings: string[];
}

export class ProjectService {
  constructor(
    private readonly config: HarnessConfig,
    private readonly repos: Repositories,
    private readonly events: EventStore,
    private readonly git: GitService,
    private readonly runtimes: RuntimeRegistry,
    private readonly logger: Logger,
    /** The skills a new project starts with for new tasks (the built-in task skills). */
    private readonly taskSkillDefaults: () => string[] = () => [],
  ) {}

  /**
   * A new project's default lead: the first provider turned on (in Kith's provider order), so a
   * project never starts on a provider you turned off. Codex when none is set.
   */
  private defaultSelection(): RuntimeSelection {
    const enabled = this.repos.getSetting<{ enabled?: string[] }>("providers", {}).enabled;
    const first = enabled && OFFERED_PROVIDERS.find((provider) => enabled.includes(provider.id));
    return first ? { ...DEFAULT_SELECTION, runtime: first.id } : DEFAULT_SELECTION;
  }

  async createProject(input: CreateProjectInput): Promise<ProjectWithGit> {
    const selection = input.defaultSelection ?? this.defaultSelection();
    const created = this.git.createProjectDirectory({
      parentDir: input.parentDir,
      slug: input.slug,
      initializeGit: input.initializeGit,
      createReadme: input.createReadme,
      createInitialCommit: input.createInitialCommit,
      projectsRoot: this.config.projectsRoot,
    });
    if (input.initializeGit) {
      await this.git.initializeRepository(created.realPath, input.createInitialCommit);
    }
    const gitStatus = await this.git.inspect(created.realPath);
    this.ensureNotDuplicate(gitStatus, created.realPath);
    const baseRef = gitStatus.headSha ? (gitStatus.branch ?? null) : null;
    const project = this.repos.createProject({
      name: input.name,
      canonicalPath: created.realPath,
      gitCommonDir: gitStatus.gitCommonDir,
      isGitRepo: gitStatus.isGitRepo,
      baseRef,
      defaultSelection: selection,
      harnessInstructions: null,
      skillDefaults: this.taskSkillDefaults(),
    });
    this.repos.appendAudit("user", "project.created", project.id, {
      path: project.canonicalPath,
    });
    this.events.append("project.created", {
      projectId: project.id,
      payload: { name: project.name, path: project.canonicalPath },
    });
    const warnings: string[] = [];
    if (!gitStatus.headSha) {
      warnings.push(
        "Repository has no commit yet: tasks work in this folder; an isolated workspace needs a first commit.",
      );
    }
    return { project, gitStatus, warnings };
  }

  async importProject(input: ImportProjectInput): Promise<ProjectWithGit> {
    const canonicalPath = this.git.canonicalize(input.path);
    this.git.assertNotMetadataPath(canonicalPath);
    let gitStatus = await this.git.inspect(canonicalPath);
    if (gitStatus.isBare) {
      throw new HarnessError("GIT_NOT_INITIALIZED", "Bare repositories are not supported.", false, {
        path: canonicalPath,
      });
    }
    if (gitStatus.isNested) {
      throw new HarnessError(
        "INVALID_PROJECT_PATH",
        "This path is inside another Git repository. Import the repository root instead.",
        false,
        { path: canonicalPath, repoRoot: gitStatus.repoRoot },
      );
    }
    if (gitStatus.isWorktree) {
      throw new HarnessError(
        "INVALID_PROJECT_PATH",
        "Importing an existing linked worktree is not supported in M1.",
        false,
        { path: canonicalPath },
      );
    }
    this.ensureNotDuplicate(gitStatus, canonicalPath);

    if (!gitStatus.isGitRepo && input.initializeGit) {
      await this.git.initializeRepository(canonicalPath, input.createInitialCommit);
      gitStatus = await this.git.inspect(canonicalPath);
    }
    if (gitStatus.isGitRepo && !gitStatus.headSha && input.createInitialCommit) {
      await this.git.createInitialCommit(canonicalPath);
      gitStatus = await this.git.inspect(canonicalPath);
    }

    const warnings: string[] = [];
    if (!gitStatus.isGitRepo) {
      warnings.push(
        "Not a Git repository: tasks work in this folder, where Kith keeps no copy. An isolated workspace needs Git; initialize it later from the project page.",
      );
    } else if (!gitStatus.headSha) {
      warnings.push(
        "Repository has no commit yet: tasks work in this folder; an isolated workspace needs a first commit.",
      );
    }
    if (gitStatus.dirty) {
      warnings.push(
        "Working tree has uncommitted changes. Task worktrees start from a committed SHA; the original checkout is left unchanged.",
      );
    }
    const project = this.repos.createProject({
      name: input.name ?? basename(canonicalPath),
      canonicalPath,
      gitCommonDir: gitStatus.gitCommonDir,
      isGitRepo: gitStatus.isGitRepo,
      baseRef: gitStatus.headSha ? (gitStatus.branch ?? null) : null,
      defaultSelection: input.defaultSelection ?? this.defaultSelection(),
      harnessInstructions: null,
      skillDefaults: this.taskSkillDefaults(),
    });
    this.repos.appendAudit("user", "project.imported", project.id, {
      path: canonicalPath,
      dirty: gitStatus.dirty,
    });
    this.events.append("project.imported", {
      projectId: project.id,
      payload: {
        name: project.name,
        path: canonicalPath,
        dirty: gitStatus.dirty,
      },
    });
    return { project, gitStatus, warnings };
  }

  listProjects(): Project[] {
    return this.repos.listProjects();
  }

  getProject(id: string): Project {
    const project = this.repos.getProject(id);
    if (!project) throw new HarnessError("NOT_FOUND", `Project ${id} not found`);
    return project;
  }

  async updateProject(id: string, patch: ProjectPatch): Promise<Project> {
    const current = this.getProject(id);
    if (patch.baseRef !== undefined && patch.baseRef !== null) {
      await this.git.resolveCommit(current.canonicalPath, patch.baseRef);
    }
    if (patch.defaultSelection) {
      this.runtimes.assertSelectionKnown(patch.defaultSelection);
    }
    if (patch.enabledRuntimes && patch.enabledRuntimes.length === 0) {
      throw new HarnessError("VALIDATION_ERROR", "Keep at least one project provider enabled.");
    }
    if (
      (patch.helpersEnabled ?? current.helpersEnabled) &&
      !(patch.helperAgents ?? current.helperAgents).length
    )
      throw new HarnessError("VALIDATION_ERROR", "Add a helper agent or turn helpers off.");
    const updated = this.repos.updateProject(id, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.baseRef !== undefined ? { baseRef: patch.baseRef } : {}),
      ...(patch.defaultSelection !== undefined ? { defaultSelection: patch.defaultSelection } : {}),
      ...(patch.harnessInstructions !== undefined
        ? { harnessInstructions: patch.harnessInstructions }
        : {}),
      ...(patch.verificationCommands !== undefined
        ? { verificationCommands: patch.verificationCommands }
        : {}),
      ...(patch.skillDefaults !== undefined ? { skillDefaults: patch.skillDefaults } : {}),
      ...(patch.selectedSkills !== undefined ? { selectedSkills: patch.selectedSkills } : {}),
      ...(patch.enabledRuntimes !== undefined
        ? { enabledRuntimes: [...new Set(patch.enabledRuntimes)] }
        : {}),
      ...(patch.worktreeRetention !== undefined
        ? { worktreeRetention: patch.worktreeRetention }
        : {}),
      ...(patch.worktreeSetupScript !== undefined
        ? { worktreeSetupScript: patch.worktreeSetupScript }
        : {}),
      ...(patch.worktreeCleanupScript !== undefined
        ? { worktreeCleanupScript: patch.worktreeCleanupScript }
        : {}),
      ...(patch.permissionLevel !== undefined ? { permissionLevel: patch.permissionLevel } : {}),
      ...(patch.helpersEnabled !== undefined ? { helpersEnabled: patch.helpersEnabled } : {}),
      ...(patch.helperAgents !== undefined ? { helperAgents: patch.helperAgents } : {}),
      ...(patch.agentFallback !== undefined ? { agentFallback: patch.agentFallback } : {}),
      ...(patch.hideSecretFiles !== undefined ? { hideSecretFiles: patch.hideSecretFiles } : {}),
    });
    this.events.append("project.updated", {
      projectId: id,
      payload: { fields: Object.keys(patch) },
    });
    return updated;
  }

  async gitStatus(id: string): Promise<{ status: GitStatus; instructions: string | null }> {
    const project = this.getProject(id);
    const status = await this.git.inspect(project.canonicalPath);
    const instructions = this.readNativeInstructions(project.canonicalPath);
    return { status, instructions };
  }

  async initializeGit(id: string, createInitialCommit: boolean): Promise<ProjectWithGit> {
    const project = this.getProject(id);
    const status = await this.git.inspect(project.canonicalPath);
    if (status.isGitRepo) {
      if (createInitialCommit && !status.headSha) {
        await this.git.createInitialCommit(project.canonicalPath);
      }
    } else {
      await this.git.initializeRepository(project.canonicalPath, createInitialCommit);
    }
    const nextStatus = await this.git.inspect(project.canonicalPath);
    const updated = this.repos.updateProject(id, {
      isGitRepo: nextStatus.isGitRepo,
      gitCommonDir: nextStatus.gitCommonDir,
      baseRef: nextStatus.headSha ? (nextStatus.branch ?? null) : null,
    });
    this.repos.appendAudit("user", "project.git_init", id, {
      createInitialCommit,
    });
    return { project: updated, gitStatus: nextStatus, warnings: [] };
  }

  removeProject(id: string): void {
    const project = this.getProject(id);
    const active = this.repos.listTasks(id, true).filter((task) =>
      // A task waiting on the user can never continue once the folder is gone.
      (project.folderMissing
        ? ["queued", "preparing", "running"]
        : ["queued", "preparing", "running", "needs_attention"]
      ).includes(task.status),
    );
    if (active.length > 0) {
      throw new HarnessError(
        "TASK_ALREADY_RUNNING",
        "Stop or reconcile active tasks before removing this project.",
        false,
        { taskIds: active.map((task) => task.id) },
      );
    }
    this.repos.appendAudit("user", "project.removed", id, {
      path: project.canonicalPath,
    });
    this.events.append("project.removed", {
      projectId: id,
      payload: { name: project.name },
    });
    this.repos.removeProject(id);
    if (project.folderMissing) {
      // The repository is gone, so git can no longer track these worktrees; delete them directly.
      rmSync(join(this.config.worktreesDir, id), {
        recursive: true,
        force: true,
      });
    }
    this.logger.info("Project removed from dashboard", {
      projectId: id,
      path: project.canonicalPath,
    });
  }

  private ensureNotDuplicate(status: GitStatus, canonicalPath: string): void {
    const byPath = this.repos.findProjectByPath(canonicalPath);
    if (byPath) {
      throw new HarnessError("INVALID_PROJECT_PATH", "This project is already imported.", false, {
        projectId: byPath.id,
      });
    }
    if (status.gitCommonDir) {
      const byGit = this.repos.findProjectByGitCommonDir(status.gitCommonDir);
      if (byGit) {
        throw new HarnessError(
          "INVALID_PROJECT_PATH",
          "This Git repository is already imported.",
          false,
          {
            projectId: byGit.id,
          },
        );
      }
    }
  }

  readNativeInstructions(canonicalPath: string): string | null {
    const candidate = join(canonicalPath, "AGENTS.md");
    if (!existsSync(candidate)) return null;
    try {
      return readFileSync(candidate, "utf8").slice(0, 64 * 1024);
    } catch {
      return null;
    }
  }
}

/** Refuse new work in a project whose folder no longer exists. */
export function assertFolderPresent(project: Project): void {
  if (project.folderMissing) {
    throw new HarnessError(
      "VALIDATION_ERROR",
      `The folder for ${project.name} no longer exists (${project.canonicalPath}). Remove the project, or import it again.`,
    );
  }
}
