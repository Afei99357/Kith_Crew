import { statSync } from "node:fs";
import type {
  CreateLeadTaskInput,
  CreateLeadTasksInput,
  CreateLeadTasksResult,
  LinearIssue,
  Task,
  TaskWorkflow,
} from "@kith/contracts";
import { findLoop, HarnessError } from "@kith/contracts";
import type { PageRepository } from "../db/page-repository.js";
import type { Repositories } from "../db/repositories.js";
import type { TaskPageLinks } from "../db/task-page-links.js";
import type { TaskCoordinator } from "../orchestration/coordinator.js";
import { protectedFolderReason, readRefusal } from "../orchestration/permission-gate.js";
import type { OrchestrationStore } from "../orchestration/store.js";
import {
  pageQuestionsIn,
  pageTextComplete,
  pageWordsOf,
  sectionsMarkdown,
} from "../pages/page-handoff.js";
import type { GitService } from "./git-service.js";
import type { LinearService } from "./linear-service.js";
import { assertFolderPresent } from "./project-service.js";
import type { TaskAttachments } from "./task-attachments.js";
import type { TaskService } from "./task-service.js";
import type { TaskWorkflowService } from "./task-workflow-service.js";

/** What `prepare` found for one task: its Linear issue and its page, checked, nothing written. */
interface Prepared {
  issue: LinearIssue | null;
  page: PreparedPage | null;
}

/** A page version to link, and the page's folders as the task may open them. */
interface PreparedPage {
  link: { pageId: string; version: number; sections: string[] | "all" };
  /** The page's words (normalized), which a settled page question's because may not quote. */
  pageWords: string;
  read: string[];
  write: string[];
  /** The page's folders that no longer exist: skipped, and said so on the transcript. */
  missing: string[];
  /** The page's folders Kith never opens to an agent, with why: skipped, and said so. */
  refused: Array<{ folder: string; reason: string }>;
}

/** Creates lead tasks: one at a time, or several at once (all or none) as an optional workflow. */
export class LeadTaskCreation {
  constructor(
    private readonly repos: Repositories,
    private readonly tasks: TaskService,
    private readonly linear: LinearService,
    private readonly git: GitService,
    private readonly coordinator: TaskCoordinator,
    private readonly leadStore: OrchestrationStore,
    private readonly workflows: TaskWorkflowService,
    private readonly attachments: TaskAttachments,
    private readonly pages: PageRepository,
    private readonly pageLinks: TaskPageLinks,
    private readonly dataDir: string,
    /** A saved page version's HTML (PageService.readVersionHtml). */
    private readonly readPageHtml: (pageId: string, n: number) => string,
  ) {}

  async create(input: CreateLeadTaskInput): Promise<Task> {
    const prepared = await this.prepare(input);
    const made: string[] = [];
    try {
      return await this.commit(input, prepared, made);
    } catch (error) {
      for (const taskId of made) this.rollback(taskId);
      throw error;
    }
  }

  /**
   * Everything that can fail without writing (folder, Linear issues, base refs, the order) is
   * checked first; then the tasks and workflow are created, and on any failure all of them are
   * removed again. Coordinator setup is async, so this is compensation, not one transaction.
   */
  async createMany(input: CreateLeadTasksInput): Promise<CreateLeadTasksResult> {
    const projectIds = new Set(input.tasks.map((entry) => entry.task.projectId));
    if (projectIds.size > 1)
      throw new HarnessError("VALIDATION_ERROR", "All the tasks must be in the same project.");
    const projectId = input.tasks[0]!.task.projectId;
    const attachmentIds = input.tasks.flatMap((entry) => entry.attachmentIds ?? []);
    if (new Set(attachmentIds).size !== attachmentIds.length)
      throw new HarnessError("VALIDATION_ERROR", "Each upload can belong to only one task.");
    const title = (index: number) => input.tasks[index]!.task.title;
    const issueIds = input.tasks.flatMap((entry) => entry.linearIssueId ?? []);
    const repeated = issueIds.find((id, index) => issueIds.indexOf(id) !== index);
    if (repeated)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `Linear issue ${repeated} appears more than once. Each issue can become one task.`,
      );
    if (input.workflow && input.workflow.after.length !== input.tasks.length)
      throw new HarnessError("VALIDATION_ERROR", "The workflow order must list every task once.");
    const order = input.workflow ? this.checkOrder(input.workflow.after, title) : null;

    const prepared: Prepared[] = [];
    for (const [index, entry] of input.tasks.entries())
      prepared.push(
        await failsAs(title(index), () => this.prepare({ ...entry, policy: input.policy })),
      );

    const made: string[] = [];
    const created: Task[] = [];
    let workflow: TaskWorkflow | null = null;
    let failing = "";
    try {
      for (const [index, entry] of input.tasks.entries()) {
        failing = `"${title(index)}"`;
        created.push(await this.commit({ ...entry, policy: input.policy }, prepared[index]!, made));
      }
      if (input.workflow && order) {
        failing = `the workflow "${input.workflow.name}"`;
        workflow = this.workflows.create(projectId, input.workflow.name);
        workflow = this.workflows.setItems(
          workflow.id,
          created.map((task, index) => ({
            taskId: task.id,
            after: order[index]!.map((other) => created[other]!.id),
          })),
        );
      }
    } catch (error) {
      if (workflow) this.workflows.delete(workflow.id);
      // Each is still a draft; removing it through TaskService tells subscribers it is gone.
      for (const taskId of made) this.rollback(taskId);
      throw failure(failing, error);
    }
    return { tasks: created.map((task) => this.tasks.getTask(task.id)), workflow };
  }

  /** Validate `after` (indexes of the tasks each task waits for) without writing anything. */
  private checkOrder(after: number[][], title: (index: number) => string): number[][] {
    const count = after.length;
    const tasks = Array.from({ length: count }, (_, index) => index);
    const fail = (index: number, message: string) =>
      failure(`"${title(index)}"`, new HarnessError("VALIDATION_ERROR", message));
    for (const index of tasks) {
      const waits = after[index]!;
      if (waits.some((other) => other >= count))
        throw fail(index, "It can only run after tasks created with it.");
      if (waits.includes(index)) throw fail(index, "It cannot run after itself.");
    }
    const loop = findLoop(
      tasks.map((index) => ({ taskId: String(index), after: after[index]!.map(String) })),
    );
    if (loop)
      throw fail(
        Number(loop[0]),
        `These tasks wait for each other in a loop: ${loop.map((index) => title(Number(index))).join(" → ")}.`,
      );
    return after;
  }

  /** Checks that write nothing: the project folder, the Linear issue, the page, the base ref. */
  private async prepare(input: CreateLeadTaskInput): Promise<Prepared> {
    const project = this.repos.getProject(input.task.projectId);
    let gitReady = false;
    if (project) {
      assertFolderPresent(project);
      gitReady = await this.assertGitReady(
        project.id,
        project.canonicalPath,
        input.policy.workspace,
      );
    }
    this.attachments.staged(input.task.projectId, input.attachmentIds ?? [], input.attachmentPages);
    const issue = input.linearIssueId
      ? (await this.linear.issue(input.task.projectId, input.linearIssueId)).issue
      : null;
    // The page text must still sit whole inside its fence, or it would read as instructions.
    if (input.page && !pageTextComplete(input.task.prompt))
      throw new HarnessError("VALIDATION_ERROR", "The page text in the request is incomplete.");
    const page = input.page ? this.preparePage(input.page) : null;
    const ref = input.task.baseRef ?? project?.baseRef;
    if (project && ref && gitReady) await this.git.resolveCommit(project.canonicalPath, ref);
    return { issue, page };
  }

  /**
   * The page version still exists, the sections are its own, and every folder to write is one of
   * the page's folders (Kith's record, never the page's text). Folders gone since are skipped.
   */
  private preparePage(page: NonNullable<CreateLeadTaskInput["page"]>): PreparedPage {
    const record = this.pages.get(page.pageId);
    if (!record) throw new HarnessError("NOT_FOUND", "The page no longer exists.");
    const version = this.pages.version(page.pageId, page.version);
    if (!version)
      throw new HarnessError("NOT_FOUND", `v${page.version} of the page no longer exists.`);
    if (page.sections !== "all") {
      const unknown = page.sections.find((id) => !version.summary.sections.includes(id));
      if (unknown)
        throw new HarnessError("VALIDATION_ERROR", `v${page.version} has no section ${unknown}.`);
    }
    const folders = this.pages.folders(page.pageId);
    const write = [...new Set(page.allowWrite ?? [])];
    const outside = write.find((folder) => !folders.includes(folder));
    if (outside)
      throw new HarnessError(
        "VALIDATION_ERROR",
        `${outside} is not one of the page's folders, so it can't be opened for writing.`,
      );
    for (const folder of write) {
      const reason = protectedFolderReason(folder, this.dataDir);
      if (reason) throw new HarnessError("VALIDATION_ERROR", reason, false, { folder });
    }
    // Your keys, credential stores, home and Kith's data are never opened to an agent, even when
    // a page (made before page folders were checked) names them.
    const refused = folders.flatMap((folder) => {
      const reason = readRefusal(folder, this.dataDir);
      return reason ? [{ folder, reason }] : [];
    });
    const allowed = folders.filter((folder) => !refused.some((entry) => entry.folder === folder));
    const present = allowed.filter(isDirectory);
    return {
      link: { pageId: page.pageId, version: page.version, sections: page.sections },
      pageWords: pageWordsOf(
        record,
        page.version,
        version.summary,
        sectionsMarkdown(this.pageHtml(page.pageId, page.version), page.sections, page.version),
        page.sections,
      ),
      read: present.filter((folder) => !write.includes(folder)),
      write: present.filter((folder) => write.includes(folder)),
      missing: allowed.filter((folder) => !present.includes(folder)),
      refused,
    };
  }

  /**
   * A version's HTML for the page's words. A version whose file is missing gives none: its
   * summary, criteria, questions and Kith's lines are still the page's words.
   */
  private pageHtml(pageId: string, n: number): string {
    try {
      return this.readPageHtml(pageId, n);
    } catch {
      return "";
    }
  }

  /**
   * Kith tracks what a task changes with Git in both workspace modes: a baseline commit, then
   * content snapshots for review, protected files and step evidence. A folder that is not a Git
   * repository runs without it: the task works in the project folder in place, and Kith commits,
   * diffs, merges and undoes nothing there. An isolated workspace still needs Git. True when the
   * task will run in Git mode. Says so before creating the task, rather than stopping it later
   * with a raw Git error.
   */
  private async assertGitReady(
    projectId: string,
    path: string,
    workspace: "isolated" | "project",
  ): Promise<boolean> {
    const status = await this.git.inspect(path);
    if (status.isGitRepo && status.headSha) return true;
    if (!status.isGitRepo) {
      if (workspace === "isolated")
        throw new HarnessError(
          "VALIDATION_ERROR",
          "An isolated workspace needs Git, and this project folder is not a Git repository. Run the task in the project folder instead, or initialize Git for this project (your files stay as they are).",
          false,
          { projectId },
        );
      return false;
    }
    throw new HarnessError(
      "GIT_NOT_INITIALIZED",
      "This project's Git repository has no commits yet. Kith needs a first commit to track what a task changes, even when it works in the project folder directly. Initialize Git for this project to make one; your files stay as they are.",
      false,
      { projectId },
    );
  }

  /** Creates, links and initializes the task; `made` receives its id as soon as it exists. */
  private async commit(
    input: CreateLeadTaskInput,
    { issue, page }: Prepared,
    made: string[],
  ): Promise<Task> {
    const task = this.leadStore.database.transaction(() => {
      const created = this.tasks.createTask({
        ...input.task,
        mode: "direct",
        supervisionEnabled: false,
        agentId: input.policy.leadAgentId,
      });
      this.coordinator.transcript.attachToOpening(
        created.id,
        input.attachmentIds ?? [],
        input.attachmentPages,
      );
      return created;
    });
    made.push(task.id);
    if (issue) this.linear.link(task.id, issue);
    // Removing the task (rollback) removes its page link with it. A page deleted between
    // `prepare` and here still gets its task, linked to it; the task shows the page as deleted
    // (GET /api/tasks/:id/page), and the grants checked in `prepare` were the user's choice.
    // The page's open questions as the prompt carries them: the user may have deleted or edited
    // some; the lead's first plan must ask or settle each one left.
    if (page)
      this.pageLinks.link(task.id, {
        ...page.link,
        questions: pageQuestionsIn(task.prompt),
        pageWords: page.pageWords,
      });
    const run = await this.coordinator.initialize(task.id, input.policy, true);
    if (page) this.openPageFolders(task.id, run.generation, page);
    return this.tasks.getTask(task.id);
  }

  /**
   * The page's folders as grants "for this task": read, or write where the user chose Allow
   * writing. Recorded whatever the permission level (Full needs none; they do no harm there).
   */
  private openPageFolders(taskId: string, generation: number, page: PreparedPage): void {
    if (page.read.length || page.write.length)
      this.coordinator.workflows.mutate(taskId, generation, (state) => {
        state.folderReadGrants = [...new Set([...(state.folderReadGrants ?? []), ...page.read])];
        state.folderGrants = [...new Set([...(state.folderGrants ?? []), ...page.write])];
      });
    const lines = [
      ...(page.missing.length
        ? [`These folders from the page were not found: ${page.missing.join(", ")}`]
        : []),
      ...page.refused.map(({ folder, reason }) => `not opened: ${folder} (${reason})`),
    ];
    if (lines.length) this.coordinator.transcript.addSystem(taskId, "note", lines.join("\n"));
  }

  private rollback(taskId: string): void {
    this.leadStore.database.transaction(() => {
      if (!this.repos.getTask(taskId)) return;
      this.attachments.releaseDraft(taskId);
      this.tasks.removeTask(taskId);
    });
  }
}

function failure(what: string, error: unknown): HarnessError {
  const message = (error instanceof Error ? error.message : String(error)).trim();
  const sentence = /[.!?]$/.test(message) ? message : `${message}.`;
  return new HarnessError(
    error instanceof HarnessError ? error.code : "INTERNAL_ERROR",
    `Couldn't create ${what}: ${sentence} No tasks were kept.`,
    error instanceof HarnessError && error.retryable,
    error instanceof HarnessError ? error.details : undefined,
  );
}

async function failsAs<T>(title: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw failure(`"${title}"`, error);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
