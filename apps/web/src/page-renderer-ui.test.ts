import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PageRendererView } from "./components/PageRendererStatus.js";
import { SettingsPage } from "./pages/Settings.js";

const view = (status: Parameters<typeof PageRendererView>[0]["status"]) =>
  renderToStaticMarkup(createElement(PageRendererView, { status }));

describe("Settings → Pages → Page previews", () => {
  it("says it is checking", () => {
    const html = view(null);
    expect(html).toContain("Page previews");
    expect(html).toContain("Checking for Chromium…");
  });

  it("says Chromium is ready", () => {
    expect(view({ available: true, detail: null })).toContain(
      "Chromium is ready. Page agents can look at a page before you see it, Kith refuses a page that scrolls sideways, splits words in a table or has a script error, and cards show a picture of the page.",
    );
  });

  it("says why Chromium is not available, and how to add it", () => {
    const html = view({ available: false, detail: "Chromium is not installed." });
    expect(html).toContain("Chromium is not available: Chromium is not installed.");
    expect(html).toContain(
      "Page agents cannot preview their pages, those three checks are skipped, and cards show a text preview. To install it, run <code>kithcrew install-chromium</code> (from a clone of the repository: <code>just setup</code>, answering yes to Chromium).",
    );
  });

  it("says so on its own line when Kith could not check", () => {
    const html = view("failed");
    expect(html).toContain("Kith could not check for Chromium.");
    expect(html).not.toContain("Chromium is not available");
  });

  it("is on the Pages tab of Settings", () => {
    const data = {
      projects: [],
      tasks: [],
      inventory: null,
      pending: [],
      needs: {},
      held: {},
      workflows: [],
      recent: [],
      refresh: () => {},
    } as unknown as Parameters<typeof SettingsPage>[0]["data"];
    const html = renderToStaticMarkup(
      createElement(SettingsPage, { data, navigate: () => {}, initialTab: "pages" }),
    );
    expect(html).toContain("Page previews");
  });
});
