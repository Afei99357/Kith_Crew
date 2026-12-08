/**
 * A step's results always reach the task, and the project, however many files there are: the
 * fine-tune whose trained model stayed in its worker's folder, in miniature. The worker's folder
 * held its own Python environment and download cache (90,000 files); listing every ignored file
 * failed, the failure read as "nothing produced", and the model was left behind without a word.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  carryFromWorker,
  chosenFiles,
  ignoredFiles,
  placeProduced,
} from "../apps/server/src/orchestration/produced-files.js";
import { GitService } from "../apps/server/src/services/git-service.js";
import { cleanup, finished, fixture } from "./fixtures/workflow-app.js";

process.env.KITH_LOG_LEVEL = "error";
const dir = mkdtempSync(join(tmpdir(), "kith-delivery-"));
afterAll(() => {
  chmodSync(dir, 0o755);
  rmSync(dir, { recursive: true, force: true });
});
afterEach(cleanup);

const git = new GitService();
const write = (root: string, path: string, text: string) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
const repo = (name: string, ignore = "") => {
  const root = join(dir, name);
  mkdirSync(root);
  execFileSync("git", ["init", "-q", root]);
  if (ignore) writeFileSync(join(root, ".gitignore"), ignore);
  return root;
};

/** A trained adapter as the fine-tune left it: weights, config, tokenizer, a checkpoint. */
const MODEL = [
  "output/qwen-lora/adapter_model.safetensors",
  "output/qwen-lora/adapter_config.json",
  "output/qwen-lora/tokenizer.json",
  "output/qwen-lora/checkpoint-750/adapter_model.safetensors",
  "output/qwen-lora/checkpoint-750/trainer_state.json",
];

/** A worker's folder: the model, its own environment and download cache, and many data shards
 * that an ignore pattern names one by one (so Git lists each). */
function workerFolder(name: string) {
  const root = repo(name, ".venv/\n.uv-cache/\noutput/\n*.shard\n");
  for (const path of MODEL) write(root, path, `${path} weights`);
  write(root, ".venv/pyvenv.cfg", "home = /usr/bin\n");
  write(root, ".uv-cache/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n");
  for (let index = 0; index < 400; index++) {
    write(root, `.venv/lib/site-packages/pkg${index}/__init__.py`, "");
    write(root, `.uv-cache/archive-v0/${index}/file.whl`, "");
  }
  // Long folder names: Git's list of these files alone is more than 4 MB.
  const deep = ["a", "b", "c"].map((letter) => letter.repeat(240)).join("/");
  for (let index = 0; index < 6000; index++) write(root, `data/${deep}/${index}.shard`, "s");
  return root;
}

describe("a step's results reach the task, however many files", () => {
  it("everything is found; only marked environments and caches stay behind", async () => {
    const worker = workerFolder("w1");
    // The listing that failed before: every ignored file, one by one, is more than 4 MB.
    const everything = execFileSync(
      "git",
      ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"],
      { cwd: worker, maxBuffer: Number.POSITIVE_INFINITY },
    );
    expect(everything.length).toBeGreaterThan(4 * 1024 * 1024);

    const { files, left } = await ignoredFiles(git, worker);
    const paths = new Set(files.map((file) => file.path));
    for (const path of MODEL) expect(paths.has(path)).toBe(true);
    expect([...paths].filter((path) => path.endsWith(".shard"))).toHaveLength(6000);
    expect(left).toEqual([
      { path: ".uv-cache", kind: "cache" },
      { path: ".venv", kind: "environment" },
    ]);
    expect(
      [...paths].some((path) => path.startsWith(".venv/") || path.startsWith(".uv-cache/")),
    ).toBe(false);

    const task = repo("t1");
    const carried = await carryFromWorker(git, worker, task);
    expect(carried.failed).toEqual([]);
    expect(carried.moved).toHaveLength(MODEL.length + 6000);
    for (const path of MODEL)
      expect(readFileSync(join(task, path), "utf8")).toBe(`${path} weights`);
    // The environment stays with the worker.
    expect(existsSync(join(worker, ".venv/pyvenv.cfg"))).toBe(true);
    expect(existsSync(join(task, ".venv"))).toBe(false);
  });

  it("a folder that only looks like a cache by name is still a result", async () => {
    const worker = repo("w2", "output/\n");
    write(worker, "output/cache/embeddings.npy", "vectors");
    write(worker, "output/fake-tag/CACHEDIR.TAG", "not the standard signature");
    write(worker, "output/fake-tag/result.csv", "1,2");
    const { files, left } = await ignoredFiles(git, worker);
    expect(left).toEqual([]);
    expect(files.map((file) => file.path).sort()).toEqual([
      "output/cache/embeddings.npy",
      "output/fake-tag/CACHEDIR.TAG",
      "output/fake-tag/result.csv",
    ]);
  });

  it("what can't be moved stays in the worker's folder and comes over on the next try", async () => {
    const worker = workerFolder("w3");
    const task = repo("t3");
    // Something in the way at one file's place in the task's copy.
    write(task, "output/qwen-lora/adapter_config.json/blocker", "x");
    const first = await carryFromWorker(git, worker, task);
    expect(first.failed.map((entry) => entry.path)).toEqual([
      "output/qwen-lora/adapter_config.json",
    ]);
    expect(existsSync(join(worker, "output/qwen-lora/adapter_config.json"))).toBe(true);
    expect(existsSync(join(task, "output/qwen-lora/adapter_model.safetensors"))).toBe(true);

    rmSync(join(task, "output/qwen-lora/adapter_config.json"), { recursive: true });
    const second = await carryFromWorker(git, worker, task);
    expect(second.failed).toEqual([]);
    expect(second.moved).toEqual(["output/qwen-lora/adapter_config.json"]);
    expect(readFileSync(join(task, "output/qwen-lora/adapter_config.json"), "utf8")).toBe(
      "output/qwen-lora/adapter_config.json weights",
    );
  });

  it("a listing that fails is reported, never read as nothing produced", async () => {
    const carried = await carryFromWorker(git, join(dir, "no-such-folder"), repo("t4"));
    expect(carried.moved).toEqual([]);
    expect(carried.failed).toHaveLength(1);
    expect(carried.failed[0]!.path).toBe(".");
    expect(carried.failed[0]!.reason).toMatch(/couldn't list/);
  });
});

describe("kept results reach the project", () => {
  it("a whole folder is placed; a placement that fails is reported and can be tried again", async () => {
    const task = repo("t5", "output/\n");
    for (const path of MODEL) write(task, path, `${path} weights`);
    const project = repo("p5", "output/\n");
    mkdirSync(join(project, "output/qwen-lora"), { recursive: true });
    chmodSync(join(project, "output/qwen-lora"), 0o555);
    const { files } = await ignoredFiles(git, task);
    const chosen = chosenFiles(files, ["output/qwen-lora"]);
    expect(chosen).toHaveLength(MODEL.length);

    const first = placeProduced(task, project, chosen, []);
    expect(first.placed).toEqual([]);
    expect(first.failed.map((entry) => entry.path).sort()).toEqual([...MODEL].sort());

    chmodSync(join(project, "output/qwen-lora"), 0o755);
    const second = placeProduced(task, project, chosen, []);
    expect(second.failed).toEqual([]);
    expect(second.placed.sort()).toEqual([...MODEL].sort());
    for (const path of MODEL)
      expect(readFileSync(join(project, path), "utf8")).toBe(`${path} weights`);
    // The task keeps its own copy.
    expect(existsSync(join(task, MODEL[0]!))).toBe(true);
  });
});

describe("in a task", () => {
  it("a worker's model comes over beside its environment; leftovers are retried and kept", async () => {
    const ctx = await fixture({
      delegate: true,
      implement: (cwd) => {
        writeFileSync(join(cwd, ".gitignore"), ".venv/\nout/\n");
        write(cwd, ".venv/pyvenv.cfg", "home = /usr/bin\n");
        for (let index = 0; index < 50; index++) write(cwd, `.venv/lib/pkg${index}.py`, "");
        write(cwd, `out/model-${Math.random()}/adapter.safetensors`, "weights");
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const state = await finished(ctx.app, ctx.taskId);
    const read = async () =>
      (await (await fetch(`${ctx.origin}/api/tasks/${ctx.taskId}/produced`)).json()) as {
        files: { path: string }[];
        notCarried: { path: string; folder: string }[];
      };
    const produced = await read();
    expect(produced.files.filter((file) => file.path.endsWith("adapter.safetensors"))).toHaveLength(
      state.workers.length,
    );
    expect(produced.files.some((file) => file.path.startsWith(".venv/"))).toBe(false);
    expect(existsSync(join(state.workers[0]!.worktreePath!, ".venv/pyvenv.cfg"))).toBe(true);
    expect(produced.notCarried).toEqual([]);

    // A file that didn't come over when the step was accepted: its worker's folder is kept, the
    // review lists it, and opening the review brings it over.
    const worker = state.workers[0]!;
    write(worker.worktreePath!, "out/late/weights.bin", "late");
    const saved = ctx.app.coordinator.workflows.get(ctx.taskId)!;
    saved.workers[0]!.produced = {
      files: 1,
      replaced: [],
      notCarried: [{ path: "out/late/weights.bin", reason: "disk was full" }],
    };
    ctx.app.coordinator.workflows.save(ctx.taskId, saved);
    const refused = await fetch(
      `${ctx.origin}/api/lead/tasks/${ctx.taskId}/workers/${worker.input.id}/cleanup`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("still holds 1 file of its result");
    expect(existsSync(join(worker.worktreePath!, "out/late/weights.bin"))).toBe(true);

    const after = await read();
    expect(after.notCarried).toEqual([]);
    expect(after.files.some((file) => file.path === "out/late/weights.bin")).toBe(true);
    expect(
      ctx.app.coordinator.workflows.get(ctx.taskId)!.workers[0]!.produced?.notCarried,
    ).toBeUndefined();
  });
});
