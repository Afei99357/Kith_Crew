/**
 * The update notice (plan 2026-12-07-npm-package.md, decided on by default): when Kith runs from
 * the npm package, once a day it asks npm's registry for the latest version of kith-crew and
 * says so when there is a newer one. It sends nothing else and installs nothing. Off with the
 * setting (Settings → Diagnostics) or KITH_NO_UPDATE_CHECK=1; a failed request is ignored.
 */
import type { UpdateStatus } from "@kith/contracts";

const REGISTRY = "https://registry.npmjs.org/kith-crew/latest";
const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;

/** What is kept between starts: the last answer, and when it came. */
interface Checked {
  at: string;
  latest: string;
}

export interface UpdateCheckOptions {
  current: string;
  /** False in a clone: updated with Git, nothing to ask npm. */
  installedFromNpm: boolean;
  /** KITH_NO_UPDATE_CHECK=1. */
  envOff: boolean;
  settings: {
    get<T>(key: string, fallback: T): T;
    set(key: string, value: unknown): void;
  };
  /** Injected in tests; the real `fetch` otherwise. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** Where the notice goes: Kith's terminal. */
  say?: (line: string) => void;
}

/** -1, 0 or 1: `a` before, the same as, or after `b` (x.y.z; a pre-release before its release). */
export function compareVersions(a: string, b: string): number {
  const parse = (version: string) => {
    const [core = "", pre = ""] = version.trim().replace(/^v/, "").split("-", 2);
    return { parts: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

export class UpdateCheck {
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly say: (line: string) => void;

  constructor(private readonly options: UpdateCheckOptions) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.say = options.say ?? ((line) => console.log(line));
  }

  /** The user's setting (on unless turned off). */
  get enabled(): boolean {
    return this.options.settings.get("updates.check", true);
  }

  setEnabled(enabled: boolean): UpdateStatus {
    this.options.settings.set("updates.check", enabled);
    return this.status();
  }

  status(): UpdateStatus {
    const checked = this.options.settings.get<Checked | null>("updates.checked", null);
    const latest = checked?.latest ?? null;
    return {
      current: this.options.current,
      installedFromNpm: this.options.installedFromNpm,
      check: this.enabled,
      envOff: this.options.envOff,
      latest,
      checkedAt: checked?.at ?? null,
      newer: latest !== null && compareVersions(latest, this.options.current) > 0,
    };
  }

  /** Whether a check may run at all now (from npm, on, not turned off by the environment). */
  private allowed(): boolean {
    return this.options.installedFromNpm && !this.options.envOff && this.enabled;
  }

  /**
   * At start-up: asks npm when the last answer is a day old or more, then says so when a newer
   * version exists. Never throws.
   */
  async run(): Promise<void> {
    if (!this.allowed()) return;
    const checked = this.options.settings.get<Checked | null>("updates.checked", null);
    const fresh =
      checked !== null && this.now().getTime() - new Date(checked.at).getTime() < DAY_MS;
    if (!fresh) {
      try {
        const response = await this.fetch(REGISTRY, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.ok) {
          const body = (await response.json()) as { version?: unknown };
          if (typeof body.version === "string" && /^\d+\.\d+\.\d+/.test(body.version))
            this.options.settings.set("updates.checked", {
              at: this.now().toISOString(),
              latest: body.version,
            } satisfies Checked);
        }
      } catch {
        // Offline, slow or refused: nothing to say.
      }
    }
    const status = this.status();
    if (status.newer)
      this.say(
        `Kith ${status.latest} is available (you have ${status.current}). Update with: npm install -g kith-crew`,
      );
  }
}
