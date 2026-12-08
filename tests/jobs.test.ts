/**
 * Long jobs (foundations phase 2): a job runs in a sandbox with the worker's rules, on its own
 * (a detached host), and reports through its files.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readJob, readJobAsks, startJob, stopJob } from "../apps/server/src/sandbox/jobs.js";
import { sandboxAvailable } from "../apps/server/src/sandbox/sandbox-manager.js";
import { isProcessAlive as alive } from "../apps/server/src/util/process.js";

const available = (await sandboxAvailable()).ok;
const dir = mkdtempSync(join(tmpdir(), "kith-jobs-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const options = (worktree: string) => ({
  runtime: null,
  worktree,
  argv: [],
  cwd: worktree,
  env: process.env,
  providerHome: { root: "" },
  allowedDomains: [],
  deniedDomains: [],
  ask: async () => ({ allow: false }) as never,
});

const settle = async (folder: string, ms = 30_000) => {
  for (let waited = 0; waited < ms; waited += 200) {
    const job = readJob(folder);
    if (job.status?.state === "exited" || job.lost) return job;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("job did not end");
};

describe.skipIf(!available)("a Kith job", () => {
  it("runs in the worker's sandbox and reports its exit code and output", async () => {
    const worktree = join(dir, "w1");
    mkdirSync(worktree);
    const folder = join(dir, "job1");
    const outside = join(homedir(), `.kith-job-test-${Date.now()}`);
    await startJob(
      folder,
      `echo start; echo inside > made.txt; echo x > ${outside} || echo outside-blocked; sleep 1; echo done; exit 3`,
      options(worktree) as never,
      { internet: false },
    );
    const job = await settle(folder);
    expect(job.status).toMatchObject({ state: "exited", exitCode: 3 });
    expect(job.output).toContain("start");
    expect(job.output).toContain("outside-blocked");
    expect(job.output).toContain("done");
    expect(existsSync(join(worktree, "made.txt"))).toBe(true);
    expect(existsSync(outside)).toBe(false);
  }, 60_000);

  it("starts beside a running session's placeholders and works in the worker's folder", async () => {
    // A live agent session in the folder has made srt's placeholder for .claude (protected).
    const worktree = join(dir, "w3");
    mkdirSync(join(worktree, ".claude"), { recursive: true });
    execFileSync("git", ["init", "-q", worktree]);
    const folder = join(dir, "job3");
    await startJob(folder, "pwd; echo ok > here.txt", options(worktree) as never, {
      internet: false,
    });
    const job = await settle(folder);
    expect(job.status).toMatchObject({ state: "exited", exitCode: 0 });
    expect(job.output).toContain(worktree);
    expect(existsSync(join(worktree, "here.txt"))).toBe(true);
  }, 60_000);

  it("uses local sockets only when its task allows them (multiprocessing)", async () => {
    const worktree = join(dir, "w-sockets");
    mkdirSync(worktree);
    const manager = `python3 -c "import multiprocessing as mp
with mp.Manager() as m: d = m.dict(); d['a'] = 1; print('manager', d['a'])"`;
    const blocked = join(dir, "job-sockets-off");
    await startJob(blocked, manager, options(worktree) as never, { internet: false });
    expect((await settle(blocked)).output).toContain("PermissionError");
    const allowed = join(dir, "job-sockets-on");
    await startJob(allowed, manager, { ...options(worktree), localSockets: true } as never, {
      internet: false,
    });
    const job = await settle(allowed);
    expect(job.output).toContain("manager 1");
    expect(job.status).toMatchObject({ state: "exited", exitCode: 0 });
  }, 60_000);

  it("can be stopped, with everything it started", async () => {
    const worktree = join(dir, "w2");
    mkdirSync(worktree);
    const folder = join(dir, "job2");
    await startJob(folder, "sleep 311 & sleep 311; echo never", options(worktree) as never, {
      internet: false,
    });
    const running = readJob(folder).status!;
    expect(running.state).toBe("running");
    expect(alive(running.hostPid)).toBe(true);
    stopJob(folder);
    const job = await settle(folder);
    expect(job.status?.state).toBe("exited");
    expect(job.output).not.toContain("never");
    expect(alive(running.pid)).toBe(false);
  }, 60_000);

  it("runs without a sandbox at Full access", async () => {
    const worktree = join(dir, "w4");
    mkdirSync(worktree);
    const folder = join(dir, "job4");
    await startJob(
      folder,
      "pwd; echo full",
      { unsandboxed: true, cwd: worktree, env: process.env },
      {
        internet: true,
      },
    );
    const job = await settle(folder);
    expect(job.status).toMatchObject({ state: "exited", exitCode: 0 });
    expect(job.output).toContain("full");
  }, 60_000);

  it("reaches only sites the task allowed, and says what it blocked", async () => {
    const worktree = join(dir, "w5");
    mkdirSync(worktree);
    const folder = join(dir, "job5");
    await startJob(
      folder,
      "curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.org || echo ' curl-failed'",
      options(worktree) as never,
      { internet: false },
    );
    const job = await settle(folder);
    // Not allowed yet: the job's host asks (through Kith) and holds the connection; curl gives up.
    expect(job.output).toContain("[kith] waiting for your permission to reach example.org");
    expect(job.output).toContain("curl-failed");
    expect(readJobAsks(folder)).toMatchObject([
      { id: "ask-1", host: "example.org", local: false, site: "example.org" },
    ]);
  }, 60_000);
});

describe.skipIf(!available)("a running job's permissions", () => {
  it("follow the task: a site allowed while the job runs is reachable on its next attempt", async () => {
    const { createServer } = await import("node:http");
    const { writeJobNetwork } = await import("../apps/server/src/sandbox/jobs.js");
    const server = createServer((_req, res) => res.end("hello")).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const worktree = join(dir, "n1");
      mkdirSync(worktree);
      const folder = join(dir, "jobn1");
      // Local services ask first here, so this one starts out not allowed.
      await startJob(
        folder,
        `for i in $(seq 1 40); do code=$(curl -s -m 3 --noproxy '' -x "$HTTP_PROXY" -o /dev/null -w '%{http_code}' http://localhost:${port}/); echo "try $i code=$code"; [ "$code" = 200 ] && exit 0; sleep 0.5; done; exit 9`,
        { ...options(worktree), noLocalServices: true } as never,
        { internet: false },
      );
      for (let waited = 0; waited < 15_000; waited += 200) {
        if (/try 2 code=/.test(readJob(folder, 100_000).output)) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const before = readJob(folder, 100_000);
      expect(before.status?.state).toBe("running");
      expect(before.output).not.toContain("code=200");
      expect(before.output).toContain(
        `[kith] waiting for your permission to reach localhost:${port}`,
      );
      expect(readJobAsks(folder)).toMatchObject([{ site: `localhost:${port}`, local: true }]);
      // The task is given the site: no restart.
      writeJobNetwork(folder, {
        internet: false,
        allowed: [`localhost:${port}`],
        denied: [],
        noLocalServices: true,
      });
      const job = await settle(folder);
      expect(job.status).toMatchObject({ state: "exited", exitCode: 0 });
      expect(readJob(folder, 100_000).output).toContain("code=200");
    } finally {
      server.close();
    }
  }, 60_000);
});

describe.skipIf(!available)("a site a running job may not reach yet", () => {
  const serve = async () => {
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => res.end("hello")).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    return { server, port: (server.address() as { port: number }).port };
  };
  const once = (port: number) =>
    `curl -s -m 30 --noproxy '' -x "$HTTP_PROXY" -o /dev/null -w 'code=%{http_code}' http://localhost:${port}/; echo; echo end`;
  const asked = async (folder: string) => {
    for (let waited = 0; waited < 15_000; waited += 100) {
      if (readJobAsks(folder).length) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("the job never asked");
  };

  it("the connection is held, and continues when the answer comes in time", async () => {
    const { writeJobNetwork } = await import("../apps/server/src/sandbox/jobs.js");
    const { server, port } = await serve();
    try {
      const worktree = join(dir, "a1");
      mkdirSync(worktree);
      const folder = join(dir, "joba1");
      await startJob(folder, once(port), { ...options(worktree), noLocalServices: true } as never, {
        internet: false,
      });
      await asked(folder);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(readJob(folder).status?.state).toBe("running");
      writeJobNetwork(folder, {
        internet: false,
        allowed: [`localhost:${port}`],
        denied: [],
        noLocalServices: true,
      });
      await settle(folder);
      // The one request, made before the answer, went through: no retry was needed.
      expect(readJob(folder, 100_000).output).toContain("code=200");
    } finally {
      server.close();
    }
  }, 60_000);

  it("a denial for this job refuses the held connection at once", async () => {
    const { writeJobNetwork } = await import("../apps/server/src/sandbox/jobs.js");
    const { server, port } = await serve();
    try {
      const worktree = join(dir, "a2");
      mkdirSync(worktree);
      const folder = join(dir, "joba2");
      await startJob(folder, once(port), { ...options(worktree), noLocalServices: true } as never, {
        internet: false,
      });
      await asked(folder);
      writeJobNetwork(folder, {
        internet: false,
        allowed: [],
        denied: [],
        noLocalServices: true,
        refused: [`localhost:${port}`],
      });
      const job = await settle(folder, 15_000);
      expect(job.output).toContain(`the user denied localhost:${port} for this job`);
      expect(job.output).not.toContain("code=200");
    } finally {
      server.close();
    }
  }, 60_000);
});

describe.skipIf(!available)("a job's output sent into a file", () => {
  const PY = (body: string) => `python3 -c "\nimport sys,time\n${body}\n"`;
  const waitFor = async (folder: string, text: string, ms = 20_000) => {
    for (let waited = 0; waited < ms; waited += 200) {
      if (readJob(folder, 200_000).output.includes(text)) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`"${text}" never appeared in the job's log`);
  };

  it("is shown in the job's log while it runs, complete at the end", async () => {
    const worktree = join(dir, "f1");
    mkdirSync(worktree);
    const folder = join(dir, "jobf1");
    await startJob(
      folder,
      `mkdir -p out && ${PY("for i in range(12):\n    print('redirected step', i); time.sleep(0.5)")} > out/sweep.log 2>&1; echo after`,
      options(worktree) as never,
      { internet: false },
    );
    // Seen while the job is still running.
    await waitFor(folder, "redirected step 2");
    expect(readJob(folder).status?.state).toBe("running");
    const job = await settle(folder);
    const output = readJob(folder, 200_000).output;
    expect(job.status).toMatchObject({ state: "exited", exitCode: 0 });
    expect(output).toContain("[kith] the job writes its output to");
    expect(output).toContain("out/sweep.log");
    for (let i = 0; i < 12; i++) expect(output).toContain(`redirected step ${i}\n`);
    expect(output).toContain("after");
  }, 60_000);

  it("also at Full access, where the job runs without a sandbox", async () => {
    const worktree = join(dir, "f6");
    mkdirSync(worktree);
    const folder = join(dir, "jobf6");
    await startJob(
      folder,
      `${PY("for i in range(6):\n    print('full step', i); time.sleep(0.5)")} > run.log 2>&1`,
      { unsandboxed: true, cwd: worktree, env: process.env },
      { internet: true },
    );
    await settle(folder);
    expect(readJob(folder, 200_000).output).toContain("full step 5");
  }, 60_000);

  it("output that is printed and saved with tee is not shown twice", async () => {
    const worktree = join(dir, "f2");
    mkdirSync(worktree);
    const folder = join(dir, "jobf2");
    await startJob(
      folder,
      "for i in 1 2 3 4 5 6; do echo teed $i; sleep 0.5; done | tee teed.log",
      options(worktree) as never,
      { internet: false },
    );
    await settle(folder);
    const output = readJob(folder, 200_000).output;
    expect(output.split("teed 3").length - 1).toBe(1);
    expect(output).not.toContain("[kith] the job writes its output to");
  }, 60_000);

  it("a file that is not text (a model, an archive) is not shown", async () => {
    const worktree = join(dir, "f3");
    mkdirSync(worktree);
    const folder = join(dir, "jobf3");
    await startJob(
      folder,
      `${PY("for i in range(6):\n    sys.stdout.buffer.write(bytes(range(256))*200); sys.stdout.flush(); time.sleep(0.5)")} > blob.bin; echo done`,
      options(worktree) as never,
      { internet: false },
    );
    await settle(folder);
    const output = readJob(folder, 2_000_000).output;
    expect(output).toContain("done");
    expect(output).not.toContain("\u0000");
    expect(output.length).toBeLessThan(2000);
  }, 60_000);

  it("a file the job appends to shows only what the job added", async () => {
    const worktree = join(dir, "f4");
    mkdirSync(worktree);
    writeFileSync(join(worktree, "old.log"), "OLD LINE FROM BEFORE\n");
    // The file must be older than the job.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const folder = join(dir, "jobf4");
    await startJob(
      folder,
      `${PY("for i in range(8):\n    print('added', i); time.sleep(0.5)")} >> old.log 2>&1`,
      options(worktree) as never,
      { internet: false },
    );
    await settle(folder);
    const output = readJob(folder, 200_000).output;
    expect(output).toContain("added 7");
    expect(output).not.toContain("OLD LINE FROM BEFORE");
  }, 60_000);

  it("a flood of output is cut, with a line saying so", async () => {
    const worktree = join(dir, "f5");
    mkdirSync(worktree);
    const folder = join(dir, "jobf5");
    await startJob(
      folder,
      `${PY("for i in range(60000):\n    print('row %06d ' % i + 'x'*80)\ntime.sleep(2.5)\nprint('LAST LINE')")} > big.csv 2>&1`,
      options(worktree) as never,
      { internet: false },
    );
    await settle(folder);
    const output = readJob(folder, 20_000_000).output;
    expect(output).toContain("LAST LINE");
    expect(output).toMatch(/\[kith\] skipped \d+ bytes of/);
    expect(output.length).toBeLessThan(1_500_000);
  }, 60_000);
});

describe("a job's full log for the page", () => {
  it("reads the end, older lines and new lines in whole lines; a finished job's last line too", async () => {
    const { mkdtempSync, writeFileSync, appendFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { readJobLog } = await import("../apps/server/src/sandbox/jobs.js");
    const folder = mkdtempSync(join(tmpdir(), "kith-joblog-"));
    const lines = Array.from({ length: 300 }, (_, i) => `TRAIN step ${i} loss é${i}`);
    writeFileSync(join(folder, "output.log"), `${lines.join("\n")}\n`);
    // The end: whole lines only, ending with the last one.
    const end = readJobLog(folder, { limit: 2000 });
    expect(end.text.startsWith("TRAIN step ")).toBe(true);
    expect(end.text.trimEnd().endsWith("TRAIN step 299 loss é299")).toBe(true);
    expect(end.start).toBeGreaterThan(0);
    // Scrolling up, part by part, gives back every line exactly once, in order.
    let text = end.text;
    let start = end.start;
    while (start > 0) {
      const older = readJobLog(folder, { before: start, limit: 2000 });
      expect(older.end).toBe(start);
      text = older.text + text;
      start = older.start;
    }
    expect(text).toBe(`${lines.join("\n")}\n`);
    // New output: only complete lines while it runs; the last partial line once it has ended.
    appendFileSync(join(folder, "output.log"), "TRAIN step 300\nTRIAL_DONE partial");
    const running = readJobLog(folder, { after: end.end });
    expect(running.text).toBe("TRAIN step 300\n");
    const finished = readJobLog(folder, { after: running.end, complete: true });
    expect(finished.text).toBe("TRIAL_DONE partial");
  });
});
