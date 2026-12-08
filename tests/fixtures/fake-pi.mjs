#!/usr/bin/env node
// Minimal stand-in for `pi --mode rpc`, driven by keywords in the prompt.
import { appendFileSync } from "node:fs";

if (process.env.FAKE_PI_ARGS)
  appendFileSync(process.env.FAKE_PI_ARGS, `${JSON.stringify(process.argv.slice(2))}\n`);

const MARKER = "KITH_PERMISSION:";
const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const waiting = new Map();
let abort = null;
let buffer = "";

function ask(tool, input) {
  const id = `ui-${Math.random().toString(36).slice(2)}`;
  out({
    type: "extension_ui_request",
    id,
    method: "select",
    title: MARKER + JSON.stringify({ tool, input }),
    options: ["Allow once", "Allow always", "Reject"],
  });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function say(text, stopReason = "stop", errorMessage) {
  out({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
  });
  out({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], stopReason, errorMessage },
  });
}

async function run(message) {
  out({ type: "agent_start" });
  if (message.includes("tool")) {
    const reply = await ask("bash", { command: "echo hi" });
    if (reply.value === "Allow once" || reply.value === "Allow always") {
      out({
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "bash",
        args: { command: "echo hi" },
      });
      // Real pi sends the output so far while bash runs.
      out({
        type: "tool_execution_update",
        toolCallId: "c1",
        toolName: "bash",
        args: { command: "echo hi" },
        partialResult: { content: [{ type: "text", text: "hi\n" }] },
      });
      out({
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: {},
        isError: false,
      });
    }
    say(`tool:${reply.value ?? "cancelled"}`);
  } else if (message.includes("usage")) {
    // Two model steps (a tool call, then the answer), each with its own usage.
    const step = (id, provider, input, output, cacheRead, total) =>
      out({
        type: "message_end",
        message: {
          role: "assistant",
          content: id === "r2" ? [{ type: "text", text: "done" }] : [],
          provider,
          model: "unsloth/Qwen",
          responseId: id,
          usage: { input, output, cacheRead, cacheWrite: 0, cost: { total } },
          stopReason: "stop",
        },
      });
    step("r1", "intuition", 100, 10, 50, 0);
    step("r2", "paid", 30, 5, 0, 0.004);
  } else if (message.includes("hang")) {
    await new Promise((resolve) => {
      abort = resolve;
    });
    out({ type: "agent_settled", aborted: true });
    return;
  } else if (message.includes("fail")) {
    say("", "error", "provider exploded");
  } else if (message.includes("other-dialog")) {
    const id = "other-1";
    out({ type: "extension_ui_request", id, method: "confirm", title: "Something else?" });
    const reply = await new Promise((resolve) => waiting.set(id, resolve));
    say(`other:${reply.cancelled === true}`);
  } else say(`echo:${message}`);
  out({ type: "agent_end", messages: [], willRetry: false });
  out({ type: "agent_settled", aborted: false });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === "extension_ui_response") {
      waiting.get(record.id)?.(record);
      waiting.delete(record.id);
    } else if (record.type === "get_state") {
      out({
        id: record.id,
        type: "response",
        command: "get_state",
        success: true,
        data: { sessionId: "native", model: { id: "fake-model" } },
      });
    } else if (record.type === "prompt") {
      if (record.message.includes("reject-prompt")) {
        out({ id: record.id, type: "response", command: "prompt", success: false, error: "nope" });
        continue;
      }
      out({
        id: record.id,
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "started" },
      });
      void run(record.message);
    } else if (record.type === "abort") {
      abort?.();
      abort = null;
      out({ id: record.id, type: "response", command: "abort", success: true });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
