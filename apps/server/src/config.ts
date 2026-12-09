import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HarnessError } from "@kith/contracts";

export interface HarnessConfig {
  host: string;
  port: number;
  /** The port pages are served from: a different origin from Kith's app and API. */
  pagesPort: number;
  dataDir: string;
  dbPath: string;
  logsDir: string;
  worktreesDir: string;
  skillsDir: string;
  snapshotsDir: string;
  projectsRoot: string | null;
  webDistDir: string;
  allowedOrigins: string[];
  codexExecutable: string | null;
  opencodeExecutable: string | null;
  codexConfigRoot: string | null;
  opencodeConfigRoot: string | null;
  maxPayloadBytes: number;
  defaultMemoryReserveMb: number;
  eventRetention: number;
  /**
   * Kith's Claude Code sessions sign in with a token from `claude setup-token` (services/
   * claude-token.ts): on macOS, where Claude Code's own login is in the Keychain the sandbox keeps
   * closed. KITH_CLAUDE_TOKEN_LOGIN=1 or 0 overrides.
   */
  claudeTokenLogin: boolean;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

/** Creates the folder (private to you) if needed; its real path. */
function privateDir(path: string): string {
  const absolute = resolve(path);
  ensurePrivateDir(absolute);
  return realpathSync(absolute);
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try {
    chmodSync(path, 0o700);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
}

export function loadConfig(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  const defaultDataDir = join(
    process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
    "kith-crew",
  );
  // Each folder is kept by its real path (links resolved), the way Git and the operating system
  // report it back: on macOS /var/… is really /private/var/…, and a data folder reached through a
  // link would otherwise never match the worktree paths Git lists.
  const dataDir = privateDir(overrides.dataDir ?? process.env.KITH_DATA_DIR ?? defaultDataDir);
  const logsDir = privateDir(overrides.logsDir ?? join(dataDir, "logs"));
  const worktreesDir = privateDir(overrides.worktreesDir ?? join(dataDir, "worktrees"));
  const skillsDir = privateDir(overrides.skillsDir ?? join(dataDir, "skills"));
  const snapshotsDir = privateDir(overrides.snapshotsDir ?? join(dataDir, "task-snapshots"));

  const port = overrides.port ?? envInt("KITH_PORT", 8787);
  const host = overrides.host ?? process.env.KITH_HOST ?? "127.0.0.1";

  const config: HarnessConfig = {
    host,
    port,
    // With port 0 both ports are picked when listening; the caller sets pagesPort then.
    pagesPort: overrides.pagesPort ?? envInt("KITH_PAGES_PORT", port === 0 ? 0 : port + 1),
    dataDir,
    dbPath: resolve(
      overrides.dbPath ?? process.env.KITH_DB_PATH ?? join(dataDir, "kith-crew.sqlite"),
    ),
    logsDir,
    worktreesDir,
    skillsDir,
    snapshotsDir,
    projectsRoot: overrides.projectsRoot ?? process.env.KITH_PROJECTS_ROOT ?? null,
    webDistDir:
      overrides.webDistDir ?? resolve(new URL("../../web/dist", import.meta.url).pathname),
    allowedOrigins:
      overrides.allowedOrigins ??
      process.env.KITH_ALLOWED_ORIGINS?.split(",")
        .map((value) => value.trim())
        .filter(Boolean) ??
      [],
    codexExecutable: overrides.codexExecutable ?? process.env.KITH_CODEX_EXECUTABLE ?? null,
    opencodeExecutable:
      overrides.opencodeExecutable ?? process.env.KITH_OPENCODE_EXECUTABLE ?? null,
    codexConfigRoot: overrides.codexConfigRoot ?? process.env.KITH_CODEX_CONFIG_ROOT ?? null,
    opencodeConfigRoot:
      overrides.opencodeConfigRoot ?? process.env.KITH_OPENCODE_CONFIG_ROOT ?? null,
    maxPayloadBytes: overrides.maxPayloadBytes ?? envInt("KITH_MAX_PAYLOAD_BYTES", 2 * 1024 * 1024),
    defaultMemoryReserveMb:
      overrides.defaultMemoryReserveMb ?? envInt("KITH_MEMORY_RESERVE_MB", 2048),
    eventRetention: overrides.eventRetention ?? envInt("KITH_EVENT_RETENTION", 20000),
    claudeTokenLogin:
      overrides.claudeTokenLogin ??
      (process.env.KITH_CLAUDE_TOKEN_LOGIN
        ? process.env.KITH_CLAUDE_TOKEN_LOGIN === "1"
        : process.platform === "darwin"),
  };
  if (config.pagesPort === config.port && config.port !== 0) {
    throw new HarnessError(
      "VALIDATION_ERROR",
      "The pages port must differ from Kith's port: pages need an origin of their own.",
      false,
      { port: config.port, pagesPort: config.pagesPort },
    );
  }
  return config;
}

/** Vite's dev server, which serves Kith's app in development (`npm run dev` sets KITH_WEB_DEV=1). */
const DEV_APP_ORIGINS = ["http://127.0.0.1:5173", "http://localhost:5173"];

/**
 * The origins of Kith's own app: its port on `127.0.0.1` and `localhost` (not `[::1]`: Chromium
 * rejects an IPv6 literal as a CSP source), in development the dev server's, and
 * `KITH_ALLOWED_ORIGINS`. The API answers browser requests only from these; pages may be framed
 * only by these (the page server passes no extra origins). Read `port` after listening: with
 * port 0 it is the picked port.
 */
export function appOrigins(config: Pick<HarnessConfig, "port" | "allowedOrigins">): string[] {
  return [
    `http://127.0.0.1:${config.port}`,
    `http://localhost:${config.port}`,
    ...(process.env.KITH_WEB_DEV === "1" ? DEV_APP_ORIGINS : []),
    ...config.allowedOrigins,
  ];
}

/**
 * The origins pages are served from: Kith's pages port on `127.0.0.1` and `localhost`. Not
 * `[::1]`: Chromium rejects an IPv6 literal as a CSP source.
 */
export function pagesOrigins(config: HarnessConfig): string[] {
  const port = config.pagesPort;
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

/**
 * The CSP Kith's app page is sent with: its frames may load pages and Kith itself (the task file
 * preview) and nothing else, so a page cannot navigate its own frame elsewhere to leak data. A
 * page navigating its frame to Kith reaches the API without an Origin, as cross-site, and the
 * second wall in the HTTP server refuses it. Only Kith itself may frame Kith's app.
 */
export function appFramePolicy(config: HarnessConfig): string {
  return `frame-src 'self' ${pagesOrigins(config).join(" ")}; frame-ancestors 'self'`;
}
