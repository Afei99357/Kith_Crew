// Loaded by the sandbox and job hosts at runtime, so it must not import local files.

/** `text` as one single-quoted POSIX shell word. */
export const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
