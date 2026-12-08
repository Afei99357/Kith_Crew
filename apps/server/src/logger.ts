import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  child(scope: string): Logger;
  close(): void;
}

const SECRET_KEY_PATTERN = /(api[_-]?key|token|secret|password|authorization|cookie)/i;

/** `text` with API keys and bearer tokens replaced by [REDACTED]. */
export function redactText(text: string): string {
  return text
    .replace(/\b(oc_sk_|sk-|sk_live_)[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
}

export function redactValue(key: string, value: unknown): unknown {
  if (SECRET_KEY_PATTERN.test(key)) return "[REDACTED]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue("", entry));
  if (value && typeof value === "object") {
    const clone: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      clone[childKey] = redactValue(childKey, childValue);
    }
    return clone;
  }
  return value;
}

export function redactMeta(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  return redactValue("", meta) as Record<string, unknown>;
}

export interface LoggerOptions {
  level?: LogLevel;
  logDir?: string;
  toStdout?: boolean;
}

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(options: LoggerOptions = {}, scope = "kith"): Logger {
  const level = options.level ?? (process.env.KITH_LOG_LEVEL as LogLevel) ?? "info";
  let filePath: string | null = null;
  if (options.logDir) {
    mkdirSync(options.logDir, { recursive: true, mode: 0o700 });
    const day = new Date().toISOString().slice(0, 10);
    filePath = join(options.logDir, `harness-${day}.log`);
  }
  const toStdout = options.toStdout ?? true;
  const write = (levelName: LogLevel, message: string, meta?: Record<string, unknown>) => {
    if (LEVEL_RANK[levelName] < LEVEL_RANK[level]) return;
    const entry = {
      time: new Date().toISOString(),
      level: levelName,
      scope,
      message,
      ...(meta ? { meta: redactMeta(meta) } : {}),
    };
    const line = `${JSON.stringify(entry)}\n`;
    if (toStdout) process.stdout.write(line);
    if (filePath) {
      try {
        appendFileSync(filePath, line, { mode: 0o600 });
      } catch {
        /* logging must never take the server down */
      }
    }
  };
  return {
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, meta) => write("error", message, meta),
    child: (childScope) =>
      createLogger({ level, logDir: options.logDir, toStdout }, `${scope}.${childScope}`),
    close: () => {},
  };
}
