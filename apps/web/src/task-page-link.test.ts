import { EnginePolicySchema } from "@kith/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type LeadContext } from "./api.js";
import { StartedFromPage } from "./components/StartedFromPage.js";
import { WorkflowProgress } from "./components/WorkflowProgress.js";
import { frameSrc } from "./pageFrame.js";
import type { View } from "./types.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function lead(plan: unknown[]): LeadContext {
  return {
    run: {
      taskId: "task",
      policy: EnginePolicySchema.parse({ leadAgentId: "lead" }),
      phase: "waiting_workers",
      revision: 1,
      generation: 1,
    },
    decisions: [],
    assignments: [],
    permissionChanges: [],
    turnLevels: [],
    active: true,
    moving: true,
    workflow: {
      plan,
      planRevisions: [],
      criteria: [],
      verification: { status: "not_run" },
      stepId: null,
    } as unknown as LeadContext["workflow"],
  };
}

describe("a step that comes from a page section", () => {
  const plan = [
    {
      id: "a",
      title: "Run the trials",
      dependsOn: [],
      status: "pending",
      outcome: null,
      pageSection: "trials",
    },
    { id: "b", title: "Write it up", dependsOn: [], status: "pending", outcome: null },
  ];

  it("shows a small tag with the section that opens the page there", () => {
    const html = renderToStaticMarkup(
      createElement(WorkflowProgress, { lead: lead(plan), onOpenPageSection: () => {} }),
    );
    expect(html.match(/❏ trials/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*title="Open the page at this section"[^>]*>❏ trials/);
  });

  it("shows the tag as text when the task's page is not known", () => {
    const html = renderToStaticMarkup(createElement(WorkflowProgress, { lead: lead(plan) }));
    expect(html).toContain("❏ trials");
    expect(html).not.toMatch(/<button[^>]*>❏ trials/);
  });
});

describe("Started from page", () => {
  const link = { pageId: "pg1", title: "Fine-tuning plan", version: 3, sections: "all" as const };

  it("names the page and the version the task started from, with Open page", () => {
    const html = renderToStaticMarkup(createElement(StartedFromPage, { link, navigate: () => {} }));
    expect(html).toContain("Started from page");
    expect(html).toContain("Fine-tuning plan");
    expect(html).toContain("v3");
    expect(html).toContain("Open page ↗");
  });

  it("says the page was deleted, with no Open page, when it is gone", () => {
    const html = renderToStaticMarkup(
      createElement(StartedFromPage, {
        link: { ...link, title: null, deleted: true },
        navigate: () => {},
      }),
    );
    expect(html).toContain("Started from page v3 (deleted since)");
    expect(html).not.toContain("Open page");
  });

  it("shows nothing for a task that did not start from a page", () => {
    expect(
      renderToStaticMarkup(createElement(StartedFromPage, { link: null, navigate: () => {} })),
    ).toBe("");
  });

  it("Open page opens the page view", () => {
    const seen: View[] = [];
    const element = StartedFromPage({ link, navigate: (view) => seen.push(view) });
    const find = (node: unknown): { props: { onClick?: () => void } } | null => {
      if (!node || typeof node !== "object") return null;
      const value = node as { props?: { onClick?: () => void; children?: unknown } };
      if (value.props?.onClick) return value as { props: { onClick: () => void } };
      const children = value.props?.children;
      for (const child of Array.isArray(children) ? children : [children]) {
        const hit = find(child);
        if (hit) return hit;
      }
      return null;
    };
    find(element)!.props.onClick!();
    expect(seen).toEqual([{ name: "page", id: "pg1" }]);
  });
});

describe("api.taskPage", () => {
  const respond = (status: number, body: unknown) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status })),
    );

  it("reads the task's page link", async () => {
    const link = { pageId: "pg1", title: "Plan", version: 2, sections: ["goal"] };
    respond(200, link);
    await expect(api.taskPage("t1")).resolves.toEqual(link);
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe("/api/tasks/t1/page");
  });

  it("is null for a task with no page, and for an older server without the route", async () => {
    respond(200, null);
    await expect(api.taskPage("t1")).resolves.toBeNull();
    respond(404, { error: { code: "NOT_FOUND", message: "Route not found." } });
    await expect(api.taskPage("t1")).resolves.toBeNull();
  });

  it("still fails on other errors", async () => {
    respond(500, { error: { code: "INTERNAL", message: "Broken" } });
    await expect(api.taskPage("t1")).rejects.toThrow("Broken");
  });
});

describe("the page frame at a section", () => {
  it("adds the section as the address's fragment, which the browser keeps to itself", () => {
    expect(frameSrc("http://127.0.0.1:8788", "pg1", 3, "trials")).toBe(
      "http://127.0.0.1:8788/p/pg1/v/3#trials",
    );
    expect(frameSrc("http://127.0.0.1:8788", "pg1", 3)).toBe("http://127.0.0.1:8788/p/pg1/v/3");
  });

  it("leaves out a section that is not a section id", () => {
    for (const bad of ["Training plan", "#trials", "a/../b", "A"])
      expect(frameSrc("http://127.0.0.1:8788", "pg1", 3, bad)).toBe(
        "http://127.0.0.1:8788/p/pg1/v/3",
      );
  });
});
