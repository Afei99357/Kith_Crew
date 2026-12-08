/**
 * `delta` as it continues `text`: a new message from the agent (another item, or text after a
 * tool ran) starts a new paragraph, so two messages don't run together ("done.Now I'll…").
 */
export function separatedText(
  text: string,
  delta: string,
  source: { itemId: string | null; toolSince: boolean } | null,
  itemId: string | null,
): string {
  const newMessage = source !== null && (source.toolSince || source.itemId !== itemId);
  if (!newMessage || !text || /\s$/.test(text) || /^\s/.test(delta)) return delta;
  return `\n\n${delta}`;
}
