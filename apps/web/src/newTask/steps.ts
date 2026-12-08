export type NewTaskStep = 1 | 2 | 3;

export type TaskText = {
  key: string | null;
  title: string;
  prompt: string;
  acceptance: string;
};

export type StepGate = { ok: true } | { ok: false; message: string };

export function stepGate(tasks: TaskText[]): StepGate {
  const several = tasks.length > 1;
  for (const [index, task] of tasks.entries()) {
    const name = task.key ?? `Task ${index + 1}`;
    if (!task.title.trim()) {
      return {
        ok: false,
        message: several ? `${name} needs a title.` : "Add a title to continue.",
      };
    }
    if (!task.prompt.trim()) {
      return {
        ok: false,
        message: several ? `${name} needs a description.` : "Add a description to continue.",
      };
    }
  }
  return { ok: true };
}

/** Why the chosen project can't take a task yet; "checking" while its Git status loads. */
export type ProjectCheck =
  | { ok: true }
  | {
      ok: false;
      kind: "no-projects" | "none-chosen" | "folder-missing" | "no-git" | "no-commit" | "checking";
      message: string;
    };

export function projectCheck(input: {
  projectId: string;
  /** Projects whose folder exists. */
  usable: number;
  folderMissing: boolean;
  git: "repository" | "commit" | "checking" | null;
}): ProjectCheck {
  const gitWhy =
    "Kith uses Git to track what a task changes, even when it works in the project folder " +
    "directly, so a task can't be created until it's set up. Initializing adds Git tracking " +
    "and a first commit; your files stay as they are.";
  if (!input.projectId) {
    return input.usable === 0
      ? {
          ok: false,
          kind: "no-projects",
          message:
            "There is no project to work in. A task works in a project's folder: add a project in Projects first.",
        }
      : { ok: false, kind: "none-chosen", message: "Choose a project for this task." };
  }
  if (input.folderMissing) {
    return {
      ok: false,
      kind: "folder-missing",
      message:
        "This project's folder is missing, so a task can't work there. Choose another project.",
    };
  }
  if (input.git === "repository") {
    return {
      ok: false,
      kind: "no-git",
      message: `This project folder isn't a Git repository. ${gitWhy}`,
    };
  }
  if (input.git === "commit") {
    return {
      ok: false,
      kind: "no-commit",
      message: `This project's Git repository has no commits yet. ${gitWhy}`,
    };
  }
  if (input.git === "checking") {
    return { ok: false, kind: "checking", message: "Checking the project folder…" };
  }
  return { ok: true };
}

export function clampStep(step: NewTaskStep, gate: StepGate): NewTaskStep {
  return gate.ok ? step : 1;
}

/** What has focus, as far as Enter is concerned: controls act on their own Enter. */
export type KeyTarget = "textarea" | "input" | "control" | "other";

export function keyTarget(el: { tagName: string; type?: string }): KeyTarget {
  const tag = el.tagName.toUpperCase();
  if (tag === "TEXTAREA") return "textarea";
  if (tag === "BUTTON" || tag === "A" || tag === "SELECT" || tag === "SUMMARY") return "control";
  if (tag === "INPUT") {
    return ["checkbox", "radio", "button", "submit"].includes(el.type ?? "") ? "control" : "input";
  }
  return "other";
}

export function stepKeyAction(event: {
  key: string;
  target: KeyTarget;
  step: NewTaskStep;
  ok: boolean;
}): "next" | "close" | null {
  if (event.key === "Escape") return "close";
  if (
    event.key === "Enter" &&
    event.target !== "textarea" &&
    event.target !== "control" &&
    event.step !== 3 &&
    event.ok
  ) {
    return "next";
  }
  return null;
}

export function newTaskHeading(count: number): "New task" | "New tasks" {
  return count > 1 ? "New tasks" : "New task";
}
