import { DEFAULT_TASK_TIMEOUT_MINUTES } from "@kith/contracts";

/** Helper questions one task runs at once unless its Advanced settings say otherwise. */
export const DEFAULT_MAX_HELPER_AGENTS = 4;

export const ADVANCED_DEFAULTS = {
  maxHelperAgents: DEFAULT_MAX_HELPER_AGENTS,
  maxHelperSteps: 30,
  helperHangMinutes: 20,
  maxRepairs: 15,
  maxNoProgress: 10,
  maxWallClockMinutes: DEFAULT_TASK_TIMEOUT_MINUTES,
};
export type AdvancedKey = keyof typeof ADVANCED_DEFAULTS;
