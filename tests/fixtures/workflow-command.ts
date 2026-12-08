import { spawn } from "node:child_process";
import type { LeadDecision } from "@kith/contracts";
import type { CommandReply } from "../../apps/server/src/orchestration/command-bridge.js";

/** Run the command channel's own client, exactly as the agent would. */
export async function submitWorkflowCommand(prompt: string, input: unknown): Promise<CommandReply> {
  const match = prompt.match(/"([^"\n]+)" "([^"\n]+\/command\.mjs)"/);
  if (!match) throw new Error("Missing private command channel in prompt.");
  return new Promise((resolve, reject) => {
    const child = spawn(match[1]!, [match[2]!], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    child.on("error", reject);
    // The child can exit before stdout has finished delivering the JSON reply.
    child.on("close", (code) => {
      try {
        if (code === 2) throw new Error(errors.trim() || "Command channel unavailable.");
        resolve(JSON.parse(output));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(withRequest(prompt, withInboxOutcomes(prompt, input))));
  });
}

// Older scripted scenarios concentrate on one workflow action. Supply the matching Chat outcomes
// for those scenarios, while allowing protocol tests to pass their own exact outcome payload.
function withInboxOutcomes(prompt: string, input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const decision = input as Partial<LeadDecision>;
  const ids = prompt.match(/^Message IDs in order: (.+)$/m)?.[1];
  if (!ids || !decision.message || decision.messageOutcomes !== undefined) return input;
  const previous = JSON.parse(prompt.match(/^Persisted workflow: (.+)$/m)![1]!) as {
    plan: NonNullable<LeadDecision["plan"]>;
  };
  const old = new Map(previous.plan.map((step) => [step.id, step]));
  const changes =
    decision.plan
      ?.filter((step) => {
        const prior = old.get(step.id);
        return (
          !prior ||
          (prior.status === "pending" &&
            (prior.title !== step.title || prior.details !== step.details))
        );
      })
      .map(({ id }) => id) ?? [];
  const messageOutcomes = (JSON.parse(ids) as string[]).map((messageId) =>
    changes.length
      ? { messageId, kind: "scheduled", stepIds: changes }
      : decision.action === "update_plan"
        ? { messageId, kind: "satisfied", note: "The scripted plan already covers the request." }
        : { messageId, kind: "answered" },
  );
  return { ...decision, messageOutcomes };
}

/**
 * Scripted scenarios that predate scope by evidence send plans without request parts: give them
 * the parts already recorded (same ids), or one part, covered by every step of the plan. Tests of
 * the rule itself pass their own request.
 */
export function withRequest(prompt: string, input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const decision = input as Partial<LeadDecision>;
  if (!["propose_work", "update_plan"].includes(decision.action ?? "") || decision.request)
    return input;
  const steps = (decision.plan ?? []).map((step) => step.id);
  const saved = prompt.match(/^Persisted workflow: (.+)$/m)?.[1];
  const recorded = saved
    ? ((JSON.parse(saved) as { request?: Array<{ id: string; part: string }> }).request ?? [])
    : [];
  const parts = recorded.length ? recorded : [{ id: "r1", part: "The requested result" }];
  return { ...decision, request: parts.map(({ id, part }) => ({ id, part, steps })) };
}
