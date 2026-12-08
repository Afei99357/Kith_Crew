/** Show the command the user configured, not the shell wrapper Kith runs it in. */
export function plainCommand(display: string): string {
  const match = /^\S*\/?(?:ba|z|da)?sh -l?c (.+)$/s.exec(display);
  return match?.[1] ?? display;
}
