import type { LoginHold, RuntimeName, RuntimeProfile } from "@kith/contracts";
import { formatHoldTime } from "@kith/contracts";

/** The hold on this login, if any. `runtime:default` belongs to the runtime's default account. */
export function holdForProfile(
  holds: LoginHold[],
  profile: Pick<RuntimeProfile, "id" | "runtime" | "isDefault">,
  defaultProfileId: string | null,
): LoginHold | null {
  const isDefault = profile.isDefault || profile.id === defaultProfileId;
  return (
    holds.find(
      (hold) =>
        hold.accountKey === `${profile.runtime}:${profile.id}` ||
        (isDefault && hold.accountKey === `${profile.runtime}:default`),
    ) ?? null
  );
}

/** Id of the runtime's default account (the first one when none is marked). */
export function defaultProfileId(profiles: RuntimeProfile[], runtime: RuntimeName): string | null {
  const mine = profiles.filter((profile) => profile.runtime === runtime);
  return (mine.find((profile) => profile.isDefault) ?? mine[0])?.id ?? null;
}

/** The hold for a runtime's default account, shown on the provider row. */
export function holdForRuntime(
  holds: LoginHold[],
  runtime: RuntimeName,
  profiles: RuntimeProfile[],
): LoginHold | null {
  const mine = profiles.filter((profile) => profile.runtime === runtime);
  const defaultId = defaultProfileId(profiles, runtime);
  for (const profile of mine) {
    const hold = holdForProfile(holds, profile, defaultId);
    if (hold) return hold;
  }
  return null;
}

/** Plain words for a paused login. */
export function holdMessage(hold: Pick<LoginHold, "until">, now: Date = new Date()): string {
  return hold.until
    ? `Paused: usage limit reached; resumes at ${formatHoldTime(hold.until, now)}`
    : "Paused: usage limit reached; resumes when you click Resume now";
}

/** Empty text means no value; otherwise a whole number in range, or null when it is not valid. */
export function parseLimit(text: string, min: number, max: number): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= min && value <= max ? value : undefined;
}
