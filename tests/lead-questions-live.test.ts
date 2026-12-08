// Lead questions with real leads, one per provider. Runs only with KITH_LIVE=1 (never in `just
// check`). Test models only: Codex gpt-6-luna, Claude Code haiku, OpenCode and pi
// opencode-go/deepseek-v4.1-flash. KITH_LIVE_RUNTIMES=codex,claude (…) runs some of them.
//
// Each case: a real `createApp` on spare ports with its own temporary data folder; a page with one
// open question ("Which platform should come first?") and a task made from it through the same
// draft route the Work on this dialog reads. The provider is the task's lead. The case checks that
// the lead's first plan asks the page's question (pageQuestion "pq1"), that the user's answer
// (option 0, through answerNeed) gets an outcome from the lead and the question becomes handled,
// and that the task goes on (a step running or completed). A provider whose CLI is missing or
// signed out is "not checked: <why>". Each case writes a JSON report (the plan revisions, the
// questions, the inbox and the lead's history) to KITH_LIVE_REPORT_DIR (default: the OS temp dir).
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeadQuestion, PageDraftResponse, PageSummary } from "@kith/contracts";
import { describe, expect, it } from "vitest";
import { createApp } from "../apps/server/src/app.js";

const CASES = [
  { runtime: "codex", model: "gpt-6-luna", reasoning: "low" },
  { runtime: "claude", model: "haiku", reasoning: "low" },
  { runtime: "opencode", model: "opencode-go/deepseek-v4.1-flash", reasoning: null },
  { runtime: "pi", model: "opencode-go/deepseek-v4.1-flash", reasoning: null },
] as const;
const only = process.env.KITH_LIVE_RUNTIMES?.split(",").map((name) => name.trim());
const RUNS = CASES.filter((entry) => !only || only.includes(entry.runtime));
/** Ports this test never uses: the user's own Kith and its pages, and the dev servers. */
const RESERVED_PORTS = new Set([8787, 8788, 8897, 8898]);

const FIRST_PLAN_MS = 12 * 60_000;
const HANDLED_MS = 10 * 60_000;
const CONTINUES_MS = 6 * 60_000;
const CASE_MS = FIRST_PLAN_MS + HANDLED_MS + CONTINUES_MS + 3 * 60_000;

const PQ1 = "Which platform should come first?";
const USER_WORDS = "Keep it small: one file and a short README.";
const SUMMARY: PageSummary = {
  title: "Tip calculator",
  summary: "A tiny tip calculator: enter a bill and a tip percentage, see the tip and the total.",
  sections: ["what", "done"],
  doneWhen: [
    { text: "A bill of 50 with 20% shows a tip of 10.00 and a total of 60.00", section: null },
  ],
  openQuestions: [{ text: PQ1, section: null }],
};
const HTML = `<!doctype html><html><body><main>
<section id="what"><h2>What it does</h2><p>Enter the bill amount and a tip percentage; the calculator shows the tip and the total, rounded to cents. It could be a command-line script or a small web page.</p></section>
<section id="done"><h2>Done when</h2><p>A bill of 50 with 20% shows a tip of 10.00 and a total of 60.00.</p></section>
</main></body></html>`;

type App = Awaited<ReturnType<typeof createApp>>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (runtime: string, text: string) => {
  const line = `[lead-questions ${runtime}] ${text}`;
  console.log(line);
  if (process.env.KITH_LIVE_LOG) appendFileSync(process.env.KITH_LIVE_LOG, `${line}\n`);
};

/** A port nothing listens on now, never one of the reserved ones. */
async function sparePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const value = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(value));
      });
    });
    if (!RESERVED_PORTS.has(port)) return port;
  }
}

/** An empty project in its own Git repository. */
function makeProject(dir: string): string {
  const project = join(dir, "tips");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "README.md"), "# Tips\n\nA tip calculator will live here.\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
  return project;
}

/** Polls `read` until `done` holds; null when `ms` runs out first. */
async function waitFor<T>(
  read: () => T | Promise<T>,
  done: (value: T) => boolean,
  ms: number,
): Promise<T | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await read();
    if (done(value)) return value;
    await sleep(1000);
  }
  return null;
}

/** The lead's journal for the report: decisions, refusals, messages, in order. */
function historyOf(app: App, taskId: string) {
  const entries: unknown[] = [];
  let after = 0;
  for (let page = 0; page < 50; page++) {
    const batch = app.coordinator.core.history(taskId, after, 200);
    entries.push(...batch);
    if (batch.length < 200) break;
    after = batch[batch.length - 1]!.id as number;
  }
  return entries;
}

describe.runIf(process.env.KITH_LIVE === "1")("lead questions with real leads", () => {
  for (const { runtime, model, reasoning } of RUNS)
    it.concurrent(
      `${runtime} (${model}) asks the page's open question in its first plan and goes on after the answer`,
      async ({ skip }) => {
        const dir = mkdtempSync(join(tmpdir(), `kith-lead-questions-${runtime}-`));
        const project = makeProject(dir);
        const port = await sparePort();
        const pagesPort = await sparePort();
        const base = `http://127.0.0.1:${port}`;
        const app: App = await createApp({
          dataDir: join(dir, "data"),
          projectsRoot: dir,
          port,
          pagesPort,
          defaultMemoryReserveMb: 0,
        });
        const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
          const response = await fetch(base + path, {
            method,
            headers: { "Content-Type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          const value = response.status === 204 ? null : await response.json();
          if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
          return value as T;
        };
        let taskId: string | null = null;
        const report: Record<string, unknown> = { runtime, model, startedAt: new Date() };
        const writeReport = () => {
          if (taskId) {
            const state = app.coordinator.context(taskId);
            Object.assign(report, {
              taskId,
              phase: app.coordinator.core.get(taskId)?.phase,
              plan: state?.plan,
              planRevisions: state?.planRevisions,
              questions: app.coordinator.workflows.get(taskId)?.questions,
              settled: app.coordinator.workflows.get(taskId)?.settled,
              inbox: state?.inbox,
              blocker: state?.blocker,
              history: historyOf(app, taskId),
            });
          }
          const reportDir = process.env.KITH_LIVE_REPORT_DIR ?? join(tmpdir(), "kith-live-reports");
          mkdirSync(reportDir, { recursive: true, mode: 0o700 });
          const file = join(reportDir, `lead-questions-${runtime}-${Date.now()}.json`);
          writeFileSync(file, JSON.stringify(report, null, 2), { mode: 0o600 });
          log(runtime, `report ${file}`);
        };
        try {
          // The provider: installed and not signed out, or "not checked".
          const inventory = await api<{
            runtimes: Array<{
              runtime: string;
              available: boolean;
              account: { state: string; detail: string | null };
            }>;
          }>("GET", "/api/runtimes");
          const installed = inventory.runtimes.find((entry) => entry.runtime === runtime);
          const missing = !installed?.available
            ? "its CLI is not installed"
            : installed.account.state === "signed-out"
              ? `not signed in (${installed.account.detail ?? "no login"})`
              : null;
          if (missing) {
            log(runtime, `not checked: ${missing}`);
            skip();
            return;
          }

          await api("PATCH", "/api/settings/providers", { enabled: [runtime] });
          const imported = await api<{ project: { id: string } }>("POST", "/api/projects", {
            mode: "import",
            path: project,
          });
          const projectId = imported.project.id;
          // A provider's models are found in the background after start (pi's take a while):
          // wait for the test model to be listed, as the Pages live test does.
          const listed = await waitFor(
            () =>
              api<{ agents: Array<{ runtime: string; models: Array<{ id: string }> }> }>(
                "GET",
                "/api/pages/options",
              ),
            (options) =>
              options.agents.some(
                (entry) => entry.runtime === runtime && entry.models.some((m) => m.id === model),
              ),
            90_000,
          );
          if (!listed) {
            log(runtime, `not checked: ${model} is not listed for ${runtime} after 90 s`);
            skip();
            return;
          }
          // The lead: the test model only, the one enabled project agent.
          const agent = await api<{ id: string }>("POST", `/api/projects/${projectId}/agents`, {
            name: `Live ${runtime}`,
            runtime,
            // pi lists the test model as provider opencode-go, model deepseek-v4.1-flash.
            ...(runtime === "pi"
              ? { provider: model.split("/")[0], model: model.split("/").slice(1).join("/") }
              : { model }),
            ...(reasoning ? { reasoningEffort: reasoning } : {}),
            enabled: true,
            isDefault: true,
          });
          for (const other of await api<Array<{ id: string }>>(
            "GET",
            `/api/projects/${projectId}/agents`,
          ))
            if (other.id !== agent.id)
              await api("PATCH", `/api/projects/${projectId}/agents/${other.id}`, {
                enabled: false,
              });

          // The page, with one open question; the task from it as Work on this drafts it.
          const page = app.pages.repository.create({
            title: "Tip calculator",
            projectId,
            runtime,
            model,
            reasoning: null,
            folders: [],
          });
          const versions = join(app.config.dataDir, "pages", page.id, "versions");
          mkdirSync(versions, { recursive: true });
          writeFileSync(join(versions, "1.html"), HTML);
          app.pages.repository.addVersion({
            pageId: page.id,
            n: 1,
            whatChanged: "v1",
            sha256: "0".repeat(64),
            summary: SUMMARY,
          });
          const { draft } = await api<PageDraftResponse>(
            "GET",
            `/api/pages/${page.id}/versions/1/draft`,
          );
          expect(draft.prompt).toContain(`- [pq1] ${PQ1}`);
          const created = await api<{ id: string }>("POST", "/api/lead/tasks", {
            task: {
              projectId,
              title: draft.title,
              prompt: `${USER_WORDS}\n${draft.prompt}`,
              acceptanceCriteria: draft.acceptanceCriteria,
            },
            page: { pageId: page.id, version: 1, sections: "all" },
            policy: {
              leadAgentId: agent.id,
              continueAutomatically: true,
              allowMultipleAgents: false,
              allowInternalCommits: true,
              permissionLevel: "workspace",
              maxWallClockMs: CASE_MS,
            },
          });
          taskId = created.id;
          const id = taskId;
          log(runtime, `task ${id} on ${base}`);
          await app.coordinator.start(id);

          // 1. The first plan asks the page's question.
          const started = Date.now();
          const revisions = await waitFor(
            () => app.coordinator.workflows.planRevisions(id),
            (list) =>
              list.length > 0 ||
              ["needs_attention", "failed", "cancelled"].includes(
                app.coordinator.core.get(id)!.phase,
              ),
            FIRST_PLAN_MS,
          );
          const first = revisions?.[0];
          const questions = () => app.coordinator.workflows.get(id)!.questions ?? [];
          const firstQuestions = first
            ? questions().filter((question) => question.decisionId === first.decisionId)
            : [];
          report.firstPlan = {
            seconds: Math.round((Date.now() - started) / 1000),
            steps: first?.steps.map((step) => ({ id: step.id, title: step.title })),
            questions: firstQuestions,
            settled: app.coordinator.workflows.get(id)!.settled,
          };
          log(runtime, `first plan ${JSON.stringify(report.firstPlan)}`);
          expect(
            first,
            `no plan within ${FIRST_PLAN_MS / 60_000} min; phase ${app.coordinator.core.get(id)!.phase}`,
          ).toBeDefined();
          const asked = firstQuestions.find((question) => question.pageQuestion === "pq1");
          expect(asked, "the first plan asks pq1").toBeDefined();
          const question = asked as LeadQuestion;

          // 2. The user answers option 0 from the card; the lead handles it.
          const answeredAt = Date.now();
          await app.coordinator.answerNeed(id, `leadq:${question.id}`, {
            action: "answer",
            option: 0,
          });
          const current = () => questions().find((entry) => entry.id === question.id)!;
          const messageId = current().answer?.messageId ?? null;
          log(
            runtime,
            `answered "${question.options[0]?.label ?? "(no options)"}"; message ${messageId}`,
          );
          const handled = await waitFor(
            () => current().status,
            (status) => status === "handled" || status === "closed",
            HANDLED_MS,
          );
          const message = app.coordinator
            .context(id)!
            .inbox.find((entry) => entry.id === messageId);
          report.answer = {
            seconds: Math.round((Date.now() - answeredAt) / 1000),
            question: current(),
            message,
            planAfter: app.coordinator.workflows
              .planRevisions(id)
              .slice(1)
              .map((revision) => ({
                decisionId: revision.decisionId,
                reason: revision.reason,
                steps: revision.steps.map((step) => `${step.id} ${step.status}: ${step.title}`),
              })),
          };
          log(runtime, `after the answer ${JSON.stringify(report.answer)}`);
          expect(handled, `the question is ${current().status} after 10 min`).toBe("handled");
          expect(message?.status).toBe("answered");
          expect(["plan", "reply"]).toContain(message?.answer?.kind);

          // 3. The task goes on: some step runs or is done.
          const going = await waitFor(
            () => app.coordinator.workflows.get(id)!.plan,
            (plan) => plan.some((step) => ["running", "completed"].includes(step.status)),
            CONTINUES_MS,
          );
          report.final = {
            phase: app.coordinator.core.get(id)!.phase,
            plan: app.coordinator.workflows
              .get(id)!
              .plan.map((step) => `${step.id} ${step.status}: ${step.title}`),
          };
          log(runtime, `final ${JSON.stringify(report.final)}`);
          expect(going, "a step running or completed").not.toBeNull();
        } finally {
          try {
            writeReport();
          } catch (error) {
            log(runtime, `report failed: ${String(error)}`);
          }
          if (taskId) await app.coordinator.stop(taskId, true).catch(() => undefined);
          await app.shutdown();
          rmSync(dir, { recursive: true, force: true });
        }
      },
      CASE_MS,
    );
});
