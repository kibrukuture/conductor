import { describe, expect, test } from "bun:test";
import { handleMcpMessage } from "../src/app/mcp";
import { Conductor } from "../src/engine/service";
import { type ConductorConfig, DEFAULT_CONFIG } from "../src/shared/config";
import { ConductorError } from "../src/shared/core";
import { makeCtx, type TestCtx } from "./helpers";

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
    } as ConductorConfig,
  });
  return { ctx, conductor };
}

const artifact = { kind: "artifact" as const, path: "shots/desktop.png", mediaType: "image/png", minBytes: 1024 };
const uiStep = {
  key: "ui1",
  title: "Polish the desktop dock",
  description: "edit desktop/lib/dock.tsx",
  acceptance: [] as never[],
};
const velaStep = {
  key: "vela1",
  title: "Adjust the parser",
  description: "edit src/parser.vela",
  acceptance: [] as never[],
};
const plainStep = {
  key: "core1",
  title: "Add a lease index",
  description: "edit src/domain.ts",
  acceptance: [] as never[],
};

describe("UI evidence policy", () => {
  test("policy on: a UI step with a screenshot passes", () => {
    const { ctx, conductor } = setup(true);
    const plan = conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [{ ...uiStep, acceptance: [artifact] }],
    });
    expect(plan.id).toBeTruthy();
  });

  test("policy on: a UI step without evidence is rejected", () => {
    const { ctx, conductor } = setup(true);
    expect(() => conductor.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps: [uiStep] })).toThrow(
      ConductorError,
    );
  });

  test("policy on: a non-UI step is unaffected", () => {
    const { ctx, conductor } = setup(true);
    expect(
      conductor.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps: [plainStep] }).id,
    ).toBeTruthy();
  });

  test("a Vela-only step is not a UI surface for Conductor", () => {
    const { ctx, conductor } = setup(true);
    // The toy language is a test workload, never part of this policy.
    expect(
      conductor.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps: [velaStep] }).id,
    ).toBeTruthy();
  });

  test("policy off: both pass", () => {
    const { ctx, conductor } = setup(false);
    expect(conductor.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps: [uiStep] }).id).toBeTruthy();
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
    const result = (response?.result ?? {}) as { isError?: boolean; content?: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text ?? "").toContain("UI surface");
  });
});
