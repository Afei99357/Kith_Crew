// A stand-in for `pi --mode rpc` that loads Kith's real extension (`--extension`), as pi does: on
// the prompt it lists the tools the extension registered, writes page.html (FAKE_PAGE_HTML) and
// calls the first Kith tool (submit_page) through the extension, then answers.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const log = (entry) => {
  if (process.env.FAKE_PAGE_LOG)
    appendFileSync(process.env.FAKE_PAGE_LOG, `${JSON.stringify(entry)}\n`);
};
const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);

const waiting = new Map();
let asked = 0;
/** pi's extension UI over RPC: Kith answers the extension's select(). */
const ui = {
  hasUI: true,
  ui: {
    select: (title, options) => {
      const id = `ui-${++asked}`;
      out({ type: "extension_ui_request", id, method: "select", title, options });
      return new Promise((resolve) => waiting.set(id, resolve));
    },
  },
};
const tools = new Map();
const handlers = {};
const extension = await import(pathToFileURL(flag("--extension")).href);
extension.default({
  registerTool: (tool) => tools.set(tool.name, tool),
  on: (event, handler) => (handlers[event] = handler),
});

async function run() {
  const names = [...tools.keys()];
  const entry = {
    tools: names,
    toolsFlag: flag("--tools"),
    args,
    // The extension keeps the channel's token from the agent's own shell commands.
    tokenInEnv: process.env.KITH_BRIDGE_TOKEN !== undefined,
    // The agent directory pi was given.
    agentDir: process.env.PI_CODING_AGENT_DIR ?? null,
  };
  // What Kith answers when pi asks about its own tools (and one no page needs).
  entry.answers = {};
  for (const name of ["read", "write", "edit", "bash", "mystery_tool"]) {
    const answer = await handlers.tool_call?.({ toolName: name, input: { path: "page.html" } }, ui);
    entry.answers[name] = answer?.block ? "blocked" : "allowed";
  }
  const tool = tools.get(names[0]);
  if (tool) {
    if (process.env.FAKE_PAGE_HTML)
      writeFileSync(join(process.cwd(), "page.html"), readFileSync(process.env.FAKE_PAGE_HTML));
    entry.approval = (await handlers.tool_call?.({ toolName: tool.name, input: {} }, {})) ?? null;
    try {
      const result = await tool.execute("call-1", {
        command: { file: "page.html", whatChanged: "First version" },
      });
      entry.submitted = { text: result.content[0].text };
    } catch (error) {
      entry.submitted = { error: String(error.message) };
    }
  }
  log(entry);
  const text = "Done.";
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  out({ type: "agent_settled", aborted: false });
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const record = JSON.parse(line);
  if (record.type === "extension_ui_response") {
    waiting.get(record.id)?.(record.value ?? null);
    waiting.delete(record.id);
  } else if (record.type === "get_state")
    out({ id: record.id, type: "response", success: true, data: { sessionId: "native" } });
  else if (record.type === "prompt") {
    out({ id: record.id, type: "response", success: true, data: { disposition: "started" } });
    void run();
  } else if (record.id) out({ id: record.id, type: "response", success: true });
}
