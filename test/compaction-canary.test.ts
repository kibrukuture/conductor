import { describe, expect, test } from "bun:test";
import { buildCanary, checkCanary, expectedCanary } from "#src/capabilities/compaction/index.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

function plan(ctx: TestCtx, acceptance: unknown[] = [{ kind: "command", command: "bun test" }]) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "canary plan",
    goal: "Make the parser reject trailing commas",
    steps: [
      {
        key: "s1",
        title: "fix the parser",
        description: "d",
        acceptance: acceptance,
      },
    ],
  });
}

describe("canary", () => {
  let ctx: TestCtx;
  const setup = () => {
    ctx = makeCtx({ attach: true });
    return ctx;
  };

  test("a correct reply in a different format passes", () => {
    const planRow = plan(setup());
    const expected = expectedCanary(ctx.db, planRow.id);
    expect(expected.stepKey).toBe("s1");
    expect(expected.acceptance).toBe("bun test");
    const reply = [
      "Sure, here they are:",
      "- **goal** = make the parser reject trailing commas",
      "* current step: `S1`",
      "command: `bun test`.",
      "next action: dispatch s1",
    ].join("\n");
    const result = checkCanary(reply, expected);
    expect(result.isOk).toBe(true);
    expect(result.wrongSections).toEqual([]);
  });

  test("a plausible but wrong reply fails (negative control)", () => {
    const planRow = plan(setup());
    const expected = expectedCanary(ctx.db, planRow.id);
    const reply = [
      "Goal: Make the parser accept trailing commas",
      "Current step: s1",
      "Acceptance: bun test",
      "Next: dispatch s1",
    ].join("\n");
    const result = checkCanary(reply, expected);
    expect(result.isOk).toBe(false);
    expect(result.wrongSections).toEqual(["goal"]);
  });

  test("a missing fact fails", () => {
    const planRow = plan(setup());
    const expected = expectedCanary(ctx.db, planRow.id);
    const reply = ["Goal: Make the parser reject trailing commas", "Current step: s1", "Acceptance: bun test"].join(
      "\n",
    );
    const result = checkCanary(reply, expected);
    expect(result.isOk).toBe(false);
    expect(result.wrongSections).toEqual(["nextAction"]);
  });

  test("a plan with no acceptance expects none", () => {
    const planRow = plan(setup(), []);
    const expected = expectedCanary(ctx.db, planRow.id);
    expect(expected.acceptance).toBe("none");
    const reply = [
      "Goal: Make the parser reject trailing commas",
      "Current step: s1",
      "Acceptance: none",
      "Next: dispatch s1",
    ].join("\n");
    expect(checkCanary(reply, expected).isOk).toBe(true);
    const wrong = reply.replace("Acceptance: none", "Acceptance: bun test");
    expect(checkCanary(wrong, expected).wrongSections).toEqual(["acceptance"]);
  });

  test("the prompt names the four labels", () => {
    const planRow = plan(setup());
    const text = buildCanary(expectedCanary(ctx.db, planRow.id));
    for (const label of ["Goal:", "Current step:", "Acceptance:", "Next:"]) expect(text).toContain(label);
  });

  test("an empty reply fails everything", () => {
    const planRow = plan(setup());
    const result = checkCanary("", expectedCanary(ctx.db, planRow.id));
    expect(result.isOk).toBe(false);
    expect(result.wrongSections.length).toBe(4);
  });
});
