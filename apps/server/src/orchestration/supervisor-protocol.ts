import {
  type LeadDecision,
  questionHolds,
  type RuntimeSelection,
  TaskPageCommentsSchema,
} from "@kith/contracts";
import { taskPageCommentsText } from "../pages/page-comments.js";
import { userWordsOf } from "../pages/page-handoff.js";
import {
  assessCriteria,
  checkCoverage,
  criteriaPrompt,
  evidencePath,
  parseCriteria,
} from "./acceptance-criteria.js";
import { CommandError } from "./command-bridge.js";
import type { Execution, TaskCoordinator } from "./coordinator.js";
import { helperInstructions, knownAnswers, workerHelper } from "./helpers.js";
import { describeLeadAnswer } from "./lead-answer-schema.js";
import {
  canAnswerInChat,
  type LeadTurn,
  leadTurnLabel,
  openRequests,
  resolveMessages,
  targetStillCurrent,
} from "./lead-inbox.js";
import {
  answersSoFar,
  assertStepNotHeld,
  checkLaterPageQuestions,
  checkPageQuestions,
  closeQuestions,
  markHandled,
  QUESTIONS_FORMAT,
  recordQuestions,
  recordSettled,
  SETTLED_FORMAT,
  stampAsked,
} from "./lead-questions.js";
import { leadStage, stageLabel, stageQuestion, validActions } from "./lead-stage.js";
import { hiddenTaskSecrets, taskFileRules } from "./permission-gate.js";
import { mergePlanRevision, stepDefinition } from "./plan-revision.js";
import { planningRules } from "./planning-rules.js";
import { projectChecksText, taskChecks } from "./project-checks.js";
import { needsProtectedDecision, protectedFilesMessage } from "./protected-files.js";
import { checkRequest, REQUEST_FORMAT } from "./request-scope.js";

import { accountKeyOf, decideSlot } from "./session-slots.js";
import { BLOCKER_FORMAT, BLOCKER_KINDS_TEXT, leadStopAction } from "./step-blockers.js";
import {
  isPlain,
  nextPlanRevision,
  PLAN_REVISION_LIMIT,
  type PlanRevisionDraft,
  type WorkerRecord,
  type WorkflowState,
} from "./workflow-store.js";
export function supervisorPrompt(host: TaskCoordinator, taskId: string, turn?: LeadTurn): string {
  const task = host.repos.getTask(taskId)!;
  const run = host.core.get(taskId)!;
  const state = host.workflows.get(taskId)!;
  const stage = turn?.stage ?? leadStage(state);
  const handlingMessages = Boolean(turn?.messageIds.length);
  const reviewWorker =
    !handlingMessages && stage.kind === "review_worker"
      ? state.workers.find((worker) => worker.input.id === stage.workerId)
      : undefined;
  const transcript = host.transcript.list(taskId);
  // A message with comments on one of the task's pages is read as a page session reads them.
  const framed = new Map(
    transcript.flatMap((message) => {
      const comments = TaskPageCommentsSchema.safeParse(message.payload.pageComments);
      return comments.success ? [[message.id, taskPageCommentsText(comments.data)] as const] : [];
    }),
  );
  const allMessages = host.workflows.leadInbox
    .list(taskId)
    .map((message) => ({ ...message, text: framed.get(message.id) ?? message.text }));
  const inbox = allMessages.filter(({ id }) => turn?.messageIds.includes(id));
  const reviewSteps = handlingMessages
    ? []
    : stage.kind === "review_worker"
      ? (reviewWorker?.input.stepIds ?? [])
      : stage.kind === "assess_step" && stage.stepIds[0]
        ? [stage.stepIds[0]]
        : stage.kind === "assess_completion"
          ? state.plan.map(({ id }) => id)
          : [];
  const linkedRequirements = allMessages.flatMap(({ text, outcome }) => {
    const stepIds =
      outcome?.kind === "scheduled"
        ? (outcome.stepIds?.filter((id) => reviewSteps.includes(id)) ?? [])
        : [];
    return stepIds.length ? [{ stepIds, requirement: text }] : [];
  });
  const baselineRequirements = allMessages
    .filter(({ outcome }) => outcome?.kind === "satisfied")
    .map(({ text, outcome }) => ({ requirement: text, evidence: outcome?.note }));
  const earlierRequests = handlingMessages
    ? openRequests(state, allMessages).map(({ id, text, outcome }) => ({
        messageId: id,
        text,
        outcome,
      }))
    : [];
  const label = turn ? leadTurnLabel(turn) : stageLabel(stage);
  const stageAsk = handlingMessages
    ? "Decide what to do with the user messages below."
    : stageQuestion(stage, state, run.policy);
  // A request that only asks is answered in Chat (`canAnswerInChat`): said first, when it can be.
  const question =
    turn?.actions.includes("reply") &&
    canAnswerInChat(stage, state, parseCriteria(task.acceptanceCriteria).length > 0)
      ? `${ANSWER_IN_CHAT} ${stageAsk}`
      : stageAsk;
  const outstanding = state.workers.filter(
    (worker) => worker.dispatchState !== "cancelled" && worker.integrationState !== "verified",
  );
  const settled = state.workers
    .filter(
      (worker) => worker.dispatchState === "cancelled" || worker.integrationState === "verified",
    )
    .slice(-20);
  // The revision history (from its facts) where the saved state kept it, right after the plan;
  // the current-revision marker is not shown.
  const { latestRevision: _latest, ...saved } = state;
  const revisions = host.workflows
    .planRevisions(taskId)
    .map(({ decisionId, createdAt }) => ({ decisionId, createdAt }));
  const promptState = {
    ...Object.fromEntries(
      Object.entries(saved).flatMap(([key, value]) =>
        key === "plan"
          ? [
              [key, value],
              ["planRevisions", revisions],
            ]
          : [[key, value]],
      ),
    ),
    ...saved,
    inbox: undefined,
    sessionRestarts: undefined,
    // Shown in their own line (the open questions), not repeated here.
    questions: undefined,
    settled: undefined,
    planRevisions: revisions,
    totalLifetimeAssignments: state.workers.length,
    earlierAssignmentStates: state.workers.map((worker) => ({
      id: worker.input.id,
      dispatch: worker.dispatchState,
      integration: worker.integrationState,
    })),
    workers: [...outstanding, ...settled].map((worker) => ({
      ...worker,
      report: worker.report
        ? { ...worker.report, summary: worker.report.summary.slice(-6000) }
        : null,
      snapshot: worker.snapshot
        ? {
            ...worker.snapshot,
            patch:
              worker.input.id === reviewWorker?.input.id
                ? worker.snapshot.patch.slice(0, 24000)
                : "Diff omitted from prompt; persisted with the assignment.",
            truncated: worker.snapshot.truncated || worker.snapshot.patch.length > 24000,
          }
        : null,
    })),
  };
  const checkEvidence = host.verification
    .listRuns(taskId)
    .slice(-20)
    .map((run) => ({
      id: run.id,
      assignmentId: run.assignmentId ?? null,
      command: run.commandDisplay,
      result: run.result,
      exitCode: run.exitCode,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      stdout: run.stdoutExcerpt.slice(-4000),
      stderr: run.stderrExcerpt.slice(-4000),
    }));
  const history = transcript
    .filter(
      (message) =>
        message.status !== "streaming" &&
        message.status !== "failed" &&
        !allMessages.some(({ id, status }) => id === message.id && status !== "answered"),
    )
    .slice(-20)
    .map((message) => `${message.role}: ${(framed.get(message.id) ?? message.text).slice(-6000)}`)
    .join("\n\n");
  const allowed = turn?.actions ?? validActions(stage, run.policy);
  // Who can take work right now, decided by the same rule that starts sessions.
  const running = host.workflows.runningSessions();
  const limits = host.slotLimits();
  const now = new Date();
  const availability = run.policy.allowMultipleAgents
    ? host.agents
        .enabled(task.projectId)
        .filter(
          (agent) =>
            agent.id === run.policy.leadAgentId || run.policy.workerAgentIds.includes(agent.id),
        )
        .map((agent) => {
          const selection = host.workerSelectionOf(taskId, agent);
          const accountKey = accountKeyOf(selection);
          const slot = decideSlot({ taskId, accountKey, kind: "agent" }, running, limits, now);
          return {
            agentId: agent.id,
            name: agent.name,
            role:
              agent.id === run.policy.leadAgentId ? "lead (runs as an isolated worker)" : "worker",
            model: selection.model ?? "default model",
            canStartNow: slot.ok,
            why: slot.ok ? null : host.waitingText(accountKey, slot),
          };
        })
    : null;
  // The pages this task made: the card in the history can fall out of its window, and a change
  // to a page must name its pageId (or a duplicate page is made). Titles are agent text: JSON.
  const pagesMade = host.taskPagesMade(taskId);
  const pagesMadeNote = pagesMade.length
    ? `Pages this task made (title as JSON, pageId, latest version, and that version's file as Kith saved it: read it to review the page): ${JSON.stringify(pagesMade)}\nA step that changes one of these pages gives its pageId in its details; its agent submits with that pageId.\n`
    : "";
  // The fields of one plan step; what makes a good step is in the planning rules.
  const pageLinked = host.pageLinked(taskId);
  // Settling a page question is for the first plan only (later plans are refused it).
  const questionsFormat =
    pageLinked && state.latestRevision === null
      ? `${QUESTIONS_FORMAT} ${SETTLED_FORMAT}`
      : QUESTIONS_FORMAT;
  const planFields = `[{id,title,details,scope:["path"],dependsOn:[]${run.policy.allowMultipleAgents ? ',agent:"optional agent id"' : ""}${pageLinked ? ',pageSection:"optional page section id"' : ""}}]`;
  const formats: Record<string, string> = {
    reply:
      "reply with the direct answer in message. If the request is to read, explain, or summarize an attachment and asks for no repository change, give the answer in Chat using document page citations. Do not propose a code plan or use repository evidence for a document answer. When handling queued messages, include their messageOutcomes.",
    propose_work: `propose_work with plan:${planFields}, ${REQUEST_FORMAT} ${questionsFormat}`,
    update_plan: `update_plan with the complete revised plan (plan:${planFields}) and ${REQUEST_FORMAT} Steps that are completed, reported, running or assigned stay exactly as they are. A step whose attempt failed may name another agent: its next attempt goes to that agent. Steps that have not started are yours to change: edit, reorder, merge or split them, and drop one only when earlier work already did it or the user asked; say why in the reason. A step that failed keeps its part of the request: try again differently, or ask the user. New steps start pending. ${questionsFormat}`,
    implement_step: "implement_step with stepId of a ready step.",
    assess_step: 'assess_step with verdict "accept" or "reject" (say what must change in reason).',
    request_assignments:
      'request_assignments with assignments:[{id,objective,agentId,scope:["path"],stepIds:["plan-step-id"],supersedesAssignmentId:"only when replacing a failed assignment",successCriteria:["..."],attachmentIds:["optional attachment IDs"]}].',
    review_result:
      'review_result with verdict "accept" or "reject" (say what must change in reason; startOver: true only when the work went the wrong way). Accepting, include: [paths] adds files the worker made but did not commit (listed with its result) when they belong to the work.',
    propose_already_satisfied:
      'propose_already_satisfied with criteria:[{criterion:"AC1",outcome:"met",evidence:["repository/path.py:10"],reason:"..."}]. Use plain repository-relative paths, optionally followed by :line or :start-end. Cite at least one existing path per criterion. Use "objective" when no acceptance criteria are given.',
    confirm_no_changes:
      'confirm_no_changes with confirmationMessageId and messageOutcomes. Use this only for an unambiguous user confirmation of the saved no-change result and only if the other messages in this turn are questions you can answer. Use "answered" for the confirmation and for those questions. Kith supplies the closing confirmation.',
    propose_complete:
      'propose_complete with criteria:[{criterion:"AC1",outcome:"met|unmet|unverified",evidence:["verification run id or changed path"],reason:"..."}], one entry per acceptance criterion, identified by its id (AC1, AC2, …).',
    repair:
      "repair with your instructions for the next attempt in reason (it continues from this work: say what to change; startOver: true only when the work went the wrong way. Not for a merge conflict: Kith starts that attempt from the current task code with the original changes).",
    keep_waiting:
      "keep_waiting with a reason: the step waits for its login; Kith starts it when the login is free.",
    request_human: `request_human with a reason that tells the user exactly what you need. Use it only when the fix needs the user. A blocker comes from evidence (a worker's report, a check, or the user's message), not from a guess. Include blocker: ${BLOCKER_FORMAT}. Blocker kinds: ${BLOCKER_KINDS_TEXT} Never use code here: a problem in the code is for repair. Not for questions: ask those in your plan's questions.`,
  };
  // What the worker under review based its changes on.
  const reviewHelper = reviewWorker
    ? workerHelper(state, reviewWorker.input.id).map((question) => ({
        question: question.question,
        status: question.status,
        answer: question.answer,
      }))
    : [];
  const helper = [knownAnswers(state), helperInstructions(run.policy)].filter(Boolean).join("\n");
  const projectCommands = host.repos.getProject(task.projectId)?.verificationCommands ?? [];
  // The lead's questions still waiting for, or holding on, the user's answer.
  const asked = (state.questions ?? []).filter(questionHolds);
  // The answers the lead already handled (and the page questions it settled), kept in view.
  const answered = answersSoFar(state);
  // One statement of how this project is checked; without checks, how to assess instead.
  const checksNote =
    stage.kind === "assess_baseline"
      ? ""
      : taskChecks(projectCommands).length
        ? projectChecksText(projectCommands, false)
        : `${projectChecksText(projectCommands, false)} Kith's completion checks do not run without one. That is expected, not a failure: assess from the work and the agents' reported checks, and mark criteria without independent evidence unverified.`;
  return `You are the lead of this task. Inspect, decide, and answer. Kith runs the process: it starts workers, integrates accepted results, runs the project's checks and moves between stages. You answer one question per turn.
Objective: ${task.prompt}
Acceptance criteria:
${criteriaPrompt(parseCriteria(task.acceptanceCriteria))}
Policy: ${JSON.stringify({ continueAutomatically: run.policy.continueAutomatically, allowMultipleAgents: run.policy.allowMultipleAgents })}
Persisted workflow: ${JSON.stringify(promptState)}
Available allowed agents: ${JSON.stringify(host.agents.enabled(task.projectId).filter((agent) => agent.id === run.policy.leadAgentId || run.policy.workerAgentIds.includes(agent.id)))}
${availability ? `Agent availability: ${JSON.stringify(availability)}\n` : ""}Independent verification evidence: ${JSON.stringify(checkEvidence)}
Recent conversation: ${history}
Additional requirements reported as already satisfied: ${JSON.stringify(baselineRequirements)}
${state.blocker ? `Previous problem: ${state.blocker}\n` : ""}${asked.length ? `Your questions to the user (answers arrive as messages): ${JSON.stringify(asked.map((q) => ({ id: q.ref, text: q.text, waits: q.waits, status: q.status })))}\n` : ""}${answered.length ? `Answers so far: ${JSON.stringify(answered)}\n` : ""}
CURRENT STAGE: ${label}.
QUESTION: ${question}
${
  inbox.length
    ? `MESSAGES FROM THE USER (answer them now, oldest first):
${inbox.map(({ text }) => JSON.stringify(text)).join("\n")}
Put your answer to the user in message and give each of these messages a matching entry in messageOutcomes.
Message IDs in order: ${JSON.stringify(inbox.map(({ id }) => id))}
${inbox.some(({ reviewResultId }) => reviewResultId) ? `Review results at receipt: ${JSON.stringify(inbox.map(({ id, reviewResultId }) => ({ id, reviewResultId })))}` : ""}
Use answered for a question or conversational message. Use satisfied with a note naming the evidence if a requested change already exists.
When the user asks for an edit or deliverable that still needs work, use update_plan (propose_work for the initial plan) and mark the message scheduled with the stepIds that deliver it. Include the exact requested work in those steps. If a step is already assigned or underway, add a follow-up step for the change. Chat reply text reaches the user only. It cannot change a worker's assignment.
If you need the user to clarify a request, ask it in your plan's questions (propose_work or update_plan) and give the message a clarification outcome with the question in note. Decline a request only when Kith's rules or the user's own instructions don't allow it, with declined and the reason in note; it stays listed for the user. Doubt that it can be done is not a reason to decline (planning rule 1).
${
  earlierRequests.length
    ? `Earlier requests: ${JSON.stringify(earlierRequests)}
If the latest message answers a clarification, give the original request an outcome too.`
    : ""
}
END MESSAGES FROM THE USER`
    : ""
}
${
  linkedRequirements.length
    ? `Requirements for the work under review: ${JSON.stringify(linkedRequirements)}
Check these requirements against the work and give a verdict. If a required change is missing, request rework. Kith updates the linked request status from the plan.`
    : ""
}
${checksNote}
${pagesMadeNote}${reviewHelper.length ? `Helper answers ${reviewWorker!.input.id} received while working: ${JSON.stringify(reviewHelper)}\n` : ""}${helper ? `${helper}\n` : ""}Answer with exactly one Kith command containing a unique id, an action, a reason and the action's fields. Valid actions now:
${allowed.map((action) => `- ${formats[action] ?? action}`).join("\n")}
${allowed.some((action) => action === "propose_work" || action === "update_plan") ? `${planningRules({ delegation: run.policy.allowMultipleAgents, pageLinked, inFolder: run.policy.workspace === "project" })}\n` : ""}Rules: worker reports and reported steps are claims, not proof; never call missing evidence passed. Workers run in their own sandboxes: you cannot observe a running worker (not its processes, files, devices or output), and what you know about one comes only from its report and from Kith. When asked what a worker is doing, say you can't see its live progress and point to its activity in Plan & progress; never present its assignment or your own checks as its progress. Final merge and push always stay with the user.`;
}
export async function applyDecision(
  host: TaskCoordinator,
  execution: Execution,
  decision: LeadDecision,
): Promise<void> {
  const { taskId, generation } = execution;
  const policy = host.core.get(taskId)!.policy;
  const before = host.workflows.get(taskId)!;
  const selections = new Map<string, RuntimeSelection>();
  const task = host.repos.getTask(taskId)!;
  for (const assignment of decision.assignments ?? []) {
    if (assignment.attachmentIds?.some((id) => !host.attachments.forTask(taskId, id)))
      throw new CommandError("INVALID_COMMAND", "Assign attachments belonging to this task.");
  }
  // Each worker on the model chosen for it in the task, else its agent's default. With delegation
  // on, the lead may take a step itself: an isolated worker on the task's lead selection (or the
  // model chosen for the lead as a worker); the supervising session stays separate and read-only.
  for (const [agentId, selection] of host.allowedSelections(taskId))
    selections.set(agentId, selection);
  const fingerprint = await host.workspace.fingerprint(
    before.workspace!.path,
    isPlain(before.workspace!),
  );
  const contentFingerprint =
    decision.action === "propose_complete"
      ? await host.workspace.contentFingerprint(before.workspace!.path, isPlain(before.workspace!))
      : null;
  const checkingBaseline =
    decision.action === "propose_already_satisfied" ||
    (decision.action === "propose_complete" && before.completion?.kind === "already_satisfied");
  const snapshot = checkingBaseline
    ? await host.workspace.baselineSnapshot(before.workspace!)
    : null;
  const project = host.repos.getProject(task.projectId)!;
  const hideSecretFiles = execution.hideSecretFiles ?? project.hideSecretFiles;
  const checks = JSON.stringify(taskChecks(project.verificationCommands ?? []));
  const criteria = parseCriteria(task.acceptanceCriteria);
  const evidencePaths = await host.workspace.changedPaths(before.workspace!);
  // A no-VCS task has no Git tree to list: its evidence is what the checks and reports say.
  if (snapshot && !isPlain(before.workspace!)) {
    const listing = await host.workspace.raw(before.workspace!.path, [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      snapshot.tree,
    ]);
    const hidden =
      policy.permissionLevel === "full" || !hideSecretFiles
        ? []
        : hiddenTaskSecrets(
            before.workspace!.path,
            [
              ...host.repos.getPermissionRules(task.projectId),
              ...taskFileRules(before.fileReadGrants),
            ],
            before.folderReadGrants ?? [],
          );
    evidencePaths.push(...listing.split("\0").filter((path) => path && !hidden.includes(path)));
  }
  const knownEvidence = new Set([
    ...before.verification.runIds,
    ...evidencePaths,
    // Only accepted results: a kept attempt that was never accepted is not evidence of the result.
    ...before.workers.flatMap((worker) =>
      worker.sourceSha && worker.reviewState === "accepted" ? [worker.sourceSha] : [],
    ),
  ]);
  const hiddenSecrets =
    decision.action === "request_human" &&
    policy.permissionLevel !== "full" &&
    hideSecretFiles &&
    decision.blocker?.kind === "permission" &&
    decision.blocker.access?.some(({ kind }) => kind === "file")
      ? hiddenTaskSecrets(
          before.workspace!.path,
          [
            ...host.repos.getPermissionRules(task.projectId),
            ...taskFileRules(before.fileReadGrants),
          ],
          before.folderReadGrants ?? [],
        )
      : [];
  // Accepting with files the worker left out: Kith commits them onto its result first.
  let included: Pick<WorkerRecord, "sourceSha" | "left" | "snapshot"> | undefined;
  if (decision.action === "review_result" && decision.include?.length) {
    if (decision.verdict !== "accept")
      throw new CommandError("INVALID_COMMAND", "include is only for accepting a result.");
    const worker = before.workers.find((entry) => entry.input.id === decision.assignmentId);
    if (worker?.dispatchState !== "completed" || !worker.report)
      throw new CommandError("NOT_READY", "Review requires a completed worker report and verdict.");
    try {
      included = await host.workspace.includeLeft(taskId, worker, decision.include);
    } catch (error) {
      throw new CommandError(
        "INVALID_COMMAND",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  if (!host.current(execution)) return;
  const turn = execution.leadTurn!;
  decision.expectedRevision = host.core.get(taskId)!.revision;
  let stale = false;
  let closed = false;
  let transcriptId: string | undefined;
  const confirmationResult =
    decision.action === "confirm_no_changes"
      ? host.workflows.leadInbox.list(taskId, { ids: [decision.confirmationMessageId ?? ""] })[0]
          ?.reviewResultId
      : undefined;
  if (decision.action === "confirm_no_changes") {
    if (
      !turn.actions.includes(decision.action) ||
      !confirmationResult ||
      !decision.messageOutcomes?.every(({ kind }) => kind === "answered")
    )
      throw new CommandError(
        "NOT_READY",
        "Close only on explicit approval of the current review. Address any new requirements first.",
      );
    await host.checkNoChangesApproval(taskId, confirmationResult, execution.id);
    decision.expectedRevision = host.core.get(taskId)!.revision;
    if (!host.current(execution)) return;
  }
  const apply = (state: WorkflowState): PlanRevisionDraft | undefined => {
    // The plan revision this decision makes, if any (recorded as its plan_revised fact).
    let revised: PlanRevisionDraft | undefined;
    const previousPlan = state.plan;
    const deliver = (kind: "reply" | "plan" | "other") => {
      const revision = revised ? state.latestRevision!.revision : undefined;
      const { ids, outcomes } = stale
        ? { ids: [], outcomes: new Map() }
        : resolveMessages(
            state,
            host.workflows.leadInbox.list(taskId),
            turn,
            decision,
            previousPlan,
            revision,
          );
      // The lead has handled the answers among these messages: their questions release their steps.
      markHandled(state, [...outcomes.keys()]);
      const inbox = new Map(host.workflows.leadInbox.list(taskId).map((row) => [row.id, row]));
      for (const [messageId, outcome] of outcomes) {
        // A follow-up the lead declined stays visible beside the request (only the user drops scope).
        if (outcome.kind === "declined")
          state.declined = [
            ...(state.declined ?? []).filter((entry) => entry.messageId !== messageId),
            {
              messageId,
              text: (inbox.get(messageId)?.text ?? "").slice(0, 1000),
              note: outcome.note ?? "",
              at: new Date().toISOString(),
            },
          ];
        else if (state.declined?.some((entry) => entry.messageId === messageId))
          state.declined = state.declined.filter((entry) => entry.messageId !== messageId);
      }
      for (const [messageId, outcome] of outcomes)
        host.workflows.leadInbox.setOutcome(taskId, messageId, outcome, {
          decisionId: decision.id,
          ...(revision ? { revision } : {}),
        });
      const scheduled =
        decision.messageOutcomes
          ?.filter(({ kind }) => kind === "scheduled")
          .map(({ messageId }) => messageId) ?? [];
      const chat = execution.leadChat!;
      transcriptId = host.conversations.createMessage({
        taskId,
        attemptId: chat.attemptId,
        sessionId: execution.sessionId,
        agentId: policy.leadAgentId,
        agentName: "Lead · Supervisor",
        role: "assistant",
        kind: "message",
        dedupeKey: `workflow:${chat.attemptId}`,
        text: decision.message ?? describeLeadAnswer(decision),
        reasoning: chat.reasoning,
        payload: {
          ...(chat.activity.length ? { activity: chat.activity } : {}),
          ...(chat.documentCoverage?.length ? { documentCoverage: chat.documentCoverage } : {}),
        },
      }).id;
      if (ids.length) {
        decision.answersMessageIds = ids;
        const at = new Date().toISOString();
        const answer = { kind, decisionId: decision.id, ...(revision ? { revision } : {}) };
        host.workflows.leadInbox.answer(taskId, execution.id, ids, answer, at, transcriptId);
        // A request from an earlier turn that this revision reschedules now points at it.
        host.workflows.leadInbox.relinkAnswer(
          taskId,
          ids.filter((id) => scheduled.includes(id)),
          answer,
          transcriptId,
        );
        if (revised && scheduled.length) revised.messageIds = scheduled;
      }
      if (!stale) host.workflows.leadInbox.commit(taskId, execution.id);
    };
    if (decision.generation !== generation)
      throw new CommandError("NOT_READY", "Stale supervisor decision generation.");
    const stage = turn.stage;
    const handlingMessages = turn.messageIds.length > 0;
    if (decision.action === "confirm_no_changes") {
      // The approval was checked (with I/O) before this transaction; the result it checked
      // must still be the one under review now.
      if (state.completion?.id !== confirmationResult)
        throw new CommandError(
          "NOT_READY",
          "The review result changed while Kith checked it. Ask the user to approve the current result.",
        );
      closed = true;
      // Its notification is recorded here and published after the decision commits.
      host.acceptNoChanges(taskId, state, confirmationResult!, generation, {
        messageId: decision.confirmationMessageId!,
        turnMessageIds: turn.messageIds,
      });
      decision.message = "Closed with no changes.";
      deliver("reply");
      return;
    }
    if (decision.action === "reply") {
      // The task's own answer: a reply while planning, before any plan, in a task without
      // criteria, that promises no work and asks nothing back (however the turn started).
      const directAnswer =
        turn.actions.includes("reply") &&
        canAnswerInChat(stage, state, parseCriteria(task.acceptanceCriteria).length > 0) &&
        !(decision.messageOutcomes ?? []).some(
          ({ kind }) => kind === "scheduled" || kind === "clarification",
        );
      if (
        !directAnswer &&
        !host.workflows.leadInbox.list(taskId, { status: ["reading"], ids: turn.messageIds }).length
      )
        throw new CommandError("NOT_READY", "No unread messages were included in this turn.");
      state.corrections = 0;
      state.noProgress = 0;
      deliver("reply");
      if (directAnswer && !host.workflows.leadInbox.queued(taskId).length) {
        state.answeredInChat = true;
        // The task ends here: its questions still waiting are closed (this state is saved last).
        closeQuestions(state, new Date().toISOString());
        const current = host.repos.getTask(taskId)!;
        host.repos.completeTask(
          taskId,
          [current.status],
          { kind: "already_satisfied" },
          "Answered in Chat.",
        );
        host.workflows.dequeue(taskId);
        host.events.append("task.updated", {
          taskId,
          projectId: current.projectId,
          payload: { status: "done", summary: "Answered in Chat." },
        });
        closed = true;
        return;
      }
      if (
        state.completion?.kind === "already_satisfied" &&
        decision.messageOutcomes?.some(({ kind }) => kind === "satisfied" || kind === "declined")
      ) {
        state.completion = null;
        state.criteria = [];
        state.verification.status = "not_run";
        state.stepId = null;
      }
      return;
    }
    // Kith knows which step or worker the question is about; the lead never has to name it,
    // and the two review answers mean the same thing.
    if (
      !handlingMessages &&
      stage.kind === "review_worker" &&
      ["review_result", "assess_step"].includes(decision.action)
    ) {
      decision.action = "review_result";
      decision.assignmentId = stage.workerId;
    } else if (
      !handlingMessages &&
      stage.kind === "assess_step" &&
      ["review_result", "assess_step"].includes(decision.action)
    ) {
      decision.action = "assess_step";
      decision.stepId = stage.stepIds[0];
    } else if (
      !handlingMessages &&
      stage.kind === "repair_worker" &&
      decision.action === "request_assignments"
    ) {
      decision.action = "repair";
      decision.assignments = [];
    } else if (stage.kind === "revise" && decision.action === "propose_work") {
      decision.action = "update_plan";
    }
    const allowed = turn.actions;
    if (!allowed.includes(decision.action))
      throw new CommandError(
        "INVALID_COMMAND",
        `"${decision.action}" is not available while ${leadTurnLabel(turn)}. Valid actions now: ${allowed.join(", ")}.`,
        { stage: handlingMessages ? "messages" : stage.kind, validActions: allowed },
      );
    if (
      !targetStillCurrent(turn, state, decision.action) ||
      (["propose_complete", "propose_already_satisfied"].includes(decision.action) &&
        host.workflows.leadInbox.queued(taskId).length)
    ) {
      stale = true;
      decision.action = "reply";
      decision.assignments = [];
      delete decision.plan;
      delete decision.stepId;
      delete decision.assignmentId;
      delete decision.verdict;
      delete decision.criteria;
      delete decision.blocker;
      delete decision.messageOutcomes;
      if (decision.message) deliver("reply");
      return;
    }
    if (["review_result", "assess_step"].includes(decision.action) && !decision.verdict)
      throw new CommandError("INVALID_COMMAND", 'Answer with verdict "accept" or "reject".');
    if (
      !state.plan.length &&
      ![
        "propose_work",
        "update_plan",
        "request_human",
        "propose_already_satisfied",
        "propose_complete",
      ].includes(decision.action)
    )
      throw new CommandError(
        "NOT_READY",
        "A persisted plan is required before implementation or delegation.",
      );
    let progress = false;
    if (["propose_work", "update_plan"].includes(decision.action)) {
      // The first plan of a page task asks or settles each of the page's open questions; checked
      // before anything is recorded, so a refused plan leaves no trace.
      const pageQuestions = host.pageQuestions(taskId);
      if (state.latestRevision === null && pageQuestions?.length) {
        const task = host.repos.getTask(taskId)!;
        checkPageQuestions(
          pageQuestions,
          decision,
          `${userWordsOf(task.prompt)}\n${task.title}\n${task.acceptanceCriteria ?? ""}`,
          host.pageWords(taskId) ?? "",
        );
        recordSettled(state, decision, new Date().toISOString());
      } else checkLaterPageQuestions(pageQuestions, decision);
      if (!turn.approved) {
        for (const worker of state.workers)
          if (worker.dispatchState === "proposed") worker.dispatchState = "cancelled";
      }
      // Kith keeps the past; the lead's plan only shapes the future (see plan-revision.ts).
      const { plan, dropped } = mergePlanRevision(state.plan, decision.plan ?? [], state.workers);
      // Scope by evidence: every part of the request stays covered, or the user took it out.
      state.request = checkRequest(
        state.request,
        decision.request ?? [],
        plan,
        new Set([
          ...host.transcript
            .list(taskId)
            .filter((message) => message.role === "user")
            .map((message) => message.id),
          ...host.workflows.leadInbox.list(taskId).map((row) => row.id),
        ]),
      );
      const droppedIds = new Set(dropped.map((step) => step.id));
      for (const worker of state.workers)
        if (
          worker.dispatchState === "failed" &&
          worker.input.stepIds?.length &&
          worker.input.stepIds.every((id) => droppedIds.has(id))
        ) {
          worker.dispatchState = "cancelled";
          worker.reviewState = "superseded";
        }
      const shape = (steps: typeof plan) =>
        JSON.stringify(steps.map((step) => [step.id, stepDefinition(step)]));
      const material = shape(plan) !== shape(state.plan);
      progress = JSON.stringify(plan) !== JSON.stringify(state.plan);
      state.plan = plan;
      // Checked against the plan this decision made; asking the user counts as progress.
      recordQuestions(state, decision, new Date().toISOString());
      if (decision.questions?.length) progress = true;
      if (plan.length) delete state.answeredInChat;
      if (material && state.completion) {
        state.completion = null;
        state.criteria = [];
        state.verification.status = "not_run";
      }
      revised = {
        steps: structuredClone(plan),
        createdAt: new Date().toISOString(),
        dropped: dropped.map(({ id, title }) => ({ id, title })),
      };
      if (nextPlanRevision(state, decision.id) > PLAN_REVISION_LIMIT)
        throw new CommandError("NOT_READY", "Plan revision limit reached; request human input.");
      // Adapting the plan is not failed work, so it does not use Max retries. Endless
      // replanning is bounded by the no-progress limit and the revision cap.
      if (material) state.approved = policy.continueAutomatically;
      state.stepId = null;
      if (decision.assignments.length) {
        if (!policy.allowMultipleAgents)
          throw new CommandError("NOT_READY", "Delegation is disabled.");
        state.approved = policy.continueAutomatically;
        host.workflows.addWorkers(state, decision.assignments, selections);
        state.stepId = null;
        progress = true;
      }
    } else if (decision.action === "assess_step") {
      const step = state.plan.find((entry) => entry.id === decision.stepId);
      if (step?.status !== "reported")
        throw new CommandError(
          "NOT_READY",
          `Assessment requires a reported step; step ${decision.stepId} is ${step?.status ?? "unknown"}.${step?.status === "pending" ? " Run it first with implement_step (the implementation turn can run tests and commands) or assign it to a worker." : ""}`,
        );
      step.status = decision.verdict === "accept" ? "completed" : "failed";
      step.outcome = `${step.outcome ?? ""}\nAssessment: ${decision.reason}`.slice(-10000);
      state.stepId = null;
      progress = true;
    } else if (decision.action === "implement_step") {
      if (state.workers.some((worker) => worker.dispatchState === "running"))
        throw new CommandError(
          "NOT_READY",
          "Lead implementation must wait for worker writers to settle.",
        );
      if (!state.approved)
        throw new CommandError("NOT_READY", "Implementation requires an approved plan.");
      const step = state.plan.find((entry) => entry.id === decision.stepId);
      if (!step)
        throw new CommandError("NOT_READY", `Step ${decision.stepId} isn't a step in the plan.`);
      if (!["pending", "failed", "blocked"].includes(step.status))
        throw new CommandError(
          "NOT_READY",
          `Step ${step.id} is ${step.status}; only pending, failed or blocked steps can be implemented.`,
        );
      assertStepNotHeld(state, step.id);
      const unfinished = step.dependsOn.filter(
        (id) => !state.plan.some((entry) => entry.id === id && entry.status === "completed"),
      );
      if (unfinished.length)
        throw new CommandError(
          "NOT_READY",
          `Step ${step.id} depends on ${unfinished.join(", ")}, which ${unfinished.length === 1 ? "isn't" : "aren't"} completed yet.`,
        );
      if (step.status !== "pending") {
        state.repairs++;
        if (state.repairs > policy.maxRepairs)
          throw new CommandError(
            "LIMIT_REACHED",
            `Max retries reached (${policy.maxRepairs}): this step cannot be retried again. The user can resume with a message for a fresh allowance.`,
          );
      }
      state.stepId = step.id;
      step.status = "running";
      progress = true;
    } else if (decision.action === "request_assignments") {
      if (!policy.allowMultipleAgents)
        throw new CommandError("NOT_READY", "Delegation is disabled.");
      // Max retries counts redoing failed work: only replacements count, never new work.
      const replacements = decision.assignments.filter(
        (assignment) => assignment.supersedesAssignmentId,
      ).length;
      if (replacements) {
        state.repairs += replacements;
        if (state.repairs > policy.maxRepairs)
          throw new CommandError(
            "LIMIT_REACHED",
            `Max retries reached (${policy.maxRepairs}): no more replacements of failed work. New work is still allowed; the user can resume with a message for a fresh allowance.`,
          );
      }
      state.approved = policy.continueAutomatically;
      host.workflows.addWorkers(state, decision.assignments, selections);
      state.stepId = null;
      progress = true;
    } else if (decision.action === "review_result") {
      const worker = state.workers.find((entry) => entry.input.id === decision.assignmentId);
      if (worker?.dispatchState !== "completed" || !worker.report || !decision.verdict)
        throw new CommandError(
          "NOT_READY",
          "Review requires a completed worker report and verdict.",
        );
      if (decision.verdict === "accept") {
        if (included) Object.assign(worker, included);
        worker.reviewed = true;
        worker.reviewState = "accepted";
        state.stepId = null;
      } else {
        worker.reviewState = "rejected";
        worker.dispatchState = "cancelled";
        worker.startOver = decision.startOver === true || undefined;
        // Rework: the step goes back to Kith's schedule with the lead's notes; doing it again
        // counts as a retry.
        for (const step of state.plan)
          if (worker.input.stepIds?.includes(step.id) && step.status !== "completed") {
            step.status = "failed";
            step.outcome = `${step.outcome ?? ""}\nRework requested: ${decision.reason}`.slice(
              -10000,
            );
          }
        state.stepId = null;
      }
      progress = true;
    } else if (decision.action === "repair") {
      // The failed or conflicting work is replaced by a new attempt at its steps, which Kith
      // schedules with these instructions. It continues from this attempt's kept work (the same
      // agent in its folder, or a new folder on the kept result), unless startOver; a conflict
      // is merged again for the new attempt to resolve.
      const broken =
        stage.kind === "repair_worker"
          ? state.workers.find((entry) => entry.input.id === stage.workerId)
          : undefined;
      if (!broken) throw new CommandError("NOT_READY", "There is no failed work to repair.");
      broken.dispatchState = broken.dispatchState === "failed" ? "failed" : "cancelled";
      broken.repairRequested = true;
      broken.startOver = decision.startOver === true || undefined;
      for (const step of state.plan)
        if (broken.input.stepIds?.includes(step.id) && step.status !== "completed") {
          step.status = "failed";
          step.outcome = `${step.outcome ?? ""}\nRepair instructions: ${decision.reason}`.slice(
            -10000,
          );
        }
      state.stepId = null;
      progress = true;
    } else if (decision.action === "keep_waiting") {
      // The lead lets the used-up step wait for its login; it is not asked again this episode.
      const held =
        stage.kind === "worker_out_of_quota"
          ? state.workers.find((entry) => entry.input.id === stage.workerId)
          : undefined;
      if (!held?.fallbackExhausted)
        throw new CommandError("NOT_READY", "No step is waiting for a used-up login.");
      held.fallbackExhausted.answered = true;
      state.stepId = null;
      progress = true;
    } else if (decision.action === "request_integration") {
      const worker = state.workers.find((entry) => entry.input.id === decision.assignmentId);
      if (!worker?.reviewed || worker.reviewState !== "accepted")
        throw new CommandError("NOT_READY", "Integration requires an accepted worker review.");
      state.stepId = null;
    } else if (decision.action === "request_verification") {
      state.stepId = null;
      progress = state.verification.status === "not_run";
    } else if (decision.action === "request_human") {
      state.blocker = decision.reason;
      // The same structured stop as a worker's: the stop panel offers its actions.
      state.blockerAction = leadStopAction(
        decision.blocker,
        state.workspace?.path ?? null,
        hiddenSecrets,
      );
      state.stepId = null;
    } else if (decision.action === "propose_already_satisfied") {
      if (!snapshot?.unchanged)
        throw new CommandError(
          "NOT_READY",
          "The current workspace differs from its starting baseline.",
        );
      // A no-VCS task has no Git evidence to cite against: the user's own review is the check.
      if (!isPlain(before.workspace!))
        assertBaselineEvidence(decision, criteria, new Set(evidencePaths));
      state.completion = {
        id: decision.id,
        kind: "already_satisfied",
        status: "verifying",
        head: snapshot.head,
        tree: snapshot.tree,
        committedTree: snapshot.committedTree,
        repository: state.workspace!.commonDir,
        baseline: state.workspace!.baselineSha,
        checks,
        permissionLevel: policy.permissionLevel,
        requestIds: host.workflows.leadInbox
          .list(taskId)
          .filter(({ outcome }) => outcome?.kind === "satisfied")
          .map(({ id }) => id),
      };
      state.verification = { status: "not_run", fingerprint: null, runIds: [] };
      state.criteria = assessCriteria(decision.criteria!, criteria, knownEvidence, false);
      state.stepId = null;
      progress = true;
    } else if (decision.action === "propose_complete") {
      const baselineResult =
        state.completion?.kind === "already_satisfied" ? state.completion : null;
      if (baselineResult) {
        if (
          !snapshot?.unchanged ||
          snapshot.head !== baselineResult.head ||
          snapshot.tree !== baselineResult.tree ||
          checks !== baselineResult.checks ||
          policy.permissionLevel !== baselineResult.permissionLevel
        )
          throw new CommandError(
            "NOT_READY",
            "The verification target changed. Request input or propose the work needed.",
          );
        // A no-VCS task has no Git evidence to cite against: the user's own review is the check.
        if (!isPlain(before.workspace!)) assertBaselineEvidence(decision, criteria, knownEvidence);
      }
      if (
        state.plan.some((step) => !["reported", "completed"].includes(step.status)) ||
        state.workers.some(
          (worker) =>
            worker.dispatchState !== "cancelled" && worker.integrationState !== "verified",
        )
      )
        throw new CommandError(
          "NOT_READY",
          `Completion requires all planned work to settle. Unsettled steps: ${
            state.plan
              .filter((step) => !["reported", "completed"].includes(step.status))
              .map((step) => `${step.id} (${step.status})`)
              .join(", ") || "none"
          }. Run pending steps with implement_step or a worker assignment, then assess them.`,
        );
      if (
        state.verification.status === "not_run" ||
        (state.verification.contentFingerprint
          ? state.verification.contentFingerprint !== contentFingerprint
          : state.verification.fingerprint !== fingerprint)
      )
        throw new CommandError(
          "NOT_READY",
          "Completion requires fresh independent verification of this workspace state.",
        );
      if (state.verification.status === "failed")
        throw new CommandError(
          "NOT_READY",
          "Failed checks cannot pass completion. Request repair or human input.",
        );
      // The lead's assessment is a judgement: Kith records it for your review and marks what
      // it could not confirm, but never stops the task over it.
      state.criteria = assessCriteria(
        decision.criteria ?? [],
        criteria,
        knownEvidence,
        state.verification.status === "skipped",
      );
      state.completion = baselineResult
        ? { ...baselineResult, status: "review" }
        : { id: decision.id, kind: "implemented", status: "review" };
      host.workflows.recordReview(taskId, state.completion);
      if (baselineResult)
        decision.message = `The request is already satisfied at ${baselineResult.head.slice(0, 7)}. ${state.verification.status === "skipped" ? "No check command was configured." : "Kith's configured checks passed."} Review the evidence and confirm if you want to close this task.`;
      state.stepId = null;
      progress = true;
    }
    state.blocker = decision.action === "request_human" ? state.blocker : null;
    state.corrections = 0;
    state.noProgress = progress || state.lastEvidence !== fingerprint ? 0 : state.noProgress + 1;
    state.lastEvidence = fingerprint;
    if (state.noProgress >= policy.maxNoProgress && decision.action !== "request_human")
      throw new CommandError(
        "NOT_READY",
        "No-progress limit reached; request human input instead of repeating work.",
      );
    state.workspace!.fingerprint = fingerprint;
    deliver(revised ? "plan" : "other");
    // The questions date from the lead's message that asks them (written just now), so their
    // cards follow that message in Chat.
    stampAsked(state, decision.id, new Date().toISOString());
    if (
      ["propose_complete", "propose_already_satisfied"].includes(decision.action) &&
      (host.workflows.leadInbox.openRequests(taskId, state.plan).length ||
        host.workflows.leadInbox.list(taskId, { status: ["queued", "reading"] }).length)
    )
      throw new CommandError(
        "NOT_READY",
        "Resolve open user requests and finish their linked plan steps before proposing completion.",
      );
    return revised;
  };
  const applied = host.workflows.decision(taskId, decision, apply, () => transcriptId);
  execution.leadChat!.accepted = true;
  if (!applied || closed) return;
  if (stale) {
    host.event(taskId, "lead_decision_stale", {
      decisionId: decision.id,
      askedStage: turn.stage.kind,
      currentStage: leadStage(host.workflows.get(taskId)!).kind,
    });
    return;
  }
  host.event(taskId, "supervisor_decision", {
    decisionId: decision.id,
    action: decision.action,
    reason: decision.reason,
  });
  const state = host.workflows.get(taskId)!;
  if (
    state.completion === null &&
    decision.action === "reply" &&
    host.core.get(taskId)!.phase === "awaiting_review"
  ) {
    host.workflows.phase(taskId, "reviewing");
    host.taskStatus(taskId, "running", null);
  }
  if (decision.action === "request_human" && state.blocker)
    host.block(taskId, state.blocker, state.blockerAction ?? null);
  else if (
    state.completion?.status === "review" &&
    host.core.get(taskId)!.phase !== "awaiting_review"
  )
    await enterReview(host, taskId);
  else if (host.core.get(taskId)!.phase === "awaiting_approval") {
    host.taskStatus(taskId, "needs_attention", "Approve the saved work revision to continue.");
    host.workflows.dequeue(taskId);
  } else if (decision.action !== "reply") host.taskStatus(taskId, "running", null);
}

/** Said first in the turn's question when the lead's reply can be the task's answer. */
const ANSWER_IN_CHAT =
  "If the request only asks for information (what is in the project, how something works, why something happens) and asks for no change, inspect what you need and answer it with reply: the complete answer in message. Kith then ends the task as answered; the user can write again to ask for more. Do not plan work, and do not make a page or a file, for a request that asks for none.";

/**
 * The task's work goes to review, unless it changed protected files the user has not approved:
 * then it stops and asks first (Approve keeps them, Discard reverts them), so nothing Kith later
 * commits or merges holds one the user did not see.
 */
export async function enterReview(host: TaskCoordinator, taskId: string): Promise<void> {
  // Called from the supervisor and from the scheduler, possibly at once. The re-check after the
  // protected-files await refuses when, meanwhile, the run moved to a new generation (cancel or
  // restart), another call already entered review, the run ended, or it was stopped or paused
  // meanwhile (block() changes the phase but not the generation; pause is also caught by the generation check): that stop is kept.
  // A call made from a stop (approving protected files) starts there and is not refused for it.
  // No await between the re-check and the phase write.
  const before = host.core.get(taskId);
  if (!before || before.phase === "awaiting_review") return;
  const state = host.workflows.get(taskId)!;
  const never = await host.workspace.protectedFiles(taskId, state);
  const now = host.core.get(taskId);
  if (
    !now ||
    now.generation !== before.generation ||
    ["awaiting_review", "cancelled", "done", "failed"].includes(now.phase) ||
    (now.phase !== before.phase && ["needs_attention", "paused"].includes(now.phase))
  )
    return;
  if (needsProtectedDecision(never)) {
    host.block(taskId, protectedFilesMessage(never), {
      kind: "protected_files_changed",
      stepId: null,
      workerId: null,
      ...never,
    });
    return;
  }
  host.workflows.phase(taskId, "awaiting_review");
  host.stopTaskHelper(taskId, "Helper agent stopped: the task went to review.");
  host.taskStatus(taskId, "awaiting_review", reviewSummary(state));
  host.workflows.dequeue(taskId);
  host.workflows.release(`checkout:${taskId}`);
  host.events.append("task.awaiting_review", {
    taskId,
    projectId: host.repos.getTask(taskId)!.projectId,
    payload: {
      verification: state.verification,
      criteria: state.criteria,
      resultKind: state.completion?.kind,
      workspaceKind: state.workspace?.kind,
    },
  });
}

/** The one line the task list shows when work reaches review. */
function reviewSummary(state: WorkflowState): string {
  const flagged = state.criteria.filter((entry) => entry.warning).length;
  const attention = flagged
    ? ` ${flagged} criteri${flagged === 1 ? "on needs" : "a need"} your attention.`
    : "";
  if (state.completion?.kind === "already_satisfied")
    return state.verification.status === "skipped"
      ? "Already satisfied. No check command was configured. Ready for your review."
      : "Already satisfied. Independent checks passed. Ready for your review.";
  return state.verification.status === "skipped"
    ? `Ready for review. Unverified — no test command set.${attention}`
    : `Ready for review. Independent checks passed.${attention}`;
}

function assertBaselineEvidence(
  decision: LeadDecision,
  criteria: ReturnType<typeof parseCriteria>,
  knownEvidence: Set<string>,
): void {
  const answers = decision.criteria ?? [];
  const coverage = checkCoverage(
    answers.map(({ criterion }) => criterion),
    criteria,
  );
  if (!coverage.ok) throw new CommandError("INVALID_COMMAND", coverage.problem);
  const matchesEvidence = (reference: string) =>
    knownEvidence.has(reference) || knownEvidence.has(evidencePath(reference));
  if (
    (!criteria.length && (answers.length !== 1 || answers[0]?.criterion !== "objective")) ||
    answers.some(
      ({ outcome, evidence }) =>
        outcome !== "met" || !evidence.length || !evidence.every(matchesEvidence),
    )
  )
    throw new CommandError(
      "INVALID_COMMAND",
      "Assess each criterion as met and cite evidence from the inspected workspace or its checks. Propose work or ask for input if the evidence is incomplete.",
    );
}
