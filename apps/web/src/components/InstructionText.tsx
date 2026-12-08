import { Fragment, type ReactNode } from "react";
import { CodeSnippet } from "./CodeSnippet.js";

export function InstructionText({
  text,
  prose = (content) => content,
}: {
  text: string;
  prose?: (content: string) => ReactNode;
}) {
  const snippets =
    /^(\x60{3,}|~{3,})([^\n]*)\r?\n([\s\S]*?)^\1[ \t]*\r?$(?:\n|$)|\x60((?:sudo|npm|pnpm|yarn|npx|pip|uv|apt|brew|pacman|curl|git|gh|docker|codex|claude|opencode) [^\x60\r\n]+)\x60|(?<=\b(?:run|execute|type):? )\x60([^\x60\r\n]+)\x60/gim;
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(snippets)) {
    const start = match.index;
    if (start > end) parts.push(<Fragment key={end}>{prose(text.slice(end, start))}</Fragment>);
    const language = match[2]?.trim().toLowerCase();
    const inline = match[4] ?? match[5];
    const shell =
      inline !== undefined || /^(bash|sh|shell|zsh|fish|powershell|pwsh|cmd)$/.test(language ?? "");
    parts.push(
      <CodeSnippet
        key={start}
        title={shell ? "Command" : "Code"}
        text={inline ?? (match[3] ?? "").replace(/\r?\n$/, "")}
        copyLabel={shell ? "Copy command" : "Copy code"}
      />,
    );
    end = start + match[0].length;
  }
  if (end < text.length) parts.push(<Fragment key={end}>{prose(text.slice(end))}</Fragment>);
  return <>{parts}</>;
}
