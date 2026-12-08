import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationRepository } from "../../apps/server/src/db/conversation-repository.js";
import { Database } from "../../apps/server/src/db/database.js";
import { InboxRepository } from "../../apps/server/src/db/inbox-repository.js";
import { Repositories } from "../../apps/server/src/db/repositories.js";
import { TaskJournal } from "../../apps/server/src/db/task-journal.js";
import { createLogger } from "../../apps/server/src/logger.js";
import { OrchestrationStore } from "../../apps/server/src/orchestration/store.js";
import { FAKE_SELECTION } from "./fake-adapter.js";

const logger = createLogger({ toStdout: false, level: "error" });
const open: Array<{ dir: string; db: Database }> = [];

export function closeInboxFixtures(): void {
  for (const f of open.splice(0)) {
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
}

/** A lead task with a run, its transcript and inbox repository, on a fresh database. */
export function inboxFixture() {
  const dir = mkdtempSync(join(tmpdir(), "kith-inbox-"));
  const db = new Database(join(dir, "test.sqlite"), logger);
  open.push({ dir, db });
  const repos = new Repositories(db);
  const project = repos.createProject({
    name: "Inbox",
    canonicalPath: join(dir, "repo"),
    gitCommonDir: null,
    isGitRepo: true,
    baseRef: "main",
    defaultSelection: FAKE_SELECTION,
    harnessInstructions: null,
  });
  const task = repos.createTask({
    projectId: project.id,
    title: "Lead task",
    prompt: "Do it",
    acceptanceCriteria: "Works",
    baseRef: "main",
    selection: FAKE_SELECTION,
    priority: 2,
  });
  const core = new OrchestrationStore(db);
  const run = core.initialize(task.id, { leadAgentId: "lead" });
  const journal = new TaskJournal(db);
  const inbox = new InboxRepository(db, journal);
  const conversations = new ConversationRepository(db);
  const taskId = task.id;
  /** Adds a user message to the transcript and the inbox; returns its id. */
  const post = (text: string, extra: { reviewResultId?: string } = {}) =>
    db.transaction(() => {
      const message = conversations.createMessage({ taskId, role: "user", kind: "message", text });
      inbox.post(taskId, {
        messageId: message.id,
        seq: message.seq,
        at: message.createdAt,
        ...extra,
      });
      return message.id;
    });
  return { db, taskId, run, core, journal, inbox, conversations, post };
}
