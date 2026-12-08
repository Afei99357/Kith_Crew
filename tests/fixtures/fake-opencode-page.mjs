// A stand-in for `opencode acp` in a page session: on the prompt it starts the `kith` MCP server
// that session/new named, lists its tools, writes page.html and calls submit_page, then answers.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const log = (entry) => {
  if (process.env.FAKE_PAGE_LOG)
    appendFileSync(process.env.FAKE_PAGE_LOG, `${JSON.stringify(entry)}\n`);
};
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function submitThroughKith(server, cwd) {
  const env = { ...process.env };
  for (const entry of server.env ?? []) env[entry.name] = entry.value;
  const child = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "inherit"], env });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    const { value } = await lines.next();
    return JSON.parse(String(value));
  };
  try {
    await call("initialize", { protocolVersion: "2025-06-18" });
    const tools = (await call("tools/list")).result.tools.map((tool) => tool.name);
    writeFileSync(join(cwd, "page.html"), readFileSync(process.env.FAKE_PAGE_HTML, "utf8"));
    const submitted = await call("tools/call", {
      name: "submit_page",
      arguments: { command: { file: "page.html", whatChanged: "First version" } },
    });
    return { tools, submitted: submitted.result };
  } finally {
    child.kill();
  }
}

let cwd = process.cwd();
let servers = [];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
  else if (method === "session/new") {
    cwd = params.cwd;
    servers = params.mcpServers ?? [];
    log({ mcpServers: servers.map((server) => server.name) });
    send({ id, result: { sessionId: "s1" } });
  } else if (method === "session/prompt") {
    const kith = servers.find((server) => server.name === "kith");
    log({ prompt: params.prompt.map((block) => block.text).join("") });
    log(kith ? await submitThroughKith(kith, cwd) : { noKith: true });
    send({
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) send({ id, result: {} });
}
