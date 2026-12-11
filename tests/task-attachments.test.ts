import { readFile } from "node:fs/promises";
import type { Task, TaskAttachment } from "@kith/contracts";
import { afterEach, expect, it } from "vitest";
import { SessionAttachments } from "../apps/server/src/services/session-attachments.js";
import { cleanup, fixture, until } from "./fixtures/workflow-app.js";

afterEach(cleanup);

it("binds each batch row's attachment and serves only the matching task", async () => {
  const { app, call, origin, project, leadId } = await fixture();
  const stage = async (name: string, body: string) => {
    const response = await fetch(`${origin}/api/projects/${project.id}/attachments?name=${name}`, {
      method: "POST",
      body,
    });
    expect(response.status).toBe(201);
    return (await response.json()) as TaskAttachment;
  };
  const first = await stage("notes.md", "First row");
  const second = await stage("log.txt", "Second row");
  const row = (attachment: TaskAttachment) => ({
    task: { projectId: project.id, title: attachment.name, prompt: "See attachment" },
    attachmentIds: [attachment.id],
  });
  const batch = (files: TaskAttachment[]) =>
    call("/api/lead/tasks/batch", {
      tasks: files.map(row),
      policy: { leadAgentId: leadId },
      workflow: null,
    });
  expect((await batch([first, first])).status).toBe(400);
  const created = await batch([first, second]);
  expect(created.status).toBe(201);
  const [taskA, taskB] = (created.body as { tasks: Task[] }).tasks;
  const url = (task: Task, file: TaskAttachment) =>
    `${origin}/api/tasks/${task.id}/attachments/${file.id}`;
  expect(await (await fetch(url(taskA!, first))).text()).toBe("First row");
  expect((await fetch(url(taskA!, second))).status).toBe(404);
  expect((await fetch(url(taskB!, first))).status).toBe(404);
  expect(await (await fetch(url(taskB!, second))).text()).toBe("Second row");
  expect(app.coordinator.transcript.list(taskA!.id)[0]?.payload.attachments).toEqual([first]);
  expect((await fetch(`${origin}/api/projects/${project.id}/attachments/${first.id}`)).status).toBe(
    404,
  );
});

it("posts attachment-only chat once and refuses replay with a different upload", async () => {
  const { app, call, origin, project, taskId } = await fixture({ hang: true });
  const upload = async (name: string, bytes: string | Uint8Array<ArrayBuffer>) => {
    const response = await fetch(`${origin}/api/projects/${project.id}/attachments?name=${name}`, {
      method: "POST",
      body: bytes,
    });
    return { status: response.status, body: (await response.json()) as TaskAttachment };
  };
  const invalid = await upload("invalid.png", new Uint8Array([0, 255, 1]));
  expect(invalid.status).toBe(400);
  const attachment = await upload("context.txt", "A durable note.");
  expect(attachment.status).toBe(201);
  const input = { text: "", attachmentIds: [attachment.body.id], requestId: "file-only" };
  const first = await call(`/api/lead/tasks/${taskId}/start`, input);
  expect(first.status).toBe(200);
  const retry = await call(`/api/lead/tasks/${taskId}/messages`, input);
  const messageId = (first.body as { messageId: string }).messageId;
  expect((retry.body as { messageId: string }).messageId).toBe(messageId);
  const different = await upload("other.txt", "Different note.");
  expect(
    (
      await call(`/api/lead/tasks/${taskId}/messages`, {
        ...input,
        attachmentIds: [different.body.id],
      })
    ).status,
  ).toBe(400);
  const message = app.coordinator.transcript.list(taskId).find((item) => item.id === messageId);
  expect(message?.text).toBe("");
  expect(message?.payload.attachments).toEqual([attachment.body]);
  const files = app.coordinator.attachments.list(taskId);
  const projected = (await SessionAttachments.project(app.config.dataDir, files))!;
  try {
    const input = await projected.input(new Set([message!.id]), false);
    expect(input.prompt).toContain("A durable note.");
    expect(input.prompt).not.toContain("Different note.");
    expect(projected.canRead(files[0]!.path)).toBe(false);
    const stagedPath = app.coordinator.attachments.forProject(project.id, different.body.id)!.path;
    expect(projected.canRead(stagedPath)).toBe(false);
    expect(await readFile(files[0]!.path, "utf8")).toBe("A durable note.");
  } finally {
    await projected.close();
  }
});

it("shares only the attachments a lead assigns to each worker", async () => {
  const workerPrompts: string[] = [];
  let assignedId = "";
  const { app, project, origin, taskId, call, behavior } = await fixture({
    delegate: true,
    onDecision: (decision) => {
      if (decision.action !== "propose_work") return;
      decision.assignments = decision.plan!.map((step, at) => ({
        id: `assignment-${at}`,
        agentId: behavior.workers[at]!,
        objective: step.title,
        scope: [`result${at}.txt`],
        stepIds: [step.id],
        successCriteria: ["Create the result."],
        ...(at === 0 ? { attachmentIds: [assignedId] } : {}),
      }));
    },
    onWorkerTurn: async (text) => {
      workerPrompts.push(text);
    },
  });
  const upload = async (name: string, content: string) => {
    const response = await fetch(`${origin}/api/projects/${project.id}/attachments?name=${name}`, {
      method: "POST",
      body: content,
    });
    expect(response.status).toBe(201);
    return (await response.json()) as TaskAttachment;
  };
  const assigned = await upload("assigned.txt", "Evidence selected for worker one.");
  const privateFile = await upload("lead-only.txt", "Evidence reserved for the lead.");
  assignedId = assigned.id;
  app.db.transaction(() =>
    app.coordinator.transcript.attachToOpening(taskId, [assigned.id, privateFile.id]),
  );
  expect((await call(`/api/lead/tasks/${taskId}/start`, {})).status).toBe(200);
  await until(() => workerPrompts.length === 2);
  const assignments = app.coordinator.context(taskId)?.workers.map((worker) => worker.input);
  expect(
    assignments?.find((assignment) => assignment.id === "assignment-0")?.attachmentIds,
    JSON.stringify(assignments),
  ).toEqual([assigned.id]);
  expect(
    workerPrompts.filter((prompt) => prompt.includes("Evidence selected for worker one.")),
  ).toHaveLength(1);
  expect(workerPrompts.some((prompt) => prompt.includes(privateFile.id))).toBe(false);
});

it("keeps PDF page selection in a plan revision and in the saved transcript", async () => {
  const { app, project, origin, taskId, call } = await fixture(
    {},
    { continueAutomatically: false },
  );
  expect((await call(`/api/lead/tasks/${taskId}/start`, {})).status).toBe(200);
  await until(() => app.coordinator.core.get(taskId)?.phase === "awaiting_approval");
  const draft = app.coordinator.core.get(taskId)!;
  const response = await fetch(
    `${origin}/api/projects/${project.id}/attachments?name=revision.pdf`,
    {
      method: "POST",
      body: "%PDF-1.7\n",
    },
  );
  expect(response.status).toBe(201);
  const original = (await response.json()) as TaskAttachment;
  const revision = await call(`/api/lead/tasks/${taskId}/revise`, {
    generation: draft.generation,
    revision: draft.revision,
    attachmentIds: [original.id],
    attachmentPages: { [original.id]: 4 },
  });
  expect(revision.status).toBe(200);
  expect(app.coordinator.attachments.list(taskId)[0]?.page).toBe(4);
  expect(
    app.coordinator.transcript
      .list(taskId)
      .some(
        (row) =>
          JSON.stringify(row.payload.attachments) === JSON.stringify([{ ...original, page: 4 }]),
      ),
  ).toBe(true);
});

it("answers an attachment question in Chat and accepts a follow-up without code review", async () => {
  const { app, project, origin, taskId, call } = await fixture(
    {
      // A question with no acceptance criteria: criteria ask for a checked result.
      criteria: "",
      onDecision: (decision) => {
        decision.action = "reply";
        decision.message = "The answer comes from the attached document.";
        delete decision.plan;
      },
    },
    { continueAutomatically: false },
  );
  const upload = await fetch(`${origin}/api/projects/${project.id}/attachments?name=brief.txt`, {
    method: "POST",
    body: "A note with the result.",
  });
  expect(upload.status).toBe(201);
  const attachment = (await upload.json()) as TaskAttachment;
  app.db.transaction(() => {
    app.coordinator.transcript.attachToOpening(taskId, [attachment.id]);
    app.tasks.updateTask(taskId, { prompt: "Summarize the attached brief." });
  });
  const opening = app.coordinator.transcript.list(taskId)[0];
  expect(opening?.text).toBe("Summarize the attached brief.");
  expect(opening?.payload.attachments).toEqual([attachment]);

  expect((await call(`/api/lead/tasks/${taskId}/start`, {})).status).toBe(200);
  await until(() => app.coordinator.core.get(taskId)?.phase === "done");
  expect(app.repos.getTask(taskId)?.lastResultSummary).toBe("Answered in Chat.");
  expect(app.coordinator.context(taskId)?.plan).toEqual([]);
  expect(app.coordinator.context(taskId)?.verification.status).toBe("not_run");
  expect(
    (
      await call(`/api/lead/tasks/${taskId}/messages`, {
        text: "Tell me more about the result.",
      })
    ).status,
  ).toBe(200);
  await until(() => app.coordinator.core.get(taskId)?.phase === "done");
  expect(
    app.coordinator.transcript.list(taskId).filter((message) => message.role === "assistant"),
  ).toHaveLength(2);
});
