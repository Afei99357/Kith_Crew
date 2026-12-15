import { createApp } from "./app.js";
import { sweepStaleSandboxDirs } from "./sandbox/sandbox-manager.js";
import { checkGit } from "./util/git-version.js";

// Without a new enough Git, isolated tasks (Git worktrees) would fail: say so now. Kith still
// starts: a task in the project folder runs no Git (agents use it there if they find it).
const gitProblem = await checkGit();
if (gitProblem) {
  console.warn(
    `${gitProblem}\nTasks in a project folder still run; isolated tasks need a working Git.`,
  );
}

// Session folders of agent sandboxes whose Kith server died without cleaning up.
sweepStaleSandboxDirs();

const app = await createApp();
app.logger.info("Kith Crew listening", {
  url: `http://${app.config.host}:${app.server.port}`,
  pages: `http://${app.config.host}:${app.pageServer.port}`,
  dataDir: app.config.dataDir,
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.logger.info("Shutting down", { signal });
  try {
    await app.shutdown();
  } finally {
    process.exit(0);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
