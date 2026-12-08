import type { PageLibraryInfo } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type LibraryFileForm,
  PageLibrariesView,
  type PageLibraryActions,
  removeNotice,
} from "./components/PageLibrariesSettings.js";
import { SettingsPage } from "./pages/Settings.js";

const lib = (over: Partial<PageLibraryInfo>): PageLibraryInfo => ({
  id: "chartjs",
  name: "Chart.js",
  version: "4.6.1",
  source: "built-in",
  license: "MIT",
  use: "charts",
  installed: true,
  enabled: true,
  files: [{ file: "chartjs-4.6.1.min.js", bytes: 208_000, sha256: "a".repeat(64) }],
  packages: [],
  versions: 0,
  ...over,
});

const LIBRARIES: PageLibraryInfo[] = [
  lib({}),
  lib({ id: "mermaid", name: "Mermaid", version: "12.3.0", enabled: false }),
  lib({
    id: "tiny",
    name: "Tiny",
    version: "1.0.0",
    source: "file",
    license: "Not stated",
    files: [{ file: "library.js", bytes: 2048, sha256: "b".repeat(64) }],
    versions: 3,
  }),
  lib({
    id: "plotly",
    name: "Plotly",
    version: null,
    source: "available",
    installed: false,
    enabled: false,
    files: [],
    packages: ["plotly.js-dist-min"],
  }),
];

const actions: PageLibraryActions = {
  toggle: () => {},
  add: () => {},
  replace: () => {},
  remove: () => {},
  openFileForm: () => {},
  setForm: () => {},
  chooseFile: () => {},
  confirmFile: () => {},
  cancelForm: () => {},
};

const view = (over: Partial<Parameters<typeof PageLibrariesView>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(PageLibrariesView, {
      libraries: LIBRARIES,
      busy: null,
      notice: null,
      form: null,
      actions,
      ...over,
    }),
  );

describe("Settings → Pages → Libraries", () => {
  it("lists built-in, added and available libraries with what each can do", () => {
    const html = view();
    expect(html).toContain("Built in");
    expect(html).toContain("Added by you");
    expect(html).toContain("Available");
    expect(html).toMatch(/Chart\.js[\s\S]*4\.6\.1/);
    // On/off for each installed library; Mermaid is off.
    expect(html).toMatch(/aria-label="Chart\.js on"[^>]*checked/);
    expect(html).not.toMatch(/aria-label="Mermaid on"[^>]*checked/);
    // A library the user added: its file, size and sha256, how many versions use it, Replace and Remove.
    expect(html).toContain("library.js");
    expect(html).toContain("2.0 KiB");
    expect(html).toContain("b".repeat(64));
    expect(html).toContain("3 page versions use it");
    expect(html).toContain(">Replace</button>");
    expect(html).toContain(">Remove</button>");
    // Built-in ones are turned off, never removed.
    expect(html.match(/>Remove<\/button>/g)).toHaveLength(1);
    // Available: Add, the package, and where it comes from.
    expect(html).toContain(">Add</button>");
    expect(html).toContain("plotly.js-dist-min");
    expect(html).toContain("npm registry");
    expect(html).toContain("14 days");
    expect(html).toContain(">Add from file</button>");
  });

  it("highlights the library an agent asked for", () => {
    const html = view({ highlight: "plotly" });
    expect(html).toContain("An agent asked for Plotly");
    expect(html).toMatch(/class="[^"]*library-highlight[^"]*"[^>]*data-library="plotly"/);
  });

  it("Add from file shows each file's size and sha256 before the user confirms", () => {
    const form: LibraryFileForm = {
      replaces: null,
      name: "Tiny",
      version: "",
      license: "",
      use: "",
      script: {
        id: "u1",
        kind: "script",
        bytes: 1536,
        sha256: "c".repeat(64),
        name: "tiny.min.js",
      },
      style: null,
    };
    const html = view({ form });
    expect(html).toContain("tiny.min.js");
    expect(html).toContain("1.5 KiB");
    expect(html).toContain("c".repeat(64));
    // No version yet: Add library waits.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add library<\/button>/);
    const ready = view({ form: { ...form, version: "1.0.0" } });
    expect(ready).not.toMatch(/<button[^>]*disabled=""[^>]*>Add library<\/button>/);
    // The marker pages use, shown as text.
    expect(ready).toContain("&lt;script data-kith-lib=&quot;tiny&quot;&gt;&lt;/script&gt;");
  });

  it("says when Remove keeps a library for the page versions that use it", () => {
    expect(removeNotice("Tiny", { removed: true, versions: 0 })).toBe("Tiny is removed.");
    expect(removeNotice("Tiny", { removed: false, versions: 2 })).toBe(
      "Tiny is hidden from new pages. 2 page versions use it, so Kith keeps its files for them.",
    );
  });

  it("Settings has a Pages tab", () => {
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
    expect(html).toContain(">Pages<");
    expect(html).toContain("Libraries");
  });
});
