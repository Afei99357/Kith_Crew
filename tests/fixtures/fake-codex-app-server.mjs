import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// `codex app-server generate-json-schema --out <dir>`: the approval policies this Codex accepts
// (FAKE_CODEX_RETIRED_UNTRUSTED drops "untrusted", as Codex did upstream).
const schemaAt = process.argv.indexOf("generate-json-schema");
if (schemaAt !== -1) {
  const out = process.argv[process.argv.indexOf("--out") + 1];
  mkdirSync(out, { recursive: true });
  const policies = process.env.FAKE_CODEX_RETIRED_UNTRUSTED
    ? ["on-request", "never"]
    : ["untrusted", "on-request", "never"];
  writeFileSync(
    join(out, "codex_app_server_protocol.v2.schemas.json"),
    JSON.stringify({
      definitions: { AskForApproval: { oneOf: [{ enum: policies, type: "string" }] } },
    }),
  );
  process.exit(0);
}

// `codex mcp list --json`: comma-separated names, with optional :transport suffixes.
if (process.argv.includes("mcp") && process.argv.includes("list")) {
  const names = (process.env.FAKE_CODEX_MCP ?? "").split(",").filter(Boolean);
  const servers = names.map((entry) => {
    const [name, type = "stdio"] = entry.split(":");
    return { name, enabled: true, transport: { type } };
  });
  process.stdout.write(JSON.stringify(servers));
  process.exit(0);
}

import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
let dynamicTools = [];
let nextServerRequestId = 900;
const pending = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function notify(method, params) {
  send({ method, params, emittedAtMs: Date.now() });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message.method === undefined && message.id !== undefined) {
    const resolver = pending.get(message.id);
    if (resolver) {
      pending.delete(message.id);
      resolver(message);
    }
    return;
  }
  switch (message.method) {
    case "initialize":
      send({
        id: message.id,
        result: {
          userAgent: "fake-codex/1.0",
          codexHome: process.env.CODEX_HOME ?? "/tmp",
          platformFamily: "unix",
          platformOs: "linux",
        },
      });
      break;
    case "model/list":
      send({
        id: message.id,
        result: {
          data: [
            {
              id: "fake-model",
              model: "fake-model",
              displayName: "Fake Model",
              description: "fake",
              hidden: false,
              supportedReasoningEfforts: [{ reasoningEffort: "low" }],
              inputModalities: ["text"],
            },
          ],
          nextCursor: null,
        },
      });
      break;
    case "account/read":
      if (process.env.FAKE_CODEX_SIGNED_OUT) {
        send({ id: message.id, result: { account: null, requiresOpenaiAuth: true } });
        break;
      }
      send({
        id: message.id,
        result: {
          account: {
            type: "chatgpt",
            email: "fake@example.com",
            planType: "plus",
            workspaceName: null,
          },
          requiresOpenaiAuth: false,
        },
      });
      break;
    case "thread/start":
      if (process.env.FAKE_CODEX_THREAD_LOG)
        appendFileSync(process.env.FAKE_CODEX_THREAD_LOG, `${JSON.stringify(message.params)}\n`);
      dynamicTools = message.params?.dynamicTools ?? [];
      send({
        id: message.id,
        result: {
          thread: { id: "thread-1", sessionId: "thread-1" },
          model: "fake-model",
          modelProvider: "fake",
          serviceTier: null,
          disabledPluginIds: [],
          cwd: message.params?.cwd ?? "/tmp",
          instructionSources: [],
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          reasoningEffort: null,
        },
      });
      notify("thread/started", { thread: { id: "thread-1", sessionId: "thread-1" } });
      break;
    case "thread/resume":
      if (message.params?.threadId === "missing-thread") {
        send({ id: message.id, error: { code: -32602, message: "Thread not found" } });
        break;
      }
      send({ id: message.id, result: { thread: { id: "thread-1", sessionId: "thread-1" } } });
      break;
    case "turn/start": {
      if (process.env.FAKE_CODEX_LOG)
        appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify(message.params)}\n`);
      send({ id: message.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
      notify("turn/started", { turn: { id: "turn-1", status: "inProgress" } });
      // As Codex does when its connection drops: it says so and retries itself (willRetry).
      if (process.env.FAKE_CODEX_RECONNECT)
        notify("error", {
          error: {
            message: "Reconnecting... 2/5",
            codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
            additionalDetails: "workspace routing discovery failed",
          },
          willRetry: true,
          threadId: "thread-1",
          turnId: "turn-1",
        });
      // …and when it gives up: the error it won't retry, then the failed turn.
      if (process.env.FAKE_CODEX_DISCONNECT) {
        const error = {
          message: "stream disconnected before completion",
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          additionalDetails: "workspace routing discovery failed",
        };
        notify("error", { error, willRetry: false, threadId: "thread-1", turnId: "turn-1" });
        notify("turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "failed", error },
        });
        break;
      }
      if (process.env.FAKE_CODEX_USAGE_LIMIT) {
        // As real Codex 0.170.0 did: the limits sent along are the "premium" bucket (no windows).
        const error = {
          message: "You’ve hit your usage limit. … or try again at 10:59 PM.",
          codexErrorInfo: "usageLimitExceeded",
        };
        notify("account/rateLimits/updated", {
          rateLimits: { limitId: "premium", primary: null, secondary: null },
        });
        notify("error", { error, willRetry: false, threadId: "thread-1", turnId: "turn-1" });
        notify("turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "failed", error },
        });
        break;
      }
      if (dynamicTools.length) {
        // Call the first registered client tool, as a model would.
        const toolRequestId = nextServerRequestId++;
        pending.set(toolRequestId, (response) => {
          notify("item/completed", {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "item-2",
              type: "agentMessage",
              text: `tool:${response.result?.success}:${response.result?.contentItems?.[0]?.text}`,
            },
          });
          notify("turn/completed", {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "completed" },
          });
        });
        send({
          id: toolRequestId,
          method: "item/tool/call",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            callId: "call-1",
            namespace: null,
            tool: dynamicTools[0].name,
            arguments: { command: { ping: 1 } },
          },
        });
        break;
      }
      notify("item/started", {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "item-1", type: "commandExecution", command: "touch outside.txt" },
      });
      const requestId = nextServerRequestId++;
      pending.set(requestId, (response) => {
        const decision =
          response.result?.decision ?? response.result?.decision?.decision ?? "unknown";
        notify("item/completed", {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "item-2",
            type: "agentMessage",
            text: `decision:${typeof decision === "string" ? decision : "object"}`,
          },
        });
        notify("turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      });
      send({
        id: requestId,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "item-1",
          kind: "command",
          startedAtMs: Date.now(),
          environmentId: "local",
          command: "touch outside.txt",
          cwd: "/tmp",
          reason: "fake approval",
        },
      });
      break;
    }
    case "account/rateLimits/read": {
      const codex = {
        limitId: "codex",
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1795200845 },
        secondary: { usedPercent: 92, windowDurationMins: 10080, resetsAt: 1795487709 },
      };
      const premium = { limitId: "premium", primary: null, secondary: null };
      send({
        id: message.id,
        result: { rateLimits: codex, rateLimitsByLimitId: { codex, premium } },
      });
      break;
    }
    case "turn/interrupt":
      send({ id: message.id, result: {} });
      notify("turn/completed", {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "interrupted" },
      });
      break;
    default:
      send({ id: message.id, result: {} });
      break;
  }
});

rl.on("close", () => process.exit(0));
