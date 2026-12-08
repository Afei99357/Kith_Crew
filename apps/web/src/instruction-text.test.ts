import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { InstructionText } from "./components/InstructionText.js";

it("makes code fences and inline terminal instructions copyable while preserving prose", () => {
  const text = [
    "Install the dependency (`sudo apt install bubblewrap`).",
    "```bash",
    "npm install",
    "npm test",
    "```",
    "Run `make check`.",
    "Save the configuration.",
    "~~~json",
    '{"enabled": true}',
    "~~~",
    "The configuration lives in `settings.json`.",
  ].join("\n");
  const html = renderToStaticMarkup(createElement(InstructionText, { text }));
  expect(html).toContain('<pre class="code-block small">sudo apt install bubblewrap</pre>');
  expect(html).toContain('<pre class="code-block small">npm install\nnpm test</pre>');
  expect(html).toContain('<pre class="code-block small">{&quot;enabled&quot;: true}</pre>');
  expect(html).toContain("Copy code");
  expect(html).toContain('<pre class="code-block small">make check</pre>');
  expect(html.match(/Copy command/g)).toHaveLength(3);
  expect(html).toContain("settings.json");
});
