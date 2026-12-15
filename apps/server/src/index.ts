import { createApp } from "./app.js";
import { sweepStaleSandboxDirs } from "./sandbox/sandbox-manager.js";
import { checkGit } from "./util/git-version.js";

// Without a new enough Git, Git-mode projects' tasks would fail at their first merge or
// baseline: say so now. Kith still starts: projects that are not Git repositories run tasks
// without Git at all (agents edit files in place; nothing is committed, diffed or undone).
const gitProblem = await checkGit();
if (gitProblem) {
  console.warn(
    `${gitProblem}\nKith will still run projects that are not Git repositories; tasks in Git repositories need a working Git.`,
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
