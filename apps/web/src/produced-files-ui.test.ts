/** Files produced: caches apart and unticked, placing after the merge, the cleaned-up state. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError, type ProducedList } from "./api.js";
import {
  askingAboutUnplaced,
  cleanedUpText,
  initialChosen,
  ProducedFilesView,
  unplacedLine,
  unplacedQuestion,
} from "./components/ProducedFiles.js";

const list = (over: Partial<ProducedList> = {}): ProducedList => ({
  kind: "worktree",
  notCarried: [],
  cleanedUp: false,
  cleanedUpAt: null,
  files: [
    { path: "models/model.pt", size: 7, destination: "new", cache: null },
    { path: ".godot/editor/state.cfg", size: 6, destination: "new", cache: ".godot" },
    { path: ".godot/imported/icon.ctex", size: 8, destination: "new", cache: ".godot" },
    { path: "report.md", size: 3, destination: "same", cache: null },
  ],
  ...over,
});

const render = (
  produced: ProducedList,
  settled: boolean,
  chosen: ReadonlySet<string> = initialChosen(produced, settled),
  more: { open?: ReadonlySet<string>; stale?: boolean } = {},
) =>
  renderToStaticMarkup(
    createElement(ProducedFilesView, {
      list: produced,
      settled,
      chosen,
      open: more.open ?? new Set<string>(),
      stale: more.stale,
      placing: false,
      lastPlacement: null,
      onToggle: () => {},
      onOpen: () => {},
      onPlaceAgain: () => {},
      onPlaceSelected: () => {},
    }),
  );

/** The `<input …>` tag whose aria-label is `label`, or null. */
const box = (html: string, label: string) =>
  new RegExp(`<input[^>]*aria-label="${label.replace(/[.]/g, "\\.")}"[^>]*>`).exec(html)?.[0] ??
  null;

describe("Files produced", () => {
  it("before the merge the model is ticked and .godot is not", () => {
    expect(initialChosen(list(), false)).toEqual(new Set(["models/model.pt"]));
  });

  it("after the merge nothing is ticked by default", () => {
    expect(initialChosen(list(), true).size).toBe(0);
  });

  it("caches are their own collapsed group", () => {
    const html = render(list(), false);
    expect(html).toContain("Caches — tools recreate these; not placed unless you tick them");
    const details = /<details[^>]*class="produced-caches"[^>]*>/.exec(html)?.[0];
    expect(details).toBeTruthy();
    expect(details).not.toContain("open");
    expect(box(html, "Keep .godot")).not.toBeNull();
    expect(box(html, "Keep .godot")).not.toContain("checked");
    expect(box(html, "Keep models/model.pt")).toContain("checked");
    expect(html).toContain("Merge places");
  });

  it("after the merge placed files say so and Place selected is offered", () => {
    const html = render(list(), true);
    expect(html).toMatch(/report\.md<\/button><span[^>]*>[^<]*placed ✓/);
    expect(box(html, "Keep report.md")).toBeNull();
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Place selected<\/button>/);
    expect(html).not.toContain("Merge places");
    expect(html).toContain(
      "Made outside Git. Tick more and place them while the task&#x27;s folder is kept.",
    );
    const ticked = render(list(), true, new Set(["models/model.pt"]));
    expect(ticked).toMatch(/<button type="button">Place selected<\/button>/);
  });

  it("a cleaned-up folder is read-only with its message", () => {
    const html = render(list({ kind: null, files: [], cleanedUp: true, cleanedUpAt: null }), true);
    expect(html).toContain("The task&#x27;s folder was cleaned up; files not placed are gone.");
    expect(html).not.toContain("<input");
    const dated = cleanedUpText("2026-11-26T10:00:00Z");
    expect(dated).toContain("was cleaned up on");
    expect(dated.endsWith("files not placed are gone.")).toBe(true);
  });

  it("the cleanup question names count and size", () => {
    expect(unplacedQuestion({ unplacedProduced: 3, unplacedBytes: 2048 })).toBe(
      "3 produced files were never placed (2.0 KiB). Remove anyway?",
    );
    expect(unplacedQuestion({ unplacedProduced: 1, unplacedBytes: 7 })).toBe(
      "1 produced file was never placed (7 B). Remove anyway?",
    );
    expect(unplacedQuestion(undefined)).toBeNull();
  });

  it("removing a folder asks the question and, on OK, removes the unplaced files too", async () => {
    const refusal = new ApiError(
      {
        error: {
          code: "INVALID_STATE_TRANSITION",
          message: "1 produced file(s) were never placed.",
          details: { unplacedProduced: 1, unplacedBytes: 7 },
        },
      },
      400,
      "Bad Request",
    );
    const calls: boolean[] = [];
    const remove = async (removeUnplaced: boolean) => {
      calls.push(removeUnplaced);
      if (!removeUnplaced) throw refusal;
      return "removed";
    };
    const asked: string[] = [];
    const yes = (question: string) => {
      asked.push(question);
      return true;
    };
    expect(await askingAboutUnplaced(remove, yes)).toBe("removed");
    expect(calls).toEqual([false, true]);
    expect(asked).toEqual(["1 produced file was never placed (7 B). Remove anyway?"]);
    calls.length = 0;
    expect(await askingAboutUnplaced(remove, () => false)).toBeNull();
    expect(calls).toEqual([false]);
    // Any other refusal is the caller's.
    const other = new Error("not merged");
    await expect(
      askingAboutUnplaced(async () => {
        throw other;
      }, yes),
    ).rejects.toBe(other);
  });

  it("a folder's toggle says whether it is open; a single file's has nothing to open", () => {
    expect(render(list(), false)).toMatch(
      /<button[^>]*aria-expanded="false"[^>]*>\.godot\/<\/button>/,
    );
    expect(render(list(), false, undefined, { open: new Set(["cache:.godot"]) })).toMatch(
      /<button[^>]*aria-expanded="true"[^>]*>\.godot\/<\/button>/,
    );
    expect(render(list(), false)).toMatch(
      /<button type="button" class="link produced-folder">models\/model\.pt</,
    );
  });

  it("a list that couldn't be read again says it may be out of date", () => {
    expect(render(list(), true, new Set(), { stale: true })).toContain(
      "Couldn&#x27;t read the list again; it may be out of date.",
    );
    expect(render(list(), true)).not.toContain("may be out of date");
  });

  it("Discard names produced files never placed, when there are any", () => {
    expect(unplacedLine(1, 7)).toBe("1 produced file that was never placed (7 B)");
    expect(unplacedLine(3, 2048)).toBe("3 produced files that were never placed (2.0 KiB)");
    expect(unplacedLine(0, 0)).toBeNull();
    expect(unplacedLine(undefined, undefined)).toBeNull();
  });

  it("when Kith couldn't check, Discard and the removal question say so", async () => {
    expect(unplacedLine(null, null)).toBe("Kith couldn't check for files never placed");
    const question = "Kith couldn't check for files never placed. Remove anyway?";
    expect(unplacedQuestion({ unplacedUnknown: true })).toBe(question);
    const refusal = new ApiError(
      {
        error: {
          code: "INVALID_STATE_TRANSITION",
          message: "Kith couldn't check for files never placed.",
          details: { unplacedUnknown: true },
        },
      },
      400,
      "Bad Request",
    );
    const calls: boolean[] = [];
    const asked: string[] = [];
    const removed = await askingAboutUnplaced(
      async (removeUnplaced) => {
        calls.push(removeUnplaced);
        if (!removeUnplaced) throw refusal;
        return "removed";
      },
      (text) => {
        asked.push(text);
        return true;
      },
    );
    expect(removed).toBe("removed");
    expect(calls).toEqual([false, true]);
    expect(asked).toEqual([question]);
  });
});
