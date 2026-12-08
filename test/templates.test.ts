import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { instantiateTemplate, listTemplates, PLAN_TEMPLATES } from "#src/agent/templates.ts";
import { type CliContext, runCli } from "#src/app/cli.ts";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { validatePlanSteps } from "#src/capabilities/plans/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

const VARS: Record<string, Record<string, string>> = {
  "web-app": { appName: "acme" },
  cli: { binName: "acmectl" },
  "data-migration": { dataset: "orders", source: "postgres", target: "sqlite" },
  bugfix: { bug: "the lease double-acquires" },
};

describe("templates", () => {
  test("four templates exist and are listed", () => {
    expect(Object.keys(PLAN_TEMPLATES).sort()).toEqual(["bugfix", "cli", "data-migration", "web-app"]);
    expect(listTemplates().length).toBe(4);
  });

  for (const name of Object.keys(PLAN_TEMPLATES)) {
    test(`${name} instantiates to a valid DAG`, () => {
      const template = instantiateTemplate(name, mustExist(VARS[name], "VARS[name]"));
      validatePlanSteps(template.steps);
      expect(template.steps.length).toBeGreaterThanOrEqual(3);
      for (const step of template.steps) {
        expect((step.acceptance ?? []).length).toBeGreaterThan(0);
        expect(step.title).not.toContain("{{");
        expect(step.description).not.toContain("{{");
      }
    });
  }

  test("variables are substituted into titles, descriptions and the goal", () => {
    const template = instantiateTemplate("web-app", { appName: "acme" });
    expect(template.title).toBe("Build acme");
    expect(template.goal).toContain("acme");
    expect(mustExist(template.steps[0], "template.steps[0]").title).toBe("Scaffold acme");
  });

  test("an unknown template throws", () => {
    expect(() => instantiateTemplate("nope", {})).toThrow(/unknown template/);
  });

  test("a missing or empty variable throws", () => {
    expect(() => instantiateTemplate("web-app", {})).toThrow(/missing template variable: appName/);
    expect(() => instantiateTemplate("web-app", { appName: "  " })).toThrow(/missing template variable/);
  });
});

describe("template surfaces", () => {
  test("the MCP tool lists templates and creates a plan", async () => {
    const ctx = makeCtx({ attach: true });
    const listed = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "conductor_template_list", arguments: {} },
    });
    const list = JSON.parse(
      mustExist(
        ((listed?.result ?? {}) as { content: { text: string }[] }).content[0],
        "((listed?.result ?? {}) as { content: { text: stri",
      ).text,
    );
    expect(list.length).toBe(4);

    const created = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "conductor_plan_from_template",
        arguments: { sessionId: ctx.sessionId, template: "bugfix", vars: { bug: "x is null" } },
      },
    });
    const result = created?.result as { content: { text: string }[]; isError: boolean };
    expect(result.isError).toBe(false);
    const plan = JSON.parse(mustExist(result.content[0], "result.content[0]").text);
    expect(plan.status).toBe("draft");
  });

  test("the CLI creates a plan from a template with repeated --var", async () => {
    const ctx = makeCtx({ attach: true });
    const output: string[] = [];
    const cli: CliContext = {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: (text) => output.push(text),
      err: (text) => output.push(text),
    };
    const code = await runCli(
      [
        "plan",
        "new",
        "--template",
        "data-migration",
        "--session",
        ctx.sessionId,
        "--var",
        "dataset=orders",
        "--var",
        "source=pg",
        "--var",
        "target=lite",
      ],
      cli,
    );
    expect(code).toBe(0);
    const plan = JSON.parse(output.join("\n"));
    expect(plan.title).toContain("orders");
    expect(existsSync(join(ctx.root, ".conductor"))).toBe(false);
  });
});
