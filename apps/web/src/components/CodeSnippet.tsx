import { useState } from "react";

export function CodeSnippet({
  title,
  text,
  copyLabel = "Copy command",
}: {
  title: string;
  text: string;
  copyLabel?: string;
}) {
  const [copyResult, setCopyResult] = useState<{ text: string; copied: boolean }>();
  const copied = copyResult?.text === text ? copyResult.copied : undefined;

  return (
    <div className="code-snippet">
      <div className="row spread wrap">
        <strong>{title}</strong>
        <button
          type="button"
          className="ghost small"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopyResult({ text, copied: true });
            } catch {
              setCopyResult({ text, copied: false });
            }
          }}
        >
          {copyLabel}
        </button>
      </div>
      <pre className="code-block small">{text}</pre>
      <div role="status">
        {copied === true ? "Copied." : copied === false ? "Select and copy the code above." : ""}
      </div>
    </div>
  );
}
