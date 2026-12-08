import { randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export type CommandErrorCode =
  | "INVALID_COMMAND"
  | "STALE_EXECUTION"
  | "COMMAND_ALREADY_APPLIED"
  | "NOT_READY"
  | "LIMIT_REACHED"
  | "COMMAND_REQUIRED";
export class CommandError extends Error {
  constructor(
    readonly code: CommandErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
export type CommandReply =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: CommandErrorCode; message: string; details?: unknown } };

/**
 * How long one command may take, in the client, the tool server and the listener. A page submit
 * or preview renders inside the call. The renderer's worst case: each try may launch Chromium
 * (45 s backstop) and render (15 s, plus a 15 s backstop margin); a try that died with another
 * render in the worker is tried again alone (a second try); and the render may wait behind
 * another one as slow (a queue of two). 2 × 2 × 75 s = 300 s; 330 s leaves room for the checks
 * and the publish. A test holds this to the renderer's constants.
 */
export const COMMAND_TIMEOUT_MS = 330_000;

// One loopback HTTP listener per execution (127.0.0.1, random port), usable from inside Kith's
// sandbox: its network namespace has no route to the host, so the client falls back to the
// session's proxy (HTTP_PROXY), which lets exactly this 127.0.0.1:<port> through. Every request
// must carry the execution's random token (from a 0600 file beside the client); a request without
// it is refused before the handler runs. This is an execution-scoped capability for processes of
// this OS user, not a defence against malicious processes running as that same user.
const clientScript = (timeoutMs: number) => `import {request} from 'node:http';
import {readFileSync} from 'node:fs';
const bridge = JSON.parse(readFileSync(new URL('./bridge.json', import.meta.url), 'utf8'));
// A page session's channel keeps its token out of every file: it comes in the client's environment.
const port = bridge.port, token = process.env.KITH_BRIDGE_TOKEN || bridge.token || '';
let input=''; for await (const chunk of process.stdin) { input+=chunk; if(Buffer.byteLength(input)>262144) { console.error('Command exceeds 256 KiB'); process.exit(2); } }
try { JSON.parse(input); } catch { console.error('Pass one JSON command on stdin'); process.exit(2); }
const headers={'content-type':'application/json','x-kith-token':token};
const send=(options)=>new Promise((resolve,reject)=>{
  const req=request({...options,method:'POST'},(res)=>{let out='';res.setEncoding('utf8');res.on('data',(c)=>out+=c);res.on('end',()=>resolve(out));});
  req.setTimeout(${timeoutMs},()=>req.destroy(new Error('Command timed out')));
  req.on('error',reject); req.end(input);
});
let output;
try { output=await send({host:'127.0.0.1',port,path:'/command',headers}); }
catch (error) {
  const proxy=process.env.HTTP_PROXY||process.env.http_proxy;
  if(!proxy) { console.error(error.message); process.exit(2); }
  const via=new URL(proxy);
  const auth=via.username?{'proxy-authorization':'Basic '+Buffer.from(decodeURIComponent(via.username)+':'+decodeURIComponent(via.password)).toString('base64')}:{};
  try { output=await send({host:via.hostname,port:via.port||80,path:'http://127.0.0.1:'+port+'/command',headers:{...headers,...auth,host:'127.0.0.1:'+port}}); }
  catch (second) { console.error(second.message); process.exit(2); }
}
console.log(output.trim()); try { if(!JSON.parse(output).ok) process.exitCode=1; } catch { process.exitCode=2; }
`;
// The same channel as an MCP tool server over stdio (one tool, kith_command), for runtimes
// that take tools from MCP servers (OpenCode): the agent calls a tool instead of typing a shell
// command. It posts to the same listener, with the same token and proxy fallback, as the client.
const mcpServerScript = (timeoutMs: number) => `import {request} from 'node:http';
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const bridge = JSON.parse(readFileSync(new URL('./bridge.json', import.meta.url), 'utf8'));
// A page session's channel keeps its token out of every file: it comes in the server's environment.
const port = bridge.port, token = process.env.KITH_BRIDGE_TOKEN || bridge.token || '';
const headers={'content-type':'application/json','x-kith-token':token};
const send=(options,body)=>new Promise((resolve,reject)=>{
  const req=request({...options,method:'POST'},(res)=>{let out='';res.setEncoding('utf8');res.on('data',(c)=>out+=c);res.on('end',()=>resolve(out));});
  req.setTimeout(${timeoutMs},()=>req.destroy(new Error('Command timed out')));
  req.on('error',reject); req.end(body);
});
const post=async(body)=>{
  try { return await send({host:'127.0.0.1',port,path:'/command',headers},body); }
  catch (error) {
    const proxy=process.env.HTTP_PROXY||process.env.http_proxy;
    if(!proxy) throw error;
    const via=new URL(proxy);
    const auth=via.username?{'proxy-authorization':'Basic '+Buffer.from(decodeURIComponent(via.username)+':'+decodeURIComponent(via.password)).toString('base64')}:{};
    return await send({host:via.hostname,port:via.port||80,path:'http://127.0.0.1:'+port+'/command',headers:{...headers,...auth,host:'127.0.0.1:'+port}},body);
  }
};
const SCHEMA={type:'object',properties:{command:{type:'object',description:'One Kith command (a JSON object).'}},required:['command']};
// Named tools (a page session's submit_page, request_library) when Kith listed them beside the
// client; each call is posted as {tool, command} and answers with the tool's own text.
let named=null; try { named=JSON.parse(readFileSync(new URL('./tools.json', import.meta.url), 'utf8')); } catch {}
const TOOLS=named?named.map((tool)=>({name:tool.name,description:tool.description,inputSchema:SCHEMA})):[{name:'kith_command',description:process.env.KITH_TOOL_DESCRIPTION||'Send one command to Kith, the orchestrator running this task. Pass it as the command object.',inputSchema:SCHEMA}];
const reply=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
const fail=(id,code,message)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,error:{code,message}})+'\\n');
for await (const line of createInterface({input:process.stdin})) {
  let msg; try { msg=JSON.parse(line); } catch { continue; }
  if(msg.id===undefined||msg.id===null) continue;
  if(msg.method==='initialize') reply(msg.id,{protocolVersion:msg.params?.protocolVersion??'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'kith',version:'1'}});
  else if(msg.method==='tools/list') reply(msg.id,{tools:TOOLS});
  else if(msg.method==='tools/call') {
    const name=msg.params?.name;
    if(!TOOLS.some((tool)=>tool.name===name)) { fail(msg.id,-32602,'Unknown tool'); continue; }
    let command=msg.params?.arguments?.command;
    if(typeof command==='string') { try { command=JSON.parse(command); } catch {} }
    const body=JSON.stringify(named?{tool:name,command:command??null}:(command??null));
    if(Buffer.byteLength(body)>262144) { reply(msg.id,{content:[{type:'text',text:'Command exceeds 256 KiB.'}],isError:true}); continue; }
    try {
      const out=(await post(body)).trim(); let parsed=null; try { parsed=JSON.parse(out); } catch {}
      if(named&&parsed?.ok===true&&typeof parsed.result?.text==='string') reply(msg.id,{content:[{type:'text',text:parsed.result.text}],isError:parsed.result.ok!==true});
      else reply(msg.id,{content:[{type:'text',text:out}],isError:parsed?.ok!==true||!!named});
    }
    catch (error) { reply(msg.id,{content:[{type:'text',text:String(error?.message??error)}],isError:true}); }
  } else if(msg.method==='ping') reply(msg.id,{});
  else fail(msg.id,-32601,'Method not found');
}
`;
const LIMIT = 262144;
const TOO_LARGE: CommandReply = {
  ok: false,
  error: { code: "INVALID_COMMAND", message: "Command exceeds 256 KiB." },
};
export interface CommandBridge {
  invocation: string;
  /** The folder of the client, the tool server and the token file (read by the session). */
  directory: string;
  /** `127.0.0.1:<port>`: the one host a sandboxed session must be allowed to reach for Kith. */
  endpoint: string;
  /**
   * The channel as an MCP tool server over stdio (`kith_command`), for runtimes that add tools that
   * way. `env`: what the server must be started with (a secret token's channel: the token).
   */
  toolServer: { command: string; args: string[]; env?: Record<string, string> };
  /** Deliver one command in-process (native runtime tools), serialized with HTTP commands. */
  call(input: unknown): Promise<CommandReply>;
  close(): Promise<void>;
}

function sameToken(given: unknown, token: Buffer): boolean {
  if (typeof given !== "string") return false;
  const bytes = Buffer.from(given, "utf8");
  return bytes.length === token.length && timingSafeEqual(bytes, token);
}

/**
 * The one folder every command channel's folder is made in. Every sandbox hides it and reads only
 * its own session's folder again, so no session reads another's token (`wallReads`).
 */
export const COMMAND_BRIDGE_ROOT = join(tmpdir(), "kith-cmd");

/** The root, made private to this user; one another user made first is refused. */
async function bridgeRoot(): Promise<string> {
  await mkdir(COMMAND_BRIDGE_ROOT, { recursive: true, mode: 0o700 });
  const root = await lstat(COMMAND_BRIDGE_ROOT);
  if (!root.isDirectory() || (process.getuid && root.uid !== process.getuid()))
    throw new Error(`${COMMAND_BRIDGE_ROOT} is not a folder of this user.`);
  await chmod(COMMAND_BRIDGE_ROOT, 0o700);
  return COMMAND_BRIDGE_ROOT;
}

/** Ports of Kith's command channels open now: refused to every other session's agent. */
const openBridgePorts = new Set<number>();
export const kithBridgePorts = (): number[] => [...openBridgePorts];

/**
 * Opens one command channel. With `tools`, the tool server offers those tools by name (a page
 * session's submit_page and request_library) in place of kith_command: `handle` gets
 * `{tool, command}` and returns the tool's `{ok, text}`, whose text is the tool's answer.
 */
export async function openCommandBridge(
  handle: (input: unknown) => Promise<unknown>,
  options: {
    tools?: ReadonlyArray<{ name: string; description: string }>;
    /**
     * The token is written to no file: only the tool server gets it, in its environment
     * (`toolServer.env`). The shell client can't be used.
     */
    secretToken?: boolean;
    /** How long one command may take (tests); default COMMAND_TIMEOUT_MS. */
    timeoutMs?: number;
  } = {},
): Promise<CommandBridge> {
  const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const directory = await mkdtemp(join(await bridgeRoot(), "channel-"));
  await chmod(directory, 0o700);
  const clientPath = join(directory, "command.mjs");
  const tokenText = randomBytes(32).toString("hex");
  const token = Buffer.from(tokenText, "utf8");
  let sequence = Promise.resolve();
  const reply = async (read: () => unknown): Promise<CommandReply> => {
    try {
      return { ok: true, result: await handle(read()) };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof CommandError
            ? { code: error.code, message: error.message, details: error.details }
            : {
                code: "INVALID_COMMAND",
                message: error instanceof Error ? error.message : String(error),
              },
      };
    }
  };
  const enqueue = (read: () => unknown): Promise<CommandReply> => {
    const result = sequence.then(() => reply(read));
    sequence = result.then(() => undefined);
    return result;
  };
  const server = createServer((req, res) => {
    req.socket.setTimeout(timeoutMs, () => req.socket.destroy());
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== "/command") {
      req.resume();
      send(404, { ok: false, error: { code: "INVALID_COMMAND", message: "Not found." } });
      return;
    }
    if (!sameToken(req.headers["x-kith-token"], token)) {
      req.resume();
      send(403, { ok: false, error: { code: "INVALID_COMMAND", message: "Not allowed." } });
      return;
    }
    let data = Buffer.alloc(0);
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      data = Buffer.concat([data, chunk]);
      if (data.length > LIMIT) {
        done = true;
        send(413, TOO_LARGE);
      }
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      void enqueue(() => JSON.parse(data.toString("utf8"))).then((result) => send(200, result));
    });
  });
  let port = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as AddressInfo).port;
    openBridgePorts.add(port);
    await writeFile(
      join(directory, "bridge.json"),
      JSON.stringify(options.secretToken ? { port } : { port, token: tokenText }),
      { mode: 0o600 },
    );
    await writeFile(clientPath, clientScript(timeoutMs), { mode: 0o600 });
    await writeFile(join(directory, "mcp.mjs"), mcpServerScript(timeoutMs), { mode: 0o600 });
    if (options.tools)
      await writeFile(
        join(directory, "tools.json"),
        JSON.stringify(options.tools.map(({ name, description }) => ({ name, description }))),
        { mode: 0o600 },
      );
  } catch (error) {
    server.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    invocation: `${JSON.stringify(process.execPath)} ${JSON.stringify(clientPath)}`,
    directory,
    endpoint: `127.0.0.1:${port}`,
    toolServer: {
      command: process.execPath,
      args: [join(directory, "mcp.mjs")],
      ...(options.secretToken ? { env: { KITH_BRIDGE_TOKEN: tokenText } } : {}),
    },
    call: (input) => enqueue(() => input),
    async close() {
      openBridgePorts.delete(port);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await sequence;
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** Parse only literal shell words, rejecting every expansion or shell operator.
 * This decodes the native provider's display wrapper; it never evaluates shell text. */
function literalShellWords(value: string): string[] | null {
  const words: string[] = [];
  let token = "",
    started = false,
    quote: "'" | '"' | null = null;
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (char === "\\" && quote !== "'") {
      const next = value[++index];
      if (next === undefined) return null;
      token += quote === '"' && !['"', "\\", "$", "`", "\n"].includes(next) ? `\\${next}` : next;
      started = true;
    } else if (char === quote) quote = null;
    else if (!quote && (char === "'" || char === '"')) {
      quote = char;
      started = true;
    } else if (quote === "'") token += char;
    else if (char === "$" || char === "`" || (!quote && /[;&|<>()#]/.test(char))) return null;
    else if (!quote && /\s/.test(char)) {
      if (started) {
        words.push(token);
        token = "";
        started = false;
      }
    } else {
      token += char;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(token);
  return words;
}

/** The shells' temp-file variables: an agent may point them at its own temp folder. */
const TEMP_VARIABLES = new Set(["TMPDIR", "TMP", "TEMP", "TMPPREFIX"]);

/**
 * Leading `NAME=value` words that only set a temp-file variable to a place inside one of the
 * session's own temp folders, removed; null when any other assignment leads the command.
 */
function withoutTempAssignments(words: string[], scratch: string[]): string[] | null {
  let index = 0;
  for (; index < words.length; index++) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(words[index]!);
    if (!match) break;
    const [, name, value] = match;
    const insideScratch = scratch.some((folder) => {
      const rel = relative(folder, resolve(folder, value!));
      return isAbsolute(value!) && !rel.startsWith("..") && !isAbsolute(rel);
    });
    if (!TEMP_VARIABLES.has(name!) || !insideScratch) return null;
  }
  return words.slice(index);
}

/** Only the prescribed literal stdin form may bypass a native command approval.
 * Providers may report the same script wrapped in bash -lc. The agent may set the shells' temp
 * variables to places inside the session's own temp folders (`scratch`) in front of it. */
export function isBridgeCommand(
  command: unknown,
  invocation: string,
  scratch: string[] = [],
): boolean {
  // Runtimes may re-quote the invocation (Codex drops the quotes Kith wrote), so compare
  // the invocation's shell words rather than its exact text.
  const expected = literalShellWords(invocation);
  const literalScript = (script: string): boolean => {
    const marker = " <<'KITH_COMMAND'\n";
    const suffix = "\nKITH_COMMAND";
    const value = script.trim();
    const split = value.indexOf(marker);
    if (split < 0 || !value.endsWith(suffix) || !expected) return false;
    const words = literalShellWords(value.slice(0, split));
    const head = words && withoutTempAssignments(words, scratch);
    if (!head || head.length !== expected.length || head.some((word, i) => word !== expected[i]))
      return false;
    const body = value.slice(split + marker.length, -suffix.length);
    if (body.split("\n").some((line) => line === "KITH_COMMAND")) return false;
    try {
      JSON.parse(body);
      return true;
    } catch {
      return false;
    }
  };
  if (typeof command === "string" && literalScript(command)) return true;
  const words =
    Array.isArray(command) && command.every((value) => typeof value === "string")
      ? command
      : typeof command === "string"
        ? literalShellWords(command)
        : null;
  return (
    !!words &&
    words.length === 3 &&
    ["/bin/bash", "/usr/bin/bash", "/bin/sh", "/usr/bin/sh"].includes(words[0]!) &&
    ["-c", "-lc"].includes(words[1]!) &&
    literalScript(words[2]!)
  );
}

/** Native external-directory permission for a read-only supervisor inspecting
 * only its recorded child workspaces. Native edit denial remains in force. */
export function isOwnedReadRequest(patterns: unknown, roots: string[]): boolean {
  if (!Array.isArray(patterns) || !patterns.length) return false;
  return patterns.every(
    (pattern) =>
      typeof pattern === "string" &&
      roots.some((root) => {
        try {
          return realpathSync(root) === root && [root, `${root}/*`, `${root}/**`].includes(pattern);
        } catch {
          return false;
        }
      }),
  );
}

/** Whether a value asks for something (a non-empty object/list, true, a non-empty string). */
function asksForMore(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (Array.isArray(value)) return value.some(asksForMore);
  if (typeof value === "object") return Object.values(value).some(asksForMore);
  if (typeof value === "string") return value.trim() !== "";
  return value === true || typeof value === "number";
}

/**
 * Whether a command request asks for more than its sandbox allows. Only escalating values count:
 * Codex's `sandbox_permissions: "use_default"` and an empty `permissions: {}` do not.
 */
export function isEscalation(details: Record<string, unknown>): boolean {
  for (const key of ["sandbox_permissions", "sandboxPermissions"]) {
    const value = details[key];
    if (typeof value === "string" && value !== "" && value !== "use_default") return true;
    if (value !== undefined && typeof value !== "string" && asksForMore(value)) return true;
  }
  for (const key of ["withEscalatedPermissions", "with_escalated_permissions"])
    if (details[key] === true) return true;
  for (const key of ["permissions", "additionalPermissions", "additional_permissions"])
    if (asksForMore(details[key])) return true;
  return false;
}

/**
 * Kith approves, without asking, only a command request that is exactly this execution's
 * command-channel invocation and asks for nothing extra (no escalated permissions).
 */
export function isBridgeApproval(
  request: { operation: string; details: Record<string, unknown> },
  invocation: string,
  /** The session's own temp folders. */
  scratch: string[] = [],
): boolean {
  if (isEscalation(request.details)) return false;
  if (["bash", "command"].includes(request.operation))
    return isBridgeCommand(
      request.details.commandArgv ?? request.details.command,
      invocation,
      scratch,
    );
  // OpenCode first asks to reach the folders a command names (the channel's script lives
  // outside the task folder), with the command it is for.
  const input = request.details.input as Record<string, unknown> | null | undefined;
  return (
    request.operation === "external_directory" &&
    !!input &&
    typeof input === "object" &&
    isBridgeCommand(input.command, invocation, scratch)
  );
}
