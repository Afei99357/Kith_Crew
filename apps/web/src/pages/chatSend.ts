/**
 * How the task page sends text to the lead. A message typed in the Chat box says so
 * (`fromChat`): it answers the lead's oldest open question. Text from other controls, such as
 * "Revise approach", is guidance only and leaves the questions alone.
 */
import type { TaskAttachmentPages } from "@kith/contracts";
import type { api, LeadContext } from "../api.js";

type Client = Pick<typeof api, "startLead" | "reviseLead">;

/** The Chat composer's message: a revision request while the plan waits for approval. */
export function sendChatMessage(
  client: Client,
  message: {
    taskId: string;
    lead: LeadContext;
    text: string;
    files?: { attachmentIds: string[]; attachmentPages: TaskAttachmentPages };
    requestId: string;
  },
) {
  const { taskId, lead, text, files, requestId } = message;
  return lead.run.phase === "awaiting_approval"
    ? client.reviseLead(taskId, lead, text, files, { fromChat: true })
    : client.startLead(taskId, text, files, requestId, { fromChat: true });
}

/** The "Revise approach" button's guidance: not an answer to the lead's questions. */
export function reviseApproach(client: Client, taskId: string, lead: LeadContext, text: string) {
  return client.reviseLead(taskId, lead, text);
}
