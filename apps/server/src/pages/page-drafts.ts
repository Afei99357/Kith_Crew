import type { PageDraftCard } from "@kith/contracts";

/** The Chat line of a draft card. */
export const DRAFT_CARD_TEXT = "The agent changed the page but didn't publish it.";

/** The whatChanged of a draft published from its card when the agent's reply says nothing. */
const DRAFT_WHAT_CHANGED = "Kith published the agent's last draft";

/** The whatChanged of a draft: the agent's reply's first sentence, at most 200 characters. */
export function draftWhatChanged(reply: string): string {
  const text = reply.replace(/\s+/g, " ").trim();
  const first = (/^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text).trim();
  if (!first) return DRAFT_WHAT_CHANGED;
  return first.length <= 200 ? first : `${first.slice(0, 199).trimEnd()}…`;
}

/** What the agent is told, in its next turn, of the user's choice on its draft's card. */
export function draftNote(card: PageDraftCard): string | null {
  if (card.state === "published" && card.version !== null)
    return `The user published your draft as v${card.version}.`;
  if (card.state === "discarded") return "The user discarded your unpublished draft.";
  return null;
}
