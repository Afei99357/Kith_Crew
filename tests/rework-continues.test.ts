import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UNCONFIRMED_EVIDENCE } from "../apps/server/src/orchestration/acceptance-criteria.js";
import { cleanup, finished, fixture, gitSubcommand, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

/** The files this test writes, as found in a worker's folder. */
const OWN_FILES = ["more.txt", "notes.txt"];
const present = (cwd: string) => OWN_FILES.filter((file) => existsSync(join(cwd, file)));

describe("rework continues from the attempt", () => {
  it("the same agent continues in its folder and conversation (partial → repair → reject → rework)", async () => {
    const seenAtStart: string[][] = [];
    let turns = 0;
    let rejected = false;
    const ctx = await fixture({
      delegate: true,
      workerOutcome: (_text, turn) => (turn === 1 ? "partial" : undefined),
      onWorkerTurn: async (_text, cwd) => {
        seenAtStart.push(present(cwd));
        turns++;
        if (turns === 1) writeFileSync(join(cwd, "notes.txt"), "notes\n");
        if (turns === 2) writeFileSync(join(cwd, "more.txt"), "more\n");
        if (turns === 3) writeFileSync(join(cwd, "more.txt"), "# Header\nmore\n");
      },
      onRepair: () => ({
        action: "repair",
        reason: "Keep notes.txt; add more.txt.",
      }),
      onWorkerReview: () => {
        if (rejected) return {};
        rejected = true;
        return { verdict: "reject", reason: "Add a header to more.txt." };
      },
    });
    const { behavior } = ctx;
    behavior.workers = [ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const workerPrompts = behavior.workerPrompts ?? [];
    expect(state.workers.map((w) => w.input.id)).toEqual([
      "work-0-work",
      "work-0-repair-2",
      "work-0-repair-3",
    ]);
    expect(new Set(state.workers.map((w) => w.worktreePath)).size).toBe(1);
    expect(new Set(state.workers.map((w) => w.inputSha)).size).toBe(1);
    expect(seenAtStart).toEqual([[], ["notes.txt"], ["more.txt", "notes.txt"]]);
    const firstWorkerSessionId =
      state.nativeContexts?.["worker:work-0-work"]?.session.nativeSessionId;
    expect(firstWorkerSessionId).toBeTruthy();
    const resumed = behavior.sessionInputs!.filter(
      (i) => !i.readOnly && i.cwd === state.workers[0]!.worktreePath,
    );
    expect(resumed[0]!.resumeSession).toBeUndefined();
    expect(resumed[1]!.resumeSession?.nativeSessionId).toBe(firstWorkerSessionId);
    expect(resumed[2]!.resumeSession?.nativeSessionId).toBe(firstWorkerSessionId);
    expect(workerPrompts[1]).toContain(`Your folder already holds attempt "work-0-work"'s work`);
    expect(workerPrompts[2]).toContain(
      `Your folder already holds attempt "work-0-repair-2"'s work`,
    );
    expect(workerPrompts.join("\n")).not.toContain("Its changes were:");
    expect(state.workers[1]!.rework).toMatchObject({
      kind: "continue",
      from: "work-0-work",
      sha: state.workers[0]!.sourceSha,
      merge: false,
    });
    expect(state.repairs).toBe(2);
    // the accepted review saw the whole step, not only the last rework
    expect(state.workers[2]!.snapshot!.paths).toEqual(
      expect.arrayContaining(["notes.txt", "more.txt"]),
    );
    expect(state.reviewReady).toBe(true);
  });
});

type Ctx = Awaited<ReturnType<typeof fixture>>;

/** What a worker turn found in its folder when it began. */
interface TurnStart {
  cwd: string;
  files: string[];
}
const FILES = ["late.txt", "more.txt", "moved.txt", "notes.txt"];
const found = (cwd: string) => FILES.filter((file) => existsSync(join(cwd, file)));

/** The second agent, which the plan does not name for the step. */
const secondAgent = (ctx: Ctx) =>
  ctx.app.coordinator.core.get(ctx.taskId)!.policy.workerAgentIds.find((id) => id !== ctx.leadId)!;

/** The lead gives the step to another agent: the plan names it for the next attempt. */
function giveStepTo(ctx: Ctx, agentId: string) {
  const run = ctx.app.coordinator.core.get(ctx.taskId)!;
  ctx.app.coordinator.workflows.mutate(ctx.taskId, run.generation, (value) => {
    for (const step of value.plan) step.agent = agentId;
  });
}

const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

/** A one-step task: turn 1 writes notes.txt and reports partial; later turns report done. */
async function partialFirst(
  options: {
    onRepair?: (ctx: Ctx) => Record<string, unknown>;
    policy?: Record<string, unknown>;
    /** Further work of a turn (counted from 1), after the files above. */
    onTurn?: (turn: number, cwd: string) => void;
    /** The first attempt leaves notes.txt uncommitted (an agent that forgot to commit). */
    leaveUncommitted?: boolean;
  } = {},
) {
  const starts: TurnStart[] = [];
  let turns = 0;
  const ctx: Ctx = await fixture(
    {
      delegate: true,
      workerOutcome: (_text, turn) => (turn === 1 ? "partial" : undefined),
      onWorkerTurn: async (_text, cwd) => {
        starts.push({ cwd, files: found(cwd) });
        turns++;
        if (turns === 1) {
          writeFileSync(join(cwd, "notes.txt"), "notes\n");
          // A real agent commits what it did before it reports, partial work included.
          if (!options.leaveUncommitted) {
            git(cwd, ["add", "notes.txt"]);
            git(cwd, ["commit", "-qm", "Notes so far"]);
          }
        }
        options.onTurn?.(turns, cwd);
      },
      onRepair: () => ({
        action: "repair",
        reason: "Keep notes.txt; finish the step.",
        ...options.onRepair?.(ctx),
      }),
    },
    options.policy ?? {},
  );
  ctx.behavior.workers = [ctx.leadId];
  /** The task code's HEAD when each replacement's folder was made. */
  const headAtCreation = new Map<string, string>();
  const workspace = ctx.app.coordinator.workspace;
  const worker = workspace.worker.bind(workspace);
  workspace.worker = async (task, project, state, record, ...rest) => {
    if (!record.worktreePath && !headAtCreation.has(record.input.id))
      headAtCreation.set(record.input.id, git(state.workspace!.path, ["rev-parse", "HEAD"]));
    return worker(task, project, state, record, ...rest);
  };
  return { ctx, starts, headAtCreation };
}

describe("another agent, moved task code, start over, a lost folder", () => {
  it("another agent starts on the kept result", async () => {
    const { ctx, starts, headAtCreation } = await partialFirst({
      onRepair: (ctx) => {
        giveStepTo(ctx, secondAgent(ctx));
        return {};
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [first, second] = state.workers;
    expect(second!.input.id).toBe("work-0-repair-2");
    expect(second!.input.agentId).toBe(secondAgent(ctx));
    expect(second!.worktreePath).not.toBe(first!.worktreePath);
    expect(starts[1]!.cwd).toBe(second!.worktreePath);
    expect(starts[1]!.files).toEqual(["notes.txt"]);
    expect(second!.inputSha).toBe(headAtCreation.get(second!.input.id));
    const prompt = ctx.behavior.workerPrompts![1]!;
    expect(prompt).toContain(`Your folder already holds attempt "work-0-work"'s work`);
    expect(prompt).toContain(first!.worktreePath!);
    expect(second!.rework).toMatchObject({
      kind: "on_kept_result",
      from: "work-0-work",
      sha: first!.sourceSha,
      merge: false,
    });
    expect(state.reviewReady).toBe(true);
  });

  it("the lead gives the step to another agent with update_plan in the repair stage", async () => {
    let planned = false;
    const { ctx, starts } = await partialFirst({
      onRepair: (ctx) => {
        if (planned) return {};
        planned = true;
        // The lead's real answer in the repair stage: the plan names another agent for the step.
        const plan = ctx.app.coordinator.workflows
          .get(ctx.taskId)!
          .plan.map((step) => ({ ...step, agent: secondAgent(ctx) }));
        return {
          action: "update_plan",
          plan,
          reason: "Give the step to the other agent.",
        };
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [first, second] = state.workers;
    expect(state.plan[0]!.agent).toBe(secondAgent(ctx));
    expect(second!.input.agentId).toBe(secondAgent(ctx));
    expect(second!.input.supersedesAssignmentId).toBe(first!.input.id);
    expect(second!.worktreePath).not.toBe(first!.worktreePath);
    expect(starts[1]!.files).toEqual(["notes.txt"]);
    expect(second!.rework).toMatchObject({
      kind: "on_kept_result",
      from: first!.input.id,
    });
    expect(ctx.behavior.workerPrompts![1]).toContain(
      `Your folder already holds attempt "work-0-work"'s work`,
    );
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
  });

  it("with moved task code the kept result is merged in", async () => {
    const { ctx, starts } = await partialFirst({
      onRepair: (ctx) => {
        giveStepTo(ctx, secondAgent(ctx));
        return {};
      },
    });
    const workspace = ctx.app.coordinator.workspace;
    const worker = workspace.worker.bind(workspace);
    let moved = false;
    workspace.worker = async (task, project, state, record, ...rest) => {
      if (!moved && record.input.id.includes("-repair-")) {
        moved = true;
        const path = state.workspace!.path;
        writeFileSync(join(path, "moved.txt"), "moved\n");
        git(path, ["add", "moved.txt"]);
        git(path, ["commit", "-q", "--no-verify", "-m", "Other work"]);
      }
      return worker(task, project, state, record, ...rest);
    };
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const second = state.workers[1]!;
    expect(ctx.behavior.workerPrompts![1]).toContain(
      "Kith has merged the incoming changes into your working copy",
    );
    expect(starts[1]!.files).toEqual(["moved.txt", "notes.txt"]);
    expect(second.rework).toMatchObject({ kind: "on_kept_result", merge: true });
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    const head = git(state.workspace!.path, ["ls-tree", "--name-only", "HEAD"]).split("\n");
    expect(head).toEqual(expect.arrayContaining(["moved.txt", "notes.txt"]));
  });

  it("startOver starts clean and says so", async () => {
    const { ctx, starts } = await partialFirst({
      onRepair: () => ({ action: "repair", reason: "Wrong approach.", startOver: true }),
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [first, second] = state.workers;
    expect(second!.worktreePath).not.toBe(first!.worktreePath);
    expect(starts[1]!.files).not.toContain("notes.txt");
    expect(ctx.behavior.workerPrompts![1]).toContain("the lead chose to start the step over");
    expect(ctx.behavior.workerPrompts![1]).not.toContain("already holds");
    expect(second!.rework?.kind).toBe("start_over");
  });

  it("a removed folder falls back to the kept commit", async () => {
    const { ctx, starts } = await partialFirst({
      onRepair: (ctx) => {
        const first = ctx.app.coordinator.workflows.get(ctx.taskId)!.workers[0]!;
        rmSync(first.worktreePath!, { recursive: true, force: true });
        return {};
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [first, second] = state.workers;
    expect(second!.worktreePath).not.toBe(first!.worktreePath);
    expect(starts[1]!.cwd).toBe(second!.worktreePath);
    expect(starts[1]!.files).toEqual(["notes.txt"]);
    expect(second!.rework?.kind).toBe("on_kept_result");
  });

  it("keeps a stopped attempt's leftovers before another folder starts from them", async () => {
    let oldFolder = "";
    const { ctx, starts } = await partialFirst({
      onRepair: (ctx) => {
        oldFolder = ctx.app.coordinator.workflows.get(ctx.taskId)!.workers[0]!.worktreePath!;
        writeFileSync(join(oldFolder, "late.txt"), "late\n");
        giveStepTo(ctx, secondAgent(ctx));
        return {};
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(starts[1]!.cwd).not.toBe(oldFolder);
    // Committed work (notes.txt) and the file it made but never committed (late.txt) both carry.
    expect(starts[1]!.files).toEqual(["late.txt", "notes.txt"]);
    // late.txt was never committed: it is kept beside the attempt's branch, not on it.
    expect(state.workers[0]!.left?.paths).toEqual(expect.arrayContaining(["late.txt"]));
    expect(git(oldFolder, ["ls-tree", "-r", "--name-only", "HEAD"])).not.toContain("late.txt");
  });

  it("in the project folder another agent starts on the kept result", async () => {
    const { ctx, starts } = await partialFirst({
      onRepair: (ctx) => {
        giveStepTo(ctx, secondAgent(ctx));
        return {};
      },
      policy: { workspace: "project" },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [first, second] = state.workers;
    // Both work in the folder itself, where the first one's work stays (no copies, no commits).
    expect(first!.worktreePath).toBe(ctx.project.canonicalPath);
    expect(second!.worktreePath).toBe(ctx.project.canonicalPath);
    expect(starts[1]!.files).toEqual(["notes.txt"]);
    expect(second!.inputSha).toBeNull();
    expect(second!.rework?.kind).toBe("on_kept_result");
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    expect(existsSync(join(ctx.project.canonicalPath, "notes.txt"))).toBe(true);
  });

  it("a failed attempt's kept result never lands without acceptance", async () => {
    const { ctx } = await partialFirst({
      onRepair: () => ({
        action: "request_human",
        reason: "The user must decide.",
        blocker: { kind: "input", detail: "Which approach?" },
      }),
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const first = state.workers.find((w) => w.input.id === "work-0-work")!;
    expect(first.sourceSha).toBeTruthy();
    expect(existsSync(join(state.workspace!.path, "notes.txt"))).toBe(false);
    expect(first.reviewState).not.toBe("accepted");
    expect(first.integration).toBeNull();
    expect(() =>
      git(state.workspace!.path, ["merge-base", "--is-ancestor", first.sourceSha!, "HEAD"]),
    ).toThrow();
  });
});

describe("one folder, two records", () => {
  it("cleans an adopted folder only through the record that continues in it", async () => {
    const { ctx } = await partialFirst({
      onTurn: (turn, cwd) => turn === 2 && writeFileSync(join(cwd, "more.txt"), "more\n"),
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const [first, second] = state.workers;
    expect(second!.worktreePath).toBe(first!.worktreePath);
    expect(first!.snapshot!.paths).not.toContain("more.txt");
    const refused = await ctx.call(
      `/api/lead/tasks/${ctx.taskId}/workers/${first!.input.id}/cleanup`,
      { force: true },
    );
    expect(refused.status).not.toBe(200);
    expect((refused.body as { error: { message: string } }).error.message).toContain(
      `continues in assignment "${second!.input.id}"`,
    );
    expect(existsSync(first!.worktreePath!)).toBe(true);
    // The task's cleanup removes the folder once, through its newest record; the older record
    // keeps its own snapshot (not the later attempt's work).
    const branch = git(ctx.project.canonicalPath, ["branch", "--show-current"]);
    const merged = await ctx.call(`/api/tasks/${ctx.taskId}/merge`, { destinationBranch: branch });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    const cleaned = await ctx.call(`/api/tasks/${ctx.taskId}/cleanup`, { deleteBranch: false });
    expect(cleaned.status, JSON.stringify(cleaned.body)).toBe(200);
    expect(existsSync(first!.worktreePath!)).toBe(false);
    const after = ctx.app.coordinator.context(ctx.taskId)!;
    expect(after.workers[0]!.snapshot).toEqual(first!.snapshot);
  });

  it("stops the replaced attempt's running jobs before another attempt takes its folder", async () => {
    let sleeper: ReturnType<typeof spawn> | undefined;
    const { ctx } = await partialFirst({
      onRepair: (ctx) => {
        // A job of the first attempt still runs in its folder.
        sleeper = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
        const folder = join(ctx.app.config.dataDir, "jobs", ctx.taskId, "job-old");
        mkdirSync(folder, { recursive: true });
        writeFileSync(
          join(folder, "status.json"),
          JSON.stringify({
            state: "running",
            hostPid: sleeper.pid,
            pid: sleeper.pid,
            startedAt: new Date().toISOString(),
          }),
        );
        const run = ctx.app.coordinator.core.get(ctx.taskId)!;
        ctx.app.coordinator.workflows.mutate(ctx.taskId, run.generation, (value) => {
          value.jobs = [
            ...(value.jobs ?? []),
            {
              id: "job-old",
              workerId: "work-0-work",
              stepId: "work-0",
              name: "old job",
              command: "sleep 60",
              folder,
              startedAt: new Date().toISOString(),
              state: "running",
            },
          ];
        });
        return {};
      },
    });
    try {
      await ctx.app.coordinator.start(ctx.taskId);
      const state = await finished(ctx.app, ctx.taskId);
      expect(state.workers[1]!.worktreePath).toBe(state.workers[0]!.worktreePath);
      expect(state.jobs?.find((job) => job.id === "job-old")?.state).toBe("stopped");
      expect(ctx.behavior.workerPrompts![1]).toContain(
        'Kith stopped job "old job" (sleep 60) of attempt "work-0-work" when this attempt started; start it again if still needed.',
      );
      await until(() => sleeper!.exitCode !== null || sleeper!.signalCode !== null);
    } finally {
      sleeper?.kill("SIGKILL");
    }
  });
});

describe("the block-game task (tsk_b51355123c074c01)", () => {
  it("replays the block-game task: partial → repair → reject → rework, nothing rebuilt", async () => {
    /** The step of a worker prompt: p1 (the room) or p2 (the block world). */
    const stepOf = (text: string) => (text.includes("Build result0") ? "p1" : "p2");
    const turnsOf: Record<string, number> = { p1: 0, p2: 0 };
    const labels: Record<string, string[]> = {
      p1: ["p1-work", "p1-repair-2", "p1-repair-3"],
      p2: ["p2-work", "p2-repair-2"],
    };
    const seenAtStart: Record<string, string[]> = {};
    const createdBy: Record<string, string> = {};
    const leadPrompts: string[] = [];
    const GAME = ["project.godot", "scenes/Main.tscn", "scenes/World.tscn", "scripts/player.gd"];
    /** A turn's write: the first turn to write a file created it (two creators: rebuilt). */
    const write = (cwd: string, label: string, file: string, edit: (text: string) => string) => {
      const path = join(cwd, file);
      const before = existsSync(path) ? readFileSync(path, "utf8") : null;
      if (before === null)
        createdBy[file] = createdBy[file] ? `${createdBy[file]},${label}` : label;
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, edit(before ?? ""));
    };
    const reviews: Record<string, number> = { p1: 0, p2: 0 };
    const ctx = await fixture(
      {
        delegate: true,
        dependencies: true,
        ownFilesOnly: true,
        workerOutcome: (text) =>
          stepOf(text) === "p1" && turnsOf.p1 === 1 ? "partial" : undefined,
        workerBlocker: { kind: "code", detail: "no display to run the game" },
        onLeadTurn: async (text) => {
          leadPrompts.push(text);
        },
        onWorkerTurn: async (text, cwd) => {
          const step = stepOf(text);
          const label = labels[step]![turnsOf[step]!++]!;
          seenAtStart[label] = GAME.filter((file) => existsSync(join(cwd, file)));
          if (label === "p1-work") {
            write(
              cwd,
              label,
              "project.godot",
              () => '[application]\nrun/main_scene="res://scenes/Main.tscn"\n',
            );
            write(cwd, label, "scenes/Main.tscn", () => "[gd_scene]\n; spawn below the floor\n");
            write(cwd, label, "scripts/player.gd", () => "extends CharacterBody3D\n");
          }
          if (label === "p1-repair-2")
            write(cwd, label, "scenes/Main.tscn", (text) =>
              text.replace("spawn below the floor", "spawn fixed"),
            );
          if (label === "p1-repair-3")
            write(cwd, label, "scripts/player.gd", (text) => `${text}# three fixes\n`);
          if (label === "p2-work")
            write(
              cwd,
              label,
              "scenes/World.tscn",
              () => '[gd_scene]\n[node name="GridMap" type="GridMap"]\n',
            );
          if (label === "p2-repair-2")
            write(cwd, label, "scenes/World.tscn", (text) => `${text}; build bounds\n`);
        },
        onRepair: () => ({
          action: "repair",
          reason: "Keep the files; fix the spawn.",
        }),
        onWorkerReview: (assignmentId) => {
          const step = assignmentId.startsWith("work-0") ? "p1" : "p2";
          if (reviews[step]!++ > 0) return {};
          return step === "p1"
            ? { verdict: "reject", reason: "Three fixes; keep the rest." }
            : {
                verdict: "reject",
                reason: "Keep the GridMap and MeshLibrary; add build bounds.",
              };
        },
      },
      {},
      false,
    );
    ctx.behavior.workers = [ctx.leadId, ctx.leadId];
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(state.reviewReady, state.blocker ?? "").toBe(true);
    expect(state.workers.map((w) => w.input.id)).toEqual([
      "work-0-work",
      "work-0-repair-2",
      "work-0-repair-3",
      "work-1-work",
      "work-1-repair-2",
    ]);
    const taskPath = state.workspace!.path;
    const gitOut = (cwd: string, ...args: string[]) => git(cwd, args);
    // every rework started with all files of the attempts before it
    expect(seenAtStart["p1-repair-2"]).toEqual(
      expect.arrayContaining(["project.godot", "scenes/Main.tscn", "scripts/player.gd"]),
    );
    expect(seenAtStart["p1-repair-3"]).toEqual(
      expect.arrayContaining(["project.godot", "scenes/Main.tscn", "scripts/player.gd"]),
    );
    expect(seenAtStart["p2-repair-2"]).toContain("scenes/World.tscn");
    // nothing rebuilt: each file was created by exactly one turn
    expect(createdBy).toEqual({
      "project.godot": "p1-work",
      "scenes/Main.tscn": "p1-work",
      "scripts/player.gd": "p1-work",
      "scenes/World.tscn": "p2-work",
    });
    // the lead saw the partial attempt's real count
    expect(leadPrompts.find((p) => p.includes("Answer repair with instructions"))).toContain(
      "(3 changed files, kept on its branch)",
    );
    // final task code has every file once, with the reworks' edits
    expect(gitOut(taskPath, "show", "HEAD:scenes/Main.tscn")).toContain("spawn fixed");
    expect(gitOut(taskPath, "show", "HEAD:scripts/player.gd")).toContain("# three fixes");
    expect(gitOut(taskPath, "show", "HEAD:scenes/World.tscn")).toContain("build bounds");
    const files = gitOut(taskPath, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
    for (const file of GAME) expect(files.filter((entry) => entry === file)).toHaveLength(1);
  });
});

describe("leftovers Kith could not keep", () => {
  /** A job of the first attempt that is still alive after Kith stops it (pid 1 cannot be signalled). */
  function stuckJob(ctx: Ctx) {
    const folder = join(ctx.app.config.dataDir, "jobs", ctx.taskId, "job-stuck");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "status.json"),
      JSON.stringify({
        state: "running",
        hostPid: 1,
        startedAt: new Date().toISOString(),
      }),
    );
    const run = ctx.app.coordinator.core.get(ctx.taskId)!;
    ctx.app.coordinator.workflows.mutate(ctx.taskId, run.generation, (value) => {
      value.jobs = [
        ...(value.jobs ?? []),
        {
          id: "job-stuck",
          workerId: "work-0-work",
          stepId: "work-0",
          name: "stuck job",
          command: "sleep 600",
          folder,
          startedAt: new Date().toISOString(),
          state: "running",
        },
      ];
    });
  }
  const notKeptEvents = (ctx: Ctx) =>
    ctx.app.coordinator.core
      .history(ctx.taskId, 0, 1000)
      .filter((event) => event.kind === "rework_leftovers_not_kept");

  it.skipIf(process.getuid?.() === 0)(
    "a job still running after its stop: the next attempt starts from the kept commit, not the folder",
    async () => {
      let oldFolder = "";
      const { ctx, starts } = await partialFirst({
        onRepair: (ctx) => {
          oldFolder = ctx.app.coordinator.workflows.get(ctx.taskId)!.workers[0]!.worktreePath!;
          writeFileSync(join(oldFolder, "late.txt"), "late\n");
          stuckJob(ctx);
          return {};
        },
      });
      await ctx.app.coordinator.start(ctx.taskId);
      const state = await finished(ctx.app, ctx.taskId, 20_000);
      const [first, second] = state.workers;
      // Same agent, but the folder is not adopted and its leftovers are not committed.
      expect(second!.input.agentId).toBe(first!.input.agentId);
      expect(second!.worktreePath).not.toBe(oldFolder);
      expect(starts[1]!.files).toEqual(["notes.txt"]);
      expect(git(oldFolder, ["status", "--porcelain"])).toContain("late.txt");
      expect(second!.rework).toMatchObject({
        kind: "on_kept_result",
        from: "work-0-work",
      });
      expect(ctx.behavior.workerPrompts![1]).toContain(
        `Kith could not keep the last changes in ${oldFolder} (a job of that attempt was still running); they are not in your folder.`,
      );
      const [event] = notKeptEvents(ctx);
      expect(event?.payload).toMatchObject({
        workerId: second!.input.id,
        from: "work-0-work",
        folder: oldFolder,
        reason: "a job of that attempt was still running",
        jobIds: ["job-stuck"],
      });
    },
    30_000,
  );

  it.skipIf(process.getuid?.() === 0)(
    "start over with a job still running: nothing was meant to be kept, so nothing is said or recorded",
    async () => {
      const { ctx } = await partialFirst({
        onRepair: (ctx) => {
          stuckJob(ctx);
          return { action: "repair", reason: "Wrong approach.", startOver: true };
        },
      });
      await ctx.app.coordinator.start(ctx.taskId);
      const state = await finished(ctx.app, ctx.taskId, 20_000);
      const second = state.workers[1]!;
      expect(second.rework?.kind).toBe("start_over");
      expect(second.leftoversNotKept ?? null).toBeNull();
      expect(ctx.behavior.workerPrompts![1]).not.toContain("Kith could not keep");
      expect(notKeptEvents(ctx)).toEqual([]);
    },
    30_000,
  );

  for (const [name, reason, result] of [
    [
      "fails",
      "a commit hook failed",
      {
        headSha: null,
        dirty: true,
        changedFiles: null,
        error: "a commit hook failed",
      },
    ],
    ["leaves conflict marks", "unresolved conflict marks", { dirty: true }],
  ] as const)
    it(`keeping a stopped attempt's leftovers ${name}: the prompt says they are not in the folder`, async () => {
      let oldFolder = "";
      const { ctx, starts } = await partialFirst({
        onRepair: (ctx) => {
          oldFolder = ctx.app.coordinator.workflows.get(ctx.taskId)!.workers[0]!.worktreePath!;
          giveStepTo(ctx, secondAgent(ctx));
          return {};
        },
      });
      const workspace = ctx.app.coordinator.workspace;
      const keep = workspace.keep.bind(workspace);
      workspace.keep = async (taskId, worker, message) => {
        if (!message.includes("(kept: stopped)")) return keep(taskId, worker, message);
        if ("error" in result) return { ...result };
        return { ...(await keep(taskId, worker, message)), ...result };
      };
      await ctx.app.coordinator.start(ctx.taskId);
      const state = await finished(ctx.app, ctx.taskId);
      const second = state.workers[1]!;
      expect(starts[1]!.files).toEqual(["notes.txt"]);
      expect(second.rework?.kind).toBe("on_kept_result");
      expect(ctx.behavior.workerPrompts![1]).toContain(
        `Kith could not keep the last changes in ${oldFolder} (${reason}); they are not in your folder.`,
      );
      expect(notKeptEvents(ctx)[0]?.payload).toMatchObject({
        folder: oldFolder,
        reason,
      });
    });
});

describe("what a replacement leaves alone", () => {
  it("a merge-conflict replacement leaves the replaced attempt's jobs running", async () => {
    const sleeper = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    try {
      const ctx = await fixture({ delegate: true, dependencies: true });
      const git = ctx.app.coordinator.workspace.git;
      const run = git.run.bind(git);
      let injected = false;
      git.run = async (...args: Parameters<typeof git.run>) => {
        if (!injected && gitSubcommand(args[1]) === "merge" && args[1].includes("--no-ff")) {
          injected = true;
          writeFileSync(join(args[0], "result0.txt"), "conflicting edit");
          await run(args[0], ["add", "result0.txt"]);
          await run(args[0], ["commit", "-m", "External conflicting change"]);
          // A job of the attempt whose result conflicts is still running.
          const folder = join(ctx.app.config.dataDir, "jobs", ctx.taskId, "job-kept");
          mkdirSync(folder, { recursive: true });
          writeFileSync(
            join(folder, "status.json"),
            JSON.stringify({
              state: "running",
              hostPid: sleeper.pid,
              pid: sleeper.pid,
              startedAt: new Date().toISOString(),
            }),
          );
          const current = ctx.app.coordinator.core.get(ctx.taskId)!;
          ctx.app.coordinator.workflows.mutate(ctx.taskId, current.generation, (value) => {
            value.jobs = [
              ...(value.jobs ?? []),
              {
                id: "job-kept",
                workerId: "work-0-work",
                stepId: "work-0",
                name: "kept job",
                command: "sleep 60",
                folder,
                startedAt: new Date().toISOString(),
                state: "running",
              },
            ];
          });
        }
        return run(...args);
      };
      await ctx.app.coordinator.start(ctx.taskId);
      const state = await finished(ctx.app, ctx.taskId);
      const resolution = state.workers[1]!;
      expect(resolution.input.supersedesAssignmentId).toBe("work-0-work");
      expect(state.workers[0]!.integration?.state).toBe("conflicted");
      expect(state.jobs?.find((job) => job.id === "job-kept")?.state).toBe("running");
      expect(resolution.stoppedJobs).toBeUndefined();
      expect(sleeper.exitCode).toBeNull();
    } finally {
      sleeper.kill("SIGKILL");
    }
  });

  it("a kept attempt that was never accepted is not evidence for completion", async () => {
    let rejectedSha = "";
    const { ctx } = await partialFirst({
      onTurn: (turn, cwd) => turn === 2 && writeFileSync(join(cwd, "more.txt"), "more\n"),
    });
    ctx.behavior.onDecision = (decision) => {
      if (decision.action !== "propose_complete") return;
      const state = ctx.app.coordinator.workflows.get(ctx.taskId)!;
      rejectedSha = state.workers.find((w) => w.input.id === "work-0-work")!.sourceSha!;
      decision.criteria = decision.criteria!.map((entry) => ({
        ...entry,
        evidence: [rejectedSha],
      }));
    };
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    expect(rejectedSha).toBeTruthy();
    expect(state.workers[0]!.reviewState).not.toBe("accepted");
    expect(state.workers[1]!.sourceSha).not.toBe(rejectedSha);
    expect(state.criteria[0]!.note).toBe(UNCONFIRMED_EVIDENCE);
  });
});
