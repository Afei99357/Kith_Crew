// Follows output a job sends into a file instead of printing it (`python train.py > train.log
// 2>&1`), so the job's log, which the user watches, has it too. Nothing is guessed: the system
// says where each of the job's processes has its standard output and error (Linux: /proc,
// macOS: lsof). Output printed, or piped through tee, already reaches the log and is left alone.
//
// Runs in the job host under Node's own type stripping (no imports of local files).
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  statSync,
} from "node:fs";

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Copied per look and file; a file further behind than BEHIND is cut to its end. */
const PER_LOOK = 64 * 1024;
const BEHIND = 256 * 1024;
const NONE = Buffer.alloc(0);

interface Followed {
  fd: number;
  path: string;
  pos: number;
  /** A last line not yet complete. */
  held: Buffer;
  /** Not text (a model, an archive): never shown. */
  binary: boolean;
  /** After a cut: drop the rest of the line the cut landed in. */
  dropLine: boolean;
  /** Why the last copy failed, already said in the log ("" when it worked). */
  failed: string;
}

interface Target {
  key: string;
  path: string;
  size: number;
  /** Made by this job (so shown from its start). */
  fresh: boolean;
  open: () => number;
}

const descendants = (root: number, parents: Map<number, number>): number[] => {
  const found = [root];
  for (let at = 0; at < found.length; at++)
    for (const [pid, parent] of parents) if (parent === found[at]) found.push(pid);
  return found;
};

function linuxParents(): Map<number, number> {
  const parents = new Map<number, number>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      // "pid (name) state ppid …": the name may hold spaces and brackets.
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (ppid > 0) parents.set(Number(entry), ppid);
    } catch {
      // ended meanwhile
    }
  }
  return parents;
}

function linuxTargets(root: number, startedAt: number): Target[] {
  const targets: Target[] = [];
  for (const pid of descendants(root, linuxParents()))
    for (const fd of [1, 2]) {
      const link = `/proc/${pid}/fd/${fd}`;
      try {
        const stat = statSync(link);
        if (!stat.isFile()) continue;
        // Opened to append (>>) to a file older than the job: only what the job adds is its output.
        const flags = /^flags:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8"));
        const appends = flags ? (Number.parseInt(flags[1]!, 8) & 0o2000) !== 0 : false;
        targets.push({
          key: `${stat.dev}:${stat.ino}`,
          path: readlinkSync(link),
          size: stat.size,
          fresh: !appends || stat.birthtimeMs >= startedAt - 1000,
          // Through /proc: the same file whatever paths the sandbox shows the job.
          open: () => openSync(link, "r"),
        });
      } catch {
        // not ours to read (the sandbox's own helpers), or ended meanwhile
      }
    }
  return targets;
}

function macTargets(root: number, startedAt: number): Target[] {
  const ps = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  const parents = new Map<number, number>();
  for (const line of ps.stdout.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid) parents.set(pid, ppid);
  }
  const lsof = spawnSync(
    "lsof",
    ["-a", "-p", descendants(root, parents).join(","), "-d", "1,2", "-Fn"],
    { encoding: "utf8" },
  );
  const targets: Target[] = [];
  for (const line of (lsof.stdout ?? "").split("\n")) {
    if (!line.startsWith("n/")) continue;
    const file = line.slice(1);
    try {
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      targets.push({
        key: `${stat.dev}:${stat.ino}`,
        path: file,
        size: stat.size,
        fresh: stat.birthtimeMs >= startedAt - 1000,
        open: () => openSync(file, "r"),
      });
    } catch {
      // gone meanwhile
    }
  }
  return targets;
}

/**
 * `look()` finds new files the job's output goes to and copies what they gained into the log, in
 * whole lines; `finish()` copies the rest when the job has ended. Neither throws.
 */
export function followOutput(options: {
  /** The job's first process, once it runs. */
  rootPid: () => number | undefined;
  logFile: string;
  /** When the job started (ms). */
  startedAt: number;
  /** A Kith line in the log. */
  note: (line: string) => void;
}) {
  const followed = new Map<string, Followed>();
  const log = statSync(options.logFile);
  const logKey = `${log.dev}:${log.ino}`;
  const targets = process.platform === "linux" ? linuxTargets : macTargets;

  const find = () => {
    const root = options.rootPid();
    if (!root) return;
    for (const target of targets(root, options.startedAt)) {
      if (target.key === logKey || followed.has(target.key)) continue;
      try {
        followed.set(target.key, {
          fd: target.open(),
          path: target.path,
          pos: target.fresh ? 0 : target.size,
          held: NONE,
          binary: false,
          dropLine: false,
          failed: "",
        });
        options.note(`the job writes its output to ${target.path}; shown here`);
      } catch {
        // not readable: left alone
      }
    }
  };

  const copy = (file: Followed, last: boolean) => {
    const size = fstatSync(file.fd).size;
    if (size < file.pos) {
      // Written anew from its start.
      file.pos = 0;
      file.held = NONE;
    }
    if (file.binary) return;
    do {
      if (size - file.pos > BEHIND) {
        const skipped = size - file.pos - PER_LOOK;
        options.note(`skipped ${skipped} bytes of ${file.path} (more than can be shown)`);
        file.pos += skipped;
        file.held = NONE;
        file.dropLine = true;
      }
      const buffer = Buffer.alloc(Math.min(PER_LOOK, size - file.pos));
      const read = buffer.length ? readSync(file.fd, buffer, 0, buffer.length, file.pos) : 0;
      file.pos += read;
      let text = Buffer.concat([file.held, buffer.subarray(0, read)]);
      if (text.includes(0)) {
        file.binary = true;
        file.held = NONE;
        options.note(`${file.path} is not text; not shown`);
        return;
      }
      if (file.dropLine) {
        const end = text.indexOf(10);
        if (end < 0) {
          file.held = NONE;
          continue;
        }
        text = text.subarray(end + 1);
        file.dropLine = false;
      }
      const whole = last && file.pos >= size ? text.length : text.lastIndexOf(10) + 1;
      if (whole > 0) appendFileSync(options.logFile, text.subarray(0, whole));
      file.held = text.subarray(whole);
      // A last line without its line break still ends the log on its own line.
      if (last && file.pos >= size && whole > 0 && text[whole - 1] !== 10)
        appendFileSync(options.logFile, "\n");
    } while (last && file.pos < size);
  };

  // A failure is looked at again next time, and said in the log once, not at every look.
  let findFailed = "";
  const run = (last: boolean) => {
    if (!last)
      try {
        find();
        findFailed = "";
      } catch (error) {
        const why = reason(error);
        if (why !== findFailed) options.note(`could not look for the job's output files: ${why}`);
        findFailed = why;
      }
    for (const file of followed.values())
      try {
        copy(file, last);
        file.failed = "";
      } catch (error) {
        const why = reason(error);
        if (why !== file.failed) options.note(`could not copy the output of ${file.path}: ${why}`);
        file.failed = why;
      }
  };

  return {
    look: () => run(false),
    finish: () => {
      run(true);
      for (const file of followed.values())
        try {
          closeSync(file.fd);
        } catch {
          // already closed
        }
      followed.clear();
    },
  };
}
