import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { touchesUiSurface } from "#src/capabilities/plans/application/evidence/visual-evidence.ts";
import { getPlanSteps, listPlans } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { decoded, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

function setup(requireVisualEvidence: boolean): { ctx: TestCtx; conductor: Conductor } {
  const ctx = makeCtx({ attach: true });
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: ctx.runtime,
    ownerId: "daemon-a",
    workspaceRoot: ctx.root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, requireVisualEvidence },
    } satisfies ConductorConfig,
  });
  return { ctx, conductor };
}

const screenshot = { kind: "artifact" as const, path: "shots/desktop.png", mediaType: "image/png", minBytes: 1024 };
const video = { kind: "artifact" as const, path: "shots/demo.mp4", mediaType: "video/mp4", minBytes: 4096 };
const uiStep = {
  key: "ui1",
  title: "Polish the desktop dock",
  description: "edit desktop/lib/dock.tsx",
  acceptance: [],
};
const velaStep = {
  key: "vela1",
  title: "Adjust the parser",
  description: "edit src/parser.vela",
  acceptance: [],
};
const plainStep = {
  key: "core1",
  title: "Add a lease index",
  description: "edit src/domain.ts",
  acceptance: [],
};

function criteria(conductor: Conductor, planId: string, stepKey: string): Record<string, unknown>[] {
  const step = getPlanSteps(conductor.db, planId).find((candidate) => candidate.key === stepKey);
  expect(step).toBeDefined();
  return decoded(JSON.parse(step?.acceptance_json ?? "[]"), z.array(z.record(z.string(), z.unknown())));
}

describe("UI evidence policy", () => {
  test("the shipped defaults demand visual evidence and a design review", () => {
    expect(DEFAULT_CONFIG.policy.requireVisualEvidence).toBe(true);
    expect(DEFAULT_CONFIG.policy.requireDesignReview).toBe(true);
  });

  test("a place on the owner's computer and the name of a language are no UI files", () => {
    const step = { title: "Add the parser", description: "In ~/Desktop/todo-app; all .ts/.tsx, no .js" };
    expect(touchesUiSurface(step)).toBe(false);
    expect(touchesUiSurface({ ...step, description: "edit src/App.tsx" })).toBe(true);
  });

  test("policy on: a UI step gets a screenshot criterion appended", () => {
    const { ctx, conductor } = setup(true);
    const plan = conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [uiStep],
    });
    const evidence = criteria(conductor, plan.id, "ui1");
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.["kind"]).toBe("artifact");
    expect(evidence[0]?.["path"]).toBe(".conductor/evidence/ui1.png");
    expect(evidence[0]?.["mediaType"]).toBe("image/png");
    expect(evidence[0]?.["minBytes"]).toBe(1024);
  });

  test("policy on: an existing screenshot is kept, not duplicated", () => {
    const { ctx, conductor } = setup(true);
    const plan = conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [{ ...uiStep, acceptance: [screenshot] }],
    });
    const evidence = criteria(conductor, plan.id, "ui1");
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.["path"]).toBe("shots/desktop.png");
  });

  test("policy on: a video without a screenshot is rejected", () => {
    const { ctx, conductor } = setup(true);
    expect(() =>
      conductor.createPlan({
        sessionId: ctx.sessionId,
        title: "p",
        goal: "g",
        steps: [{ ...uiStep, acceptance: [video] }],
      }),
    ).toThrow(ConductorError);
    try {
      conductor.createPlan({
        sessionId: ctx.sessionId,
        title: "p",
        goal: "g",
        steps: [{ ...uiStep, acceptance: [video] }],
      });
    } catch (error) {
      expect(error instanceof ConductorError ? error.message : "").toContain("screenshot");
    }
  });

  test("policy on: non-UI and Vela-only steps are unaffected", () => {
    const { ctx, conductor } = setup(true);
    const plan = conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [plainStep, velaStep],
    });
    expect(criteria(conductor, plan.id, "core1")).toHaveLength(0);
    expect(criteria(conductor, plan.id, "vela1")).toHaveLength(0);
  });

  test("policy off: no criterion is appended", () => {
    const { ctx, conductor } = setup(false);
    const plan = conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [uiStep],
    });
    expect(criteria(conductor, plan.id, "ui1")).toHaveLength(0);
  });

  test("an update that introduces UI work also gets evidence", () => {
    const { ctx, conductor } = setup(true);
    const plan = conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [plainStep],
    });
    conductor.updatePlan(plan.id, { steps: [uiStep] }, "owner");
    expect(criteria(conductor, plan.id, "ui1")[0]?.["path"]).toBe(".conductor/evidence/ui1.png");
  });

  test("it also applies to plans created over MCP", async () => {
    const { ctx, conductor } = setup(true);
    const response = await handleMcpMessage(conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_plan_create",
        arguments: { sessionId: ctx.sessionId, title: "p", goal: "g", steps: [uiStep] },
      },
    });
    expect(toolResultOf(response?.result).isError).toBeFalsy();
    const plan = listPlans(conductor.db)[0];
    expect(plan).toBeDefined();
    expect(criteria(conductor, mustExist(plan, "plan").id, "ui1")[0]?.["mediaType"]).toBe("image/png");
  });
});
