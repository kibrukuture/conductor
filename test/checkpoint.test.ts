import { describe, expect, test } from "bun:test";
import { estimateTokens } from "#src/agent/prompt.ts";
import { buildCheckpoint, renderCheckpoint } from "#src/capabilities/compaction/index.ts";
import { textOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

function populated(ctx: TestCtx) {
  ctx.conductor.remember({
    workspaceId: ctx.workspaceId,
    kind: "decision",
    text: "Use WAL mode for concurrent readers",
  });
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "checkpoint plan",
    goal: "Make the parser strict",
    steps: [
      {
        key: "parse",
        title: "tighten the parser",
        description: "d",
        acceptance: [
          { kind: "command", command: "bun test" },
          { kind: "file", path: "src/parser.ts", contains: "strict" },
        ],
      },
      {
        key: "docs",
        title: "document it",
        description: "d",
        dependsOn: ["parse"],
        acceptance: [{ kind: "command", command: "bun test" }],
      },
    ],
  });
}

describe("structured checkpoint", () => {
  test("every section is present for a plan with data", () => {
    const ctx = makeCtx({ attach: true });
    const plan = populated(ctx);
    const checkpoint = buildCheckpoint(ctx.db, plan.id);
    expect(checkpoint.objective).toBe("Make the parser strict");
    expect(checkpoint.requirements).toContain("bun test");
    expect(checkpoint.requirements).toContain("parse:");
    expect(checkpoint.decisions).toContain("Use WAL mode");
    expect(checkpoint.workState).toContain("parse: ready");
    expect(checkpoint.workState).toContain("attempt 0/3");
    expect(checkpoint.nextMove).toContain("continue parse");
    expect(checkpoint.relevantFiles).toContain("src/parser.ts");
    expect(checkpoint.importantContext).toContain("draft");
    for (const value of Object.values(checkpoint)) expect(textOf(value).length).toBeGreaterThan(0);
  });

  test("a bare plan gets explicit none values, not blanks", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "bare",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const checkpoint = buildCheckpoint(ctx.db, plan.id);
    expect(checkpoint.decisions).toBe("none");
    expect(checkpoint.relevantFiles).toBe("none");
    expect(checkpoint.importantContext).not.toBe("");
    for (const value of Object.values(checkpoint)) expect(textOf(value).trim().length).toBeGreaterThan(0);
  });

  test("a plan that no longer exists is a loud error", () => {
    const ctx = makeCtx();
    expect(() => buildCheckpoint(ctx.db, "does-not-exist")).toThrow(/unknown plan/);
  });

  test("the rendered block respects the token cap", () => {
    const ctx = makeCtx({ attach: true });
    const plan = populated(ctx);
    const checkpoint = buildCheckpoint(ctx.db, plan.id);
    const full = renderCheckpoint(checkpoint, 500);
    expect(full).toContain("### Objective");
    const tiny = renderCheckpoint(checkpoint, 12);
    expect(estimateTokens(tiny)).toBeLessThanOrEqual(20);
    expect(tiny).toContain("[...truncated]");
  });
});
