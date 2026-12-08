import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { RuntimeAdapterContext } from "@kith/adapter-contract";
import {
  canonicalHost,
  HarnessError,
  type InteractionResponse,
  isLocalService,
  type PageAccess,
  type PageQuestion,
  type PermissionRule,
  type PermissionRuleKey,
  PermissionRuleSchema,
  type RuntimeName,
} from "@kith/contracts";
import type { PageRecord } from "../db/page-repository.js";
import type { Repositories } from "../db/repositories.js";
import { normalizeRule } from "../orchestration/permission-gate.js";
import { matchingRule } from "../sandbox/host-rules.js";
import { kithProxy } from "../sandbox/proxy.js";
import type { SandboxAnswer, SandboxRequest } from "../sandbox/sandbox-manager.js";
import { networkAsk } from "../sandbox/session-preparation.js";

/** The setting that holds the "Always" answers of pages with no project (Settings → Pages). */
const PAGE_RULES_SETTING = "pageRules";

/**
 * Settings → Pages → "Websites for pages with no project": the "Always" answers of pages that have
 * no project to keep them, saved and removed like a project's rules (one per kind and value).
 */
export class PageRuleStore {
  constructor(
    private readonly repos: Repositories,
    private readonly dataDir: string,
  ) {}

  list(): PermissionRule[] {
    const stored = this.repos.getSetting<unknown>(PAGE_RULES_SETTING, []);
    return (Array.isArray(stored) ? stored : []).flatMap((entry) => {
      const parsed = PermissionRuleSchema.safeParse(entry);
      return parsed.success && parsed.data.kind !== "file" ? [parsed.data] : [];
    });
  }

  /** Saves a rule (checked as a project's rule is); the latest answer about the same value wins. */
  add(rule: PermissionRule): PermissionRule[] {
    if (rule.kind === "file")
      throw new HarnessError("VALIDATION_ERROR", "Pages keep only website and folder rules.");
    // A page reads folders, never writes them: a folder rule here is a read rule.
    const checked = normalizeRule(
      rule.kind === "folder" && rule.action === "allow" ? { ...rule, access: "read" } : rule,
      this.dataDir,
    );
    const next = [
      ...this.list().filter(
        (entry) => entry.kind !== checked.kind || entry.value !== checked.value,
      ),
      checked,
    ];
    this.repos.setSetting(PAGE_RULES_SETTING, next);
    return next;
  }

  remove(key: PermissionRuleKey): PermissionRule[] {
    const next = this.list().filter(
      (entry) => entry.kind !== key.kind || entry.value !== key.value,
    );
    this.repos.setSetting(PAGE_RULES_SETTING, next);
    return next;
  }
}

type InteractionRequest = Parameters<RuntimeAdapterContext["requestInteraction"]>[0];

interface Waiting {
  question: PageQuestion;
  /** Everyone waiting on this answer: the session that asked, and any that reached it again. */
  resolvers: Array<(response: InteractionResponse) => void>;
  /** No running turn waits on it any more (its turn ended): its answer restarts the agent. */
  outlived: boolean;
  /** The message of the turn that asked (its note quotes it), when a page turn asked. */
  messageId: string | null;
}

/** Whether two questions are about the same website (a site question for the same site). */
function sameSite(question: PageQuestion, request: InteractionRequest): boolean {
  return (
    question.details.sandboxQuestion === "site" &&
    request.details?.sandboxQuestion === "site" &&
    question.resource === request.resource
  );
}

/**
 * The questions page agents wait on, in memory only (as a flagged secret is). A website or
 * folder question outlives the turn that asked it: the user's answer then comes back to the agent
 * as a queued note. Stop, deleting the page or a restart closes them as a denial this time.
 */
export class PageQuestions {
  private readonly waiting = new Map<string, Waiting[]>();

  constructor(private readonly changed: (pageId: string) => void) {}

  /**
   * Shows the question in the page's Chat and waits for the user's answer. A website already
   * asked about and still open is not asked again: this waits for the same answer.
   */
  ask(
    pageId: string,
    request: InteractionRequest,
    origin: { messageId?: string | null } = {},
  ): Promise<InteractionResponse> {
    return new Promise((resolve) => {
      const list = this.waiting.get(pageId) ?? [];
      const open = list.find((entry) => sameSite(entry.question, request));
      if (open) {
        open.resolvers.push(resolve);
        // A running turn waits on it again: the answer reaches that turn, no note is needed.
        open.outlived = false;
        return;
      }
      const question: PageQuestion = {
        id: randomUUID(),
        kind: "permission",
        operation: request.operation,
        resource: request.resource,
        displaySummary: request.displaySummary,
        details: request.details,
        allowedResponses: request.allowedResponses,
        createdAt: new Date().toISOString(),
      };
      list.push({
        question,
        resolvers: [resolve],
        outlived: false,
        messageId: origin.messageId ?? null,
      });
      this.waiting.set(pageId, list);
      this.changed(pageId);
    });
  }

  /** Whether a question of the page that `matches` waits. */
  waitingFor(pageId: string, matches: (question: PageQuestion) => boolean): boolean {
    return (this.waiting.get(pageId) ?? []).some((entry) => matches(entry.question));
  }

  /** The question the page shows now (the oldest waiting), or null. */
  current(pageId: string): PageQuestion | null {
    return this.waiting.get(pageId)?.[0]?.question ?? null;
  }

  /** The waiting question with this id; throws when it is no longer waiting. */
  find(pageId: string, id: string): PageQuestion {
    const found = this.waiting.get(pageId)?.find((entry) => entry.question.id === id);
    if (!found) throw new HarnessError("NOT_FOUND", "This question is no longer waiting.");
    return found.question;
  }

  /**
   * Gives the user's answer to everyone waiting on it (the sandboxes keep it where it belongs).
   * Returns whether its turn had ended (`outlived`): the agent then needs a note to go on; and
   * the message of the turn that asked.
   */
  answer(
    pageId: string,
    id: string,
    response: InteractionResponse,
  ): { outlived: boolean; messageId: string | null } {
    const list = this.waiting.get(pageId) ?? [];
    const index = list.findIndex((entry) => entry.question.id === id);
    if (index < 0) throw new HarnessError("NOT_FOUND", "This question is no longer waiting.");
    const [entry] = list.splice(index, 1);
    if (list.length === 0) this.waiting.delete(pageId);
    for (const resolve of entry!.resolvers) resolve(response);
    this.changed(pageId);
    return { outlived: entry!.outlived, messageId: entry!.messageId };
  }

  /** The page's turn ended: the questions `which` picks stay open, waited on by no turn. */
  outlive(pageId: string, which: (question: PageQuestion) => boolean): void {
    for (const entry of this.waiting.get(pageId) ?? [])
      if (which(entry.question)) entry.outlived = true;
  }

  /**
   * Closes the page's questions without an answer (those `which` picks; default all): refused
   * this time, nothing saved.
   */
  close(
    pageId: string,
    message: string,
    which: (question: PageQuestion) => boolean = () => true,
  ): PageQuestion[] {
    const list = this.waiting.get(pageId) ?? [];
    const closing = list.filter((entry) => which(entry.question));
    const left = list.filter((entry) => !which(entry.question));
    if (left.length) this.waiting.set(pageId, left);
    else this.waiting.delete(pageId);
    for (const entry of closing)
      for (const resolve of entry.resolvers) resolve({ response: "decline", message });
    if (closing.length) this.changed(pageId);
    return closing.map((entry) => entry.question);
  }
}

/** The rules a page's agent follows beyond its own lists: its project's, or the Kith-wide ones. */
export function pageRules(
  page: Pick<PageRecord, "projectId">,
  repos: Repositories,
  kithWide: PageRuleStore,
): PermissionRule[] {
  return page.projectId === null ? kithWide.list() : repos.getPermissionRules(page.projectId);
}

/**
 * Why "Allow any site" is off, or null. Through a proxy srt forwards the connection and the proxy
 * resolves and dials the name, so neither srt's connect-time check (loopback, this machine, the
 * private ranges) nor Kith's can see where it really goes: a page then asks about each site.
 */
export function anySiteOff(env: NodeJS.ProcessEnv = process.env): string | null {
  const proxy = kithProxy(env);
  return proxy
    ? `Allow any site is off while Kith uses a proxy (${proxy} is set): Kith can't check where the proxy connects.`
    : null;
}

/** The page's websites mode and its own lists. */
export function pageAccess(
  page: Pick<PageRecord, "websitesMode">,
  entries: ReadonlyArray<{ kind: string; value: string; action: string }>,
  env: NodeJS.ProcessEnv = process.env,
): PageAccess {
  const pick = (kind: string, action: string) =>
    entries.filter((entry) => entry.kind === kind && entry.action === action).map((e) => e.value);
  return {
    websitesMode: page.websitesMode,
    anySiteOff: anySiteOff(env),
    sitesAllowed: pick("site", "allow"),
    sitesDenied: pick("site", "deny"),
    foldersDenied: pick("folder", "deny"),
  };
}

/** What the page sandbox takes about websites (see pageSandbox). */
export interface PageWebsites {
  allowedDomains: string[];
  deniedDomains: string[];
  ask: (question: SandboxRequest) => Promise<SandboxAnswer>;
}

export interface PageWebsitesInput {
  page: Pick<PageRecord, "id" | "websitesMode">;
  runtime: RuntimeName;
  /** The page's own lists and the saved rules, as they are now (read again at every question). */
  lists(): { access: PageAccess; rules: PermissionRule[] };
  /** Asks the user in the page's Chat. */
  requestInteraction: RuntimeAdapterContext["requestInteraction"];
  allowForPage(host: string): void;
  denyForPage(host: string): void;
  saveRule(rule: PermissionRule): void;
  /** Why a local address or (in "none") a site is refused without a question. */
  refusal: string;
  /** Kith's environment (its proxy turns "Allow any site" into "Ask each new site"). */
  env?: NodeJS.ProcessEnv;
}

/**
 * The network of a page session's sandbox, by its websites mode; null for "none" (only the model
 * service, as before websites). Local addresses are never reachable and never asked about. Sites
 * the page or the saved rules deny are refused first, in every mode; "any" allows every other
 * site without a question; "ask" allows what the page or the rules allow, and asks about the rest
 * through the tasks' own network question (`networkAsk`), one site at a time.
 */
export function pageWebsites(input: PageWebsitesInput): PageWebsites | null {
  // Under a proxy nothing can check where a site really is: every site is asked about by name.
  const mode =
    input.page.websitesMode === "any" && anySiteOff(input.env ?? process.env)
      ? "ask"
      : input.page.websitesMode;
  if (mode === "none") return null;
  const lower = (values: string[]) => values.map((value) => value.toLowerCase());
  const split = () => {
    const { access, rules } = input.lists();
    const sites = rules.filter((rule) => rule.kind === "site");
    return {
      // Never a local address, whatever a rule says (a project's rule for its tasks' database).
      allowed: lower([
        ...access.sitesAllowed,
        ...sites.filter((rule) => rule.action === "allow").map((rule) => rule.value),
      ]).filter((pattern) => !namesLocalPlace(pattern)),
      denied: lower([
        ...access.sitesDenied,
        ...sites.filter((rule) => rule.action === "deny").map((rule) => rule.value),
      ]),
      pageDenied: lower(access.sitesDenied),
    };
  };
  const start = split();
  const ask = networkAsk({
    runtime: input.runtime,
    page: true,
    requestInteraction: input.requestInteraction,
    grantForTask: input.allowForPage,
    denyForTask: input.denyForPage,
    saveRule: input.saveRule,
    siteNow: ({ host, port, local }) => {
      if (local) return { refuse: input.refusal };
      const now = split();
      const denied = matchingRule(host, port, now.denied);
      if (denied !== undefined)
        return {
          refuse: now.pageDenied.includes(denied)
            ? `The user denied ${host} for this page.`
            : `Blocked by rule ${denied}`,
        };
      if (mode === "any") return "allow";
      if (matchingRule(host, port, now.allowed) !== undefined) return "allow";
      return "ask";
    },
  });
  return {
    // "any": nothing is listed; every site comes to `ask`, which allows it.
    allowedDomains: mode === "any" ? [] : start.allowed,
    deniedDomains: start.denied,
    ask: async (question) =>
      (await reachesThisMachine(question.host))
        ? { allow: false, reason: input.refusal }
        : ask(question),
  };
}

/**
 * The private ranges a page session's sandbox refuses to dial by name, checked by srt on the address
 * it connects to (no gap for a name that changes its answer). Loopback, link-local, unspecified,
 * multicast, cloud metadata and this machine's own addresses are refused by srt already.
 */
export const PAGE_DENIED_RESOLVED_ADDRESSES = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
];

/** Resolves a name to its addresses (a test seam); none when it does not resolve. */
export type AddressResolver = (name: string) => Promise<string[]>;

const resolveAddresses: AddressResolver = async (name) => {
  try {
    const found = await Promise.race([
      lookup(name, { all: true }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("timeout")), 3000).unref();
      }),
    ]);
    return found.map((entry) => entry.address);
  } catch {
    return [];
  }
};

/**
 * The exceptions a page's own model servers need from PAGE_DENIED_RESOLVED_ADDRESSES: for each
 * server URL whose host name resolves (at session start) into those ranges, exactly that address at
 * the URL's port (`192.168.1.50:1234`, `[fd00::5]:443`). A public server needs none; an address
 * written in the URL is allowed by name already. Every other local address stays refused.
 */
export async function modelServerAllows(
  urls: readonly string[],
  resolve: AddressResolver = resolveAddresses,
): Promise<string[]> {
  const denied = new BlockList();
  for (const range of PAGE_DENIED_RESOLVED_ADDRESSES) {
    const [address, bits] = range.split("/");
    denied.addSubnet(address!, Number(bits), isIP(address!) === 6 ? "ipv6" : "ipv4");
  }
  const allows: string[] = [];
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!host || isIP(host)) continue;
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    for (const address of await resolve(host)) {
      const family = isIP(address);
      if (!family || !denied.check(address, family === 6 ? "ipv6" : "ipv4")) continue;
      allows.push(family === 6 ? `[${address}]:${port}` : `${address}:${port}`);
    }
  }
  return [...new Set(allows)];
}

/** CGNAT (100.64.0.0/10: Tailscale and other carrier-grade NAT peers). */
const CGNAT = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/;

/**
 * Whether a host is this computer or its network, for a page: a local service (loopback, private,
 * link-local, `.local`), CGNAT, `.localhost`, or one of this machine's own addresses.
 */
export function isPageLocal(host: string): boolean {
  const name = canonicalHost(host);
  return (
    isLocalService(name) ||
    CGNAT.test(name) ||
    name === "local" ||
    name === "localhost" ||
    name.endsWith(".localhost") ||
    ownAddresses().includes(name)
  );
}

/** Whether a site pattern (`host`, `*.host`, `host:port`, `[v6]:port`) names a local place. */
export function namesLocalPlace(pattern: string): boolean {
  let host = pattern.trim().toLowerCase();
  if (host.startsWith("["))
    host = host.slice(1, host.indexOf("]") > 0 ? host.indexOf("]") : undefined);
  else if (host.split(":").length === 2) host = host.split(":")[0]!;
  if (host === "*") return true;
  if (host.startsWith("*.")) host = host.slice(2);
  return isPageLocal(host);
}

/** This machine's own addresses (a public one is not a private address, but is a local service). */
function ownAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .map((entry) => canonicalHost(entry.address));
}

/**
 * Whether a site is this machine or its network after all: one of its own addresses, or a name
 * that resolves to a local address (`localtest.me`). A page's agent reaches no local service, in
 * any mode; a name that does not resolve is decided as usual (the proxy cannot reach it anyway).
 */
export async function reachesThisMachine(host: string): Promise<boolean> {
  const name = canonicalHost(host);
  if (isPageLocal(name)) return true;
  try {
    // A slow resolver does not hold the agent long: no answer in 3 s is decided as usual.
    const found = await Promise.race([
      lookup(name, { all: true }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("timeout")), 3000).unref();
      }),
    ]);
    return found.some(({ address }) => isPageLocal(address));
  } catch {
    return false;
  }
}
