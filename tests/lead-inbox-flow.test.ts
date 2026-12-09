import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeAdapterContext } from "@kith/adapter-contract";
import { afterEach, expect, it, vi } from "vitest";
import { leadStage } from "../apps/server/src/orchestration/lead-stage.js";
import { cleanup, finished, fixture, until } from "./fixtures/workflow-app.js";

/** The `message_answered` facts of a task, oldest first: who each reply answered, and how. */
function answeredFacts(
  database: { raw: { prepare(sql: string): { all(...args: unknown[]): unknown[] } } },
  taskId: string,
) {
  return (
    database.raw
      .prepare(
        "SELECT payload_json FROM orchestration_journal WHERE task_id = ? AND kind = 'message_answered' AND schema_version > 0 ORDER BY id",
      )
      .all(taskId) as Array<{ payload_json: string }>
  ).map(
    (row) =>
      JSON.parse(row.payload_json) as {
        messageId: string;
        transcriptId: string;
        answer: { decisionId: string; revision?: number };
      },
  );
}

afterEach(cleanup);
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const isInboxTurn = (text: string) => text.includes("MESSAGES FROM THE USER");

it("answers in order while a worker uses the only writing slot and holds integration until the lead ends", async () => {
  const worker = gate();
  const firstReply = gate();
  const secondReply = gate();
  const workerEntered = gate();
  const firstTurnEntered = gate();
  const secondTurnEntered = gate();
  const inboxPrompts: string[] = [];
  const waitForEntry = async (entered: ReturnType<typeof gate>, description: string) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        entered.promise,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error(`Timed out waiting for ${description}`)),
            7000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };
  const { app, taskId } = await fixture({
    delegate: true,
    onWorkerTurn: async () => {
      workerEntered.resolve();
      await worker.promise;
    },
    onLeadTurn: async (text) => {
      if (!isInboxTurn(text)) return;
      inboxPrompts.push(text);
      const first = inboxPrompts.length === 1;
      (first ? firstTurnEntered : secondTurnEntered).resolve();
      await (first ? firstReply.promise : secondReply.promise);
    },
  });
  app.settings.update({ maxLeadWorkerAgents: 1 });
  const state = () => app.coordinator.context(taskId)!;
  try {
    await app.coordinator.start(taskId);
    await waitForEntry(workerEntered, "the worker to start");
    const plan = structuredClone(state().plan);
    await app.coordinator.start(taskId, "What test runner are we using?");
    await waitForEntry(firstTurnEntered, "the first inbox turn");
    await app.coordinator.start(taskId, "Keep CLI output unchanged.");
    expect(state().inbox.map(({ status }) => status)).toEqual(["reading", "queued"]);
    expect(app.coordinator.taskNow(taskId).rightNow?.limits).toContainEqual({
      label: "Lead (replying)",
      value: "not counted",
      full: false,
    });
    expect(state().plan).toEqual(plan);
    expect(state().approved).toBe(true);
    worker.resolve();
    await until(() => state().workers.some(({ dispatchState }) => dispatchState === "completed"));
    firstReply.resolve();
    await waitForEntry(secondTurnEntered, "the second inbox turn");
    expect(state().workers.every(({ reviewed }) => !reviewed)).toBe(true);
    const admission = app.coordinator as unknown as {
      launch(id: string, role: string, workerId: string | null): Promise<string>;
    };
    for (const role of ["integration", "verification", "implementation"])
      expect(await admission.launch(taskId, role, null)).toBe("blocked");
    expect(app.coordinator.verification.listRuns(taskId)).toHaveLength(0);
    secondReply.resolve();
    const result = await finished(app, taskId);
    expect(inboxPrompts).toHaveLength(2);
    for (const prompt of inboxPrompts) {
      expect(prompt).toContain("CURRENT STAGE: handling user messages.");
      expect(prompt.split("Valid actions now:")[1]).not.toContain("- review_result");
    }
    expect(result.blocker).toBeNull();
    expect(result.inbox.map(({ status }) => status)).toEqual(["answered", "answered"]);
    const decisions = app.coordinator.core.decisions(taskId).map(({ decision }) => decision);
    expect(decisions.filter(({ action }) => action === "reply")).toHaveLength(2);
    expect(
      decisions
        .filter(({ action }) => action === "review_result")
        .map(({ assignmentId }) => assignmentId),
    ).toEqual(result.workers.map(({ input }) => input.id));
    const messageIds = answeredFacts(app.coordinator.core.database, taskId).map(
      ({ messageId }) => messageId,
    );
    expect(messageIds).toEqual(result.inbox.map(({ id }) => id));
  } finally {
    worker.resolve();
    firstReply.resolve();
    secondReply.resolve();
  }
});

it("queues messages during a lead step and reads them together afterward", async () => {
  const step = gate();
  let implementing = false;
  const { app, taskId, behavior } = await fixture({
    onImplementationTurn: async () => {
      implementing = true;
      await step.promise;
    },
  });
  try {
    await app.coordinator.start(taskId);
    await until(() => implementing);
    await app.coordinator.start(taskId, "Use snake_case.");
    await app.coordinator.start(taskId, "Keep the output unchanged.");
    expect(app.coordinator.context(taskId)!.inbox.map(({ status }) => status)).toEqual([
      "queued",
      "queued",
    ]);
    expect(behavior.leadMessagesSeen).toBeUndefined();
    step.resolve();
    const result = await finished(app, taskId);
    expect(result.blocker).toBeNull();
    expect(behavior.leadMessagesSeen).toEqual([["Use snake_case.", "Keep the output unchanged."]]);
    expect(result.inbox.map(({ status }) => status)).toEqual(["answered", "answered"]);
  } finally {
    step.resolve();
  }
});

it("restarts a reading lead and a worker under the new permission level", async () => {
  const hold = gate();
  let leadContext: RuntimeAdapterContext | undefined;
  let workerContext: RuntimeAdapterContext | undefined;
  const { app, taskId, behavior } = await fixture(
    {
      delegate: true,
      onLeadTurn: async (text, context) => {
        if (leadContext || !isInboxTurn(text)) return;
        leadContext = context;
        context.emit({ type: "tool.started", tool: "read", callId: "lead" });
        await hold.promise;
      },
      onWorkerTurn: async (_text, _cwd, context) => {
        if (workerContext) return;
        workerContext = context;
        context.emit({ type: "tool.started", tool: "read", callId: "worker" });
        await hold.promise;
      },
    },
    { permissionLevel: "ask" },
  );
  app.settings.update({ maxLeadWorkerAgents: 1 });
  try {
    await app.coordinator.start(taskId);
    await until(() => !!workerContext);
    await app.coordinator.start(taskId, "First.");
    await until(() => !!leadContext);
    app.coordinator.changePermission(taskId, "workspace");
    await app.coordinator.start(taskId, "Second.");
    expect(app.coordinator.context(taskId)!.inbox.map(({ status }) => status)).toEqual([
      "reading",
      "queued",
    ]);
    leadContext!.emit({ type: "tool.completed", tool: "read", callId: "lead" });
    workerContext!.emit({ type: "tool.completed", tool: "read", callId: "worker" });
    hold.resolve();
    const result = await finished(app, taskId);
    expect(result.blocker).toBeNull();
    expect(result.inbox.map(({ status }) => status)).toEqual(["answered", "answered"]);
    const decisions = app.coordinator.core.decisions(taskId).map(({ decision }) => decision);
    expect(
      decisions
        .filter(({ action }) => action === "reply")
        .map(({ answersMessageIds }) => answersMessageIds),
    ).toEqual(result.inbox.map(({ id }) => [id]));
    const worker = result.workers[0]!;
    expect(
      decisions.filter(
        ({ action, assignmentId }) =>
          action === "review_result" && assignmentId === worker.input.id,
      ),
    ).toHaveLength(1);
    expect(
      app.coordinator.core
        .history(taskId, 0, 500)
        .filter(({ kind }) => kind === "session_restart")
        .map(({ payload }) => (payload as { role: string }).role)
        .sort(),
    ).toEqual(["supervisor", "worker"]);
    expect(worker.attemptedAgentIds).toEqual([worker.input.agentId]);
    expect(
      behavior.sessionInputs
        ?.filter(({ readOnly }) => !readOnly)
        .slice(0, 2)
        .map(({ permissionLevel }) => permissionLevel),
    ).toEqual(["ask", "workspace"]);
    expect(
      behavior.sessionInputs
        ?.filter(({ readOnly }) => readOnly)
        .slice(0, 3)
        .map(({ permissionLevel }) => permissionLevel),
    ).toEqual(["ask", "ask", "workspace"]);
  } finally {
    hold.resolve();
  }
});

it("adds a step while the writing slot is full and keeps the running step", async () => {
  const worker = gate();
  let workerStarted = false;
  let requestId = "";
  let assignment = "";
  let readmeWorkerPath = "";
  let reviewPrompt = "";
  const { app, taskId } = await fixture({
    delegate: true,
    onLeadTurn: async (text) => {
      if (isInboxTurn(text)) {
        [requestId] = JSON.parse(text.match(/^Message IDs in order: (.+)$/m)![1]!);
        expect(text).toContain("CURRENT STAGE: handling user messages.");
      }
      if (
        text.includes("CURRENT STAGE: reviewing a worker result.") &&
        text.includes("Requirements for the work under review")
      )
        reviewPrompt = text;
    },
    onWorkerTurn: async (text, cwd) => {
      if (text.includes("Append the exact line")) {
        assignment = text;
        readmeWorkerPath = cwd;
      }
      workerStarted = true;
      await worker.promise;
    },
    implement: (cwd) => {
      if (cwd === readmeWorkerPath) appendFileSync(join(cwd, "README.md"), "i love python\n");
    },
    onMessages: (_messages, state) => ({
      action: "update_plan",
      message: "I scheduled the README change.",
      messageOutcomes: [{ messageId: requestId, kind: "scheduled", stepIds: ["append-readme"] }],
      plan: [
        ...state.plan.map((step) => ({ ...step, title: "Attempted rewrite" })),
        {
          id: "append-readme",
          title: "Add the requested README line",
          details: 'Append the exact line "i love python" at the end of README.md.',
          dependsOn: [],
          status: "pending",
          outcome: null,
          scope: ["README.md"],
        },
      ],
    }),
  });
  app.settings.update({ maxLeadWorkerAgents: 1 });
  const state = () => app.coordinator.context(taskId)!;
  try {
    await app.coordinator.start(taskId);
    await until(() => workerStarted);
    const title = state().plan[0]!.title;
    await app.coordinator.start(taskId, 'Append "i love python" to README.md.');
    await until(() => state().inbox.some(({ status }) => status === "answered"));
    expect(state().plan[0]!.title).toBe(title);
    expect(state().planRevisions.at(-1)?.messageIds).toEqual([state().inbox[0]!.id]);
    expect(state().inbox[0]!.answer).toMatchObject({ kind: "plan", revision: 2 });
    const scheduledReply = app.coordinator.transcript
      .list(taskId)
      .find(({ text }) => text === "I scheduled the README change.")!;
    expect(
      answeredFacts(app.coordinator.core.database, taskId).find(
        ({ transcriptId }) => transcriptId === scheduledReply.id,
      )?.answer.revision,
    ).toBe(2);
    await until(
      () =>
        Boolean(app.coordinator.waitingReason(taskId)?.includes("Max concurrent work sessions")) &&
        state().workers.some(({ input }) => input.stepIds?.includes("append-readme")),
    );
    expect(
      state().workers.find(({ input }) => input.stepIds?.includes("append-readme"))!.dispatchState,
    ).toBe("queued");
    worker.resolve();
    const result = await finished(app, taskId);
    expect(result.reviewReady, result.blocker ?? "").toBe(true);
    expect(reviewPrompt).toContain("Requirements for the work under review:");
    expect(reviewPrompt).not.toContain("messageOutcomes");
    expect(reviewPrompt).not.toContain("Earlier requests:");
    expect(assignment).toContain('Append the exact line "i love python" at the end of README.md.');
    expect(result.inbox[0]?.outcome).toEqual({ kind: "scheduled", stepIds: ["append-readme"] });
    expect(result.plan.find(({ id }) => id === "append-readme")?.status).toBe("completed");
    expect(
      readFileSync(join(result.workspace!.path, "README.md"), "utf8").trimEnd().split("\n").at(-1),
    ).toBe("i love python");
  } finally {
    worker.resolve();
  }
});

it.each(["ask", "workspace", "full"] as const)(
  "a decision turn stays read-only at %s beside writing work",
  async (permissionLevel) => {
    const worker = gate();
    let workerStarted = false;
    const responses: string[] = [];
    const { app, taskId, behavior } = await fixture(
      {
        delegate: true,
        onWorkerTurn: async () => {
          workerStarted = true;
          await worker.promise;
        },
        onLeadTurn: async (text, context) => {
          if (!isInboxTurn(text)) return;
          for (const operation of ["file_change", "command"]) {
            const response = await context.requestInteraction({
              kind: "permission",
              operation,
              resource: "touch x",
              nativeRequestId: operation,
              nativeSessionId: "native",
              displaySummary: "Changing a file",
              details: { sandboxed: false },
              allowedResponses: ["once", "reject"],
            });
            responses.push(response.response);
          }
        },
      },
      { permissionLevel },
    );
    app.settings.update({ maxLeadWorkerAgents: 1 });
    try {
      await app.coordinator.start(taskId);
      await until(() => workerStarted);
      await app.coordinator.start(taskId, "Just reply.");
      await until(() => app.coordinator.context(taskId)!.inbox[0]?.status === "answered");
      expect(responses).toEqual(["reject", "reject"]);
      expect(
        behavior.sessionInputs
          ?.filter(({ readOnly }) => readOnly)
          .map((input) => input.permissionLevel),
      ).toEqual([permissionLevel, permissionLevel]);
      expect(app.repos.listInteractions({ taskId, status: "pending" })).toEqual([]);
      worker.resolve();
      expect((await finished(app, taskId)).reviewReady).toBe(true);
    } finally {
      worker.resolve();
    }
  },
);

it.each([false, true])(
  "preserves or drops a queued message when stopping (cancel %s)",
  async (cancel) => {
    const step = gate();
    let implementing = false;
    const { app, taskId } = await fixture({
      onImplementationTurn: async () => {
        implementing = true;
        await step.promise;
      },
    });
    const state = () => app.coordinator.context(taskId)!;
    try {
      await app.coordinator.start(taskId);
      await until(() => implementing);
      const interrupted = app.coordinator.transcript
        .list(taskId)
        .find(({ status }) => status === "streaming");
      expect(interrupted).toBeDefined();
      await app.coordinator.start(taskId, "Keep the README.");
      await app.coordinator.stop(taskId, cancel);
      expect(
        app.coordinator.transcript.list(taskId).find(({ id }) => id === interrupted!.id)?.status,
      ).toBe("interrupted");
      expect(state().inbox[0]?.status).toBe(cancel ? "dropped" : "queued");
      step.resolve();
      if (!cancel) {
        await app.coordinator.start(taskId);
        expect((await finished(app, taskId)).inbox[0]?.status).toBe("answered");
      }
    } finally {
      step.resolve();
    }
  },
);

it("answers a question about a pending proposal and keeps that proposal approvable", async () => {
  const { app, taskId } = await fixture(
    {
      onMessages: () => ({ action: "reply", message: "The checks use unittest." }),
    },
    { continueAutomatically: false },
  );
  await app.coordinator.start(taskId);
  await finished(app, taskId);
  const before = app.coordinator.core.get(taskId)!;
  const pending = app.coordinator.core
    .decisions(taskId)
    .find(({ approval }) => approval === "pending")!;
  await app.coordinator.revise(taskId, before.generation, before.revision, "Which checks?");
  const state = await finished(app, taskId);
  expect(state.inbox[0]?.answer?.kind).toBe("reply");
  expect(state.planRevisions).toHaveLength(1);
  expect(state.approved).toBe(false);
  const after = app.coordinator.core.get(taskId)!;
  expect(after.phase).toBe("awaiting_approval");
  await app.coordinator.approve(taskId, after.generation, after.revision, pending.decision.id);
  expect((await finished(app, taskId)).reviewReady).toBe(true);
});

it("finalizes a stranded Chat row at startup for a task already in Review", async () => {
  const { app, taskId } = await fixture({ alreadySatisfied: true });
  const { coordinator } = app;
  await coordinator.start(taskId);
  await finished(app, taskId);
  expect(coordinator.core.get(taskId)?.phase).toBe("awaiting_review");
  const interrupted = coordinator.transcript.startAssistant(taskId, null, null, "stranded-review");
  coordinator.transcript.noteActivity(interrupted.id, "read", "Read README.md");
  coordinator.recover();
  expect(coordinator.transcript.list(taskId).find(({ id }) => id === interrupted.id)).toMatchObject(
    {
      status: "interrupted",
      text: "",
      payload: { activity: [{ id: "read", text: "Read README.md" }] },
    },
  );
  expect(coordinator.core.get(taskId)?.phase).toBe("awaiting_review");
});

it("finalizes Chat when session setup fails before the provider turn begins", async () => {
  const { app, taskId } = await fixture({});
  const { coordinator } = app;
  vi.spyOn(coordinator.workspace, "contentFingerprint").mockRejectedValueOnce(
    new Error("Could not inspect the starting files."),
  );
  await coordinator.start(taskId);
  const state = await finished(app, taskId);
  expect(state.blocker).toContain("Could not inspect the starting files.");
  expect(coordinator.transcript.list(taskId).filter(({ role }) => role === "assistant")).toEqual(
    [],
  );
});

it("shows live lead activity and publishes a late reply after a newer user message", async () => {
  const held = gate();
  let reading = false;
  const { app, taskId } = await fixture({
    alreadySatisfied: true,
    onBaseline: () => ({ message: "The original CLI summary." }),
    onMessages: () => ({ action: "reply", message: "Run python -m unittest." }),
    onLeadTurn: async (_text, context) => {
      if (reading) return;
      context.emit({
        type: "tool.started",
        tool: "read",
        callId: "docs",
        payload: { file: "README.md" },
      });
      reading = true;
      await held.promise;
    },
  });
  const { coordinator } = app;
  try {
    await coordinator.start(taskId);
    await until(() => reading);
    await coordinator.start(taskId, "Which command runs the tests?");
    const messages = () => coordinator.transcript.list(taskId);
    expect(messages().filter(({ role }) => role === "assistant")).toEqual([]);
    expect(coordinator.taskNow(taskId).rightNow?.lead?.currentActivity).toContain("README.md");
    held.resolve();
    await finished(app, taskId);
    const question = messages().find(({ text }) => text === "Which command runs the tests?")!;
    const summary = messages().find(({ text }) => text === "The original CLI summary.")!;
    const answer = messages().find(({ text }) => text === "Run python -m unittest.")!;
    expect(summary.seq).toBeGreaterThan(question.seq);
    expect(answer.seq).toBeGreaterThan(summary.seq);
    expect(summary.payload.activity).toEqual([
      { id: "docs", text: "Reading README.md" },
      { id: "look", text: "Running: rg --files" },
    ]);
    expect(
      answeredFacts(coordinator.core.database, taskId)
        .filter(({ messageId }) => messageId === question.id)
        .map(({ transcriptId }) => transcriptId),
    ).toEqual([answer.id]);
    expect(coordinator.taskNow(taskId).rightNow?.lead?.chatActivity).toBeUndefined();
  } finally {
    held.resolve();
  }
});

it("puts a message being read by a lost process back in the queue", async () => {
  const { app, taskId } = await fixture({});
  const { coordinator } = app;
  const run = coordinator.core.get(taskId)!;
  const user = coordinator.transcript.addUserMessage(taskId, "Can you confirm this?");
  coordinator.workflows.mutate(
    taskId,
    run.generation,
    (state) => {
      state.startedAt = user.createdAt;
      // The inbox lives in its table: post the message and leave it claimed by a crashed turn.
      const inbox = coordinator.workflows.leadInbox;
      inbox.post(taskId, { messageId: user.id, seq: user.seq, at: user.createdAt });
      inbox.claim(taskId, "crashed-attempt", run.generation, () => ({
        stage: { kind: "busy", reason: "crashed" },
        actions: [],
        messageIds: [user.id],
        proposalId: null,
        approved: false,
      }));
    },
    "inspecting",
  );
  coordinator.recover();
  expect(coordinator.context(taskId)!.inbox[0]?.status).toBe("queued");
  await coordinator.start(taskId);
  const state = await finished(app, taskId);
  expect(state.inbox[0]?.status).toBe("answered");
  expect(
    answeredFacts(coordinator.core.database, taskId).filter(
      ({ messageId }) => messageId === user.id,
    ),
  ).toHaveLength(1);
});

it("keeps a stale review's reply without redirecting its verdict to another worker", async () => {
  const workers = gate();
  const lead = gate();
  let started = 0;
  let reading = false;
  let askedWorker = "";
  const { app, taskId } = await fixture({
    delegate: true,
    onWorkerTurn: async () => {
      started++;
      await workers.promise;
    },
    onLeadTurn: async (text) => {
      if (!text.includes("CURRENT STAGE: reviewing a worker result.")) return;
      reading = true;
      expect(isInboxTurn(text)).toBe(false);
      await lead.promise;
    },
    onWorkerReview: () => ({
      action: "review_result",
      assignmentId: askedWorker,
      verdict: "accept",
      message: "I looked at the result.",
    }),
  });
  const { coordinator } = app;
  const state = () => coordinator.context(taskId)!;
  try {
    await coordinator.start(taskId);
    await until(() => started === 2);
    const generation = coordinator.core.get(taskId)!.generation;
    const decisionSlot = coordinator.slotLimits.bind(coordinator);
    coordinator.slotLimits = () => ({
      ...decisionSlot(),
      loginCap: () => 1,
    });
    coordinator.workflows.mutate(taskId, generation, (value) => {
      const worker = value.workers[0]!;
      askedWorker = worker.input.id;
      worker.dispatchState = "completed";
      worker.reviewState = "reported";
    });
    coordinator.slotLimits = decisionSlot;
    await until(() => reading);
    await coordinator.start(taskId, "Did you see the result?");
    expect(state().inbox[0]?.status).toBe("queued");
    coordinator.workflows.mutate(taskId, generation, (value) => {
      value.workers[0]!.dispatchState = "cancelled";
      value.workers[1]!.dispatchState = "completed";
      value.workers[1]!.reviewState = "reported";
    });
    coordinator.slotLimits = () => ({ ...decisionSlot(), loginCap: () => 1 });
    lead.resolve();
    await until(() =>
      coordinator.core.history(taskId, 0, 500).some(({ kind }) => kind === "lead_decision_stale"),
    );
    await until(() => state().inbox[0]?.status === "queued");
    expect(state().inbox[0]?.outcome).toBeUndefined();
    expect(state().workers.every(({ reviewed }) => !reviewed)).toBe(true);
    expect(state().corrections).toBe(0);
    expect(state().noProgress).toBe(0);
    expect(
      coordinator.core.history(taskId, 0, 500).filter(({ kind }) => kind === "lead_decision_stale"),
    ).toHaveLength(1);
    const staleReply = coordinator.transcript
      .list(taskId)
      .find(({ text }) => text === "I looked at the result.")!;
    expect(
      answeredFacts(coordinator.core.database, taskId)
        .filter(({ transcriptId }) => transcriptId === staleReply.id)
        .map(({ messageId }) => messageId),
    ).toEqual([]);
    await coordinator.stop(taskId, true);
  } finally {
    workers.resolve();
    lead.resolve();
  }
});

it("keeps a requested edit pending when the lead sends Chat without an outcome", async () => {
  const worker = gate();
  let started = false;
  const { app, taskId } = await fixture({
    delegate: true,
    onWorkerTurn: async () => {
      started = true;
      await worker.promise;
    },
    onMessages: () => ({
      action: "reply",
      message: 'Please append "i love python" to README.md.',
      messageOutcomes: [],
    }),
  });
  const state = () => app.coordinator.context(taskId)!;
  try {
    await app.coordinator.start(taskId);
    await until(() => started);
    await app.coordinator.start(taskId, 'Append "i love python" to README.md.');
    await until(() => state().inbox[0]?.status === "queued" && !!state().blocker);
    expect(state().blocker).toContain("A Chat reply alone does not resolve it");
    expect(state().planRevisions).toHaveLength(1);
    expect(state().reviewReady).toBe(false);
  } finally {
    worker.resolve();
  }
});

it("cannot reach review while a clarification is still open", async () => {
  let requestId = "";
  const { app, taskId } = await fixture({
    onLeadTurn: async (text) => {
      if (isInboxTurn(text))
        [requestId] = JSON.parse(text.match(/^Message IDs in order: (.+)$/m)![1]!);
    },
    onMessages: (messages, state) =>
      messages[0] === "Change the footer."
        ? {
            // A clarification is a question in the plan; request_human is for blockers.
            action: "update_plan",
            reason: "Which footer text should I use?",
            plan: state.plan,
            questions: [
              {
                id: "q1",
                text: "Which footer text should I use?",
                options: [{ label: "Made with Kith" }],
                suggested: 0,
                waits: "nothing",
              },
            ],
            message: "Which footer text should I use?",
            messageOutcomes: [
              {
                messageId: requestId,
                kind: "clarification",
                note: "Which footer text should I use?",
              },
            ],
          }
        : {
            action: "reply",
            message: "I have the next message.",
            messageOutcomes: [{ messageId: requestId, kind: "answered" }],
          },
  });
  const state = () => app.coordinator.context(taskId)!;
  await app.coordinator.start(taskId);
  expect((await finished(app, taskId)).reviewReady).toBe(true);
  // The open question holds the task: it waits for the answer instead of going to review.
  const waiting = (answered: number) =>
    until(
      () =>
        !app.coordinator.isActive(taskId) &&
        state().inbox.filter(({ status }) => status === "answered").length === answered &&
        leadStage(app.coordinator.workflows.get(taskId)!).kind === "waiting_answers",
    );
  await app.coordinator.start(taskId, "Change the footer.");
  await waiting(1);
  expect(state().inbox[0]?.outcome?.kind).toBe("clarification");
  // Another turn that isn't an answer (not typed in the Chat box) leaves the question holding.
  await app.coordinator.start(taskId, "What test runner is this?");
  await waiting(2);
  expect(state().reviewReady).toBe(false);
  expect(app.coordinator.core.get(taskId)!.phase).not.toBe("awaiting_review");
});

it("refuses completion while a clarification request is open and no question holds", async () => {
  let requestId = "";
  const { app, taskId } = await fixture({
    onLeadTurn: async (text) => {
      if (isInboxTurn(text))
        [requestId] = JSON.parse(text.match(/^Message IDs in order: (.+)$/m)![1]!);
    },
    onMessages: (messages, state) =>
      messages[0] === "Change the footer."
        ? {
            action: "update_plan",
            reason: "Which footer text should I use?",
            plan: state.plan,
            questions: [
              {
                id: "q1",
                text: "Which footer text should I use?",
                options: [{ label: "Made with Kith" }],
                suggested: 0,
                waits: "nothing",
              },
            ],
            message: "Which footer text should I use?",
            messageOutcomes: [
              {
                messageId: requestId,
                kind: "clarification",
                note: "Which footer text should I use?",
              },
            ],
          }
        : {
            action: "reply",
            message: "I have the next message.",
            messageOutcomes: [{ messageId: requestId, kind: "answered" }],
          },
  });
  const state = () => app.coordinator.context(taskId)!;
  await app.coordinator.start(taskId);
  expect((await finished(app, taskId)).reviewReady).toBe(true);
  await app.coordinator.start(taskId, "Change the footer.");
  await until(
    () =>
      !app.coordinator.isActive(taskId) &&
      app.coordinator.workflows.get(taskId)!.questions?.length === 1,
  );
  // The user answers the question and the lead handles the answer (a reply): the question no
  // longer holds, but the request stays open, so the lead's completion is refused until the
  // request itself is resolved.
  const question = app.coordinator.workflows.get(taskId)!.questions![0]!;
  await app.coordinator.answerNeed(taskId, `leadq:${question.id}`, {
    action: "answer",
    option: 0,
  });
  await until(() => app.coordinator.workflows.get(taskId)!.questions![0]!.status === "handled");
  expect(state().inbox[0]?.outcome?.kind).toBe("clarification");
  await finished(app, taskId);
  expect(state().reviewReady).toBe(false);
  expect(state().blocker).toContain("Resolve open user requests");
});

it("verifies and closes an existing baseline once without fabricating a plan or merge", async () => {
  const { app, taskId, call } = await fixture(
    { alreadySatisfied: true },
    { continueAutomatically: false },
  );
  await app.coordinator.start(taskId);
  const state = await finished(app, taskId);
  expect(state.plan).toEqual([]);
  expect(state.workers).toEqual([]);
  expect(state.verification.status).toBe("passed");
  expect(state.completion).toMatchObject({ kind: "already_satisfied", status: "review" });
  expect(state.criteria[0]?.evidence).toEqual(["README.md:1"]);
  const path = `/api/lead/tasks/${taskId}/close-no-changes`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await call(path, { resultId: state.completion!.id });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  }
  expect(app.repos.getTask(taskId)).toMatchObject({
    status: "done",
    completion: { kind: "already_satisfied" },
  });
  expect(app.coordinator.core.get(taskId)?.phase).toBe("done");
  const events = app.coordinator.events.listSince(0, { taskId });
  expect(events.filter(({ type }) => type === "task.completed_no_changes")).toHaveLength(1);
  expect(events.some(({ type }) => type === "task.merged")).toBe(false);
  app.coordinator.recover();
  expect(app.coordinator.core.get(taskId)?.phase).toBe("done");
});

it("answers an explicit Chat approval and closes the saved result in the same decision", async () => {
  const { app, taskId } = await fixture(
    {
      alreadySatisfied: true,
      onMessages: () => ({ action: "confirm_no_changes", message: "Close the current result." }),
    },
    {},
    false,
  );
  await app.coordinator.start(taskId);
  expect((await finished(app, taskId)).verification.status).toBe("skipped");
  await app.coordinator.start(taskId, "You can close it.");
  await until(() => app.repos.getTask(taskId)?.status === "done");
  const state = app.coordinator.context(taskId)!;
  expect(state.inbox.at(-1)?.status).toBe("answered");
  expect(state.completion).toMatchObject({
    status: "accepted",
    approval: { source: "chat", messageId: state.inbox.at(-1)?.id },
  });
  expect(
    app.coordinator.transcript
      .list(taskId)
      .filter(({ text }) => text === "Closed with no changes."),
  ).toHaveLength(1);
});

it("keeps an existing result under review after a question, and invalidates it after a new requirement", async () => {
  const { app, taskId, call } = await fixture(
    {
      alreadySatisfied: true,
      onMessages: (messages) =>
        messages[0]!.includes("Which")
          ? { action: "reply", message: "Kith ran the configured check." }
          : {
              action: "propose_work",
              message: "I scheduled the README follow-up.",
              plan: [
                {
                  id: "docs",
                  title: "Update the README",
                  scope: ["README.md"],
                  dependsOn: [],
                  status: "pending",
                  outcome: null,
                },
              ],
            },
    },
    { continueAutomatically: false },
  );
  await app.coordinator.start(taskId);
  const first = (await finished(app, taskId)).completion!;
  await app.coordinator.start(taskId, "Which checks ran?");
  await until(() => app.coordinator.context(taskId)?.inbox.at(-1)?.status === "answered");
  expect(app.coordinator.context(taskId)?.completion?.id).toBe(first.id);
  await app.coordinator.start(taskId, "Close it, but also update the README.");
  await until(() => app.coordinator.core.get(taskId)?.phase === "awaiting_approval");
  const close = await call(`/api/lead/tasks/${taskId}/close-no-changes`, { resultId: first.id });
  expect(close.body).toMatchObject({ error: { code: "INVALID_STATE_TRANSITION" } });
  expect(app.coordinator.context(taskId)?.plan.map(({ id }) => id)).toEqual(["docs"]);
});

it("does not offer no-change closure after a configured check fails", async () => {
  const { app, taskId, call } = await fixture({ alreadySatisfied: true, failChecks: true });
  await app.coordinator.start(taskId);
  const state = await finished(app, taskId);
  expect(state.verification.status).toBe("failed");
  expect(state.reviewReady).toBe(false);
  expect(state.plan).toEqual([]);
  const close = await call(`/api/lead/tasks/${taskId}/close-no-changes`, {
    resultId: state.completion!.id,
  });
  expect(close.body).toMatchObject({ error: { code: "INVALID_STATE_TRANSITION" } });
});

it("refuses approval of a result after its inspected snapshot changes", async () => {
  const { app, taskId, call } = await fixture({ alreadySatisfied: true });
  await app.coordinator.start(taskId);
  const state = await finished(app, taskId);
  appendFileSync(join(state.workspace!.path, "README.md"), "\nChanged after review.\n");
  const close = await call(`/api/lead/tasks/${taskId}/close-no-changes`, {
    resultId: state.completion!.id,
  });
  expect(close.body).toMatchObject({ error: { code: "INVALID_STATE_TRANSITION" } });
  expect(app.coordinator.context(taskId)?.completion).toBeNull();
  expect(app.repos.getTask(taskId)?.status).not.toBe("done");
});

it("invalidates an existing result when a completion check changes tracked files", async () => {
  const { app, project, taskId } = await fixture({ alreadySatisfied: true });
  const [command] = app.repos.getProject(project.id)!.verificationCommands;
  app.repos.updateProject(project.id, {
    verificationCommands: [
      {
        ...command!,
        argv: [process.execPath, "-e", "require('fs').appendFileSync('README.md', 'check edit')"],
      },
    ],
  });
  await app.coordinator.start(taskId);
  const state = await finished(app, taskId);
  expect(state.blocker).toMatch(/workspace changed during verification/i);
  expect(state.completion).toBeNull();
});

it("refuses Review approval when new mail arrives during its workspace check", async () => {
  const inspecting = gate();
  const checked = gate();
  const reply = gate();
  const { app, taskId, call } = await fixture({
    alreadySatisfied: true,
    onLeadTurn: async (text) => {
      if (isInboxTurn(text)) await reply.promise;
    },
  });
  await app.coordinator.start(taskId);
  const result = (await finished(app, taskId)).completion!;
  const original = app.coordinator.workspace.baselineSnapshot.bind(app.coordinator.workspace);
  const spy = vi.spyOn(app.coordinator.workspace, "baselineSnapshot");
  // Hold the approval between loading the result and validating fresh state in its transaction.
  spy.mockImplementationOnce(async (workspace) => {
    inspecting.resolve();
    await checked.promise;
    return original(workspace);
  });
  try {
    const closing = call(`/api/lead/tasks/${taskId}/close-no-changes`, { resultId: result.id });
    await inspecting.promise;
    await app.coordinator.start(taskId, "Which checks ran?");
    checked.resolve();
    // Refused for the newer message, not because the reviewed folder changed: the lead's turn
    // copies its skills into the folder meanwhile, and Git must not see them.
    expect((await closing).body).toMatchObject({
      error: { code: "INVALID_STATE_TRANSITION", message: "The lead is handling a newer message." },
    });
    expect(app.repos.getTask(taskId)?.status).toBe("awaiting_review");
  } finally {
    checked.resolve();
    reply.resolve();
    spy.mockRestore();
  }
});

/**
 * A lead reading a message about the pending proposal restarts for a permission change; while it
 * is down (the scheduler held, so the gap is certain), the user acts on the proposal. The
 * restarted session reuses the old turn, so its plan decision targets the proposal as it was.
 */
async function restartGap(gapAction: "approve" | "revise") {
  const hold = gate();
  let inboxTurns = 0;
  let firstTurn: RuntimeAdapterContext | undefined;
  const { app, taskId } = await fixture(
    {
      onLeadTurn: async (text, context) => {
        if (!isInboxTurn(text)) return;
        inboxTurns++;
        if (inboxTurns !== 1) return;
        firstTurn = context;
        // A command is running: only the tightening deadline restarts this session.
        context.emit({ type: "tool.started", tool: "read", callId: "lead" });
        await hold.promise;
      },
      onMessages: (messages, state) =>
        messages.includes("Rename the step.")
          ? {
              action: "update_plan",
              message: "Renamed the step as asked.",
              plan: state.plan.map((step) => ({ ...step, title: "Renamed step" })),
            }
          : { action: "reply", message: "Noted." },
    },
    { continueAutomatically: false, permissionLevel: "workspace" },
  );
  const coordinator = app.coordinator as unknown as { pump: () => Promise<void> };
  const pump = coordinator.pump.bind(app.coordinator);
  await app.coordinator.start(taskId);
  await finished(app, taskId);
  const proposal = app.coordinator.core
    .decisions(taskId)
    .find(({ approval }) => approval === "pending")!;
  const planBefore = app.coordinator.context(taskId)!.plan.map(({ title }) => title);
  const run = app.coordinator.core.get(taskId)!;
  await app.coordinator.revise(taskId, run.generation, run.revision, "Rename the step.");
  await until(() => !!firstTurn);
  let held = true;
  coordinator.pump = async () => {
    if (!held) await pump();
  };
  app.coordinator.permissionRestartMs = 50;
  app.coordinator.changePermission(taskId, "ask");
  const history = () => app.coordinator.core.history(taskId, 0, 500);
  await until(() => history().some(({ kind }) => kind === "session_restart"));
  hold.resolve();
  await until(() => !app.coordinator.isActive(taskId));
  const gap = app.coordinator.core.get(taskId)!;
  if (gapAction === "approve")
    await app.coordinator.approve(taskId, gap.generation, gap.revision, proposal.decision.id);
  else await app.coordinator.revise(taskId, gap.generation, gap.revision, "Split it in two.");
  const afterGap = app.coordinator.context(taskId)!;
  held = false;
  coordinator.pump = pump;
  void pump();
  await until(() =>
    app.coordinator.core
      .decisions(taskId)
      .some(({ decision }) => decision.message === "Renamed the step as asked."),
  );
  const decided = app.coordinator.core
    .decisions(taskId)
    .find(({ decision }) => decision.message === "Renamed the step as asked.")!;
  const delivered = app.coordinator.core.database.raw
    .prepare(
      "SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ? AND role = 'assistant' AND status = 'delivered' AND text = ?",
    )
    .get(taskId, "Renamed the step as asked.") as { n: number };
  return { app, taskId, inboxTurns, planBefore, afterGap, decided, delivered, history };
}

it("drops a restarted lead's plan decision as stale after an approval in the restart gap, keeping its Chat reply", async () => {
  const { app, taskId, inboxTurns, planBefore, afterGap, decided, delivered, history } =
    await restartGap("approve");
  expect(afterGap.approved).toBe(true);
  expect(inboxTurns).toBe(2);
  expect(delivered.n).toBe(1);
  expect(decided.decision.action).toBe("reply");
  expect(decided.decision.plan).toBeUndefined();
  expect(history().some(({ kind }) => kind === "lead_decision_stale")).toBe(true);
  const state = app.coordinator.context(taskId)!;
  expect(state.approved).toBe(true);
  expect(state.planRevisions).toHaveLength(afterGap.planRevisions.length);
  expect(state.plan.map(({ title }) => title)).toEqual(planBefore);
});

it("applies a restarted lead's plan decision after a revision request in the restart gap, and answers that request next", async () => {
  // A revision request only queues a message: the pending proposal the old turn targeted is
  // still the current one, so its decision is not stale; the new request waits for its own turn.
  const { app, taskId, inboxTurns, afterGap, decided, delivered, history } =
    await restartGap("revise");
  expect(afterGap.approved).toBe(false);
  expect(inboxTurns).toBe(2);
  expect(delivered.n).toBe(1);
  expect(decided.decision.action).toBe("update_plan");
  expect(history().some(({ kind }) => kind === "lead_decision_stale")).toBe(false);
  const state = await finished(app, taskId);
  expect(state.approved).toBe(false);
  expect(state.planRevisions).toHaveLength(afterGap.planRevisions.length + 1);
  expect(state.plan.every(({ title }) => title === "Renamed step")).toBe(true);
  expect(state.inbox.map(({ text, status }) => [text, status])).toEqual([
    ["Rename the step.", "answered"],
    ["Split it in two.", "answered"],
  ]);
});
