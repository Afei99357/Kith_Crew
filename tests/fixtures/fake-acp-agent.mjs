#!/usr/bin/env node
// Minimal Agent Client Protocol agent over stdio, driven by keywords in the prompt.
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const log = (entry) => {
  if (process.env.FAKE_ACP_LOG)
    appendFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify(entry)}\n`);
};
log({ argv: process.argv.slice(2) });
if (process.env.OPENCODE_CONFIG_CONTENT)
  log({ openCodeConfig: process.env.OPENCODE_CONFIG_CONTENT });

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let nextId = 1000;
const waiting = new Map();
let cancel = null;
let cwd = process.cwd();

function request(method, params) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}
const update = (sessionId, body) =>
  send({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId, text) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const options = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Always", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

async function ask(sessionId, toolCallId, kind, rawInput, locations = []) {
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId,
    title: `${kind} tool`,
    kind,
    status: "pending",
    rawInput,
    locations,
  });
  const reply = await request("session/request_permission", {
    sessionId,
    toolCall: { toolCallId },
    options,
  });
  const outcome = reply.result?.outcome;
  const choice = outcome?.outcome === "selected" ? outcome.optionId : (outcome?.outcome ?? "none");
  if (choice.startsWith("allow"))
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  return choice;
}

let sessionCost = 0;
async function prompt(id, params) {
  const sessionId = params.sessionId;
  const text = params.prompt.map((block) => block.text).join("");
  log({ prompt: text });
  if (text.includes("hello")) {
    update(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking" },
    });
    say(sessionId, "Hi ");
    say(sessionId, "there");
  } else if (text.includes("two-questions")) {
    // OpenCode's shell tool naming an outside folder: two questions for one tool call, first the
    // folder (external_directory), then the command itself.
    const command = "ls /srv/shared";
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "t6",
      title: "bash",
      kind: "execute",
      status: "pending",
      rawInput: { command },
    });
    const choices = [];
    for (const toolCall of [
      {
        toolCallId: "t6",
        title: "external_directory",
        kind: "other",
        rawInput: { command, directories: ["/srv/shared"], patterns: ["/srv/shared/*"] },
      },
      { toolCallId: "t6", title: "bash", kind: "execute", rawInput: { command } },
    ]) {
      const reply = await request("session/request_permission", { sessionId, toolCall, options });
      choices.push(reply.result?.outcome?.optionId ?? reply.error?.message ?? "none");
    }
    say(sessionId, `two-questions:${choices.join(",")}`);
  } else if (text.includes("outside")) {
    // OpenCode's external_directory question as it arrives over ACP.
    const file = "/srv/shared/out.txt";
    say(
      sessionId,
      `outside:${await ask(sessionId, "t5", "other", { filepath: file, parentDir: "/srv/shared" }, [{ path: file }, { path: "/srv/shared" }])}`,
    );
  } else if (text.includes("perm")) {
    say(sessionId, `perm:${await ask(sessionId, "t1", "execute", { command: "ls -la" })}`);
  } else if (text.includes("edit")) {
    say(
      sessionId,
      `edit:${await ask(sessionId, "t2", "edit", { path: "a.txt" }, [{ path: join(cwd, "a.txt") }])}`,
    );
  } else if (text.includes("fs")) {
    const read = await request("fs/read_text_file", { sessionId, path: join(cwd, "in.txt") });
    const write = await request("fs/write_text_file", {
      sessionId,
      path: join(cwd, "sub", "out.txt"),
      content: "written",
    });
    const outside = await request("fs/read_text_file", { sessionId, path: "/etc/hostname" });
    say(
      sessionId,
      `fs:${read.result?.content}|${write.error ? "write-error" : "write-ok"}|${outside.error ? "escape-blocked" : "escape-allowed"}`,
    );
  } else if (text.includes("hang")) {
    await new Promise((resolve) => {
      cancel = resolve;
    });
    send({ id, result: { stopReason: "cancelled" } });
    return;
  } else if (text.includes("tools-end")) {
    // A call reported already finished, and one the agent cancels.
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "done-at-once",
      title: "read tool",
      kind: "read",
      status: "completed",
    });
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "dropped",
      title: "execute tool",
      kind: "execute",
      status: "in_progress",
    });
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "dropped",
      status: "cancelled",
    });
    say(sessionId, "tools-end");
  } else if (text.includes("cursor")) {
    const reply = await request("cursor/ask_question", {
      questions: [{ id: "q1", prompt: "Which?" }],
    });
    say(sessionId, `cursor:${reply.result?.outcome}`);
  } else if (text.includes("refuse")) {
    send({ id, result: { stopReason: "refusal" } });
    return;
  } else if (text.includes("usage")) {
    // OpenCode: a running session cost, then the turn's tokens with the prompt response.
    sessionCost += 0.02;
    update(sessionId, {
      sessionUpdate: "usage_update",
      used: 1200,
      size: 200000,
      cost: { amount: sessionCost, currency: "USD" },
    });
    send({
      id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, totalTokens: 160 },
      },
    });
    return;
  }
  send({ id, result: { stopReason: "end_turn" } });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.jsonrpc !== "2.0") log({ missingJsonrpc: message });
    if (message.id !== undefined && !message.method) {
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
      continue;
    }
    const { id, method, params } = message;
    log({ method, params });
    if (method === "initialize")
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "login", name: "Log in with Fake" }],
        },
      });
    else if (method === "session/new") {
      cwd = params.cwd;
      if (process.env.FAKE_ACP_NOAUTH)
        send({ id, error: { code: -32000, message: "Authentication required" } });
      else if (process.env.FAKE_ACP_CONFIG_OPTIONS)
        // The session-config-options shape (OpenCode 2): model, effort and mode by category.
        send({
          id,
          result: {
            sessionId: "s-new",
            configOptions: [
              {
                id: "model",
                category: "model",
                type: "select",
                currentValue: "p/m0",
                options: [
                  { value: "p/m0", name: "P M0" },
                  { value: "m1", name: "P M1" },
                ],
              },
              {
                id: "effort",
                category: "thought_level",
                type: "select",
                currentValue: "default",
                options: [
                  { value: "low", name: "Low" },
                  { value: "high", name: "High" },
                ],
              },
              {
                id: "mode",
                category: "mode",
                type: "select",
                currentValue: "build",
                options: [
                  { value: "build", name: "Build" },
                  { value: "plan", name: "Plan" },
                ],
              },
            ],
          },
        });
      else
        send({
          id,
          result: {
            sessionId: "s-new",
            models: { availableModels: [{ modelId: "m1" }] },
            modes: { availableModes: [{ id: "default" }, { id: "plan" }] },
          },
        });
    } else if (method === "session/load") {
      cwd = params.cwd;
      if (params.sessionId !== "saved")
        send({ id, error: { code: -32000, message: "Session not found" } });
      else {
        say(params.sessionId, "replayed history");
        send({ id, result: {} });
      }
    } else if (
      method === "session/set_model" ||
      method === "session/set_mode" ||
      method === "session/set_config_option"
    )
      send({ id, result: {} });
    else if (method === "session/prompt") void prompt(id, params);
    else if (method === "session/cancel") {
      cancel?.();
      cancel = null;
    } else if (id !== undefined)
      send({ id, error: { code: -32601, message: `Unknown ${method}` } });
  }
});
process.stdin.on("end", () => process.exit(0));
