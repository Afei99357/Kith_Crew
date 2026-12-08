import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewDecisionBar } from "./components/ReviewDecisionBar.js";

const noop = () => undefined;

describe("review decision bar", () => {
  it("orders decisions Discard · Request changes · separator · secondary · primary with tips", () => {
    const html = renderToStaticMarkup(
      createElement(ReviewDecisionBar, {
        headline: "These changes are already in your project folder.",
        meta: "main",
        discard: { label: "Discard changes", tip: "Puts it back.", onClick: noop },
        requestChanges: { label: "Request changes", tip: "Send back.", onClick: noop },
        secondary: { label: "Approve without committing", tip: "Keeps.", onClick: noop },
        primary: {
          label: "Approve & commit",
          tip: "Commits only the task's changes.",
          disabled: true,
          onClick: noop,
        },
      }),
    );
    const order = [
      "Discard changes",
      "Request changes",
      "review-bar-separator",
      "Approve without committing",
      "Approve &amp; commit",
    ].map((text) => html.indexOf(text));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('role="tooltip"');
    expect(html).toContain('title="Commits only the task&#x27;s changes."');
  });
});
