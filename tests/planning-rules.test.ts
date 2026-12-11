import { afterEach, describe, expect, it } from "vitest";
import {
  PAGE_QUESTIONS_RULE,
  planningRules,
} from "../apps/server/src/orchestration/planning-rules.js";
import { pageInstructions } from "../apps/server/src/pages/page-instructions.js";
import { PAGE_LIBRARIES } from "../apps/server/src/pages/page-libraries.js";
import { cleanup, fixture, until } from "./fixtures/workflow-app.js";

describe("planning rules", () => {
  it("with delegation, steps are how work runs in parallel", () => {
    const rules = planningRules({ delegation: true });
    expect(rules).toContain("steps that don't depend on each other can run at the same time");
    expect(rules).toContain("when two steps change the same files, make one depend on the other");
    // Scope informs the agent and the review; only dependencies order steps.
    expect(rules).toContain("Scope does not order steps");
    expect(rules).not.toContain("you do the steps yourself");
  });

  it("without delegation, the lead does the steps one after another", () => {
    const rules = planningRules({ delegation: false });
    expect(rules).toContain("you do the steps yourself, one at a time");
    expect(rules).not.toContain("at the same time");
    // Results are split the same way with or without delegation.
    expect(rules).toContain("Steps end at results");
  });

  it("says what is not a step, and stays free of one kind of work's examples", () => {
    const rules = planningRules({ delegation: true });
    expect(rules).toContain("Delivering a result usually belongs to the step that makes it");
    // Findings the user asked for are results; looking around to plan is not a step.
    expect(rules).toContain("findings the user asked for");
    expect(rules).not.toMatch(/GPU|base model|checkpoint|fine-tun/i);
  });
});

describe("planning rules about Kith pages", () => {
  it("tell every lead that a step can make a Kith page, without the page rules", () => {
    for (const rules of [
      planningRules({ delegation: true }),
      planningRules({ delegation: false }),
      planningRules({ delegation: true, pageLinked: true }),
    ]) {
      expect(rules).toContain(PAGES_RULE);
      expect(rules).not.toContain("submit_page");
    }
    expect(planningRules({ delegation: false })).toContain(`7. ${PAGES_RULE}`);
    expect(planningRules({ delegation: false, pageLinked: true })).toContain(
      "8. This task started",
    );
  });
});

const PAGES_RULE =
  'Pages: the agent doing a step can make a Kith page (a self-contained HTML report, table, plan or chart, shown in the task\'s Pages tab and Chat) by sending {"kind":"page_instructions"}. When the user asks for a page, report or chart to look at, plan the step that makes it to make a Kith page and say so in its details, not a Markdown or HTML file in the repository unless the user asks for a file. A step that revises a page the task made gives its pageId in its details.';

const PAGE_RULE =
  "This task started from a page. The request is the form fields plus the page text given; where they differ, the form wins. Plan only from the parts of the page that were included; left-out parts are named in the request. Each open question from the page has an id ([pq1]). Your first plan asks it (a question with pageQuestion: its id) or settles it (settled, with because quoting the user's own words in the task form, not the page). Don't decide it yourself. A step that comes from one page section may name it in `pageSection`.";

describe("planning rules for a task that started from a page", () => {
  it("adds the page rule only for a page-linked task", () => {
    expect(planningRules({ delegation: true, pageLinked: true })).toContain(PAGE_RULE);
    expect(planningRules({ delegation: false, pageLinked: true })).toContain(PAGE_RULE);
    expect(planningRules({ delegation: true, pageLinked: false })).not.toContain("pageSection");
    expect(planningRules({ delegation: true })).not.toContain("started from a page");
  });

  it("rule 8 says how the page's open questions are asked or settled", () => {
    const rule8 = planningRules({ delegation: true, pageLinked: true })
      .split("\n")
      .find((line) => line.startsWith("8. "))!;
    expect(rule8).toContain(PAGE_QUESTIONS_RULE);
    expect(planningRules({ delegation: true })).not.toContain(PAGE_QUESTIONS_RULE);
  });
});

describe("the lead's prompt for a task that started from a page", () => {
  afterEach(cleanup);

  it("carries the page rule and the pageSection field, never the page agent's instructions", async () => {
    const ctx = await fixture({ delegate: true });
    const plain = ctx.app.coordinator.supervisorPrompt(ctx.taskId);
    expect(plain).not.toContain("started from a page");
    expect(plain).not.toContain("pageSection");
    // Every lead that plans hears that a step can make a Kith page (one rule, no page rules).
    expect(plain).toContain(PAGES_RULE);
    ctx.app.coordinator.pageLinked = (taskId) => taskId === ctx.taskId;
    const prompt = ctx.app.coordinator.supervisorPrompt(ctx.taskId);
    expect(prompt).toContain(PAGE_RULE);
    expect(prompt).toContain('pageSection:"optional page section id"');
    // Only a page task's lead hears how to settle a page question.
    expect(prompt).toContain("settled:[{pageQuestion:");
    expect(plain).not.toContain("settled:[");
    // The task gets no page rules or page skills: nothing of what a page agent is told.
    const pageAgent = pageInstructions({
      agent: { kind: "page", workFile: "work/page.html" },
      libraries: PAGE_LIBRARIES,
      skills: [],
    });
    for (const line of pageAgent.split("\n").filter((entry) => entry.trim().length > 30))
      expect(prompt).not.toContain(line.trim());
    expect(prompt).not.toContain("submit_page");
    expect(prompt).not.toContain("The page rules");
  });
});

describe("a lead's plan with page sections, through Kith's command handling", () => {
  afterEach(cleanup);

  it("stores a step's valid page section and drops an invalid one without failing the plan", async () => {
    const ctx = await fixture({
      onDecision: (decision) => {
        if (decision.action !== "propose_work" || !decision.plan) return;
        decision.plan = [
          { ...decision.plan[0]!, id: "a", pageSection: "trials" },
          {
            ...decision.plan[0]!,
            id: "b",
            title: "Write up",
            pageSection: "Training plan" as never,
          },
        ];
        decision.request = [{ id: "r1", part: "The requested result", steps: ["a", "b"] }];
      },
    });
    ctx.app.coordinator.pageLinked = () => true;
    ctx.app.coordinator.pageSections = () => ["trials"];
    await ctx.app.coordinator.start(ctx.taskId);
    const plan = () => ctx.app.coordinator.workflows.get(ctx.taskId)!.plan;
    await until(() => plan().length === 2);
    expect(plan().find((step) => step.id === "a")!.pageSection).toBe("trials");
    expect(plan().find((step) => step.id === "b")).not.toHaveProperty("pageSection");
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("never stores a page section for a task not started from a page", async () => {
    const ctx = await fixture({
      onDecision: (decision) => {
        if (decision.action !== "propose_work" || !decision.plan) return;
        decision.plan = [{ ...decision.plan[0]!, id: "a", pageSection: "trials" }];
        decision.request = [{ id: "r1", part: "The requested result", steps: ["a"] }];
      },
    });
    await ctx.app.coordinator.start(ctx.taskId);
    const plan = () => ctx.app.coordinator.workflows.get(ctx.taskId)!.plan;
    await until(() => plan().length === 1);
    expect(plan()[0]).not.toHaveProperty("pageSection");
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });

  it("drops a page section the task was not given (a section left out)", async () => {
    const ctx = await fixture({
      onDecision: (decision) => {
        if (decision.action !== "propose_work" || !decision.plan) return;
        decision.plan = [
          { ...decision.plan[0]!, id: "a", pageSection: "trials" },
          { ...decision.plan[0]!, id: "b", title: "Write up", pageSection: "report" },
        ];
        decision.request = [{ id: "r1", part: "The requested result", steps: ["a", "b"] }];
      },
    });
    ctx.app.coordinator.pageLinked = () => true;
    // The task was given "prep" and "trials"; "report" was left out.
    ctx.app.coordinator.pageSections = () => ["prep", "trials"];
    await ctx.app.coordinator.start(ctx.taskId);
    const plan = () => ctx.app.coordinator.workflows.get(ctx.taskId)!.plan;
    await until(() => plan().length === 2);
    expect(plan().find((step) => step.id === "a")!.pageSection).toBe("trials");
    expect(plan().find((step) => step.id === "b")).not.toHaveProperty("pageSection");
    await ctx.app.coordinator.stop(ctx.taskId, true);
  });
});
