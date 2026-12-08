export type FallbackRefusal = "login used up" | "not enabled" | "not set up" | "already tried";

export interface FallbackCandidate {
  agentId: string;
  accountKey: string;
  enabled: boolean;
  configured: boolean;
}

/**
 * Pick the next worker agent to try when one agent's login has run out.
 * Pure: walks `order` (or the candidate order when empty), skipping the agent
 * that just ran out, and reports why each earlier agent was refused.
 */
export function chooseFallback(input: {
  order: string[];
  candidates: FallbackCandidate[];
  fromAgentId: string;
  tried: string[];
  heldAccounts: Set<string>;
}): { agentId: string | null; refused: Array<{ agentId: string; why: FallbackRefusal }> } {
  const order = input.order.length > 0 ? input.order : input.candidates.map((c) => c.agentId);
  const byId = new Map(input.candidates.map((c) => [c.agentId, c]));
  const refused: Array<{ agentId: string; why: FallbackRefusal }> = [];
  const seen = new Set<string>();
  for (const agentId of order) {
    if (agentId === input.fromAgentId || seen.has(agentId)) continue;
    seen.add(agentId);
    const candidate = byId.get(agentId);
    if (!candidate) continue;
    let why: FallbackRefusal | null = null;
    if (input.tried.includes(agentId)) why = "already tried";
    else if (!candidate.enabled) why = "not enabled";
    else if (!candidate.configured) why = "not set up";
    else if (input.heldAccounts.has(candidate.accountKey)) why = "login used up";
    if (why) refused.push({ agentId, why });
    else return { agentId, refused };
  }
  return { agentId: null, refused };
}
