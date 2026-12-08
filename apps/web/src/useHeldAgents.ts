import { runtimeProviderInfo } from "@kith/contracts";
import { useEffect, useState } from "react";
import { api } from "./api.js";

/**
 * The agents whose login is used up right now (agent id → provider label), for marking them
 * "skipped now" in a switch order. Empty until the holds load, and on any error.
 */
export function useHeldAgents(
  agents: Array<{ id: string; runtime: string; profileId?: string | null }>,
): Map<string, string> {
  const [held, setHeld] = useState(new Map<string, string>());
  const key = agents
    .map((agent) => `${agent.id}:${agent.runtime}:${agent.profileId ?? ""}`)
    .join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the agents' identity.
  useEffect(() => {
    let active = true;
    void api
      .loginHolds()
      .then((holds) => {
        if (!active) return;
        const now = new Date().toISOString();
        const keys = new Set(
          holds.filter((hold) => hold.until === null || hold.until > now).map((h) => h.accountKey),
        );
        const marked = new Map<string, string>();
        for (const agent of agents)
          if (keys.has(`${agent.runtime}:${agent.profileId ?? "default"}`))
            marked.set(agent.id, runtimeProviderInfo(agent.runtime as never).label);
        setHeld(marked);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [key]);
  return held;
}
