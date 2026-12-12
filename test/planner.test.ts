import { beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createDraftPlan, type PlanProposal, parsePlanProposal, validateProposal } from "#src/agent/planner.ts";
import { type CliContext, runCli } from "#src/app/cli.ts";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { jsonRecord, textIn, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

const VALID = {
  title: "ship a feature",
  goal: "make it work",
  steps: [
    {
      key: "one",
      title: "first",
      description: "do the first thing",
      acceptance: [{ kind: "command", command: "true" }],
    },
    {
      key: "two",
      title: "second",
      description: "do the second thing",
      acceptance: [{ kind: "command", command: "true" }],
      dependsOn: ["one"],
    },
  ],
};

const fenced = (value: unknown) => `Here is my plan:\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;

describe("planner", () => {
  let ctx: TestCtx;
  beforeEach(() => {
    ctx = makeCtx({ attach: true });
  });

  test("a valid proposal becomes a draft plan with the proposal recorded", () => {
    const proposal = parsePlanProposal(fenced(VALID));
    const plan = createDraftPlan(ctx.conductor.db, (input) => ctx.conductor.createPlan(input), ctx.sessionId, proposal);
    expect(plan.status).toBe("draft");
    expect(getPlanSteps(ctx.db, plan.id).length).toBe(2);
    const version = mustExistRow(
      checkedRow(
        z.object({ diff_json: z.string() }),
        ctx.db.query("SELECT diff_json FROM plan_versions WHERE plan_id = ?").get(plan.id),
      ),
      "row",
    );
    expect(textIn(jsonRecord(version.diff_json), "title")).toBe("ship a feature");
  });

  test("a cycle is rejected", () => {
    const cyclic: PlanProposal = {
      ...VALID,
      steps: [
        { ...mustExist(VALID.steps[0], "VALID.steps[0]"), dependsOn: ["two"] },
        { ...mustExist(VALID.steps[1], "VALID.steps[1]"), dependsOn: ["one"] },
      ],
    };
    expect(() => validateProposal(cyclic)).toThrow(/cycle/);
  });

  test("a step without acceptance is rejected", () => {
    const proposal = {
      ...VALID,
      steps: [
        { ...mustExist(VALID.steps[0], "VALID.steps[0]"), acceptance: [] },
        mustExist(VALID.steps[1], "VALID.steps[1]"),
      ],
    };
    expect(() => validateProposal(proposal)).toThrow(/no acceptance/);
  });

  test("duplicate keys are rejected", () => {
    const proposal = {
      ...VALID,
      steps: [
        mustExist(VALID.steps[0], "VALID.steps[0]"),
        { ...mustExist(VALID.steps[1], "VALID.steps[1]"), key: "one" },
      ],
    };
    expect(() => validateProposal(proposal)).toThrow(/duplicate step key/);
  });

  test("malformed JSON and a missing fence are rejected", () => {
    expect(() => parsePlanProposal("```json\n{not json}\n```")).toThrow(/malformed JSON/);
    expect(() => parsePlanProposal("no fence here")).toThrow(/fenced json/);
  });

  test("an empty title, goal, unknown dependency or empty steps are rejected", () => {
    expect(() => validateProposal({ ...VALID, title: "  " })).toThrow(/title/);
    expect(() => validateProposal({ ...VALID, goal: "" })).toThrow(/goal/);
    expect(() => validateProposal({ ...VALID, steps: [] })).toThrow(/at least one step/);
    expect(() =>
      validateProposal({
        ...VALID,
        steps: [
          mustExist(VALID.steps[0], "VALID.steps[0]"),
          { ...mustExist(VALID.steps[1], "VALID.steps[1]"), dependsOn: ["ghost"] },
        ],
      }),
    ).toThrow(/unknown dependency/);
  });

  test("the MCP tool accepts proposal text", async () => {
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "conductor_plan_propose", arguments: { sessionId: ctx.sessionId, text: fenced(VALID) } },
    });
    const result = toolResultOf(response?.result);
    expect(result.isError).toBe(false);
    expect(textIn(jsonRecord(mustExist(result.content[0], "result.content[0]").text), "status")).toBe("draft");
  });

  test("the CLI proposes from a file", async () => {
    const path = join(ctx.root, "proposal.md");
    writeFileSync(path, fenced(VALID));
    const output: string[] = [];
    const cli: CliContext = {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: (text) => output.push(text),
      err: (text) => output.push(text),
    };
    const code = await runCli(["plan", "propose", "--session", ctx.sessionId, "--file", path], cli);
    expect(code).toBe(0);
    const plan = jsonRecord(output.join("\n"));
    expect(mustExist(getPlan(ctx.db, textIn(plan, "id")), "getPlan(ctx.db, plan.id)").status).toBe("draft");
  });
});
